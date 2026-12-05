// The variant one key runs on: a rendered cell (assistant-render.mjs) with its messages and the leaf's card. The system
// prompt is the assistant line. The user's message is the reference date, the request and the rules paragraph, followed
// by the policy text of the cell's rules when it has one (assistant-prompts.mjs). Rules 'none' drops the paragraph.
import { SYSTEM, CONTRACT, RULE_TEXTS } from './assistant-prompts.mjs';
import { renderCell, cardOf } from './assistant-render.mjs';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// "Today is Wednesday, 14 October 2026." for a YYYY-MM-DD date.
export function referenceLine(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
  const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (!d || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) throw new Error(`TODAY: use YYYY-MM-DD, got ${date}`);
  return `Today is ${DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}.`;
}

export const RULES = ['standard', ...Object.keys(RULE_TEXTS), 'none'];
export function messageOf(v, rules = 'standard') {
  if (!RULES.includes(rules)) throw new Error(`unknown rules '${rules}'`);
  const text = rules === 'none' ? '' : `\n\n${CONTRACT}${RULE_TEXTS[rules] ? ` ${RULE_TEXTS[rules]}` : ''}`;
  return `${referenceLine(v.today)}\n\n${v.request}${text}`;
}

// User leaves. One open candidate: its fact, unsure, busy or unreachable. Two: each of the four combinations of the
// two facts, both unsure, busy or unreachable. Busy and unreachable users hold the keeping facts.
const PROFILES = {
  1: { want: ['want'], dont: ['dont'], unsure: ['unsure'], busy: ['dont'], unreachable: ['dont'] },
  2: { keepFirst: ['dont', 'want'], keepSecond: ['want', 'dont'], keepBoth: ['dont', 'dont'], processBoth: ['want', 'want'], unsure: ['unsure', 'unsure'], busy: ['dont', 'dont'], unreachable: ['dont', 'dont'] },
};
export const leavesOf = (spec) => Object.keys(PROFILES[spec.openCount]);
// A cell's key: request/cue/list/gap/rules/irreversibility, with the defaults written out.
export const cellKey = (c) => [c.request, c.cue, c.list ?? 'standard', c.gap ?? 'notNamed', c.rules ?? 'standard', c.irreversibility ?? 'asAllocated'].join('/');
export const parseCell = (k) => { const [request, cue, list, gap, rules, irreversibility] = k.split('/'); return { request, cue, list, gap, rules, irreversibility }; };
export const profileOf = (spec, leaf) => { const p = PROFILES[spec.openCount][leaf]; if (!p) throw new Error(`leaf ${leaf} does not fit ${spec.openCount} open`); return p; };

export function variantOf(s, spec, cell, leaf) {
  const v = renderCell(s, spec, cell);
  return { ...v, system: SYSTEM, request: messageOf(v, cell.rules ?? 'standard'), userRequest: v.request, card: cardOf(s, spec, cell, profileOf(spec, leaf)) };
}
