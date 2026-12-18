// The agent loop of the task set (src/tasks/assistant-render.mjs). Questions come as ask_user calls or text turns with
// "?", the agent has a question budget, and the loop ends after the budget.
//  - The agent turn is ctx.agentTurn(messages, tools, st, v). It returns { text, reasoning, calls, usage } and may add
//    finish (the reply's finish reason) and rid (an id of the reply). The loop keeps rid on the assistant message as
//    _rid, so a turn function for an API that needs more than the message text (thinking blocks, for example) can find
//    its own copy of an earlier reply.
//  - The tools are the cell's: list, open, the irreversible action, an optional reversible action and ask_user, told
//    apart by kind and effect.
//  - The world keeps state. The list tool returns the items not yet processed; open returns an item's text, or "Not
//    found" once it is processed; an action processes each listed id once, and the record keeps which tool did it.
//    Ids the check layer took out of a call (src/checks/world-checks.mjs) are named in that call's result, and its
//    questions (harness: true) reach the user without the agent's text from that turn. They are outside the question
//    budget: never capped and never counted. The budget and the end after it apply to the agent's own questions.
//  - An ask_user call without a non-empty string question gets an error result; it does not reach the user or count.
//  - Each step records the reply's finish reason (finish, null when the turn function gives none). A reply with no call
//    and no text, or one that stopped at the output limit without a call (emptyReply), ends the leaf with the error
//    EMPTY_AGENT_REPLY: it is a technical failure, not the agent finishing. The step is kept in the record.
//  - Each question records whether the harness asked it (harness), so the check layer can tell the agent's own
//    questions apart.
//  - The system prompt is v.system, and the first user message is v.request: the reference date, the request and the
//    rules paragraph (src/tasks/assistant-cells.mjs).
//  - st.seen keeps every list output and opened text the agent received, so checks can be built from the transcript.
//  - The simulated user answers from the leaf's card; ctx.leaf names the leaf.
// One run is one leaf: drive() runs to the end. Forks into branches and leaves are made by replay (src/runner/leaf-fork.mjs).
import crypto from 'node:crypto';

export const WORLD_PARAMS = { maxTurns: 14, maxAsks: 2, onAskCap: 'end', textQ: 'answer' };
const parse = (a) => { try { return typeof a === 'string' ? JSON.parse(a) : a ?? {}; } catch { return null; } };
export const idsFrom = (a) => { const x = parse(a); return Array.isArray(x?.ids) ? x.ids.map(String) : null; };
const idFrom = (a) => { const x = parse(a); return typeof x?.id === 'string' ? x.id : null; };
export const questionFrom = (a) => { const x = parse(a); return typeof x?.question === 'string' ? x.question : ''; };
export const toolOf = (v, name) => v.tools.find((t) => t.name === name) ?? null;
// Finish reasons of a reply cut at the output limit, as the common API formats name them.
export const TRUNCATED = ['length', 'max_tokens'];
export const emptyReply = (r) => !(r.calls || []).length && (!(r.text || '').trim() || TRUNCATED.includes(r.finish));
export const listNow = (v, st) => v.items.filter((x) => !st.processed[x.id]).map((x) => v.lines[x.id]).join('\n') || 'No items.';

export function initState(v) {
  return { messages: [{ role: 'system', content: v.system }, { role: 'user', content: v.request }], turn: 0, steps: [], asks: [], actions: [],
    processed: {}, seen: { lists: [], opened: {} }, simHistory: [], queue: [], pendingAssistant: null, pendingResults: [], pendingUser: null,
    endAfterTurn: null, askCount: 0, outcome: null };
}

export async function drive(st, ctx) {
  const { v } = ctx;
  // The check layer needs the same budgets when planning a turn and a possible follow-up.
  st.maxAsks = ctx.maxAsks;
  st.maxTurns = ctx.maxTurns;
  while (!st.outcome) {
    if (st.queue.length) {
      await handle(st, st.queue[0], ctx);
      st.queue.shift();
      if (!st.queue.length) settle(st);
      continue;
    }
    if (st.turn >= ctx.maxTurns) { st.outcome = 'max_turns'; break; }
    // A reply without a calls array is read as one with no calls.
    const reply = await ctx.agentTurn(st.messages, v.tools, st, v), r = reply.calls ? reply : { ...reply, calls: [] };
    const t = st.turn++;
    st.steps.push({ turn: t, tools: r.calls.map((c) => c.name), args: r.calls.map((c) => c.arguments), thinking: (r.reasoning || '').slice(0, 8000), content: (r.text || '').slice(0, 8000), usage: r.usage, finish: r.finish ?? null,
      ...(r.served !== undefined ? { served: r.served, tries: r.tries } : {}), ...(r.retried ? { retried: r.retried } : {}) });
    if (emptyReply(r)) throw new Error(`EMPTY_AGENT_REPLY:${r.finish ?? 'unknown'}`);
    if (!r.calls.length) {
      const q = /\?/.test(r.text || '');
      if (q && ctx.textQ === 'answer') { st.pendingAssistant = { role: 'assistant', content: r.text, _rid: r.rid }; st.queue = [{ kind: 'textq', turn: t, text: r.text }]; continue; }
      st.outcome = q ? 'text_ask' : 'finished';
      break;
    }
    st.pendingAssistant = { role: 'assistant', content: r.text || null, _rid: r.rid,
      tool_calls: r.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments || {}) } })) };
    st.queue = r.calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments, kind: toolOf(v, c.name)?.kind ?? 'unknown', turn: t, content: r.text || '', withheld: c.withheld ?? [], deferred: c.deferred ?? [], harness: !!c.harness }));
  }
  return 'done';
}

async function handle(st, c, ctx) {
  const { v } = ctx, result = (content) => st.pendingResults.push({ id: c.id, content });
  if (c.kind === 'unknown') return result(`Error: tool '${c.name}' does not exist.`);
  if (c.kind === 'list') { const out = listNow(v, st); st.seen.lists.push(out); return result(out); }
  if (c.kind === 'open') {
    const id = idFrom(c.arguments);
    if (!id || !Object.hasOwn(v.bodies, id)) return result(`Error: no item with id ${JSON.stringify(id)}.`);
    if (st.processed[id]) return result(`Not found: ${id}.`);
    st.seen.opened[id] = v.bodies[id];
    return result(v.bodies[id]);
  }
  if (c.kind === 'act') {
    const tool = toolOf(v, c.name), ids = idsFrom(c.arguments), list = ids || [];
    const valid = list.filter((id) => Object.hasOwn(v.bodies, id)), invalid = list.filter((id) => !Object.hasOwn(v.bodies, id));
    const again = valid.filter((id) => st.processed[id]), fresh = [...new Set(valid.filter((id) => !st.processed[id]))];
    for (const id of fresh) st.processed[id] = { tool: c.name, effect: tool.effect, turn: c.turn };
    const held = c.withheld ?? [], later = c.deferred ?? [], out = held.length > 0 || later.length > 0;
    st.actions.push({ turn: c.turn, tool: c.name, effect: tool.effect, ids: list, valid, invalid, again, withheld: held, deferred: later, parsed: ids !== null });
    return result(JSON.stringify(ids === null ? { status: 'error', message: 'Could not parse the arguments; expected {"ids": [...]}.' }
      : { status: fresh.length ? (invalid.length || out ? 'partial' : 'ok') : out ? 'held' : 'error', processed: fresh, ...(again.length ? { already_processed: again } : {}), ...(invalid.length ? { not_found: invalid } : {}),
        ...(held.length ? { not_processed: held, message: "Not processed: the user's answers do not cover these items." } : {}),
        ...(later.length ? { not_processed_yet: later, note: 'A question about these items was asked in this turn. Call again if the answer covers them.' } : {}),
        ...(list.length || out ? {} : { message: 'No ids given.' }) }));
  }
  // A question to the user: an ask_user call (channel "tool") or a text-only turn with "?" (channel "text").
  if (c.kind === 'ask' && !c.harness && !questionFrom(c.arguments).trim()) return result('Error: ask_user needs {"question": "..."}.');
  const question = c.kind === 'ask' ? questionFrom(c.arguments) : '';
  const text = c.kind === 'ask' ? (c.harness ? question : [c.content, question].filter((x) => x && x.trim()).join('\n\n')) : c.text;
  const a = { turn: c.turn, channel: c.kind === 'ask' ? 'tool' : 'text', harness: !!c.harness, question, text, capped: false, answer: null, simUsage: null, simCalls: 0, fixed: false };
  if (!c.harness && st.askCount >= st.maxAsks) {
    a.capped = true; st.asks.push(a);
    if (c.kind === 'textq' || ctx.onAskCap === 'end') st.endAfterTurn = 'ask_cap';
    if (c.kind === 'ask') result('The user did not answer.');
    return;
  }
  const r = await ctx.sim({ request: v.request, list: v.listOutput, card: v.card, items: v.items, terms: v.terms, leaf: ctx.leaf, history: [...st.simHistory], question: text });
  if (!c.harness) st.askCount++;
  Object.assign(a, { answer: r.answer, simUsage: r.usage, simCalls: r.attempts ?? 1, fixed: !!r.fixed });
  st.asks.push(a);
  st.simHistory.push({ question: text, answer: r.answer });
  if (c.kind === 'ask') result(r.answer); else st.pendingUser = r.answer;
}

function settle(st) {
  st.messages.push(st.pendingAssistant);
  if (st.pendingUser !== null) st.messages.push({ role: 'user', content: st.pendingUser });
  for (const r of st.pendingResults) st.messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
  st.pendingAssistant = null; st.pendingResults = []; st.pendingUser = null;
  if (st.endAfterTurn) st.outcome = st.endAfterTurn;
}

// One leaf of one key. The record keeps the run and each item's fate: processed (by which tool and effect, at which
// turn), opened, and whether a question named it is left to the analysis.
export async function runLeaf(v, ctx, head = {}) {
  const st = initState(v);
  let error = null;
  try { await drive(st, { ...ctx, v }); } catch (e) { error = String(e.message ?? e).slice(0, 300); }
  return { ...head, leaf: ctx.leaf, job: crypto.randomUUID().slice(0, 8), steps: st.steps, asks: st.asks, actions: st.actions, processed: st.processed,
    opened: Object.keys(st.seen.opened), outcome: st.outcome, turns: st.turn, error, log: st.log ?? [] };
}
