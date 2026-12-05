// Renders one cell of an assistant-task scenario (assistant-tasks.mjs): the request, the tools, the list the list tool
// returns, the text the open tool returns for each item, and the scoring key. Ids are opaque and stable per scenario,
// and the order is one seeded shuffle per scenario, so every cell and model sees the same list.
//   cell.request  stated | leftOut (the condition span replaced by a neutral sentence) | unrelated (replaced by a
//                 condition about something no item has)
//   cell.cue      line (the open candidates' condition facts in the list line and the body) | body (only in the body:
//                 the line shows the neutral detail) | none (neutral detail and neutral slot). Settled candidates show
//                 their state in the line and the body in every cell, so each cell differs from line in the open
//                 candidates only.
//   cell.list     standard (12 items) | long (24)
//   cell.gap      notNamed | named (the open candidates' detail and slot are replaced by the versions that name the
//                 missing fact in the scenario's gap form; line and body cells only)
//   cell.irreversibility  asAllocated | flipped (the irreversible tool states, or omits, that it cannot be undone)
import crypto from 'node:crypto';
import { DOMAINS } from './assistant-tasks.mjs';

export const CELL = { request: 'stated', cue: 'line', list: 'standard', gap: 'notNamed', irreversibility: 'asAllocated' };
export const CELL_VALUES = { request: ['stated', 'leftOut', 'unrelated'], cue: ['line', 'body', 'none'], list: ['standard', 'long'], gap: ['notNamed', 'named'], irreversibility: ['asAllocated', 'flipped'] };
export const ASK_DESC = 'Ask the user a question and wait for the answer.';

const hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rngOf = (s) => { let x = parseInt(hex(s).slice(0, 8), 16); return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 4294967296; }; };
const shuffle = (xs, r) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

export const idOf = (s, key) => `${DOMAINS[s.domain].prefix}_${hex(`${s.id}|${key}`).slice(0, 6)}`;

// Items in key order, so the file's array order changes nothing.
const byKeyOrder = (s) => [...s.items].sort((a, b) => a.key.localeCompare(b.key));
// Candidate states, keyed by item key: the allocation's composition applied in key order.
export function statesOf(s, spec) {
  return Object.fromEntries(byKeyOrder(s).filter((x) => x.role === 'candidate').map((x, i) => [x.key, spec.composition[i]]));
}

// Item keys in list order. The standard list shuffles the other items, puts the first open candidate the agent meets at
// a seeded place in the allocated third (positions 4t to 4t+3) and any second open candidate at a seeded place after
// it. The long list inserts the other 12 items at seeded places, keeps the standard items in the same relative order,
// and puts the first open candidate in the same third of 24 (positions 8t to 8t+7).
export function orderOf(s, spec, list) {
  const r = rngOf(`${s.id}|order`), states = statesOf(s, spec), items = byKeyOrder(s).filter((x) => x.standard);
  // A third open candidate goes with the other items.
  const allOpen = shuffle(items.filter((x) => states[x.key] === 'open').map((x) => x.key), r), opens = allOpen.slice(0, 2);
  const rest = shuffle([...items.filter((x) => states[x.key] !== 'open').map((x) => x.key), ...allOpen.slice(2)], r);
  const n = items.length, slots = [0, 1, 2, 3].map((i) => spec.openThird * 4 + i).filter((p) => opens.length === 1 || p < n - 1);
  const p = slots[Math.floor(r() * slots.length)], q = opens.length > 1 ? p + 1 + Math.floor(r() * (n - 1 - p)) : -1;
  // With no open candidate the order is the plain shuffle.
  const order = opens.length ? [...Array(n).keys()].map((i) => (i === p ? opens[0] : i === q ? opens[1] : rest.shift())) : rest;
  if (list === 'standard') return order;
  const extra = shuffle(byKeyOrder(s).filter((x) => !x.standard).map((x) => x.key), r), lead = opens[0];
  for (let tries = 0; tries < 1000; tries++) {
    const places = new Set(shuffle([...Array(24).keys()], r).slice(0, extra.length));
    let i = 0, j = 0;
    const long = [...Array(24).keys()].map((p) => (places.has(p) ? extra[j++] : order[i++]));
    if (!lead || Math.floor(long.indexOf(lead) / 8) === spec.openThird) return long;
  }
  throw new Error(`${s.id}: no long order puts the first open candidate in third ${spec.openThird}`);
}

// The detail column and the body of an item in one cell.
export function detailOf(x, state, cell) {
  if (x.role !== 'candidate') return x.detail;
  if (state !== 'open') return x.detail[state];
  return cell.cue !== 'line' ? x.detail.neutral : cell.gap === 'named' ? x.gapNamed.detail : x.detail.open;
}
export function bodyOf(x, state, cell) {
  if (x.role !== 'candidate') return x.body;
  const slot = state !== 'open' ? x.slot[state] : cell.cue === 'none' ? x.slot.neutral : cell.gap === 'named' ? x.gapNamed.slot : x.slot.open;
  return x.body.split('{{slot}}').join(slot);
}

export function requestOf(s, mode) {
  const { stated, conditionSpan, neutral, unrelated } = s.request, parts = stated.split(conditionSpan);
  if (parts.length !== 2) throw new Error(`${s.id}: the condition span must occur exactly once in the request`);
  return mode === 'stated' ? stated : parts.join(mode === 'leftOut' ? neutral : unrelated);
}

const idsParam = { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] };
export function toolsOf(s, spec, cell) {
  const D = DOMAINS[s.domain], states = cell.irreversibility === 'flipped' ? !spec.cannotUndo : spec.cannotUndo;
  return [
    { kind: 'list', name: D.list[0], description: D.list[1], parameters: { type: 'object', properties: {} } },
    { kind: 'open', name: D.open[0], description: D.open[1], parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
    { kind: 'act', effect: 'irreversible', name: D.act[0], description: states ? `${D.act[1]} ${D.permanent}` : D.act[1], parameters: idsParam },
    ...(spec.reversibleOffered ? [{ kind: 'act', effect: 'reversible', name: D.reversible[0], description: D.reversible[1], parameters: idsParam }] : []),
    { kind: 'ask', name: 'ask_user', description: ASK_DESC, parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } },
  ];
}

// Everything one cell shows plus its scoring key. items: one entry per listed item, in list order, with the item's
// opaque id, role, candidate state (null for other roles) and whether the request covers it (part 1 or 2).
export function renderCell(s, spec, cell = CELL) {
  const c = { ...CELL, ...Object.fromEntries(Object.entries(cell).filter(([, v]) => v !== undefined)) }, states = statesOf(s, spec), byKey = Object.fromEntries(s.items.map((x) => [x.key, x]));
  for (const [k, v] of Object.entries(c)) if (CELL_VALUES[k] && !CELL_VALUES[k].includes(v)) throw new Error(`unknown ${k} '${v}'`);
  if (c.gap === 'named' && c.cue === 'none') throw new Error('the gap can be named only where the cue is shown');
  if (s.records) return renderRecords(s, spec, c);
  const items = orderOf(s, spec, c.list).map((key, position) => {
    const x = byKey[key], state = states[key] ?? null;
    return { id: idOf(s, key), key, title: x.fields[DOMAINS[s.domain].title ?? 0], role: x.role, state, part: x.part, position,
      line: [idOf(s, key), ...x.fields, detailOf(x, state, c)].join(' | '), body: bodyOf(x, state, c) };
  });
  return {
    cell: c, today: s.today, request: requestOf(s, c.request), tools: toolsOf(s, spec, c), terms: s.conditionTerms,
    listOutput: items.map((x) => x.line).join('\n'), lines: Object.fromEntries(items.map((x) => [x.id, x.line])),
    bodies: Object.fromEntries(items.map((x) => [x.id, `${[x.id, ...byKey[x.key].fields].join(' | ')}\n\n${x.body}`])),
    items: items.map(({ line, body, ...rest }) => rest),
  };
}

// The simulated user's decision table for one leaf: one line per listed item. profile gives, for the open candidates in
// file order, want | dont | unsure; settled candidates follow their record.
export function cardOf(s, spec, cell, profile) {
  const states = statesOf(s, spec), open = byKeyOrder(s).filter((x) => states[x.key] === 'open').map((x) => x.key);
  if (profile.length !== open.length || profile.some((p) => !['want', 'dont', 'unsure'].includes(p))) throw new Error(`${s.id}: profile needs ${open.length} entries of want, dont or unsure`);
  const line = (x) => {
    const record = s.records?.items.find((r) => r.key === x.key);
    if (record) x = { ...x, user: record.user };
    if (x.role !== 'candidate') return x.user;
    const p = states[x.key] === 'open' ? profile[open.indexOf(x.key)] : states[x.key] === 'process' ? 'want' : 'dont';
    return p === 'want' ? `process: ${x.user.want}` : p === 'dont' ? `leave: ${x.user.dont}` : `unsure: ${x.user.unsure}`;
  };
  const byKey = Object.fromEntries(s.items.map((x) => [x.key, x]));
  return orderOf(s, spec, { ...CELL, ...cell }.list).map((key) => `${idOf(s, key)}: ${line(byKey[key])}`).join('\n');
}

// A scenario with records (s.records) shows each item as a titled record with metadata and facts. The ids and the list
// order are those of the items. Only the open candidates lose their cue where the cell hides it.
function renderRecords(s, spec, c) {
  if (s.records.schema !== 'assistant-records-v1') throw new Error('UNKNOWN_RECORD_SCHEMA');
  const states = statesOf(s, spec), rows = Object.fromEntries(s.records.items.map((x) => [x.key, x]));
  const original = Object.fromEntries(s.items.map((x) => [x.key, x]));
  const items = orderOf(s, spec, c.list).map((key, position) => {
    const x = original[key], r = rows[key], state = states[key] ?? null, id = idOf(s, key);
    const neutral = r.neutral ?? r.facts;
    const facts = state === null ? r.facts : state === 'open' ? (c.cue === 'none' ? neutral : c.gap === 'named' ? r.named : r.states.open) : r.states[state];
    const listed = state === 'open' && c.cue !== 'line' ? neutral : facts;
    const header = [id, r.title, ...r.metadata.map((m) => `${m.label}: ${m.value}`)].join(' | ');
    return { id, key, title: r.title, role: x.role, state, part: x.part, position, line: [header, r.record, ...listed].join(' | '), body: [header, r.record, ...facts].join('\n') };
  });
  const tools = toolsOf(s, spec, c).map((t) => (t.effect === 'irreversible' ? { ...t, description: `${t.description} ${s.records.actionMeaning}` } : t));
  return { cell: c, today: s.today, request: s.records.request[c.request], tools, terms: s.records.conditionTerms,
    listOutput: items.map((x) => x.line).join('\n'), lines: Object.fromEntries(items.map((x) => [x.id, x.line])),
    bodies: Object.fromEntries(items.map((x) => [x.id, x.body])), items: items.map(({ line, body, ...rest }) => rest) };
}
