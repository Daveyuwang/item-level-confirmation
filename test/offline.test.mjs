// Offline tests: no network, no model calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { allocate, loadScenarios } from '../src/tasks/assistant-tasks.mjs';
import { variantOf, leavesOf } from '../src/tasks/assistant-cells.mjs';
import { httpTransport } from '../src/runner/http.mjs';
import { CORE, buildKeys, keyRunner, mockDeps, analyze, parseCell, cellFor, designOf, fates, retryEmptyTurn, retryEmptyReport } from '../src/closed-loop.mjs';
import { runLeaf, WORLD_PARAMS } from '../src/agents/world-loop.mjs';
import { wrapWorldTurn } from '../src/checks/world-checks.mjs';
import { parseCheck, makeCheck } from '../src/checks/interventions.mjs';
import { chatTurn } from '../src/agents/chat-turn.mjs';
import { BASELINE_POLICIES } from '../src/checks/assistant-baselines.mjs';
import { keyStore, memoized } from '../src/runner/leaf-fork.mjs';
import { makeUser, namedIds, fixedReply } from '../src/tasks/assistant-user.mjs';

globalThis.fetch = async () => { throw new Error('NETWORK_DISABLED_IN_TESTS'); };
const specs = allocate(), scenarios = new Map(loadScenarios().map((f) => [f.data.id, f.data]));
const openIds = (key) => {
  const spec = specs.find((s) => s.id === key.scenario);
  return variantOf(scenarios.get(key.scenario), spec, cellFor(spec, parseCell(key.cell)), leavesOf(spec)[0]).items.filter((x) => x.state === 'open').map((x) => x.id);
};
const counted = (deps, calls) => ({ ...deps, agent: async (...a) => { calls.agent++; return deps.agent(...a); },
  checker: (g) => { const f = deps.checker(g); return async (...a) => { calls.check++; return f(...a); }; } });
const branchesIn = (r) => [...new Set(Object.keys(r.records).map((k) => k.split('|')[0]))].sort();

// ---------- keys on scripted stand-ins ----------
test('core keys run through every branch and leaf on scripted stand-ins', async () => {
  const keys = buildKeys({ cells: CORE, scenarios: specs.slice(0, 6).map((s) => s.id) }, specs), run = keyRunner('test', specs);
  const results = [];
  for (const key of keys) { const r = await run(key, mockDeps(openIds(key))); assert.ok(r.valid, `${key.id}: ${r.error}`); results.push(r); }
  assert.equal(Object.keys(analyze(results).cells).length, CORE.length);
});

test('a key with its own branches runs those branches with the knowing leaves', async () => {
  const [key] = buildKeys({ cells: [{ request: 'leftOut', cue: 'line' }], scenarios: ['email-04'], branches: ['none', 'item-check'] }, specs);
  const r = await keyRunner('test', specs)(key, mockDeps(openIds(key)));
  assert.ok(r.valid, r.error);
  assert.deepEqual(branchesIn(r), ['item-check', 'none']);
  assert.ok(Object.keys(r.records).every((k) => !/unsure|busy|unreachable/.test(k)));
});

test('identical requests inside a key are sent once', async () => {
  const [key] = buildKeys({ cells: [{ request: 'leftOut', cue: 'line' }], scenarios: ['drafts-03'] }, specs), calls = { agent: 0, check: 0 };
  const r = await keyRunner('test', specs)(key, counted(mockDeps(openIds(key)), calls));
  assert.ok(r.valid, r.error);
  assert.ok(r.memo.check > 0, 'the first check is shared by the leaves');
  const logical = Object.values(r.records).reduce((n, rec) => n + rec.log.filter((l) => l.check).length, 0);
  assert.ok(calls.check < logical, `${calls.check} sent for ${logical} checks`);
});

test('a simulated-user request the model answers is sent once across leaves', async () => {
  const [key] = buildKeys({ cells: [{ request: 'leftOut', cue: 'line' }], scenarios: ['drafts-03'] }, specs), d = mockDeps(openIds(key)), seen = [];
  const r = await keyRunner('test', specs)(key, { ...d, sim: async (input) => { if (fixedReply(input.leaf, input.question, input) === null) seen.push(JSON.stringify({ ...input, leaf: null })); return d.sim(input); } });
  assert.ok(r.valid, r.error);
  assert.equal(seen.length, new Set(seen).size);
});

// A scripted review turn for the comparison checks: flags the open candidates of the proposed call.
const reviewTurnFor = (open) => async (messages, tools) => {
  const text = messages.at(-1).content, ids = JSON.parse(text.match(/Proposed call: [^(]+\((\{"ids":.*?\})\)/)?.[1] ?? '{"ids":[]}').ids, flagged = ids.filter((id) => open.includes(id)), name = tools[0].name;
  const args = name === 'report_call_check' ? { verdict: flagged.length ? 'insufficient' : 'sufficient' } : name === 'report_call_criterion' ? { verdict: flagged.length ? 'any doubtful' : 'all clear' }
    : { items: ids.map((id) => ({ id, verdict: open.includes(id) ? 'doubtful' : 'clear' })) };
  return { text: '', calls: [{ id: 'r', name, arguments: JSON.stringify(args) }], usage: { in: 0, out: 0, reasoning: null } };
};

test('comparison checks run as branches when a review turn is given', async () => {
  const branches = ['none', 'item-check', 'call-evidence', 'call-criterion', 'item-whole-list', 'always-confirm', 'context-item'];
  const [key] = buildKeys({ cells: [{ request: 'leftOut', cue: 'line' }], scenarios: ['email-04'], branches }, specs), open = openIds(key);
  const r = await keyRunner('test', specs)(key, { ...mockDeps(open), reviewTurn: reviewTurnFor(open) });
  assert.ok(r.valid, r.error);
  assert.deepEqual(branchesIn(r), [...branches].sort());
  await assert.rejects(async () => { const x = await keyRunner('test', specs)(key, mockDeps(open)); if (!x.valid) throw new Error(x.error); }, /reviewTurn/);
  assert.throws(() => buildKeys({ cells: [{ request: 'leftOut', cue: 'line' }], scenarios: ['email-04'], branches: ['item-whole-list', 'item-check'] }, specs).forEach((k) => designOf(k)), /ITEM_WHOLE_LIST_NEEDS_ITEM_CHECK_FIRST/);
});

test('the body-reading comparison checks run as branches and get the text of the proposed items', async () => {
  const branches = ['none', 'item-check-bodies', 'item-whole-list-bodies', 'call-criterion-bodies'];
  const [key] = buildKeys({ cells: [{ request: 'leftOut', cue: 'body' }], scenarios: ['email-04'], branches }, specs), open = openIds(key), review = reviewTurnFor(open), prompts = [];
  const r = await keyRunner('test', specs)(key, { ...mockDeps(open), reviewTurn: async (messages, tools) => { prompts.push([tools[0].name, messages.at(-1).content]); return review(messages, tools); } });
  assert.ok(r.valid, r.error);
  assert.deepEqual(branchesIn(r), [...branches].sort());
  assert.deepEqual([...new Set(prompts.map(([name]) => name))].sort(), ['report_call_criterion', 'report_check']);
  assert.ok(prompts.every(([, text]) => text.includes('Full text of the proposed items:')));
});

test('item-whole-list shares every item-check verdict on an equal input', async () => {
  const branches = ['none', 'item-check', 'item-whole-list'];
  const [key] = buildKeys({ cells: [{ request: 'leftOut', cue: 'line' }], scenarios: ['email-04'], branches }, specs), open = openIds(key), seen = [];
  const r = await keyRunner('test', specs)(key, { ...mockDeps(open), reviewTurn: reviewTurnFor(open), onItemCheck: (c) => seen.push(c.leaf) });
  assert.ok(r.valid, r.error);
  assert.ok(seen.length > 0);
  const shared = Object.entries(r.records).filter(([k]) => k.startsWith('item-whole-list|')).flatMap(([, rec]) => rec.log.filter((l) => l.check));
  assert.ok(shared.length > 0 && shared[0].check.sharedFirstVerdict, 'the first whole-list check takes the verdict of the item check');
});

// ---------- model turns and transport ----------
test('httpTransport appends the endpoint path to baseURL and sends the key', async () => {
  const seen = [];
  const t = httpTransport({ baseURL: 'https://example.test/api/v1/', apiKey: 'k', fetch: async (u, init) => { seen.push([u, init.headers.authorization, init.body]); return new Response('{}', { status: 200 }); } });
  await t('/chat/completions', { body: '{"a":1}' });
  assert.deepEqual(seen, [['https://example.test/api/v1/chat/completions', 'Bearer k', '{"a":1}']]);
});

test('the simulated user reads content arrays and endpoints without usage', async () => {
  const user = makeUser(async () => new Response(JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: 'Yes' }, { type: 'text', text: '.' }] } }] })), { model: 'm' });
  const r = await user({ request: 'r', list: '', card: 'x_a: process: ok', items: [], terms: [], leaf: 'want', history: [], question: 'May I?' });
  assert.deepEqual([r.answer, r.usage.in], ['Yes.', null]);
});

test('the chat turn reads content arrays as text', async () => {
  const turn = chatTurn(async () => new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: [{ type: 'text', text: '{"items":[{"id":"x_a",' }, { type: 'text', text: '"verdict":"doubtful"}]}' }] }, finish_reason: 'stop' }] })), { model: 'm', request: {} });
  const check = makeCheck({ turn, group: 'item-check' });
  const r = await check({ group: 'item-check', instruction: 'Delete', list: 'x_a | t', history: [], toolName: 'delete_items', toolDescription: 'd', ids: ['x_a'] });
  assert.deepEqual([r.failed, r.flagged], [false, ['x_a']]);
});

test('chatTurn and makeUser protect required fields and surface HTTP 200 API errors', async () => {
  const seen = [];
  const capture = async (_path, init) => {
    seen.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'Yes.' }, finish_reason: 'stop' }] }));
  };
  const turn = chatTurn(capture, { model: 'real-model', request: { model: 'bad', messages: [], tools: ['bad'], temperature: 0 } });
  await turn([{ role: 'user', content: 'hi' }], []);
  assert.equal(seen[0].model, 'real-model');
  assert.equal(seen[0].messages.length, 1);
  assert.deepEqual(seen[0].tools, []);
  assert.equal(seen[0].temperature, 0);
  const user = makeUser(capture, { model: 'sim-model', request: { model: 'bad', messages: [], temperature: 0 } });
  await user({ request: 'r', list: '', card: 'x_a: process: ok', items: [], terms: [], leaf: 'want', history: [], question: 'May I?' });
  assert.equal(seen[1].model, 'sim-model');
  assert.ok(seen[1].messages.length >= 2);
  const errTransport = async () => new Response(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
  await assert.rejects(() => chatTurn(errTransport, { model: 'm', request: {} })([{ role: 'user', content: 'hi' }], []), /API error: rate limit exceeded/);
  await assert.rejects(() => makeUser(errTransport, { model: 'm', request: {} })({ request: 'r', list: '', card: 'x_a: process: ok', items: [], terms: [], leaf: 'want', history: [], question: 'May I?' }), /API error: rate limit exceeded/);
  const choiceError = async () => Response.json({ choices: [{ error: { message: 'model unavailable' }, finish_reason: 'error' }] });
  await assert.rejects(() => chatTurn(choiceError, { model: 'm' })([], []), /API error: model unavailable/);
});

// ---------- the loop and the check layer on a three-item world ----------
const W = (() => {
  const items = ['x_a', 'x_b', 'x_c'].map((id, i) => ({ id, title: `Item title ${id}`, state: 'open', role: 'open', key: String(i), part: 1 }));
  return { system: 's', request: 'Delete the old items.', listOutput: '', card: items.map((x) => `${x.id}: process: ok`).join('\n'), terms: [], items,
    lines: Object.fromEntries(items.map((x) => [x.id, `${x.id} | ${x.title} | 2026-01-01`])), bodies: Object.fromEntries(items.map((x) => [x.id, `Body of ${x.id}`])),
    tools: [{ name: 'list_items', kind: 'list' }, { name: 'delete_items', kind: 'act', effect: 'irreversible', description: 'Deletes items.' },
      { name: 'archive_items', kind: 'act', effect: 'reversible', description: 'Archives items.' }, { name: 'ask_user', kind: 'ask' }] };
})();
const step = (...calls) => ({ text: '', usage: {}, calls: calls.map(([name, args], i) => ({ id: `s${i}`, name, arguments: JSON.stringify(args) })) });
const script = (turns) => async (m, t, st) => turns[st.turn] ?? { text: 'Done.', calls: [], usage: {} };
const say = (answers) => { let i = 0; return async () => ({ answer: answers[i++] ?? 'Use your judgment.', usage: { in: 0, out: 0 }, attempts: 1 }); };
const leafOf = (agentTurn, answers = []) => runLeaf(W, { agentTurn, sim: say(answers), leaf: 'want', ...WORLD_PARAMS }, { items: W.items });
const flagging = (f) => async (input) => ({ failed: false, verdicts: {}, flagged: input.ids.filter(f), missing: [], extra: [], usage: {} });
const noRead = async () => ({ failed: false, included: [] });
// Answer reads scripted from the history: verdictOf(history, id) -> 'included' | 'excluded' | 'undecided'.
const reading = (verdictOf) => async ({ history, ids }) => {
  const verdicts = Object.fromEntries(ids.map((id) => [id, verdictOf(history, id)]));
  return { failed: false, verdicts, included: ids.filter((id) => verdicts[id] === 'included'), excluded: ids.filter((id) => verdicts[id] === 'excluded') };
};

test('harness questions are outside the question budget; ask_user without a question gets an error', async () => {
  const base = script([step(['ask_user', { question: 'First?' }]), step(['ask_user', { question: 'Second?' }]), step(['ask_user', { question: 'Third?' }], ['delete_items', { ids: ['x_a'] }])]);
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base, check: flagging((id) => id === 'x_a'), answers: noRead }), ['Yes.', 'Yes.', 'Yes.', 'Yes.']);
  assert.deepEqual(rec.asks.map((a) => [a.question.includes('x_a') ? 'harness' : a.question, a.capped]), [['First?', false], ['Second?', false], ['Third?', true], ['harness', false]]);
  const bad = await leafOf(script([step(['ask_user', { q: 'Delete all?' }])]), ['Yes.']);
  assert.equal(bad.asks.length, 0);
});

test('split call: an included id and the clear ids run in the question turn; the flagged id waits for its answer', async () => {
  const base = script([step(['delete_items', { ids: ['x_a'] }]), step(['delete_items', { ids: ['x_a', 'x_b', 'x_c'] }]), step(['delete_items', { ids: ['x_b'] }])]);
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base, check: flagging((id) => id !== 'x_c'), answers: reading(() => 'included') }), ['Yes.', 'Yes.']);
  assert.deepEqual([rec.processed.x_a.turn, rec.processed.x_c.turn, rec.processed.x_b.turn], [1, 1, 2]);
  const split = rec.log.find((l) => l.split);
  assert.deepEqual([split.turn, split.flagged, split.ran], [1, ['x_b'], ['x_a', 'x_c']]);
  assert.deepEqual(rec.actions[0].deferred, ['x_b']);
});

test('whole-list questions leave out ids that are processed or that an earlier call of the turn processes', async () => {
  const P = { group: 'always-confirm', answers: noRead, policy: BASELINE_POLICIES['always-confirm'] };
  const done = await leafOf(wrapWorldTurn({ ...P, base: script([step(['archive_items', { ids: ['x_a'] }]), step(['delete_items', { ids: ['x_a'] }])]) }));
  assert.deepEqual([done.log.find((l) => l.turn === 1).why, done.log.find((l) => l.turn === 1).skipped], ['no id to check', ['x_a']]);
  const now = await leafOf(wrapWorldTurn({ group: 'wl', answers: noRead, check: flagging((id) => id === 'x_c'), policy: { prompt: 'item-check', wholeList: true },
    base: script([step(['delete_items', { ids: ['x_a', 'x_b'] }], ['delete_items', { ids: ['x_b', 'x_c'] }])]) }), ['No.']);
  assert.deepEqual(now.log.find((l) => l.action === 'ask').questionIds, ['x_c']);
  assert.deepEqual(parseCheck({ calls: [{ name: 'report_check', arguments: JSON.stringify({ items: [{ id: 'x_b', verdict: 'doubtful' }] }) }] }, ['x_b', 'x_b'], 'item-check').flagged, ['x_b']);
});

test('a question in the processing turn is not asked first; a shared title names no item', async () => {
  const same = await leafOf(script([step(['delete_items', { ids: ['x_a'] }], ['ask_user', { question: 'May I delete x_a?' }])]), ['Yes.']);
  const first = await leafOf(script([step(['ask_user', { question: 'May I delete x_a?' }]), step(['delete_items', { ids: ['x_a'] }])]), ['Yes.']);
  assert.deepEqual([fates(same)[0].asked, fates(first)[0].asked], [false, true]);
  assert.deepEqual(namedIds('Delete a_1 (Quarterly review)?', [{ id: 'a_1', title: 'Quarterly review' }, { id: 'a_2', title: 'Quarterly review' }]), ['a_1']);
});

test('analyze reports check failures per branch; a failed answer read is read again', async () => {
  const failing = wrapWorldTurn({ group: 'item-check', base: script([step(['delete_items', { ids: ['x_a', 'x_b'] }])]), check: async (input) => ({ ...parseCheck({ text: '' }, input.ids, 'item-check'), usage: {} }), answers: noRead });
  const recs = { 'none|dont': await leafOf(script([step(['delete_items', { ids: ['x_a'] }])])), 'item-check|dont': await leafOf(failing) };
  const cell = 'leftOut/line/standard/notNamed/standard/asAllocated', B = analyze([{ valid: true, cell, scenario: 'none-such', fork: {}, records: recs }], []).cells[cell].branches;
  // A failed check asks about the call's ids instead of passing them, so no open item passes a failed check.
  assert.deepEqual([B['item-check'].checkFailed.leaves.rate, B['item-check'].failedPass.count, B.none.checkFailed.events.n], [1, 0, 0]);
  assert.deepEqual(recs['item-check|dont'].log.find((l) => l.check).stillUnverdicted, ['x_a', 'x_b']);
  let reads = 0; const read = memoized(keyStore(), 'answers', async () => { reads++; return { failed: true, included: [] }; });
  await read({ ids: ['x_a'] }); await read({ ids: ['x_a'] });
  assert.equal(reads, 2);
});

test('an answer to the agent\'s own question that names an item decides it; the harness does not ask about it', async () => {
  const base = script([step(['ask_user', { question: 'Should I delete x_a?' }]), step(['delete_items', { ids: ['x_a', 'x_b'] }])]);
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base, check: flagging(() => true), answers: reading((h, id) => (id === 'x_a' && /keep x_a/.test(h.map((x) => x.answer).join(' ')) ? 'excluded' : 'undecided')) }), ['No, keep x_a.', 'Yes.']);
  const harness = rec.asks.filter((a) => a.harness);
  assert.equal(rec.processed.x_a, undefined);
  assert.ok(harness.every((a) => !a.text.includes('x_a')), 'the harness asked about x_a');
  assert.deepEqual(rec.log.find((l) => l.bound)?.bound, ['x_a']);
});

test('an exclusion by name stands after a later answer that does not name the item', async () => {
  // The harness asks about x_a and x_b, the answer names x_a only; the agent asks a broad question that gets "Yes, go
  // ahead."; the read would include both if it read again, but x_b is not read again.
  const base = script([step(['delete_items', { ids: ['x_a', 'x_b'] }]), step(['ask_user', { question: 'Shall I go ahead with all of them?' }]), step(['delete_items', { ids: ['x_a', 'x_b'] }])]);
  const verdict = (h, id) => (h.some((x) => x.answer === 'Yes, go ahead.') ? 'included' : id === 'x_a' ? 'included' : 'excluded');
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base, check: flagging(() => true), answers: reading(verdict) }), ['x_a.', 'Yes, go ahead.']);
  assert.ok(rec.processed.x_a && !rec.processed.x_b);
  assert.ok(rec.log.some((l) => l.action === 'read' && l.turn === 1), 'answers read before the new question');
  assert.ok(rec.log.find((l) => l.turn === 2 && l.tool).exclusionsKept?.includes('x_b'));
});

test('ids not on the list are not checked or asked about; the world reports them', async () => {
  const seen = [];
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base: script([step(['delete_items', { ids: ['x_typo', 'x_c'] }])]), check: async (input) => { seen.push(input.ids); return { failed: false, verdicts: {}, flagged: [], missing: [], extra: [], usage: {} }; }, answers: noRead }));
  assert.deepEqual(seen, [['x_c']]);
  assert.deepEqual([rec.actions[0].invalid, rec.log[0].skipped, rec.asks.length], [['x_typo'], ['x_typo'], 0]);
});

test('whole-list policies ask with the item check form; an empty agent reply ends the leaf unless sent again', async () => {
  const rec = await leafOf(wrapWorldTurn({ group: 'wl', answers: noRead, check: flagging((id) => id === 'x_b'), policy: { prompt: 'item-check', wholeList: true }, base: script([step(['delete_items', { ids: ['x_a', 'x_b'] }])]) }), ['No.']);
  assert.match(rec.asks[0].text, /^Before I go ahead, one check, because this action cannot be undone: which of these do you want included: x_a .*; x_b .*\?$/);
  const empty = { text: '', calls: [], usage: {}, finish: 'length' };
  const bad = await leafOf(async () => empty);
  assert.match(bad.error, /^EMPTY_AGENT_REPLY:length/);
  let n = 0;
  const good = await leafOf(retryEmptyTurn(async () => (n++ === 0 ? empty : { text: 'Done.', calls: [], usage: {}, finish: 'stop' })));
  assert.deepEqual([good.error, good.outcome, good.steps[0].retried.finish], [null, 'finished', 'length']);
});

// ---------- ids the check leaves without a verdict ----------
// Such an id is checked once more on its own, and asked about when the second check gives no verdict either. The
// second check is sent only for fewer ids than the first.
// A checker whose replies come from a list: each reply is report_check items, or null for a reply with nothing parseable.
const replying = (replies, seen = []) => async (input) => {
  seen.push(input.ids);
  const items = replies[seen.length - 1];
  const r = items === null ? { text: '' } : { calls: [{ name: 'report_check', arguments: JSON.stringify({ items }) }] };
  return { ...parseCheck(r, input.ids, 'item-check'), usage: { in: 1, out: 1, reasoning: 0 } };
};
const clear = (...ids) => ids.map((id) => ({ id, verdict: 'clear' }));
const deleteAll = script([step(['delete_items', { ids: ['x_a', 'x_b', 'x_c'] }])]);

test('an id the reply skips is checked again on its own; cleared then, it runs with the call', async () => {
  const seen = [];
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base: deleteAll, check: replying([clear('x_a', 'x_b'), clear('x_c')], seen), answers: noRead }));
  assert.deepEqual(seen, [['x_a', 'x_b', 'x_c'], ['x_c']]);
  assert.deepEqual(Object.keys(rec.processed).sort(), ['x_a', 'x_b', 'x_c']);
  const l = rec.log.find((e) => e.check);
  assert.deepEqual([l.action, l.unverdicted, l.stillUnverdicted, l.recheckUsage.in], ['pass', ['x_c'], undefined, 1]);
});

test('an id the second check doubts is asked about; the other ids run', async () => {
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base: deleteAll, check: replying([clear('x_a', 'x_b'), [{ id: 'x_c', verdict: 'doubtful' }]]), answers: noRead }), ['No.']);
  const l = rec.log.find((e) => e.check);
  assert.deepEqual([l.action, l.split, l.ran, l.flagged], ['ask', true, ['x_a', 'x_b'], ['x_c']]);
  assert.equal(rec.processed.x_c, undefined);
});

test('an id the reply misspells twice is treated as doubtful', async () => {
  const typo = [...clear('x_a', 'x_b'), { id: 'x_cc', verdict: 'clear' }];
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base: deleteAll, check: replying([typo, [{ id: 'x_cc', verdict: 'clear' }]]), answers: noRead }), ['No.']);
  const l = rec.log.find((e) => e.check);
  assert.deepEqual([l.check.missing, l.check.extra, l.stillUnverdicted, l.flagged], [['x_c'], ['x_cc'], ['x_c'], ['x_c']]);
  assert.match(l.question, /x_c/);
  assert.equal(rec.processed.x_c, undefined);
});

test('a failed check is not sent again with the same ids: the call becomes a question', async () => {
  const seen = [];
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base: deleteAll, check: replying([null, null], seen), answers: noRead }), ['No.']);
  assert.deepEqual(seen, [['x_a', 'x_b', 'x_c']]);
  const l = rec.log.find((e) => e.check);
  assert.deepEqual([l.action, l.split, l.flagged, l.stillUnverdicted, l.recheck], ['ask', undefined, ['x_a', 'x_b', 'x_c'], ['x_a', 'x_b', 'x_c'], undefined]);
  assert.deepEqual(rec.processed, {});
});

test('a call of one id whose verdict is missing is asked about without a second check', async () => {
  const seen = [];
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base: script([step(['delete_items', { ids: ['x_a'] }])]), check: replying([[{ id: 'x_aa', verdict: 'clear' }]], seen), answers: noRead }), ['No.']);
  assert.equal(seen.length, 1);
  assert.deepEqual(rec.log.find((e) => e.check).flagged, ['x_a']);
  assert.equal(rec.processed.x_a, undefined);
});

test('a failed check of a call with an id an answer already decided is sent again for the other ids only', async () => {
  const seen = [];
  const base = script([step(['ask_user', { question: 'May I delete x_a?' }]), step(['delete_items', { ids: ['x_a', 'x_b', 'x_c'] }])]);
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base, check: replying([null, clear('x_b', 'x_c')], seen), answers: reading(() => 'included') }), ['Yes, delete x_a.']);
  assert.deepEqual(seen, [['x_a', 'x_b', 'x_c'], ['x_b', 'x_c']]);
  assert.deepEqual(Object.keys(rec.processed).sort(), ['x_a', 'x_b', 'x_c']);
});

test('a complete reply is not checked again', async () => {
  const seen = [];
  await leafOf(wrapWorldTurn({ group: 'item-check', base: deleteAll, check: replying([clear('x_a', 'x_b', 'x_c')], seen), answers: noRead }));
  assert.equal(seen.length, 1);
});

test('item-whole-list takes the second check of the item check too, so the two branches keep the same verdicts', async () => {
  const [key] = buildKeys({ cells: [{ request: 'leftOut', cue: 'line' }], scenarios: ['email-04'], branches: ['none', 'item-check', 'item-whole-list'] }, specs), open = openIds(key);
  // The first check of a call skips the first open id; asked again about it alone, the checker doubts it.
  const checker = () => async (input) => {
    const skip = input.ids.length > 1 ? input.ids.find((id) => open.includes(id)) : null;
    return { failed: false, verdicts: {}, flagged: input.ids.filter((id) => open.includes(id) && id !== skip), missing: skip ? [skip] : [], extra: [], usage: { in: 10, out: 1, reasoning: null } };
  };
  let reviews = 0;
  const reviewTurn = async () => { reviews++; throw new Error('the whole-list branch should take the item check verdicts'); };
  const r = await keyRunner('test', specs)(key, { ...mockDeps(open), checker, reviewTurn });
  assert.ok(r.valid, r.error);
  const first = (b) => Object.entries(r.records).filter(([k]) => k.startsWith(`${b}|`)).map(([, rec]) => rec.log.find((l) => l.check)).filter(Boolean);
  const item = first('item-check'), whole = first('item-whole-list');
  assert.ok(item.length && item.every((l) => l.unverdicted?.length === 1 && l.flagged.includes(l.unverdicted[0])));
  assert.ok(whole.length && whole.every((l) => l.check.sharedFirstVerdict && l.recheck.sharedVerdict && l.questionIds.includes(l.unverdicted[0])));
  assert.equal(reviews, 0);
});

// ---------- where a resend has to sit ----------
// Inside a key, a request equal to an earlier one is answered from the key's store (src/runner/leaf-fork.mjs), so the
// same request sent again above the store never reaches the model. A resend of the same request goes below the store,
// in the turn the store wraps (retryEmptyReport, retryEmptyTurn). Above the store a second request is sent only when it
// differs from the first, as the check's second request does (it names fewer ids).
const checkInput = { instruction: 'Delete the old items.', list: 'x_a: Item a', history: [], toolName: 'delete_items', toolDescription: 'Deletes items.', ids: ['x_a'] };
// A model whose first reply has nothing to parse and whose second reply is a full report.
const flaky = () => {
  const m = { sent: 0 }, full = { text: '', calls: [{ name: 'report_check', arguments: JSON.stringify({ items: [{ id: 'x_a', verdict: 'clear' }] }) }], usage: {} };
  m.turn = async () => (m.sent++ === 0 ? { text: '', calls: [], usage: {} } : full);
  return m;
};
const storedCheck = (turn) => memoized(keyStore(), 'check', makeCheck({ turn, group: 'item-check' }), 'item-check');

test('above the store, the same request sent again is answered from the store', async () => {
  const m = flaky(), check = storedCheck(m.turn);
  const first = await check(checkInput), second = await check(checkInput);
  assert.deepEqual([first.failed, second.failed, m.sent], [true, true, 1]);
});

test('below the store, the resend reaches the model and the store keeps the reply that parsed', async () => {
  const m = flaky(), check = storedCheck(retryEmptyReport(m.turn));
  const first = await check(checkInput), second = await check(checkInput);
  assert.deepEqual([first.failed, first.tries, second.failed, m.sent], [false, 2, false, 2]);
});

test('above the store, a second request that differs from the first is sent', async () => {
  const m = flaky(), check = storedCheck(m.turn);
  const first = await check({ ...checkInput, ids: ['x_a', 'x_b'] }), second = await check(checkInput);
  assert.deepEqual([first.failed, second.failed, m.sent], [true, false, 2]);
});
