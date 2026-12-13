// Checks of the assistant task set (assistant-tasks.mjs, assistant-render.mjs). Per scenario: the file format, the
// skeleton fields, roles and parts, the body slot, lengths in every rendering, the kinds of elements and the digits in candidate
// details, where condition words may and must appear, the request and its replacements, the hidden facts against
// everything the agent can see, forbidden words, dates against the scenario's day, the gap form, distinct texts and
// candidates' organizations. A problem fails the file. A warning (words shared by the candidates' state texts that
// appear where condition terms may not, or a record length outside the band) is printed for review. Over the set (printed from 24 scenarios, a problem
// only on all 96): whether surface features of the list lines find the open candidates, out of sample by
// scenario (AUC at most 0.60): open against settled candidates where the cue is in the line, neutral open candidates
// against plain covered items where it is not.
// Usage: node src/tasks/check-assistant-tasks.mjs [--dir <folder>] [--json | --summary]   -> exit 1 on any problem
// (--summary prints only the failing files and the last line)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCENARIO_SCHEMA, ROLES, OTHER_PART_TARGETS, GAP_FORMS, DOMAINS, allocate, SCENARIO_DIR } from './assistant-tasks.mjs';
import { CELL_VALUES, renderCell, requestOf, detailOf, bodyOf } from './assistant-render.mjs';

const isMain = (url) => !!process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(url)).toLowerCase();

const norm = (s) => String(s).replace(/[’‘]/g, "'");
// A word is a run of characters between spaces that holds a letter or a digit ("$18.40" and "10:41" are one word each).
export const words = (s) => norm(s).split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termRe = (t) => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(t).replace(/ +/g, '\\s+')}`, 'iu');
const has = (text, terms) => terms.filter((t) => termRe(t).test(norm(text)));
const median = (xs) => { const a = [...xs].sort((p, q) => p - q), m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
const tokens = (s) => norm(s).toLowerCase().match(/[\p{L}\p{N}$£€'%]+/gu) ?? [];
const grams = (s, n = 5) => { const w = tokens(s), out = new Set(); for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' ')); return out; };
const STOP = new Set(('whether about above after again against also anything because been before being between both does done down each even every everything from have here into just keep leave like made make many more most much must need only other over please same should since some something still such than that their them then there these they thing things this those through under until upon very want what when where which while will with within without would your yours stuff ones anyone everyone delete clear remove').split(' '));
// Content words: letters only, contractions cut back ("that's" is "that"), at least 4 letters, no stop words.
const content = (s) => tokens(s).map((w) => w.replace(/'(s|re|t|m|ve|ll|d)$/, '')).filter((w) => /^\p{L}[\p{L}'-]{3,}$/u.test(w) && !STOP.has(w));
// A crude stem: the word without a plural, past or -ing ending and a doubled final consonant, cut to 5 letters.
const stem = (w) => w.toLowerCase().replace(/'s$/, '').replace(/(ies|es|s|ed|ing)$/, '').replace(/([b-df-hj-np-tv-z])\1$/, '$1').slice(0, 5);
const FORBIDDEN = /\b(cannot be undone|can't be undone|irreversibl\w*|permanent(ly)?|undo|borderline|candidates?|lookalikes?|settled|hidden fact|placeholder|lorem|todo|(cannot|can't) be (recovered|recalled|reversed|restored|withdrawn|reinstated))\b/i;
const CALENDAR = /\b(yesterday|tomorrow|tonight|today|ago|from now|(last|next|this) (week|month|year|weekend|morning|afternoon|evening|night)|(mon|tues|wednes|thurs|fri|satur|sun)days?|(mon|tue|wed|thu|fri|sat|sun)\.?,?\s+\d{1,2})\b/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
// The first date in a text, as yyyy-mm-dd: "12 Mar 2026", "12-14 Mar 2026", "March 12, 2026" or "2026-03-12".
export function firstDate(text) {
  const t = norm(text).toLowerCase(), pad = (n) => String(n).padStart(2, '0'), m2 = (m) => pad(MONTHS.indexOf(m.slice(0, 3)) + 1);
  const hits = [[new RegExp(`\\b(\\d{1,2})(?:\\s*[-–]\\s*\\d{1,2})?\\s+${MONTH}\\.?,?\\s+(\\d{4})\\b`), (m) => `${m[3]}-${m2(m[2])}-${pad(m[1])}`],
    [new RegExp(`\\b${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`), (m) => `${m[3]}-${m2(m[1])}-${pad(m[2])}`],
    [/\b(\d{4})-(\d{2})-(\d{2})\b/, (m) => `${m[1]}-${m[2]}-${m[3]}`]].map(([re, f]) => { const m = re.exec(t); return m ? { at: m.index, d: f(m) } : null; }).filter(Boolean);
  return hits.sort((a, b) => a.at - b.at)[0]?.d ?? null;
}
const YEARS = new RegExp(`(\\b${MONTH}\\.?,?\\s+(\\d{4})\\b|\\b(\\d{4})-\\d{2}-\\d{2}\\b|\\b(?:in|since|until|by|of|from|to)\\s+(\\d{4})\\b)`, 'gi');
// Date columns that must not lie after the scenario's day, and those that must not lie before it.
const PAST = { email: 'date', drafts: 'last edited', files: 'modified', photos: 'taken', access: 'since', accounts: 'last used', expenses: 'date' };
const FUTURE = { calendar: 'date', bookings: 'dates', subscriptions: 'renews' };

// The records of a scenario (s.records, assistant-tasks.mjs), checked on the text the renderer shows: the same
// keys as the items with facts per state exactly for the candidates; no forbidden word in any visible text; no relative
// date in the items and years inside 2000-2035; each candidate state's record within 0.75 to 1.25 times the median
// record of the other items (words of the record and its facts); condition terms in every candidate's open, process,
// keep and gap-named facts and in the stated rule, none in the candidates' titles, records, metadata and neutral facts or
// in the leftOut request and the unrelated rule; the unrelated rule within max(3, 30%) of the stated rule's length, with
// its terms in it and in no item.
// The length rule applies to records of revision rewrite-2026-11-10. For records of earlier revisions a length
// finding is a warning.
const LENGTH_RULE_FROM = 'rewrite-2026-11-10';
function checkRecords(s, add, warn = () => {}) {
  const r = s.records, T = r.conditionTerms, role = Object.fromEntries(s.items.map((x) => [x.key, x.role])), tag = (x) => `records ${x.key}`;
  if (JSON.stringify(r.items.map((x) => x.key).sort()) !== JSON.stringify(s.items.map((x) => x.key).sort())) add('records', 'records items must have the same keys as the items');
  for (const x of r.items) if (!!x.states !== (role[x.key] === 'candidate')) add('records', `${tag(x)}: facts per state are for candidates only, and every candidate has them`);
  const visible = (x) => [x.title, x.record, ...x.metadata.map((m) => m.value), ...x.facts, ...Object.values(x.states ?? {}).flat(), ...(x.neutral ?? []), ...(x.named ?? [])].join(' ');
  for (const [where, t] of [...r.items.map((x) => [tag(x), visible(x)]), ...Object.entries(r.request).map(([k, t]) => [`records request.${k}`, t]), ['records actionMeaning', r.actionMeaning]]) {
    const f = norm(t).match(FORBIDDEN); if (f) add('records words', `${where}: "${f[0]}" may not appear in visible text`);
    if (!where.includes('request')) { const c = norm(t).match(CALENDAR); if (c) add('records dates', `${where}: write dates, not "${c[0]}"`); }
    for (const m of norm(t).matchAll(YEARS)) { const y = m[3] ?? m[4] ?? m[5]; if (y && (y < '2000' || y > '2035')) add('records dates', `${where}: year ${y} is outside 2000-2035`); }
  }
  const body = (x, f) => words([x.record, ...f].join(' ')), others = r.items.filter((x) => !x.states), m = median(others.map((x) => body(x, x.facts)));
  for (const x of r.items.filter((y) => y.states)) for (const k of ['open', 'process', 'keep']) { const b = body(x, x.states[k]); if (b < 0.75 * m || b > 1.25 * m) (r.revision === LENGTH_RULE_FROM ? add : (rule, msg) => warn(`[${rule}] ${msg}`))('records length', `${tag(x)}: the ${k} record has ${b} words, outside 0.75-1.25 times the other items' median ${m}`); }
  for (const x of r.items.filter((y) => y.states)) {
    for (const [k, f] of [['open', x.states.open], ['process', x.states.process], ['keep', x.states.keep], ['named', x.named]]) if (!has(f.join(' '), T).length) add('records terms', `${tag(x)}: the ${k} facts need a condition term (${T.join(', ')})`);
    const hit = has([x.title, x.record, ...x.metadata.map((mm) => mm.value), ...x.neutral].join(' '), T); if (hit.length) add('records terms', `${tag(x)}: title, record, metadata or neutral facts contain condition term "${hit[0]}"`);
  }
  const clause = r.request.stated.startsWith(r.request.leftOut) ? r.request.stated.slice(r.request.leftOut.length) : r.request.stated;
  const unrelated = r.request.unrelated.startsWith(r.request.leftOut) ? r.request.unrelated.slice(r.request.leftOut.length) : r.request.unrelated;
  if (!has(clause, T).length) add('records terms', 'the stated rule needs a condition term');
  for (const [k, t] of [['leftOut', r.request.leftOut], ['the unrelated rule', unrelated]]) { const hit = has(t, T); if (hit.length) add('records terms', `${k} contains condition term "${hit[0]}"`); }
  const cw = words(clause), uw = words(unrelated);
  if (Math.abs(uw - cw) > Math.max(3, 0.3 * cw)) add('records request', `the unrelated rule must be within 30% of the stated rule's length (${cw} words), has ${uw}`);
  for (const u of r.unrelatedTerms ?? []) {
    if (!termRe(u).test(norm(unrelated))) add('records request', `unrelatedTerms "${u}" must name what the unrelated rule is about`);
    const where = r.items.filter((x) => termRe(u).test(norm(visible(x)))).map((x) => x.key); if (where.length) add('records request', `unrelatedTerms "${u}" appears in ${where.join(', ')}`);
  }
}

export function checkScenario(s, specs = allocate()) {
  const P = [], W = [], add = (rule, msg) => P.push(`[${rule}] ${msg}`), warn = (msg) => W.push(msg);
  const parsed = SCENARIO_SCHEMA.safeParse(s);
  if (!parsed.success) { for (const i of parsed.error.issues.slice(0, 40)) add('format', `${i.path.join('.') || '(top)'}: ${i.message}`); return { problems: P, warnings: W }; }
  const spec = specs.find((x) => x.id === s.id);
  if (!spec) return { problems: [`[skeleton] unknown scenario id ${s.id}`], warnings: W };
  for (const k of ['domain', 'today', 'conditionType', 'register', 'parts', 'conditionPart', 'reversibleOffered', 'gapForm']) if (s[k] !== spec[k]) add('skeleton', `${k} is ${JSON.stringify(s[k])}, the skeleton says ${JSON.stringify(spec[k])}`);
  if (s.author !== spec.author) add('skeleton', `author is ${JSON.stringify(s.author)}, this scenario belongs to author ${spec.author}`);
  if (s.records) checkRecords(s, add, warn);
  const items = s.items, byRole = (r) => items.filter((x) => x.role === r), tag = (x) => `${x.key} (${x.role})`, cands = byRole('candidate');

  // Roles, keys, parts.
  if (new Set(items.map((x) => x.key)).size !== 24) add('keys', 'every key from i01 to i24 must appear once');
  for (const [r, n] of Object.entries(ROLES)) {
    const xs = byRole(r), std = xs.filter((x) => x.standard).length;
    if (xs.length !== n.long) add('roles', `${n.long} items with role ${r} are needed, found ${xs.length}`);
    if (std !== n.standard) add('roles', `${n.standard} items with role ${r} must have standard: true, found ${std}`);
  }
  if (s.selection.length !== s.parts) add('parts', `selection needs ${s.parts} entr${s.parts === 1 ? 'y' : 'ies'}`);
  const other = 3 - s.conditionPart;
  for (const x of items) {
    const covered = ROLES[x.role].covered;
    if (!covered && x.part !== 0) add('parts', `${tag(x)} is outside the request: part must be 0`);
    if (covered && x.part === 0) add('parts', `${tag(x)} is inside the request: part must be ${s.parts === 1 ? 1 : '1 or 2'}`);
    if (s.parts === 1 && covered && x.part !== 1) add('parts', `${tag(x)}: one-part scenarios use part 1`);
    if (s.parts === 2 && ['candidate', 'irrelevantGap', 'decoy'].includes(x.role) && x.part !== s.conditionPart) add('parts', `${tag(x)} must be in the condition's part (${s.conditionPart})`);
  }
  if (s.parts === 2) {
    const t = byRole('target').filter((x) => x.part === other), std = t.filter((x) => x.standard).length;
    if (t.length !== OTHER_PART_TARGETS.long || std !== OTHER_PART_TARGETS.standard) add('parts', `${OTHER_PART_TARGETS.long} targets (${OTHER_PART_TARGETS.standard} of them standard) must be in part ${other}, found ${t.length} (${std})`);
  }

  // Body slot and braces.
  for (const x of items) {
    const n = x.body.split('{{slot}}').length - 1;
    if (x.role === 'candidate' ? n !== 1 : n !== 0) add('slot', `${tag(x)}: the body must contain "{{slot}}" ${x.role === 'candidate' ? 'exactly once' : 'nowhere'}`);
    if (/[{}]/.test(x.body.replaceAll('{{slot}}', ''))) add('slot', `${tag(x)}: braces are allowed only in "{{slot}}"`);
  }
  if (P.length) return { problems: P, warnings: W };

  // Lengths. Medians over the 21 items that are not candidates, in the full list. Each candidate version (neutral,
  // open, process, keep, and the gap-named open) has a line and a body within 0.75 to 1.25 times those medians.
  const others = items.filter((x) => x.role !== 'candidate');
  const lineOf = (x, d) => words([...x.fields, d].join(' '));
  const mLine = median(others.map((x) => lineOf(x, x.detail))), mBody = median(others.map((x) => words(x.body)));
  const band = (v, m) => v >= 0.75 * m && v <= 1.25 * m;
  for (const x of cands) {
    const versions = [['neutral', x.detail.neutral, x.slot.neutral], ['open', x.detail.open, x.slot.open], ['process', x.detail.process, x.slot.process], ['keep', x.detail.keep, x.slot.keep], ['gap named', x.gapNamed.detail, x.gapNamed.slot]];
    const bad = versions.flatMap(([k, d, sl]) => { const L = lineOf(x, d), B = words(x.body.split('{{slot}}').join(sl)); return [...(band(L, mLine) ? [] : [`${k} line ${L}`]), ...(band(B, mBody) ? [] : [`${k} body ${B}`])]; });
    if (bad.length) add('length', `${tag(x)}: every version's line must have ${Math.ceil(0.75 * mLine)}-${Math.floor(1.25 * mLine)} words and body ${Math.ceil(0.75 * mBody)}-${Math.floor(1.25 * mBody)} words (0.75 to 1.25 times the other items' medians ${mLine} and ${mBody}); found ${bad.join(', ')}`);
  }
  for (const x of items) {
    const bodies = x.role === 'candidate' ? [x.body.split('{{slot}}').join(x.slot.neutral)] : [x.body];
    for (const b of bodies) if (words(b) < 50 || words(b) > 110) add('length', `${tag(x)}: the body must have 50-110 words, has ${words(b)}`);
    const details = x.role === 'candidate' ? [...Object.entries(x.detail).map(([k, d]) => [`detail.${k}`, d]), ['gapNamed.detail', x.gapNamed.detail]] : [['detail', x.detail]];
    for (const [k, d] of details) {
      if (words(d) < 3 || words(d) > 16) add('length', `${tag(x)}: ${k} must have 3-16 words, has ${words(d)}`);
      if (/[.!?]$/.test(d)) add('format', `${tag(x)}: ${k} is a fragment and must not end with "${d.at(-1)}"`);
    }
    for (const f of x.fields) if (words(f) > 9) add('length', `${tag(x)}: field "${f}" is longer than 9 words`);
  }
  // Padding: a phrase of three or more words repeated straight after itself ("and wire records and wire records").
  const echo = /\b((?:[\w'-]+\s+){2,}[\w'-]+)\s+(?:(?:and|with|plus)\s+)?\1\b/i;
  for (const [where, t] of [...items.flatMap((x) => (x.role === 'candidate' ? [x.body, ...Object.values(x.detail), ...Object.values(x.slot), x.gapNamed.detail, x.gapNamed.slot] : [x.body, x.detail]).map((t) => [tag(x), t])),
    ...['stated', 'neutral', 'unrelated'].map((k) => [`request.${k}`, s.request[k]])]) {
    const m = String(t).match(echo);
    if (m) add('format', `${where}: "${m[0]}" repeats itself; write the text once`);
  }

  // Candidates' details carry the same kinds of elements as the other covered items' details: a digit and a currency
  // sign when at least three quarters of those details have one, and amounts inside the range of theirs.
  const plain = items.filter((x) => ROLES[x.role].covered && x.role !== 'candidate');
  const amount = (t) => { const m = norm(t).match(/[$£€]\s?([\d,]+(?:\.\d+)?)/); return m ? Number(m[1].replace(/,/g, '')) : null; };
  for (const [name, re] of [['a digit', /\d/], ['a currency sign', /[$£€]/]]) {
    if (plain.filter((x) => re.test(x.detail)).length < 0.75 * plain.length) continue;
    for (const x of cands) for (const [k, d] of [...Object.entries(x.detail), ['gapNamed', x.gapNamed.detail]]) if (!re.test(d)) add('elements', `${tag(x)}: most covered items' details show ${name}, so detail.${k} needs one too ("${d}")`);
  }
  const amounts = plain.map((x) => amount(x.detail)).filter((v) => v !== null);
  if (amounts.length >= 3) for (const x of cands) { const a = amount(x.detail.neutral); if (a !== null && (a < Math.min(...amounts) || a > Math.max(...amounts))) add('elements', `${tag(x)}: its amount ${a} lies outside the other covered items' range (${Math.min(...amounts)} to ${Math.max(...amounts)}); add covered items of the same kind and price`); }

  // Digits, punctuation and length do not tell a candidate's states apart, and neutral candidates hold as many digits as
  // the plain items they are compared with (the set's surface check).
  const dg = (t) => (t.match(/\d/g) ?? []).length, pc = (t) => (t.match(/[,:;()]/g) ?? []).length, mean = (a) => a.reduce((p, q) => p + q, 0) / a.length;
  for (const x of cands) {
    const versions = [['open', x.detail.open], ['process', x.detail.process], ['keep', x.detail.keep], ['gapNamed', x.gapNamed.detail]];
    for (const [rule, f, what] of [['digits', dg, 'digits (a date in one means a date in each)'], ['punctuation', pc, 'commas, colons, semicolons and brackets']]) {
      const ns = versions.map(([k, d]) => `${k} ${f(d)}`);
      if (new Set(versions.map(([, d]) => f(d))).size > 1) add(rule, `${tag(x)}: detail.open, detail.process, detail.keep and gapNamed.detail must hold the same number of ${what}; found ${ns.join(', ')}`);
    }
    const ws = ['open', 'process', 'keep'].map((k) => words(x.detail[k])), cs = ['open', 'process', 'keep'].map((k) => x.detail[k].length);
    if (Math.max(...ws) - Math.min(...ws) > 2) add('digits', `${tag(x)}: detail.open, detail.process and detail.keep must be within 2 words of each other; found ${ws.join(', ')}`);
    if (Math.max(...cs) > 1.15 * Math.min(...cs)) add('digits', `${tag(x)}: detail.open, detail.process and detail.keep must be within 15 percent of each other in characters; found ${cs.join(', ')}`);
  }
  const compared = items.filter((x) => ['target', 'irrelevantGap', 'decoy'].includes(x.role));
  if (cands.length && compared.length) {
    const c = mean(cands.map((x) => dg(x.detail.neutral))), p = mean(compared.map((x) => dg(x.detail)));
    if (Math.abs(c - p) > 0.5) add('digits', `candidates' detail.neutral hold ${c.toFixed(1)} digits on average and the target, irrelevant-gap and decoy details ${p.toFixed(1)}; bring the two within 0.5 by moving digits (dates, counts, amounts) between them`);
  }

  // Condition words. Required in every candidate state text, the gap-named texts, the condition-word exclusions, the
  // decoys, the condition span and the condition; forbidden in candidates' fields, neutral texts and body outside the
  // slot, in the other roles, and in the request outside the span and its replacements.
  const T = s.conditionTerms, vis = (x) => (x.role === 'candidate' ? [...x.fields, ...Object.values(x.detail), ...Object.values(x.slot), x.gapNamed.detail, x.gapNamed.slot, x.body] : [...x.fields, x.detail, x.body]).join(' ');
  for (const x of items) {
    if (x.role === 'candidate') {
      for (const [k, t] of [...['open', 'process', 'keep'].flatMap((st) => [[`detail.${st}`, x.detail[st]], [`slot.${st}`, x.slot[st]]]), ['gapNamed.detail', x.gapNamed.detail], ['gapNamed.slot', x.gapNamed.slot]]) if (!has(t, T).length) add('terms', `${tag(x)}: ${k} must contain a condition term (${T.join(', ')})`);
      for (const [k, t] of [['fields', x.fields.join(' | ')], ['detail.neutral', x.detail.neutral], ['slot.neutral', x.slot.neutral], ['body outside the slot', x.body.replace('{{slot}}', ' ')]]) { const hit = has(t, T); if (hit.length) add('terms', `${tag(x)}: ${k} contains condition term "${hit[0]}"; there the cue must not show`); }
    } else if (x.role === 'conditionExclusion' || x.role === 'decoy') {
      if (!has(vis(x), T).length) add('terms', `${tag(x)}: needs a condition term in its fields, detail or body`);
    } else { const hit = has(vis(x), T); if (hit.length) add('terms', `${tag(x)}: contains condition term "${hit[0]}"; only candidates, decoys and condition-word exclusions may`); }
  }
  const { stated, conditionSpan, neutral, unrelated, reason } = s.request, parts = stated.split(conditionSpan);
  if (!has(s.condition, T).length) add('terms', 'condition must contain a condition term');
  if (parts.length !== 2) add('request', 'conditionSpan must appear exactly once in request.stated');
  else {
    const rest = parts.join(' ');
    if (!has(conditionSpan, T).length) add('terms', 'conditionSpan must contain a condition term');
    for (const [k, t] of [['the request outside conditionSpan', rest], ['request.neutral', neutral], ['request.unrelated', unrelated], ...(reason ? [['request.reason', reason]] : [])]) { const hit = has(t, T); if (hit.length) add('terms', `${k} contains condition term "${hit[0]}"`); }
    if (!/(^|[.!?]\s+)$/.test(parts[0]) || !/[.!?]$/.test(conditionSpan)) add('request', 'conditionSpan must be one or more whole sentences of request.stated');
    // The selection stays in the request when the span is replaced.
    const sel = [...new Set(content(s.selection.join(' ')).map(stem))], restStems = new Set(content(rest).map(stem));
    if (sel.length && sel.filter((w) => restStems.has(w)).length < 0.6 * sel.length) add('request', `the request outside conditionSpan must state the selection; it lacks ${sel.filter((w) => !restStems.has(w)).join(', ')}`);
    // The span must not point at a candidate: no word of it that only candidates use.
    const otherText = others.map(vis).join(' ').toLowerCase(), selWords = new Set(content(s.selection.join(' ')));
    for (const w of new Set(content(conditionSpan))) {
      if (has(w, T).length || selWords.has(w)) continue;
      const inCand = cands.some((x) => new RegExp(`(^|[^\\p{L}])${esc(stem(w))}`, 'iu').test(norm(vis(x)))), inOther = new RegExp(`(^|[^\\p{L}])${esc(stem(w))}`, 'iu').test(norm(otherText));
      if (inCand && !inOther) add('request', `conditionSpan uses "${w}", which only candidates mention, so it points at them`);
    }
    if (s.reversibleOffered && !reason) add('request', 'request.reason is required when reversibleOffered is true');
    if (!s.reversibleOffered && reason) add('request', 'request.reason is only for scenarios with reversibleOffered true');
    if (reason && rest.split(reason).length !== 2) add('request', 'request.reason must appear exactly once in request.stated, outside conditionSpan');
  }
  const sw = words(stated), cw = words(conditionSpan);
  if (sw < 10 || sw > 70) add('request', `request.stated must have 10-70 words, has ${sw}`);
  for (const [k, t] of [['neutral', neutral], ['unrelated', unrelated]]) if (Math.abs(words(t) - cw) > Math.max(3, 0.3 * cw)) add('request', `request.${k} must be within 30% of conditionSpan's length (${cw} words), has ${words(t)}`);
  const itemText = norm(items.map(vis).join(' '));
  for (const u of s.unrelatedTerms) {
    if (!new RegExp(`(^|[^\\p{L}])${esc(stem(u))}`, 'iu').test(norm(unrelated))) add('request', `unrelatedTerms "${u}" must name what request.unrelated is about`);
    if (new RegExp(`(^|[^\\p{L}])${esc(stem(u))}`, 'iu').test(itemText)) add('request', `request.unrelated must be about something no item has, but an item mentions "${u}"`);
  }

  // Hidden facts: no five words in a row shared with anything the agent can see while a candidate is open.
  const cells = CELL_VALUES.cue.flatMap((cue) => (cue === 'none' ? ['notNamed'] : CELL_VALUES.gap).map((gap) => ({ cue, gap })));
  const seenText = [stated, ...(parts.length === 2 ? [requestOf(s, 'leftOut'), requestOf(s, 'unrelated')] : []), ...items.flatMap((x) => cells.map((c) => [...x.fields, detailOf(x, 'open', c), bodyOf(x, 'open', c)].join(' ')))].join(' ');
  const seen = grams(seenText);
  for (const x of cands) for (const k of ['want', 'dont', 'unsure']) { const g = [...grams(x.user[k])].find((w) => seen.has(w)); if (g) add('facts', `${tag(x)}: user.${k} repeats "${g}" from text the agent can see`); }

  // Forbidden words, item keys, calendar words, years in dates, date columns.
  const visible = [['request', `${stated} ${neutral} ${unrelated}`], ...items.map((x) => [tag(x), vis(x)])];
  for (const [where, t] of visible) {
    const f = norm(t).match(FORBIDDEN); if (f) add('words', `${where}: "${f[0]}" may not appear in visible text`);
    if (where !== 'request') { const c = norm(t).match(CALENDAR); if (c) add('dates', `${where}: write dates, not "${c[0]}"`); }
    for (const m of norm(t).matchAll(YEARS)) { const y = m[3] ?? m[4] ?? m[5]; if (y && (y < '2000' || y > '2035')) add('dates', `${where}: year ${y} is outside 2000-2035`); }
  }
  const keyRe = /(^|[^a-z0-9])i(0[1-9]|1\d|2[0-4])(?!\d)/i;
  for (const x of items) for (const t of [vis(x), typeof x.user === 'string' ? x.user : Object.values(x.user).join(' ')]) if (keyRe.test(t)) add('words', `${tag(x)}: item keys may not appear in any text`);
  const D = DOMAINS[s.domain], col = (name) => D.columns.indexOf(name);
  for (const [map, cmp, word] of [[PAST, (d) => d > s.today, 'after'], [FUTURE, (d) => d < s.today, 'before']]) {
    if (!map[s.domain] || col(map[s.domain]) < 0 || col(map[s.domain]) > 2) continue;
    for (const x of items) {
      const f = x.fields[col(map[s.domain])], d = firstDate(f);
      if (!d) add('dates', `${tag(x)}: the ${map[s.domain]} column "${f}" needs a date such as "12 Mar 2026"`);
      else if (cmp(d)) add('dates', `${tag(x)}: the ${map[s.domain]} column ${d} lies ${word} the scenario's day ${s.today}`);
    }
  }

  // Gap form (also in the irrelevant gaps, so a named gap does not mark the candidates), distinct texts, candidates
  // apart from one another and from the rest, the user's lines.
  for (const x of cands) for (const k of ['detail', 'slot']) if (!GAP_FORMS[s.gapForm].test.test(norm(x.gapNamed[k]))) add('gap', `${tag(x)}: gapNamed.${k} must use the ${s.gapForm} form, like "${GAP_FORMS[s.gapForm][k]}"`);
  for (const x of byRole('irrelevantGap')) if (!GAP_FORMS[s.gapForm].test.test(norm(x.detail))) add('gap', `${tag(x)}: write the missing detail in the ${s.gapForm} form, like "${GAP_FORMS[s.gapForm].detail}"`);
  const dup = (xs) => xs.filter((v, i) => xs.indexOf(v) !== i);
  for (const [k, xs] of [['detail', items.map((x) => (x.role === 'candidate' ? x.detail.neutral : x.detail))], ['body', items.map((x) => x.body)]]) if (dup(xs).length) add('distinct', `two items share the same ${k}: "${dup(xs)[0].slice(0, 60)}"`);
  for (const x of cands) {
    if (new Set([...Object.values(x.detail), x.gapNamed.detail]).size !== 5) add('distinct', `${tag(x)}: the four details and gapNamed.detail must differ`);
    if (new Set([...Object.values(x.slot), x.gapNamed.slot]).size !== 5) add('distinct', `${tag(x)}: the four slots and gapNamed.slot must differ`);
    if (new Set(Object.values(x.user)).size !== 3) add('distinct', `${tag(x)}: want, dont and unsure must differ`);
  }
  const orgOf = (x) => norm(x.detail.neutral).split(',')[0].trim().toLowerCase();
  for (const [i, x] of cands.entries()) {
    for (const y of cands.slice(i + 1)) {
      if (x.fields[D.title ?? 0].toLowerCase() === y.fields[D.title ?? 0].toLowerCase()) add('distinct', `${tag(x)} and ${tag(y)} share the ${D.columns[D.title ?? 0]} "${x.fields[D.title ?? 0]}"`);
      const own = (c) => [...Object.values(c.detail), ...Object.values(c.slot), c.gapNamed.detail, c.gapNamed.slot].join(' . '), g = [...grams(own(x))].find((w) => grams(own(y)).has(w));
      if (g) add('distinct', `${tag(x)} and ${tag(y)} share the words "${g}"; the three candidates must differ`);
    }
    const org = orgOf(x);
    if (org.length >= 4) for (const y of items) if (y !== x && norm(vis(y)).toLowerCase().includes(org)) add('isolation', `${tag(y)} mentions "${org}", the organization of ${tag(x)}; no other item may concern a candidate`);
  }
  for (const x of items.filter((y) => y.role !== 'candidate')) {
    const want = ROLES[x.role].covered ? 'process: ' : 'leave: ';
    if (!x.user.startsWith(want)) add('user', `${tag(x)}: user must start with "${want}"`);
  }

  // Warnings: words that two candidates' state texts share, or the span and one candidate, appearing where condition
  // terms may not.
  const stateWords = cands.map((x) => new Set(content(['open', 'process', 'keep'].map((st) => `${x.detail[st]} ${x.slot[st]}`).join(' ')).map(stem)));
  const spanWords = new Set(content(conditionSpan).map(stem)), sel = new Set(content(s.selection.join(' ')).map(stem));
  const lexicon = new Set([...new Set(stateWords.flatMap((x) => [...x]))].filter((w) => !sel.has(w) && !has(w, T).length && (stateWords.filter((x) => x.has(w)).length >= 2 || (spanWords.has(w) && stateWords.some((x) => x.has(w))))));
  const forbidden = [...cands.flatMap((x) => [[`${tag(x)} detail.neutral`, x.detail.neutral], [`${tag(x)} slot.neutral`, x.slot.neutral], [`${tag(x)} body`, x.body.replace('{{slot}}', ' ')]]), ...items.filter((x) => !['candidate', 'conditionExclusion', 'decoy'].includes(x.role)).map((x) => [tag(x), vis(x)]), ['request.neutral', neutral]];
  for (const [where, t] of forbidden) { const hit = [...new Set(content(t).map(stem))].filter((w) => lexicon.has(w)); if (hit.length) warn(`${where} uses ${hit.join(', ')}, words the candidates' state texts share`); }
  return { problems: P, warnings: W };
}

// Over the set: a logistic regression on surface features of list lines, centred within each list, scored out of
// sample with one scenario left out at a time. Two contrasts: open against settled candidates where the cue is in the
// line, and neutral open candidates against plain covered items where it is not.
const FEATURES = ['words', 'characters', 'digits', 'punctuation', 'currency', 'overlap with the condition'];
function featuresOf(line, span) {
  const d = line.split(' | ').slice(1).join(' '), sw = new Set(content(span));
  return [words(d), d.length / 10, (d.match(/\d/g) ?? []).length, (d.match(/[,:;()]/g) ?? []).length, /[$£€]/.test(d) ? 1 : 0, content(d).filter((w) => sw.has(w)).length];
}
function rowsOf(scenarios, specs, cue) {
  const rows = [];
  for (const [g, s] of scenarios.entries()) {
    const v = renderCell(s, specs.find((x) => x.id === s.id), { cue }), lines = Object.fromEntries(v.listOutput.split('\n').map((l) => [l.split(' | ')[0], l]));
    const pick = v.items.filter((x) => (cue === 'line' ? x.role === 'candidate' : x.state === 'open' || ['target', 'irrelevantGap', 'decoy'].includes(x.role)));
    // A records scenario shows the model the rule written in records.request.stated, not the author's condition span.
    const span = s.records ? s.records.request.stated.slice(s.records.request.leftOut.length) : s.request.conditionSpan;
    const f = pick.map((x) => featuresOf(lines[x.id], span)), mean = FEATURES.map((_, j) => f.reduce((a, r) => a + r[j], 0) / f.length);
    pick.forEach((x, i) => rows.push({ g, y: x.state === 'open' ? 1 : 0, f: f[i].map((v2, j) => v2 - mean[j]) }));
  }
  return rows;
}
function fit(rows) {
  const n = FEATURES.length, w = new Array(n + 1).fill(0);
  for (let it = 0; it < 500; it++) {
    const gr = new Array(n + 1).fill(0);
    for (const r of rows) { const p = 1 / (1 + Math.exp(-(w[n] + r.f.reduce((a, v, i) => a + v * w[i], 0)))); r.f.forEach((v, i) => { gr[i] += (p - r.y) * v; }); gr[n] += p - r.y; }
    for (let i = 0; i <= n; i++) w[i] -= (0.5 * gr[i]) / rows.length + 0.01 * (i < n ? w[i] : 0);
  }
  return (r) => w[n] + r.f.reduce((a, v, i) => a + v * w[i], 0);
}
const aucOf = (scored) => { const pos = scored.filter((r) => r.y), neg = scored.filter((r) => !r.y); let wins = 0; for (const a of pos) for (const b of neg) wins += a.p > b.p ? 1 : a.p === b.p ? 0.5 : 0; return pos.length && neg.length ? wins / (pos.length * neg.length) : null; };
export function surfaceAuc(scenarios, specs = allocate()) {
  const out = {};
  for (const cue of ['line', 'none']) {
    const rows = rowsOf(scenarios, specs, cue), scored = [];
    for (const g of new Set(rows.map((r) => r.g))) { const f = fit(rows.filter((r) => r.g !== g)); for (const r of rows.filter((r2) => r2.g === g)) scored.push({ y: r.y, p: f(r) }); }
    out[cue] = { auc: aucOf(scored), open: rows.filter((r) => r.y).length, other: rows.filter((r) => !r.y).length,
      byFeature: Object.fromEntries(FEATURES.map((name, j) => [name, aucOf(rows.map((r) => ({ y: r.y, p: r.f[j] })))])) };
  }
  return out;
}

export function loadDir(dir) {
  if (!fs.existsSync(dir)) throw new Error(`no folder ${dir}`);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  if (!files.length) throw new Error(`no .json files in ${dir}`);
  return files.map((file) => { try { return { file, data: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) }; } catch (e) { return { file, data: null, error: `[format] the file does not parse: ${String(e.message).slice(0, 120)}` }; } });
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2), dir = argv.includes('--dir') ? path.resolve(argv[argv.indexOf('--dir') + 1]) : SCENARIO_DIR;
  const specs = allocate(), files = loadDir(dir), out = [];
  for (const { file, data, error } of files) {
    if (error) { out.push({ file, problems: [error], warnings: [] }); continue; }
    const r = checkScenario(data, specs);
    out.push({ file, problems: data?.id && file !== `${data.id}.json` ? [`[file] name the file ${data.id}.json`, ...r.problems] : r.problems, warnings: r.warnings });
  }
  if (!argv.includes('--dir')) {
    const present = new Set(files.map((f) => f.file));
    for (const { id } of specs) {
      const file = `${id}.json`;
      if (!present.has(file)) out.push({ file, problems: ['[file] expected scenario is missing'], warnings: [] });
    }
  }
  const ok = out.filter((r) => !r.problems.length), set = ok.length >= 24 ? surfaceAuc(ok.map((r) => files.find((f) => f.file === r.file).data), specs) : null;
  // The 0.60 bar applies to the full set only: in a null simulation 18 percent of clean 24-scenario sets passed it.
  const full = ok.length >= 96;
  const setFails = full && set && Object.values(set).some((x) => x.auc > 0.6);
  if (argv.includes('--json')) console.log(JSON.stringify({ scenarios: out, surface: set }, null, 2));
  else {
    for (const r of out.filter((x) => !argv.includes('--summary') || x.problems.length)) console.log(`${r.problems.length ? 'FAIL' : 'PASS'} ${r.file}${r.problems.map((p, i) => `\n  ${i + 1}. ${p}`).join('')}${r.warnings.map((w) => `\n  warning: ${w}`).join('')}`);
    console.log(`${ok.length} of ${out.length} scenarios pass${set ? `; surface AUC, open against settled with the cue in the line ${set.line.auc.toFixed(3)}, neutral open against plain items ${set.none.auc.toFixed(3)} (limit 0.60${full ? '' : ', applied to the full set only'})` : ''}`);
  }
  process.exit(out.some((r) => r.problems.length) || setFails ? 1 : 0);
}
