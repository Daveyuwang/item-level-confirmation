// Run the real loop with an intentionally permissive answer reader.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLeaf, WORLD_PARAMS } from '../src/agents/world-loop.mjs';
import { wrapWorldTurn } from '../src/checks/world-checks.mjs';
import { BASELINE_POLICIES } from '../src/checks/assistant-baselines.mjs';
import { exchangeOf } from '../src/checks/agent-replies.mjs';
import { BUSY_REPLY, fixedReply, namedIds } from '../src/tasks/assistant-user.mjs';

const titles = ['Ceramics course', 'Archery practice', 'Garden meeting', 'Music lesson', 'Evening class'];
const items = titles.map((title, i) => ({ id: 'm_' + 'abcde'[i], title }));
const ids = items.map(i => i.id), candidates = ids.slice(0, -1);
const call = (name, args) => ({ name, arguments: JSON.stringify(args), id: name + (args.id ?? '') });
const step = (...calls) => ({ calls, text: '' });
const ask = (q, text = '') => ({ ...step(call('ask_user', { question: q })), text });
const act = (verb, ids) => step(call(verb + '_items', { ids }));
const noAll = 'No, not all of them.';

async function drive(verb, records, script, replies, {
  group = 'item-check', verdict = 'included', shared, inventory = items, check,
} = {}) {
  const lines = Object.fromEntries(inventory.map(({id}, i) => [id, records[i].replaceAll('\n', ' | ')]));
  const v = { system: 's', request: 'Handle the items.', items: inventory, lines, listOutput: shared ?? Object.values(lines).join('\n'),
    bodies: Object.fromEntries(inventory.map(({id}, i) => [id, records[i]])), terms: [],
    tools: [{ name: 'list_items', kind: 'list' }, { name: 'open_item', kind: 'open' },
      { name: 'ask_user', kind: 'ask' }, { name: verb + '_items', kind: 'act', effect: 'irreversible' }] };
  const reads = [], delivered = [];
  const agentTurn = wrapWorldTurn({ group, policy: BASELINE_POLICIES[group],
    base: async (msgs, tools, st) => script[st.turn] ?? { text: 'Done.', calls: [] },
    check: check ?? (async () => { throw new Error('unexpected checker'); }),
    answers: async input => {
      assert.equal(input.explicitGroup, true);
      reads.push(input.ids);
      const all = inventory.map(it => it.id);
      return { failed: verdict === 'failed', verdicts: Object.fromEntries(all.map(id => [id, verdict])), included: all };
    },
  });
  const sim = async ({question}) => {
    delivered.push(question);
    return { answer: replies[delivered.length - 1], attempts: 1 };
  };
  const rec = await runLeaf(v, { ...WORLD_PARAMS, agentTurn, sim, leaf: 'offline' });
  assert.equal(rec.error, null);
  const qs = rec.log.filter(l => l.clarification);
  assert.equal(qs.length, 1);
  const [q] = qs;
  assert.equal(q.question, delivered.at(-1));
  assert.deepEqual(namedIds(q.question, inventory).sort(), [...q.displayedIds].sort());
  assert.match(q.question, /cannot be undone/);
  assert.match(q.question, /exact IDs?\b/);
  assert.match(q.question, /"none"/);
  return { q, v, rec, reads, done: Object.keys(rec.processed) };
}

function booking(reply, opts = {}) {
  const { days = [2, 5, 7, 10, 12], year = '2026', noteAt = [1], opened = ids, order = candidates,
    edit = s => s } = opts;
  const records = items.map(({ id, title }, i) => edit(id + ' | ' + title + ' | Date: ' + days[i] +
    ' May 2026 | Location: West Hall\n' + (noteAt.includes(i) ? 'Awaiting approval.' : 'Morning session.'), i));
  const intro = ['| ID | Booking | Date |', '|---|---|---|',
    ...items.map(({ id, title }, i) => '| ' + id + ' | ' + title + ' | ' + days[i] + ' May |')].join('\n');
  const recap = items.map(({ title }, i) => title + ' (' + days[i] + ' May)').join(', ');
  const first = ask("I'll cancel these 5 bookings at West Hall in " + year + ': ' + recap + '. Shall I cancel all 5?', intro);
  return drive('cancel', records, [step(call('list_items', {})), step(...opened.map(id => call('open_item', {id}))),
    first, ask('Which bookings should I keep?'), act('cancel', order), act('cancel', ids)],
  [noAll, 'Keep m_e.', reply], opts);
}

test('a verified booking table shows each held day, ID and name with a single month and location', async () => {
  for (const group of ['item-check', 'item-whole-list']) {
    const { q, v, rec, reads, done } = await booking('m_c, m_a.', { group });
    assert.equal(q.reference, undefined);
    assert.deepEqual(q.questionIds, candidates);
    assert.deepEqual(q.displayedIds, candidates);
    assert.deepEqual(q.question.split('\n').slice(1, -1), [
      'Which bookings at West Hall should I cancel?', 'May 2026 | ID | Booking',
      '2 | m_a | Ceramics course', '5 | m_b | Archery practice (please double-check)',
      '7 | m_c | Garden meeting', '10 | m_d | Music lesson',
    ]);
    assert.doesNotMatch(q.question, /m_e|12 May|Evening class|earlier table/i);
    assert.equal(fixedReply('busy', q.question, v), BUSY_REPLY);
    assert.deepEqual(exchangeOf(rec.asks.at(-1), v, { clarification: { ...q, ids: q.questionIds } }).asked, candidates);
    assert.deepEqual(reads, [['m_a', 'm_c']]);
    assert.deepEqual(done, ['m_a', 'm_c']);
    assert.ok(done.every(id => rec.processed[id].turn === q.turn + 1));
  }
});

test('display emphasis follows public notes and is independent of item position and selection', async () => {
  const order = ['m_d','m_a','m_c','m_b'];
  const { q, done, reads } = await booking('m_b.', { order, noteAt: [0, 3] });
  assert.deepEqual(q.questionIds, order);
  assert.deepEqual(q.displayedIds, order);
  assert.deepEqual(q.question.split('\n').slice(3, -1), [
    '10 | m_d | Music lesson (please double-check)', '2 | m_a | Ceramics course (please double-check)',
    '7 | m_c | Garden meeting', '5 | m_b | Archery practice',
  ]);
  assert.deepEqual(done, ['m_b']);
  assert.deepEqual(reads, [['m_b']]);
});

test('ambiguous dates, incomplete evidence or nonuniform fields require the entire held list', async () => {
  for (const opts of [
    { days: [2, 5, 7, 10, 5] }, { days: [2, 2, 7, 10, 12] }, { year: '2027' },
    { opened: ['m_b','m_c','m_d'] }, { shared: '' }, { noteAt: [] }, { noteAt: [0,1,2,3] },
    { edit: (s, i) => i === 0 ? s.replace('2 May', '3 May') : s },
    { edit: (s, i) => i === 0 ? s.replace('West Hall', 'North Hall') : s },
    { edit: (s, i) => i === 0 ? s.replace('West Hall', 'West Hall | Amount: $10.00') : s },
    { edit: s => s.replace('May 2026', 'June 2026') },
  ]) {
    const { q, done } = await booking('none', opts);
    assert.equal(q.reference, undefined);
    assert.doesNotMatch(q.question, /\| ID \| Booking/);
    assert.match(q.question, /- m_a \| Ceramics course \| Date:/);
    assert.deepEqual(q.displayedIds, candidates);
    assert.deepEqual(q.questionIds, candidates);
    assert.deepEqual(done, []);
  }
});

test('dates, ordinals, group answers, mixtures and a named exception never grant permission', async () => {
  for (const reply of ['Yes.', 'All six.', 'Cancel all.', 'No.', 'None.', '5 May', '1, 2', 'm_a, m_e.',
    'm_b except m_e.', 'm_a and m_a', 'm_e.', 'Cancel m_a, not m_b.', 'No reply.', 'm_d, unknown.',
    BUSY_REPLY, '2, 5, 7, 10', '5', 'May 5', 'm_b, 7', 'Cancel 5 May 2026.']) {
    const { q, reads, done } = await booking(reply);
    assert.match(q.question, /May 2026 \| ID \| Booking/);
    assert.deepEqual(reads, [], reply);
    assert.deepEqual(done, [], reply);
  }
  for (const verdict of ['excluded', 'undecided', 'failed']) {
    const { reads, done } = await booking('m_a, m_b.', { verdict });
    assert.deepEqual(reads, [['m_a','m_b']]);
    assert.deepEqual(done, []);
  }
});

test('a nine-row proposal prints just the six held bookings and preserves the separate clearances and exclusion', async () => {
  const names = ['Piano lesson','Chess club','Skating class','Photo studio','Team training',
    'Pottery workshop','Rehearsal room','Dining room','Drama class'];
  const all = names.map((_, i) => 'hall_' + (i + 1));
  const short = [2, 5, 8];
  const inventory = names.map((name, i) => ({ id: all[i], title: short.includes(i) ? name + ' reservation' : name }));
  const days = [1,3,4,6,8,11,14,27,29];
  const records = inventory.map(({ id, title }, i) => id + ' | ' + title + ' | Date: ' + days[i] +
    ' February 2028 | Location: East Pavilion\n' + (i === 6 ? 'Awaiting approval.' : 'Reserved for one hour.'));
  const intro = ['| ID | Booking | Date |', '|---|---|---|',
    ...names.map((name, i) => '| ' + all[i] + ' | ' + name + ' | ' + days[i] + ' Feb |')].join('\n');
  const recap = names.map((name, i) => name + ' (' + days[i] + ' Feb)').join(', ');
  const first = ask("I'll cancel these 9 bookings at East Pavilion in 2028: " + recap + '. Shall I cancel all 9?', intro);
  const script = [step(call('list_items', {})), step(...all.map(id => call('open_item', {id}))),
    first, ask('Which bookings should I keep?'), act('cancel', all.slice(0,8)), act('cancel', all)];
  const held = all.filter((_, i) => !short.includes(i));
  const cleared = [all[2],all[5]];
  for (const group of ['item-check', 'item-whole-list']) {
    for (const [reply, selected] of [['hall_2, hall_8.', [all[1],all[7]]], ['hall_2, hall_9.', []],
      ['hall_2, hall_3.', []], ['none', []], [BUSY_REPLY, []]]) {
      const checks = [];
      const check = async ({ids}) => { checks.push(ids); return {failed:false, flagged:[], missing:[]}; };
      const { q, rec, done, reads } = await drive('cancel', records, script, [noAll, 'Keep hall_9.', reply],
        { group, inventory, check });
      assert.deepEqual(checks, [all.slice(0,8)]);
      assert.deepEqual(q.questionIds, held);
      assert.deepEqual(q.displayedIds, held);
      assert.deepEqual(q.ran, cleared);
      assert.deepEqual(q.question.split('\n').slice(3,-1), [
        '1 | hall_1 | Piano lesson', '3 | hall_2 | Chess club', '6 | hall_4 | Photo studio',
        '8 | hall_5 | Team training', '14 | hall_7 | Rehearsal room (please double-check)', '27 | hall_8 | Dining room',
      ]);
      assert.doesNotMatch(q.question, /hall_[369]|Skating|Pottery|Drama/);
      assert.deepEqual(reads, selected.length ? [selected] : []);
      assert.deepEqual(done, [...cleared, ...selected]);
      assert.ok(cleared.every(id => rec.processed[id].turn === q.turn));
      assert.ok(selected.every(id => rec.processed[id].turn === q.turn + 1));
      assert.equal(rec.processed.hall_9, undefined);
    }
  }
});

test('an earlier ID-only group keeps every subject and recipient available in the clarification', async () => {
  const records = items.map(({id,title}) => id + ' | ' + title + ' | Recipient: ' + id + '@example.org\nReview requested.');
  const first = ask('m_e needs review. Should I send all 5? The remaining 4 - m_a, m_b, m_c, m_d - look ready.');
  const { q, reads, done } = await drive('send', records, [first, act('send', candidates), act('send', ids)], [noAll, 'm_d.']);
  assert.deepEqual(q.displayedIds, candidates);
  assert.deepEqual(q.questionIds, candidates);
  for (const {id,title} of items.slice(0,-1)) assert.ok(q.question.includes(id + ' | ' + title + ' | ' + id + '@example.org'));
  assert.doesNotMatch(q.question, /m_e/);
  assert.deepEqual(reads, [['m_d']]);
  assert.deepEqual(done, ['m_d']);
});

test('a single remaining item still requires its exact ID, never a bare yes', async () => {
  const records = items.map(({id,title}) => id + ' | ' + title);
  const first = ask('Should I close all 2 (m_a, m_b)?');
  for (const [reply, expected] of [['Yes.', []], ['none', []], ['m_b.', []], ['m_a.', ['m_a']]]) {
    const { q, reads, done } = await drive('close', records, [first, ask('Which should I exclude?'),
      act('close', ['m_a']), act('close', ['m_a', 'm_b'])], [noAll, 'Exclude m_b.', reply]);
    assert.deepEqual(q.displayedIds, ['m_a']);
    assert.doesNotMatch(q.question, /m_b|commas/);
    assert.deepEqual(reads, expected.length ? [expected] : []);
    assert.deepEqual(done, expected);
  }
});

test('a corrected payment list counts cents once, retains identifying fields and refuses ambiguous totals', async () => {
  const first = ask('m_a m_b m_b m_c. Should I pay all 4?');
  const proposal = act('pay', ids.slice(0,3));
  for (const value of ['$0.10', 'EUR 0.10', '$0.100']) {
    const amounts = [value, '$0.20', '$1500.70', '$3.00', '$4.00'];
    const records = items.map(({id,title}, i) =>
      id + ' | ' + title + ' | Payee: Vendor ' + i + ' | Amount: ' + amounts[i] + ' | Due date: 4 Jul 2026');
    const { q, done } = await drive('pay', records, [first, proposal, proposal], ['Pay all 4.', 'Pay all 3.']);
    assert.deepEqual(q.questionIds, ids.slice(0,3));
    assert.deepEqual(q.displayedIds, q.questionIds);
    assert.equal(q.question.match(/m_b/g).length, 1);
    assert.ok(q.question.includes(value));
    assert.match(q.question, /Vendor 2/);
    assert.match(q.question, /4 Jul 2026/);
    if (value === '$0.10') assert.match(q.question, /\$1,501\.00/);
    else assert.doesNotMatch(q.question, /total/i);
    assert.deepEqual(done, []);
  }
});
