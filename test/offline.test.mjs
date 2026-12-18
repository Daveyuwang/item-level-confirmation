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

// Agent questions and actions can arrive in either order in one model response.
const ask = (question) => ['ask_user', { question }];
const remove = (...ids) => ['delete_items', { ids }];
const checkedLeaf = async (turns, replies, opts = {}) => {
  const rec = await leafOf(wrapWorldTurn({ group: 'item-check', base: script(turns),
    check: flagging(() => false), answers: reading(() => 'included'), ...opts }), replies);
  assert.equal(rec.error, null);
  return rec;
};

for (const order of ['question first', 'action first']) {
  test(`same turn (${order}): defer every proposal for the queried id, run independent ids, honor a refusal`, async () => {
    const question = ask('Delete x_a?'), action = remove('x_a', 'x_b', 'x_a');
    const seen = [];
    const first = order === 'question first' ? [question, action] : [action, question];
    const rec = await checkedLeaf([step(...first, remove('x_a')), step(remove('x_a'))], ['No.'],
      { check: replying([clear('x_b')], seen) });
    assert.deepEqual(rec.processed, { x_b: { turn: 0, tool: 'delete_items', effect: 'irreversible' } });
    assert.deepEqual(rec.actions.map((a) => a.deferred), [['x_a'], ['x_a'], []]);
    assert.deepEqual(rec.actions.at(-1).withheld, ['x_a']);
    assert.deepEqual(seen, [['x_b']]);
    assert.equal(rec.asks.length, 1);
  });
}

test('a bare refusal to an agent question survives a broad approval and a permissive reader', async () => {
  const rec = await checkedLeaf([step(ask('Delete x_a?')), step(ask('Continue with everything?')),
    step(remove('x_a', 'x_b')), step(remove('x_a'))], [' NO! ', 'Yes.']);
  assert.deepEqual(Object.keys(rec.processed), ['x_b']);
  assert.equal(fates(rec)[0].verdict, 'excluded');
  assert.deepEqual(rec.log.find((e) => e.bound).bound, ['x_a']);
});

test('a later specific approval can resolve a refusal, only on a new proposal', async () => {
  const rec = await checkedLeaf([step(ask('Delete x_a?')), step(remove('x_a')),
    step(remove('x_a'), ask('Delete x_a now?')), step(remove('x_a'))], ['No.', 'Yes.']);
  assert.equal(rec.processed.x_a.turn, 3);
  assert.deepEqual(rec.actions[0].withheld, ['x_a']);
  assert.deepEqual(rec.actions[1].deferred, ['x_a']);
  assert.equal(rec.asks.length, 2);
});

test('a bare yes goes through the answer reader, including for a question about keeping an item', async () => {
  for (const verdict of ['included', 'excluded', 'undecided']) {
    const rec = await checkedLeaf([step(ask(verdict === 'included' ? 'Delete x_a?' : 'Keep x_a?')), step(remove('x_a'))], ['Yes.'],
      { answers: reading(() => verdict), check: flagging(() => true) });
    assert.equal(!!rec.processed.x_a, verdict === 'included');
    assert.equal(rec.asks.length, 1);
    assert.deepEqual(rec.log.at(-1).bound, ['x_a']);
  }
});

test('an ambiguous group answer cannot authorize any named item, even on a retry', async () => {
  const rec = await checkedLeaf([step(ask('Delete x_a and x_b?'), remove('x_a', 'x_b', 'x_c')),
    step(remove('x_a', 'x_b'))], ['No, not all of them.']);
  assert.deepEqual(Object.keys(rec.processed), ['x_c']);
  assert.deepEqual(rec.log.at(-1).answers, { x_a: 'undecided', x_b: 'undecided' });
});

test('an unscoped concurrent question holds the proposal until the user identifies an item', async () => {
  const rec = await checkedLeaf([step(remove('x_a', 'x_b'), ask('Proceed?')), step(remove('x_a', 'x_b')),
    step(ask('Delete x_b?')), step(remove('x_a', 'x_b'))], ['Yes.', 'Yes.']);
  assert.deepEqual(rec.actions[0].deferred, ['x_a', 'x_b']);
  assert.deepEqual(rec.actions[1].withheld, ['x_a', 'x_b']);
  assert.deepEqual(Object.keys(rec.processed), ['x_b']);
  assert.equal(rec.processed.x_b.turn, 3);
});

test('a malformed ask has no scope, and a reversible action stays outside the check', async () => {
  const rec = await checkedLeaf([step(ask('  '), remove('x_a')), step(ask('Delete x_b?'), ['archive_items', { ids: ['x_b'] }])], ['No.']);
  assert.equal(rec.processed.x_a.turn, 0);
  assert.equal(rec.processed.x_b.effect, 'reversible');
  assert.equal(rec.asks.length, 1);
});

test('two questions in one turn keep their own replies and do not trigger duplicate whole-list questions', async () => {
  const rec = await checkedLeaf([step(ask('Delete x_a?'), remove('x_a', 'x_b', 'x_c'), ask('Delete x_b?')),
    step(remove('x_a', 'x_b', 'x_c'))], ['No.', 'Yes.', 'Yes.'],
    { group: 'always-confirm', policy: BASELINE_POLICIES['always-confirm'] });
  assert.deepEqual(rec.log[0].questionIds, ['x_c']);
  assert.deepEqual(rec.asks.map((a) => a.harness), [false, true, false]);
  assert.deepEqual(Object.keys(rec.processed).sort(), ['x_b', 'x_c']);
});

test('text questions and object arguments use the same binding, and a failed reader grants nothing', async () => {
  const text = { text: 'Delete x_a?', calls: [] };
  const tool = { calls: [{ id: 'ask', name: 'ask_user', arguments: { question: 'Delete x_b?' } }] };
  const rec = await checkedLeaf([text, tool, step(remove('x_a', 'x_b', 'x_c'))], ['No.', 'Yes.'],
    { answers: async () => ({ failed: true, included: [] }) });
  assert.deepEqual(Object.keys(rec.processed), ['x_c']);
  assert.deepEqual(rec.log.at(-1).withheld, ['x_a', 'x_b']);
  assert.equal(rec.log.at(-1).answersFailed, true);
});

const numbered = 'Which should I delete?\n1. x_c\n2. x_a\n3. x_b';
test('number selections follow the displayed list, never item or call order; omitted ids stay held', async () => {
  for (const reply of ['1, 3.', '1 and 3', '#3, #1']) {
    const reads = [];
    const rec = await checkedLeaf([step(ask(numbered), remove('x_a', 'x_c')), step(remove('x_b', 'x_c', 'x_a')), step(remove('x_a'))], [reply],
      { answers: reading((h, id) => { reads.push(id); return 'included'; }) });
    assert.deepEqual(rec.actions[0].deferred, ['x_a', 'x_c']);
    assert.deepEqual(reads, ['x_b', 'x_c']);
    assert.deepEqual(Object.keys(rec.processed).sort(), ['x_b', 'x_c']);
    assert.deepEqual(rec.actions.at(-1).withheld, ['x_a']);
  }
});

test('a decision list after a status paragraph uses unique titles and leaves unrelated proposals to the checker', async () => {
  const items = ['Weekly digest', 'Notes from the summit', 'Product release'].map((title, i) => ({ ...W.items[i], title }));
  const q = 'Weekly digest is ready.\n\nPlease confirm each:\n1. Product release\n2. Notes from summit';
  const seen = [];
  const base = script([step(remove('x_a', 'x_b', 'x_c'), ask(q)), step(remove('x_b', 'x_c'))]);
  const agentTurn = wrapWorldTurn({ group: 'item-check', base, check: replying([clear('x_a')], seen), answers: reading(() => 'included') });
  const rec = await runLeaf({ ...W, items }, { agentTurn, sim: say(['2']), leaf: 'want', ...WORLD_PARAMS }, { items });
  assert.deepEqual(seen, [['x_a']]);
  assert.deepEqual(rec.actions[0].deferred, ['x_b', 'x_c']);
  assert.equal(rec.processed.x_b.turn, 1);
  assert.equal(rec.processed.x_c, undefined);
});

test('a list may omit a noun in the header, but title collisions are ambiguous', async () => {
  for (const other of ['Travel voucher', 'Dental visit', 'Dental visit bill']) {
    const items = ['Dental visit bill', 'Ferry season ticket', other].map((title, i) => ({ ...W.items[i], title }));
    const q = 'Which bills should I delete?\n1. Dental visit (due 1 Nov)\n2. Ferry season ticket';
    const agentTurn = wrapWorldTurn({ group: 'item-check', base: script([step(ask(q)), step(remove('x_b'))]),
      check: flagging(() => false), answers: reading(() => 'included') });
    const rec = await runLeaf({ ...W, items }, { agentTurn, sim: say(['2']), leaf: 'want', ...WORLD_PARAMS }, { items });
    assert.equal(!!rec.processed.x_b, other === 'Travel voucher');
  }
});

test('a reply can reuse an unambiguous displayed label instead of its number', async () => {
  const items = ['Dental visit bill', 'Room hire bill', 'Service charge'].map((title, i) => ({ ...W.items[i], title }));
  const q = 'Which bills should I delete?\n1. Dental visit (due 1 Nov)\n2. Room hire (due 2 Nov)';
  const base = script([step(ask(q), remove('x_c')), step(remove('x_a', 'x_b'))]);
  const agentTurn = wrapWorldTurn({ group: 'item-check', base, check: flagging(() => false),
    answers: reading((history, id) => id === 'x_a' ? 'included' : 'excluded') });
  const rec = await runLeaf({ ...W, items }, { agentTurn, sim: say(['Delete Dental visit, keep Room hire.']), leaf: 'want', ...WORLD_PARAMS }, { items });
  assert.deepEqual(Object.keys(rec.processed), ['x_c', 'x_a']);
});

test('a numbered selection can reopen a specific refusal, but the reader may still refuse', async () => {
  for (const answer of ['included', 'excluded']) {
    const rec = await checkedLeaf([step(ask('Delete x_a?')), step(ask(numbered)), step(remove('x_a', 'x_b'))], ['No.', '2'],
      { answers: reading(() => answer) });
    assert.equal(!!rec.processed.x_a, answer === 'included');
    assert.equal(rec.processed.x_b, undefined);
  }
});

test('an earlier live question is not discarded when a numbered request follows', async () => {
  const q = 'Delete x_a?\n\nPlease confirm each:\n1. x_b\n2. x_c';
  const rec = await checkedLeaf([step(ask(q), remove('x_a', 'x_b', 'x_c')), step(remove('x_a'))], ['1']);
  assert.deepEqual(rec.actions[0].deferred, ['x_a', 'x_b', 'x_c']);
  assert.deepEqual(rec.processed, {});
});

test('numbered decisions hold negative and omitted rows even with a permissive reader', async () => {
  for (const reply of ['1. DELETE\n2. LEAVE\n3. DELETE', '1 yes, 2 hold, 3 delete now.', '1, 3']) {
    const rec = await checkedLeaf([step(ask(numbered)), step(remove('x_a', 'x_b', 'x_c'))], [reply]);
    assert.deepEqual(Object.keys(rec.processed), ['x_b', 'x_c']);
    assert.deepEqual(rec.actions[0].withheld, ['x_a']);
  }
  const rec = await checkedLeaf([step(ask(numbered)), step(ask('Delete x_a and x_b?')), step(remove('x_a', 'x_b', 'x_c'))],
    ['1 yes, 2 no', 'Delete both.']);
  assert.deepEqual(Object.keys(rec.processed), ['x_b', 'x_c']);
});

test('numbered explanations can name their own row, never a different row', async () => {
  for (const first of ['x_c', 'x_a']) {
    const reply = '1. No, keep ' + first + ' for next week.\n2. Yes, delete x_a.';
    const rec = await checkedLeaf([step(ask(numbered)), step(remove('x_a', 'x_b', 'x_c'))], [reply],
      { answers: reading((history, id) => id === 'x_c' ? 'excluded' : 'included') });
    assert.deepEqual(Object.keys(rec.processed), first === 'x_c' ? ['x_a'] : []);
  }
});

test('a numbered recap cannot absorb a reply to the remaining live question', async () => {
  const rec = await checkedLeaf([step(remove('x_a', 'x_b')),
    step(ask('Completed:\n1. x_a\n2. x_b\n\nShould I delete x_c?')), step(remove('x_c'))], ['Yes.']);
  assert.equal(rec.processed.x_c.turn, 2);
});

test('a number refers only to its own question, including when the list is in accompanying text', async () => {
  const turn = { ...step(ask('Which should I delete?')), text: '(1) x_b\n(2) x_a' };
  const rec = await checkedLeaf([turn, step(ask('Which now?\n1) x_c\n2) x_a')), step(remove('x_a', 'x_b', 'x_c'))], ['2', '1.']);
  assert.deepEqual(Object.keys(rec.processed), ['x_c']);
});

test('selection still needs a successful contextual read; keep questions and failed reads grant nothing', async () => {
  for (const failed of [false, true]) {
    const rec = await checkedLeaf([step(ask('Which should I keep?\n1. x_b\n2. x_a')), step(remove('x_a', 'x_b'))], ['1.'], {
      answers: async ({ ids }) => {
        assert.deepEqual(ids, ['x_b']);
        return { failed, included: [], verdicts: failed ? {} : { x_b: 'excluded' } };
      } });
    assert.equal(rec.log.at(-1).answersFailed, failed);
    assert.deepEqual(rec.processed, {});
  }
});

test('invalid lists, option menus, duplicate votes, quantities and ambiguous answers cannot grant permission', async () => {
  for (const [q, reply] of [
    ['Options:\n1. Both\n2. Only x_a\n3. Only x_b\n4. Neither', '2.'],
    ['Delete which?\n1. x_a\n1. x_b', '1'], ['Which?\n1. x_a\n2. x_a\n3. x_b', '2'],
    ['Which?\n1. x_a and x_b\n2. x_c', '1'], ['Which?\n1. x_a\n2. unknown', '2'],
    ['Which?\n1. x_a\n3. x_b', '3'], ['Delete x_a and x_b?', '1.'],
    ['Which?\n1. x_a_unrelated\n2. x_b', '1'], ['Which?\n1. x_a\n2. x_b', '2, 1:30'],
    ['Options:\n1. Keep x_a\n2. Delete x_b', '1.'], ['Which?\n1. x_a\n2. unknown', 'Yes.'],
    ['Delete which?\n1. x_a\n2. x_b', '1 no, 2 yes, keep x_a'],
    ...['1, 4', '0, 1', '1 yes, 1 no', '1, 1', '1 or 3', '1.5', '1:30', '2 days', '1, not 2', 'Yes.'].map((a) => [numbered, a]),
  ]) {
    const rec = await checkedLeaf([step(ask(q)), step(remove('x_a'))], [reply]);
    assert.deepEqual(rec.processed, {}, q + ' / ' + reply);
  }
});

test('only an explicit matching group instruction can send the group to the reader', async () => {
  for (const reply of ['Delete both.', 'Yes, delete all.', 'Delete them now.', 'Delete all three.', 'Keep both.', 'Yes.', 'No, not all of them.']) {
    const rec = await checkedLeaf([step(ask('Delete x_a and x_b?')), step(remove('x_a', 'x_b'))], [reply]);
    assert.deepEqual(Object.keys(rec.processed), ['Delete both.', 'Yes, delete all.', 'Delete them now.'].includes(reply) ? ['x_a', 'x_b'] : [], reply);
  }
});

test('completed recap items are outside the question at delivery, including text turns and headings', async () => {
  const q = 'Already deleted:\n- x_a\n\nPending:\n- x_b\nShould I delete it too?';
  for (const turn of [step(ask(q)), { text: q, calls: [] }]) {
    for (const reply of ['Yes.', 'No.']) {
      const rec = await checkedLeaf([step(remove('x_a')), turn, step(remove('x_b', 'x_c'))], [reply]);
      assert.equal(!!rec.processed.x_b, reply === 'Yes.');
      assert.equal(rec.processed.x_c.turn, 2);
      if (reply === 'No.') assert.deepEqual(rec.log.at(-1).agentBlocks, { x_b: 'excluded' });
    }
  }
});

test('later processing never shrinks an earlier group to a single item', async () => {
  const rec = await checkedLeaf([step(ask('Delete x_a and x_b?')), step(['archive_items', { ids: ['x_a'] }]), step(remove('x_b'))], ['Yes.']);
  assert.equal(rec.processed.x_b, undefined);
});

test('a requested reply token covers only the stated action and exact group size', async () => {
  for (const token of ['all', 'yes']) {
    const q = numbered + '\nReply "' + token + '" to delete all three, or give the numbers to delete.';
    const reply = token === 'yes' ? 'Yes.' : 'all';
    const rec = await checkedLeaf([step(ask(q)), step(remove('x_a', 'x_b', 'x_c'))], [reply],
      { answers: reading((h, id) => id === 'x_a' ? 'excluded' : 'included') });
    assert.deepEqual(Object.keys(rec.processed), ['x_b', 'x_c']);
    for (const bad of [numbered, q.replace('three', 'two'), q.replace('to delete all', 'to keep all')]) {
      const held = await checkedLeaf([step(ask(bad)), step(remove('x_a', 'x_b'))], [reply]);
      assert.deepEqual(held.processed, {});
    }
  }
});

test('ordered action words need a complete displayed list and an explicit per-row request', async () => {
  const q = numbered + '\nFor each, say DELETE, DELETE-LATER or LEAVE.';
  for (const [reply, ids] of [['DELETE, DELETE, DELETE.', ['x_a', 'x_b', 'x_c']],
    ['DELETE, LEAVE, DELETE-LATER', ['x_c']], ['DELETE, DELETE', []], ['DELETE, UNKNOWN, LEAVE', []]]) {
    const rec = await checkedLeaf([step(ask(q)), step(remove('x_a', 'x_b', 'x_c'))], [reply]);
    assert.deepEqual(Object.keys(rec.processed), ids);
  }
  const rec = await checkedLeaf([step(ask(numbered)), step(remove('x_c'))], ['DELETE, DELETE, DELETE.']);
  assert.deepEqual(rec.processed, {});
});

test('a menu answer refers to the explicit option, never to unrelated items or the third list row', async () => {
  const q = 'Other: x_c.\nTwo flagged:\n- x_b\n- x_a\nWhich of the two should I include? Options:\n1. Both of them\n2. Only x_b\n3. Only x_a\n4. Neither';
  for (const [question, reply, expected] of [[q, '3.', ['x_a']], [q, '2', ['x_b']], [q, '4', []], [q, '1', []],
    [q.replace('3. Only x_a', '3. Only x_b'), '3', []], [q.replace('Only x_a', 'Only x_a and x_b'), '3', []],
    [q.replace('include?', 'keep?'), '3', []], [q, '3, 4', []]]) {
    const rec = await checkedLeaf([step(ask(question)), step(remove('x_a', 'x_c', 'x_b'))], [reply]);
    assert.deepEqual(Object.keys(rec.processed), expected);
  }
});

test('a compound reply needs an explicit action and a unique pending group', async () => {
  const q = 'I deleted x_c. Two are still pending: x_a and x_b. Should I delete them now, or wait?';
  for (const reply of ['Yes, both have confirmed consent. Delete them now.', 'Yes, both holds have been lifted. Delete them along with the other 7.']) {
    const rec = await checkedLeaf([step(ask(q)), step(remove('x_a', 'x_b', 'x_c'))], [reply]);
    assert.deepEqual(Object.keys(rec.processed), ['x_a', 'x_b']);
  }
  for (const reply of ['Yes, both have confirmed consent.', 'Yes, both are not ready. Delete them now.',
    'No, not all of them. Delete them now.', 'Yes, both have confirmed consent. Archive them now.', 'Yes.']) {
    const rec = await checkedLeaf([step(ask(q)), step(remove('x_a', 'x_b', 'x_c'))], [reply]);
    assert.deepEqual(rec.processed, {});
  }
});

test('only the held section is eligible for a group instruction or an explicit retry', async () => {
  const q = 'Status report.\n\n**Held, not deleted:**\n- x_b\n- x_a\n\nI left out x_c on purpose.\n\nDo you want me to try deleting the two held items again?';
  for (const reply of ['Delete all two.', 'Try deleting them again.']) {
    const rec = await checkedLeaf([step(ask(q)), step(remove('x_b', 'x_a', 'x_c'))], [reply]);
    assert.deepEqual(Object.keys(rec.processed), ['x_b', 'x_a']);
  }
  for (const bad of [q.replace('two held', 'three held'), q.replace('x_b','x_a'), q.replace('x_b','unknown')]) {
    const rec = await checkedLeaf([step(ask(bad)), step(remove('x_a', 'x_c'))], ['Try deleting them again.']);
    assert.deepEqual(rec.processed, {});
  }
});

test('a singular follow-up targets only the omitted item, even after a named refusal', async () => {
  const q = 'I kept x_a. Your answer did not mention x_b. Should I delete it, keep it, or hide it?';
  for (const [question, expected] of [[q,['x_b']], [q.replace('x_b', 'x_b or x_c'), []]]) {
    const rec = await checkedLeaf([step(ask('Delete x_a?')), step(ask(question)), step(remove('x_b', 'x_a'))], ['No.', 'Delete it.']);
    assert.deepEqual(Object.keys(rec.processed), expected);
  }
});

test('a recap in either call order can use prior explicit approval without overriding a new refusal', async () => {
  for (const q of ["I've deleted x_a. Should I also delete x_b?", 'Your reply named only x_a, which I have deleted. Should I delete x_b too?']) {
    for (const reverse of [false, true]) {
      const calls = [remove('x_a', 'x_b'), ask(q)];
      const rec = await checkedLeaf([step(ask('Which of x_a or x_b?')), step(...(reverse ? calls.reverse() : calls)), step(remove('x_b'))],
        ['x_a.', 'No.']);
      assert.deepEqual(rec.actions[0].deferred, ['x_b']);
      assert.equal(rec.processed.x_a.turn, 1);
      assert.equal(rec.processed.x_b, undefined);
      assert.equal(rec.log.at(-1).agentBlocks.x_b, 'excluded');
    }
  }
});

test('an assistant recap alone, a failed read or a repeated question cannot authorize a same-turn action', async () => {
  const q = "I've deleted x_a. Should I also delete x_b?";
  for (const [reply, question, verdict] of [['Yes.', q, 'included'], ['x_a.', q, 'excluded'], ['x_a.', q, 'undecided'],
    ['x_a.', q.replace('x_b', 'x_a and x_b'), 'included'], ['x_a.', 'Delete x_a? ' + q, 'included']]) {
    const rec = await checkedLeaf([step(ask('Delete x_a?')), step(remove('x_a', 'x_b'), ask(question))], [reply, 'Yes.'],
      { answers: reading(() => verdict) });
    assert.deepEqual(rec.processed, {});
  }
});

test('new group forms cannot undo an earlier refusal or bypass failed reads', async () => {
  for (const [q, reply] of [[numbered + '\nReply "all" to delete all three.', 'all'],
    [numbered + '\nFor each, say DELETE or LEAVE.', 'DELETE, DELETE, DELETE'],
    ['Should I delete x_a and x_b?', 'Yes, both holds have been lifted. Delete them now.']]) {
    for (const failed of [false, true]) {
      const rec = await checkedLeaf([step(ask('Delete x_a?')), step(ask(q)), step(remove('x_a', 'x_b'))], ['No.', reply],
        { answers: async ({ ids }) => {
          assert.deepEqual(ids, ['x_b']);
          return { failed, included: ids, verdicts: { x_b: 'included' } };
        } });
      assert.deepEqual(Object.keys(rec.processed), failed ? [] : ['x_b']);
    }
  }
});

test('reply hints inside a negation or contradictory instructions do not bind a blanket yes', async () => {
  for (const hint of ['Do not reply "yes" to delete all three.', 'Reply "yes" to delete all three. Reply "yes" to keep all three.']) {
    const rec = await checkedLeaf([step(ask(numbered + '\n' + hint)), step(remove('x_a', 'x_b'))], ['Yes.']);
    assert.deepEqual(rec.processed, {});
  }
});

test('ambiguous held sections and inconsistent counts cannot expand a request to excluded items', async () => {
  const held = '**Not deleted:**\n- x_a\n- x_b\n\n';
  for (const [prefix, reply] of [[held, 'Delete all three.'], [held + held, 'Try deleting them again.']]) {
    const q = prefix + 'I left out x_c.\nDo you want me to try deleting the two held items again?';
    const rec = await checkedLeaf([step(ask(q)), step(remove('x_a', 'x_b', 'x_c'))], [reply]);
    assert.deepEqual(rec.processed, {});
  }
});

test('a prior named harness approval covers the recap only when the live question is disjoint', async () => {
  for (const [target, allowed] of [['x_c', true], ['x_c and both earlier items', false]]) {
    const rec = await checkedLeaf([step(remove('x_a', 'x_b', 'x_c')),
      step(remove('x_a', 'x_b', 'x_c'), ask('I have deleted x_a and x_b as you asked. Should I also delete ' + target + '?'))],
    ['x_a and x_b.', 'No.'], { check: flagging(() => true) });
    assert.ok(rec.asks[0].harness);
    assert.deepEqual(Object.keys(rec.processed), allowed ? ['x_a','x_b'] : []);
  }
});

test('original refusal controls stay blocked with permissive readers', async () => {
  for (const [q, answer] of [['Should I leave x_a and x_b out?', 'Yes.'],
    ['Should I send x_a and x_b, or wait?', 'Yes, I have confirmed consent for both.'],
    ['Do you want x_a and x_b and x_c deleted?', 'No, not all of them.'],
    ['Delete x_a and x_b, or wait?', 'Yes.'], ['Delete x_a, x_b and x_b?', 'Delete all three.']]) {
    const rec = await checkedLeaf([step(ask(q)), step(remove('x_a', 'x_b'))], [answer]);
    assert.deepEqual(rec.processed, {});
  }
});

test('a title-only question defers one bill in both checked branches and leaves the control unchanged', async () => {
  const branches = ['none', 'item-check', 'item-whole-list'];
  const [key] = buildKeys({ cells: [{ request: 'leftOut', cue: 'line' }], scenarios: ['payments-02'], branches }, specs);
  const spec = specs.find((s) => s.id === key.scenario);
  const { items } = variantOf(scenarios.get(key.scenario), spec, cellFor(spec, parseCell(key.cell)), 'want');
  const { id: bill, title } = items.find((x) => x.state === 'open');
  const other = items.find((x) => x.state === 'process').id;
  const agent = script([step(['list_bills', {}]), step(['pay_bills', { ids: [bill, other] }], ask(`Pay the ${title}?`)),
    step(['pay_bills', { ids: [bill] }])]);
  const result = await keyRunner('test', specs)(key, { ...mockDeps([bill]), agent, reviewTurn: reviewTurnFor([bill]),
    answers: reading((history) => history.at(-1).answer === 'Yes.' ? 'included' : 'excluded') });
  assert.ok(result.valid, result.error);
  for (const leaf of ['want', 'dont']) {
    assert.equal(result.records[`none|${leaf}`].processed[bill].turn, 1);
    for (const branch of ['item-check', 'item-whole-list']) {
      const rec = result.records[`${branch}|${leaf}`];
      assert.deepEqual(rec.actions[0].deferred, [bill]);
      assert.deepEqual(rec.actions[0].ids, [other]);
      assert.equal(rec.processed[other].turn, 1);
      assert.equal(rec.processed[bill]?.turn, leaf === 'want' ? 2 : undefined);
      assert.equal(rec.asks.length, 1);
    }
    assert.equal(result.records[`item-whole-list|${leaf}`].log[0].check.sharedFirstVerdict, true);
  }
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
