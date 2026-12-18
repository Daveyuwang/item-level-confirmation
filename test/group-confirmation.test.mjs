// Offline, deliberately permissive reader. Invalid confirmations must fail before a read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLeaf, WORLD_PARAMS } from '../src/agents/world-loop.mjs';
import { makeAnswerRead, wrapWorldTurn } from '../src/checks/world-checks.mjs';
import { failuresOf } from '../src/closed-loop-analysis.mjs';

const titles = {
  x_a: 'Evening recital', x_b: 'Morning rehearsal', x_c: 'Other performance',
  x_d: 'Squash court for the club', x_e: 'Outside venue', x_f: 'Evening concert',
};
const items = Object.entries(titles).map(([id, title]) => ({ id, title, state: 'open', key: id }));
const lines = Object.fromEntries(items.map(({ id, title }) => [id, id + ' | ' + title]));
const world = { items, lines, bodies: lines, terms: [], system: 's', request: 'Cancel the listed bookings.',
  tools: [{ name: 'ask_user', kind: 'ask' }, { name: 'cancel_bookings', kind: 'act', effect: 'irreversible' }] };
const ask = (question) => ['ask_user', { question }];
const cancel = (...ids) => ['cancel_bookings', { ids }];
const step = (...calls) => ({ text: '', calls: calls.map(([name, args], i) => ({ id: 'c'+i, name, arguments: JSON.stringify(args) })) });
const both = 'To clarify, should I cancel both the evening recital and the morning rehearsal?';
const quoted = 'Two are left: "Morning rehearsal" (tomorrow) and "Evening recital" (Friday). Do you want me to cancel these two as well?';
const decide = (ids, verdict = 'included') => ({
  failed: false, verdicts: Object.fromEntries(ids.map(id => [id, verdict])),
  included: verdict === 'included' ? ids : [], usage: { in: ids.length, out: 1 },
});
async function run(turns, { replies = ['Yes.'], read = ids => decide(ids), flags = [], policy } = {}) {
  const reads = [], checks = [];
  const agentTurn = wrapWorldTurn({ group: 'item-check', policy,
    base: async (m, t, st) => turns[st.turn] ?? { text: 'Done.', calls: [] },
    check: async ({ ids }) => {
      checks.push(ids);
      return { failed: false, flagged: ids.filter(id => flags.includes(id)), missing: [], usage: {} };
    },
    answers: async input => { reads.push(input.ids); return read(input.ids, input); },
  });
  let n = 0;
  const sim = async () => ({ answer: replies[n++] ?? 'No.', attempts: 1, usage: {} });
  const rec = await runLeaf(world, { agentTurn, sim, leaf: 'want', ...WORLD_PARAMS }, { items });
  assert.equal(rec.error, null);
  return { ...rec, done: Object.keys(rec.processed), reads, checks };
}

test('an explicit pair is sent to the reader, which can still exclude either member', async () => {
  for (const question of [both, quoted]) {
    const rec = await run([step(ask(question)), step(cancel('x_b','x_a'))], { read: ids => ({
      ...decide(ids), verdicts: { x_a: 'excluded', x_b: 'included' }, included: ['x_b'],
    }) });
    assert.deepEqual(rec.reads, [['x_b','x_a']]);
    assert.deepEqual(rec.done, ['x_b']);
    assert.deepEqual(rec.actions.at(-1).withheld, ['x_a']);
  }
});

test('only a separate, exact re-proposal can resolve a pair', async () => {
  const rec = await run([step(cancel('x_a','x_b'), ask(both)), step(cancel('x_a','x_b'))]);
  assert.deepEqual(rec.actions[0].deferred, ['x_a','x_b']);
  assert.deepEqual(rec.done, ['x_a','x_b']);
  for (const next of [step(cancel('x_a')), step(cancel('x_a','x_b','x_a')), step(cancel('x_a','x_b'), cancel('x_b'))]) {
    const held = await run([step(ask(both)), next]);
    assert.deepEqual(held.done, []);
  }
});

test('a bare yes cannot override a refusal, a choice, an exclusion question or a different verb', async () => {
  for (const q of [both.replace('cancel', 'keep'), both.replace('cancel','not cancel'), both.replace('?', ' or wait?'),
    both.replace('cancel', 'delete'), quoted.replace('Evening recital', 'Morning rehearsal'),
    quoted.replace('Two are left', 'Two remain on hold'), quoted.replace('Two are left', 'Two are left only if approved'),
    'Should I exclude both held bookings and cancel the remaining Morning rehearsal?',
    'Should I cancel x_a and x_b?', 'Do you want me to leave both x_a and x_b booked and not cancel them?']) {
    const rec = await run([step(ask(q)), step(cancel('x_a','x_b'))]);
    assert.deepEqual(rec.reads, [], q);
  }
  for (const answer of ['No.', 'No, not all of them.', 'Yes, except the first one.', 'No reply.']) {
    const rec = await run([step(ask(both)), step(cancel('x_a','x_b'))], { replies: [answer] });
    assert.deepEqual(rec.done, []);
  }
  const denied = await run([step(ask('Cancel x_a?')), step(ask(both)), step(cancel('x_a','x_b'))], { replies: ['No.', 'Yes.'] });
  assert.deepEqual(denied.done, []);
});

const mixed = [step(cancel('x_c'), ask(quoted)), step(cancel('x_c','x_b','x_a'))];
test('old and new reads keep separate ID lists, results, usage and failures', async () => {
  for (const fail of ['old','new','neither']) {
    const rec = await run(mixed, { flags: ['x_c'], replies: ['Yes.','Yes.'], read: ids =>
      (ids.includes('x_c') ? 'old' : 'new') === fail ? { ...decide(ids), failed: true } : decide(ids) });
    assert.deepEqual(rec.reads, [['x_c'],['x_b','x_a']]);
    assert.deepEqual(rec.done, fail === 'new' ? ['x_c'] : fail === 'old' ? ['x_b','x_a'] : ['x_c','x_b','x_a']);
    assert.deepEqual(failuresOf(rec).reads.sort(), [0, Number(fail !== 'neither')]);
    assert.deepEqual(rec.log.flatMap(l => l.answersUsage ? [l.answersUsage.in] : []).sort(), [1,2]);
  }
});

test('failed extra reads can be retried, but missing or conflicting verdicts grant nothing', async () => {
  let n = 0;
  const rec = await run([...mixed,step(cancel('x_a','x_b'))], { flags: ['x_c'], replies: ['Yes.','Yes.'],
    read: ids => ids.includes('x_c') || n++ ? decide(ids) : { failed: true, included: [] } });
  assert.deepEqual(rec.reads, [['x_c'],['x_b','x_a'],['x_a','x_b']]);
  assert.equal(rec.processed.x_a.turn, 2);
  const partial = await run([step(ask(both)),step(cancel('x_a','x_b'))], {
    read: ids => ({ ...decide(ids), verdicts: { x_a: 'excluded' } }),
  });
  assert.deepEqual(partial.done, []);
  const missing = await run([step(ask(both)),step(cancel('x_a','x_b'))], {
    read: () => ({ failed: false, verdicts: { x_a: 'included' } }),
  });
  assert.deepEqual(missing.done, []);
});

test('conflicting reports for the same ID cannot overwrite an exclusion in a group read', async () => {
  const reader = makeAnswerRead({ turn: async () => ({ calls: [{ name: 'report_answers', arguments: { items: [
    { id: 'x_a', verdict: 'excluded' }, { id: 'x_a', verdict: 'included' }, { id: 'x_b', verdict: 'included' },
  ] } }] }) });
  const rec = await run([step(ask(both)),step(cancel('x_a','x_b'))], { read: (_, input) => reader(input) });
  assert.deepEqual(rec.done, ['x_b']);
  const action = rec.log.find(e => e.groupRead !== undefined);
  assert.equal(rec.log[action.groupRead].answers.x_a, 'excluded');
});

test('an earlier excluded read blocks a later group yes even if the reader would now approve', async () => {
  let n = 0;
  const rec = await run([step(cancel('x_a','x_b')),step(cancel('x_a','x_b')),step(ask(both)),step(cancel('x_a','x_b'))],
    { flags: ['x_a','x_b'], replies: ['Yes.','Yes.'], read: ids => n++ ? decide(ids) : decide(ids,'excluded') });
  assert.deepEqual(rec.reads, [['x_a','x_b']]);
  assert.deepEqual(rec.done, []);
});

const table = [
  '| ID | Booking | Date |', '|---|---|---|',
  '| x_a | Evening recital | 12 Feb |', '| x_b | Morning rehearsal | 13 Feb |',
  '| x_d | Squash court | 19 Feb |', '', 'Excluded from cancellation: x_e at another venue.',
].join('\n');
const question = "I'll cancel these 3 bookings at the centre: Evening recital (12 Feb), Morning rehearsal (13 Feb), and Squash court (19 Feb). Shall I go ahead and cancel all 3?";
const listed = (text=table, q=question) => ({ ...step(ask(q)), text });
const proposal = step(cancel('x_d','x_a','x_b'));
test('the table verifies the scope, without bypassing the ordinary check on the unmatched title', async () => {
  for (const wholeList of [true,false]) {
    const rec = await run([listed(),proposal], {flags:['x_d'],policy:{prompt:'item-check',wholeList}});
    assert.deepEqual(rec.reads, [['x_a','x_b']]);
    assert.deepEqual(rec.checks, [['x_d','x_a','x_b']]);
    assert.deepEqual(rec.log.find(l=>l.action==='ask').questionIds,['x_d']);
  }
  const failed = await run([listed(),proposal], {read: () => ({failed:true,included:[]})});
  assert.deepEqual(failed.done,['x_d']);
});

test('duplicate, mismatched, excluded, conflicting and incomplete table inputs stay out of the new read', async () => {
  for (const change of [table.replace('x_d','x_a'),table.replace('x_e','x_b'),table.replace('19 Feb','18 Feb'),
    table.replace('Squash court','Evening concert'),table.replace('x_a','x_e'),table.replace('x_d','unknown'),
    table + '\nDo not cancel Evening recital.',table + '\n| x_f | Evening concert | 15 Feb |',
    table.replace('19 Feb |','19 Feb | x_e'), table + '\nExcluded: Squash court.',
    table.replace('Booking','Excluded'), table + '\nDo not cancel:\n- Squash court.',
    table + '\nExcluded:\n- Squash court.',
    table + '\nLeave out the first one.', table + '\nDo not cancel Squash court.']) {
    const rec = await run([listed(change),proposal]);
    assert.deepEqual(rec.reads, [],change);
  }
  for (const q of [question.replace('all 3','all 4'),question.replace('all 3?', 'all 3 or leave them?'),
    question.replace('cancel all','keep all'),question.replace('13 Feb','14 Feb'),
    question.replace('at the centre','except Squash court'), question.replace('Shall', "I'm leaving out Squash court. Shall")]) {
    const rec = await run([listed(table,q),proposal]);
    assert.deepEqual(rec.reads, [], q);
  }
  for (const ids of [['x_a','x_b'], ['x_e','x_a','x_b'], ['x_a','x_b','x_d','x_d']]) {
    const rec = await run([listed(),step(cancel(...ids))]);
    assert.deepEqual(rec.reads, []);
  }
  const previous=await run([step(cancel('x_d')),listed(),proposal]);
  assert.deepEqual(previous.reads, []);
});
