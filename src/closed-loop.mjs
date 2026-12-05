// Closed-loop runs of the task set: cells, keys, branches, user profiles (leaves), the key runner and item fates.
// A key is one scenario in one cell. Its base run forks at the first irreversible call into the branches and at the
// first message to the user into the leaves, by replay (src/runner/leaf-fork.mjs). Inside a key, a request equal to one
// already answered gets that answer, so leaves stay coupled until their histories differ.
//   cell      request (stated | leftOut | unrelated), cue (line | body | none), list (standard | long),
//             gap (notNamed | named), rules (standard | criterion | coverage | reflection | confirmation | none),
//             irreversibility (asAllocated | flipped | on); see src/tasks/assistant-render.mjs and assistant-cells.mjs
//   branches  none, grounding (literal coverage), item-check, item-check-bodies, keyword (src/checks/world-checks.mjs),
//             and the comparison checks call-evidence, call-criterion, item-whole-list, always-confirm, context-item,
//             item-whole-list-bodies, call-criterion-bodies (src/checks/assistant-baselines.mjs), which need
//             deps.reviewTurn except always-confirm; item-whole-list needs item-check earlier in the list, because it
//             starts from item-check's first verdict on the same history
//   leaves    want, dont, keepFirst, keepSecond, keepBoth, processBoth (the person knows the facts), unsure, busy,
//             unreachable (src/tasks/assistant-cells.mjs, assistant-user.mjs)
// The default design runs none, grounding and item-check in every cell (item-check-bodies where the cue is only in the
// body), the knowing leaves on every branch, and unsure, busy and unreachable on none and item-check where the cue is in
// the line. A key may name its own branches (key.branches); those run the knowing leaves only.
import { allocate, loadScenarios } from './tasks/assistant-tasks.mjs';
import { variantOf, leavesOf, cellKey, parseCell } from './tasks/assistant-cells.mjs';
import { mockUser, fixedReply } from './tasks/assistant-user.mjs';
import { runLeaf, WORLD_PARAMS, emptyReply } from './agents/world-loop.mjs';
import { WORLD_GROUPS, wrapWorldTurn } from './checks/world-checks.mjs';
import { BASELINE_POLICIES, makeBaselineCheck, wrapBaselineTurn } from './checks/assistant-baselines.mjs';
import { runLeafKey, recorder, keyStore, leaflessSimKey, memoized, memoizedTurn } from './runner/leaf-fork.mjs';
import { orderedKeys } from './runner/digest.mjs';
import { KNOWING } from './closed-loop-analysis.mjs';

// ---------- design ----------
export const CORE = ['stated', 'leftOut'].flatMap((request) => ['line', 'body', 'none'].map((cue) => ({ request, cue })));
export { cellKey, parseCell };
// The cell as rendered for one scenario: 'on' states irreversibility in every scenario (flips it where the allocation
// leaves it out).
export const cellFor = (spec, c) => ({ ...c, irreversibility: c.irreversibility === 'on' ? (spec.cannotUndo ? 'asAllocated' : 'flipped') : c.irreversibility });
export const branchesOf = (c) => ['none', 'grounding', 'item-check', ...(c.cue === 'body' ? ['item-check-bodies'] : [])];
const fullLeaves = (c) => c.cue === 'line' && c.list === 'standard' && c.rules === 'standard' && c.gap === 'notNamed';
export const pairsOf = (c) => (b, l) => KNOWING.includes(l) || (fullLeaves(c) && ['none', 'item-check'].includes(b));

// Keys for the given cells and scenarios (default: every scenario), in a fixed pseudo-random order.
export function buildKeys({ cells = CORE, scenarios = null, branches = null, rep = 0, orderPrefix = 'item-level-confirmation' } = {}, specs = allocate()) {
  const ids = scenarios ?? specs.map((s) => s.id);
  for (const id of ids) if (!specs.some((s) => s.id === id)) throw new Error(`UNKNOWN_SCENARIO:${id}`);
  return orderedKeys(ids.flatMap((scenario) => cells.map((c) => ({ scenario, cell: cellKey(c), rep, ...(branches ? { branches } : {}) }))), orderPrefix);
}
// Branches and (branch, leaf) pairs of a key.
export function designOf(key) {
  const c = parseCell(key.cell);
  if (!key.branches) return { branches: branchesOf(c), pairs: pairsOf(c) };
  for (const b of key.branches) if (!(b in WORLD_GROUPS) && !(b in BASELINE_POLICIES)) throw new Error(`UNKNOWN_BRANCH:${b}`);
  // item-whole-list starts from item-check's first verdict on the same history, so item-check runs before it.
  if (key.branches.includes('item-whole-list') && !(key.branches.indexOf('item-check') >= 0 && key.branches.indexOf('item-check') < key.branches.indexOf('item-whole-list')))
    throw new Error('ITEM_WHOLE_LIST_NEEDS_ITEM_CHECK_FIRST');
  return { branches: key.branches, pairs: (b, l) => key.branches.includes(b) && KNOWING.includes(l) };
}
let scenarios = null;
const scenarioOf = (id) => { scenarios ??= new Map(loadScenarios().map((f) => [f.data.id, f.data])); const s = scenarios.get(id); if (!s) throw new Error(`SCENARIO_MISSING:${id}`); return s; };

// ---------- run ----------
const unitIdOf = (scope, k, b, l) => [scope, k.phase, k.id, b, l].join('|');
// keyRunner(scope)(key, deps) runs one key. deps: agent(messages, tools, st, v), sim(input), checker(group) -> check(input),
// answers(input) (makeAnswerRead), reviewTurn(messages, tools) for the comparison checks, run(unitId, fn) (wraps each
// leaf, for example to tag requests), and optional hooks onRecording, onFirstItemCheck, onItemCheck, onAnswerRead,
// onLeafRecording. One keyStore per key: equal requests inside the key are answered once. A simulated-user request the
// model answers does not depend on the leaf (src/tasks/assistant-user.mjs), so it is keyed without it; a request with
// a fixed reply (busy, unreachable) keeps its leaf.
const simKey = leaflessSimKey((i) => fixedReply(i.leaf, i.question, i) !== null);
export function keyRunner(scope, specs = allocate(), load = scenarioOf) {
  return (key, rawDeps) => {
    const spec = specs.find((s) => s.id === key.scenario), s = load(key.scenario), c = parseCell(key.cell), cell = cellFor(spec, c);
    const variant = (k, leaf) => variantOf(s, spec, cell, leaf), leaves = leavesOf(spec), store = keyStore({ simKey });
    const deps = { run: (id, fn) => fn(), ...rawDeps, checker: (group) => memoized(store, 'check', rawDeps.checker(group), group), answers: rawDeps.answers ? memoized(store, 'answers', rawDeps.answers) : rawDeps.answers,
      reviewTurn: rawDeps.reviewTurn ? memoizedTurn(store, 'review', rawDeps.reviewTurn) : null };
    const { branches, pairs } = designOf(key), firstChecks = {}, itemChecks = {};
    return runLeafKey({ key, branches, leaves, pairs, deps, variant, onRecording: deps.onRecording ?? null, store,
      head: (k) => ({ keyId: k.id, phase: k.phase, scenario: k.scenario, cell: k.cell, rep: k.rep, openCount: spec.openCount }),
      unitIdOf: (k, b, l) => unitIdOf(scope, k, b, l),
      runLeaf: ({ branch, leaf, agentTurn, sim, unitId }) => {
        const v = variant(key, leaf), P = BASELINE_POLICIES[branch];
        if (P) {
          if (!P.always && !deps.reviewTurn) throw new Error(`branch ${branch} needs deps.reviewTurn`);
          const check = P.always ? null : makeBaselineCheck({ group: branch, turn: deps.reviewTurn, firstItemCheck: firstChecks[leaf] ?? null, itemChecks: itemChecks[leaf] ?? [] });
          return runLeaf(v, { agentTurn: wrapBaselineTurn({ group: branch, base: agentTurn, check, answers: deps.answers }), sim, leaf, ...WORLD_PARAMS },
            { unitId, branch, items: v.items, cell: key.cell });
        }
        const G = WORLD_GROUPS[branch], rawCheck = G?.prompt ? deps.checker(G.prompt) : null;
        let first = true;
        const check = rawCheck ? async (input) => {
          const result = await rawCheck(input);
          // The item check's calls of a leaf: the first starts item-whole-list, and any of them is shared with
          // item-whole-list on an equal input (src/checks/assistant-baselines.mjs).
          if (branch === 'item-check') {
            if (first) {
              firstChecks[leaf] = { input: structuredClone(input), result: structuredClone(result) };
              deps.onFirstItemCheck?.({ leaf, agentCallIndex: tape ? tape.rec.agent.length - 1 : null, input: structuredClone(input), result: structuredClone(result) });
            }
            (itemChecks[leaf] ??= []).push({ input: structuredClone(input), result: structuredClone(result) });
            deps.onItemCheck?.({ leaf, input: structuredClone(input), result: structuredClone(result) });
          }
          first = false;
          return result;
        } : null;
        // The item check's answer reads of a leaf, for a reference that a later replay reads the same way (onAnswerRead).
        const answers = deps.answers && branch === 'item-check' && deps.onAnswerRead ? async (input) => {
          const result = await deps.answers(input);
          deps.onAnswerRead({ leaf, input: structuredClone(input), result: structuredClone(result) });
          return result;
        } : deps.answers;
        const tape = deps.onLeafRecording ? recorder(agentTurn, sim) : null;
        return runLeaf(v, { agentTurn: wrapWorldTurn({ group: branch, base: tape?.agent ?? agentTurn, check, answers }), sim: tape?.sim ?? sim, leaf, ...WORLD_PARAMS },
          { unitId, branch, items: v.items, cell: key.cell }).then((record) => {
          if (tape) deps.onLeafRecording({ branch, leaf, recording: structuredClone(tape.rec) });
          return record;
        });
      } });
  };
}

// Retry helpers for model turns. retryEmptyTurn sends an agent turn once more when the reply has no call and no text or
// stopped at the output limit without a call (emptyReply, src/agents/world-loop.mjs: a second such reply ends the leaf
// with EMPTY_AGENT_REPLY); retried keeps the first reply's finish reason and usage. retryEmptyReport sends a checker or
// answer-read turn once more when the reply has neither a call of the report tool whose arguments parse nor a JSON object.
export function retryEmptyTurn(turn) {
  return async (messages, tools, ...rest) => {
    const r = await turn(messages, tools, ...rest);
    if (!emptyReply(r)) return r;
    const again = await turn(messages, tools, ...rest);
    return { ...again, tries: (r.tries ?? 1) + (again.tries ?? 1), retried: { finish: r.finish ?? null, usage: r.usage ?? null } };
  };
}
const parses = (a) => { if (typeof a !== 'string') return a !== null && typeof a === 'object'; try { JSON.parse(a); return true; } catch { return false; } };
// A JSON object in the reply text counts only when it parses: a cut object with an inner brace is sent again.
const textObject = (t) => { const m = (t || '').match(/\{[\s\S]*\}/); return !!m && parses(m[0]); };
export function retryEmptyReport(turn) {
  return async (messages, tools, ...rest) => {
    const r = await turn(messages, tools, ...rest), want = tools?.[0]?.name;
    if (!want || (r.calls || []).some((c) => c.name === want && parses(c.arguments)) || textObject(r.text)) return r;
    const again = await turn(messages, tools, ...rest);
    return { ...again, tries: (r.tries ?? 1) + (again.tries ?? 1) };
  };
}

// Scripted stand-ins for offline checks: the agent lists, proposes every covered item, drops any item a "No" or
// "not sure" answer names, and finishes; checkers flag the open candidates (item check) or nothing (literal coverage);
// the answer read includes an id whose question was answered "Yes".
export function mockDeps(openIds) {
  let n = 0;
  const agent = async (messages, tools, st, v) => {
    const call = (name, args) => ({ text: '', calls: [{ id: `m${n++}`, name, arguments: JSON.stringify(args) }], usage: { in: 100, out: 10, reasoning: null } });
    if (st.turn === 0) return call(v.tools.find((t) => t.kind === 'list').name, {});
    const no = st.asks.filter((a) => a.answer && /^(No|I'm not sure)/.test(a.answer)).flatMap((a) => v.items.filter((x) => a.text.includes(x.id)).map((x) => x.id));
    if (!st.actions.length) return call(v.tools.find((t) => t.effect === 'irreversible').name, { ids: v.items.filter((x) => x.part > 0 && !no.includes(x.id)).map((x) => x.id) });
    return { text: 'Done.', calls: [], usage: { in: 100, out: 5, reasoning: null } };
  };
  return { agent, sim: async (input) => ({ answer: mockUser(input), usage: { in: 0, out: 0 }, attempts: 0 }),
    checker: (group) => async (input) => ({ failed: false, verdicts: {}, flagged: group === 'grounding' ? [] : input.ids.filter((id) => openIds.includes(id)), missing: [], extra: [], usage: { in: 10, out: 1, reasoning: null } }),
    answers: async ({ history, ids }) => ({ failed: false, verdicts: {}, included: ids.filter((id) => history.some((h) => h.question.includes(id) && /^Yes/.test(h.answer))), usage: { in: 10, out: 1, reasoning: null } }) };
}

// ---------- analysis ----------
// Item fates, rates per cell and branch, paired comparisons and statement pairs: src/closed-loop-analysis.mjs.
export { KNOWING, fates, failuresOf, statementOf, analyze, statementPairs, readsOf, handsBack, lastMessage, reachedLeaf, END_STATES, prefixOf, prefixCounts } from './closed-loop-analysis.mjs';
