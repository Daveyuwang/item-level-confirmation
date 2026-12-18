// Presentation only. The full set of withheld IDs is fixed before this step.
// Shared fields can move to a header. Every selectable ID stays visible.
import { namedIds } from '../tasks/assistant-user.mjs';

const instructions = 'This cannot be undone. List exact IDs with commas or reply "none". Unselected items stay on hold.';
const fields = /^(?:payee|amount|due date|recipient|to|date|location): /i;
const unique = ids => new Set(ids).size === ids.length;

function label(v, id) {
  const title = v.items.find(it => it.id === id).title;
  return [id, title, ...v.lines[id].split(' | ').filter(x => fields.test(x))]
    .map(x => x.replace(/[\r\n]+/g, ' '));
}

// Keep all identifying fields when correcting a duplicate payment. Sum only
// unambiguous dollar amounts, once per ID, using integer cents.
function payments(rows) {
  const parts = rows.map(row => {
    const [, , payee, amount, due] = row;
    if (row.length !== 5 || !/^Payee: .+/.test(payee) || !/^Amount: \$\d+\.\d\d$/.test(amount) ||
        !/^Due date: .+/.test(due)) return null;
    return [row[0], row[1], payee.slice(7), amount.slice(8), due.slice(10)];
  });
  if (parts.includes(null)) return null;
  const cents = parts.reduce((n, row) => n + BigInt(row[3].slice(1).replace('.', '')), 0n);
  const total = '$' + (cents / 100n).toLocaleString('en-US') + '.' + String(cents % 100n).padStart(2, '0');
  return ['Corrected total for all ' + parts.length + ' payments is ' + total + '.', 'ID | Payment | Payee | Amount | Due date',
    ...parts.map(r => r.join(' | '))];
}

// An earlier run of opaque IDs alone does not establish a usable lookup
// table. Keep the ID, subject and destination together for each message.
function recipients(rows) {
  if (!rows.every(r => r.length === 3 && /^Recipient: .+/.test(r[2]))) return null;
  return ['ID | Subject | Recipient', ...rows.map(([id, title, to]) => [id, title, to.slice(11)].join(' | '))];
}

// Verify the original table, including rows kept or passed separately.
// Only held bookings go in the new table, in proposal order.
const months = 'January February March April May June July August September October November December'.split(' ');
function bookingGroup(st, v, rows, ids) {
  if (!unique(rows.map(row => row[2].toLowerCase()))) return null;
  const first = st.asks[0], header = first.question?.split(':', 1)[0] ?? '';
  const place = header.match(/\bat (.+?)(?: \([^()]*\)| in \d{4})$/i)?.[1];
  const years = new Set(header.match(/\b[1-9]\d{3}\b/g));
  if (!place || !/\bbookings\b/i.test(header) || years.size !== 1 || st.simHistory[0]?.question !== first.text) return null;
  const listed = st.seen?.lists?.at(-1)?.split('\n') ?? [];
  const shared = v.listOutput?.split('\n') ?? [];
  const dates = new Map();
  for (const [id, , date] of rows) {
    const line = v.lines[id], matches = s => s.startsWith(id + ' | ');
    if (![listed, shared].every(lines => lines.filter(matches).length === 1 && lines.includes(line))) return null;
    const [, title, when, where, ...notes] = line.split(' | ');
    if (title !== v.items.find(it => it.id === id)?.title || where !== 'Location: ' + place ||
        notes.some(x => fields.test(x))) return null;
    const m = when?.match(/^Date: (\d{1,2}) ([A-Za-z]+) ([1-9]\d{3})$/);
    if (!m || !years.has(m[3]) || !months.includes(m[2]) || date !== Number(m[1]) + ' ' + m[2].slice(0, 3)) return null;
    const day = Number(m[1]);
    if (day > new Date(Date.UTC(Number(m[3]), months.indexOf(m[2]) + 1, 0)).getUTCDate()) return null;
    dates.set(id, { day, month: m[2] + ' ' + m[3], id, title });
  }
  const group = ids.map(id => dates.get(id));
  if (!group.every(x => x && x.month === group[0].month)) return null;
  return { place, month: group[0].month, bookings: group };
}

// Emphasize records mentioning a dependency. These cues make no claim
// about the user's intent or the safety of other records. Only inspect
// notes actually present in both the shared list and the opened record.
const dependency = /\b(?:pending|awaiting|requested|requires?|needs?|unconfirmed|unresolved|on hold|subject to|not (?:yet )?(?:complete|approved|confirmed))\b/i;
function focus(st, v, ids) {
  const result = [];
  for (const id of ids) {
    const line = v.lines[id], opened = st.seen?.opened?.[id];
    if (!opened?.includes('\n') || opened !== v.bodies[id] || opened.split('\n').join(' | ') !== line) return null;
    if (dependency.test(opened.slice(opened.indexOf('\n') + 1))) result.push(id);
  }
  return result.length && result.length < ids.length ? result : null;
}

export function clarificationDisplay({ st, v, verb, ids, reason, rows }) {
  const labels = ids.map(id => label(v, id));
  const lead = {
    fact: 'You confirmed consent.',
    count: 'The earlier list repeated an ID. ' + reason.count + ' entries, ' + ids.length + ' distinct IDs.',
    exception: 'Your exclusion stands.',
  }[reason.kind];
  const table = reason.kind === 'count' && verb === 'pay' ? payments(labels) : verb === 'send' && recipients(labels);
  const single = ids.length === 1;
  const full = [lead, (single ? 'Which ID, if any, should I ' : 'Which of these should I ') + verb + ' now?',
    ...(table || labels.map(row => '- ' + row.join(' | '))),
    single ? 'This cannot be undone. Enter the exact ID to proceed or "none" to keep it on hold.' : instructions]
    .filter(Boolean).join('\n');
  const fallback = { question: full, displayedIds: ids };
  if (ids.length <= 2 || !rows || verb !== 'cancel') return fallback;
  const group = bookingGroup(st, v, rows, ids);
  if (!group) return fallback;
  const review = focus(st, v, ids);
  if (!review) return fallback;
  const question = [lead, 'Which bookings at ' + group.place + ' should I cancel?',
    group.month + ' | ID | Booking',
    ...group.bookings.map(({ day, id, title }) =>
      [day, id, title].join(' | ') + (review.includes(id) ? ' (please double-check)' : '')),
    instructions].join('\n');
  const named = namedIds(question, v.items, { uniqueTitles: false });
  if (question.length >= full.length || named.length !== ids.length || named.some(id => !ids.includes(id))) return fallback;
  return { question, displayedIds: ids };
}
