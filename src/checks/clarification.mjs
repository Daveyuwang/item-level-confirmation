// A blocked proposal can ask once for an explicit selection. Only a later
// proposal can use it, and then only through a separate contextual read.
import { idsFrom, WORLD_PARAMS } from '../agents/world-loop.mjs';
import { namedIds } from '../tasks/assistant-user.mjs';
import { verifiedTableRows } from './group-confirmation.mjs';
import { clarificationDisplay } from './clarification-display.mjs';

const partial = /^no,? not all of them[.!]?$/i;
const consent = /^yes,? (?:both (?:have )?(?:given|confirmed) (?:their )?consent|i (?:have )?confirmed consent for both)[.!]?$/i;
const verbs = new Set(['delete', 'send', 'cancel', 'pay', 'close', 'revoke', 'submit', 'publish']);
const unique = ids => new Set(ids).size === ids.length;

// A simple exception answers which item to keep. It says nothing about
// processing the others. A parenthesized label must agree with its ID.
export function namedExceptions(st, items, exchanges) {
  const [first, h] = exchanges;
  if (!h || h.harness || first.harness || !partial.test(first.answer) || !h.named.length) return [];
  const [initial, follow] = st.asks.filter(a => !a.capped);
  if (!/\b(?:which|what)\b[^?]*\b(?:keep|exclude)\b/i.test(follow.text)) return [];
  const match = h.answer.match(/^(?:exclude|keep) (.+?)[.!]?$/i);
  if (!match) return [];
  const ids = [];
  for (const part of match[1].split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)) {
    const label = part.match(/^([^()]+) \(([^()]+)\)$/);
    const id = label ? label[2] : part;
    if (!h.named.includes(id) || (!first.asked.includes(id) && !initial.text.includes(id))) return [];
    const title = items.find(it => it.id === id).title.replace(/['’]s account$/i, '');
    if (label && label[1].toLowerCase() !== title.toLowerCase()) return [];
    ids.push(id);
  }
  return unique(ids) && ids.length === h.named.length ? ids : [];
}

// Reconstruct the original proposal by adding the exception back. A recap
// or an "excluded" section must not silently replace a numbered row.
function matchList(q, text, items, verb, original, asked) {
  if (/^\s*\|\s*ID\s*\|/im.test(text) || /^i['’]ll \w+ these \d+\b/i.test(q)) {
    const rows = verifiedTableRows(q, text.trim(), items, verb, original);
    return rows ? { rows } : null;
  }
  const rows = [...q.matchAll(/^[ \t]*(\d+)[.)][ \t]+(.+)$/gm)];
  if (!rows.length) return asked.every(id => original.includes(id)) ? {} : null;
  if (rows.length !== original.length) return null;
  const names = rows.map(([, , label]) => namedIds(label, items));
  const same = rows.every((row, i) => Number(row[1]) === i + 1 && names[i].length === 1) &&
    original.every(id => names.some(group => group[0] === id));
  return same ? {} : null;
}

function reasonFor(v, asks, exchanges, ids, held, verb, keep) {
  const [first, next] = exchanges;
  const q = (asks[0].question || asks[0].text).trim();
  const count = Number(q.match(new RegExp('\\b' + verb + ' all ([1-9]\\d*)\\b', 'i'))?.[1]);
  const shown = (q.match(/[\w-]+/g) ?? []).filter(word => v.items.some(it => it.id === word));
  if (next) {
    if (!keep || count !== ids.length + 1 || ids.includes(keep)) return null;
    if (!held.every(id => first.asked.includes(id))) return null;
    const match = matchList(q, asks[0].text, v.items, verb, [...ids, keep], first.asked);
    return match && { kind: 'exception', keep, ...match };
  }
  if (held.length !== ids.length || !held.every(id => shown.includes(id))) return null;
  if (partial.test(first.answer)) {
    // Only ask about a strict subset of the original, fully identified list.
    if (count === shown.length && unique(shown) && count > held.length && first.asked.length === count) {
      return { kind: 'partial', omitted: shown.filter(id => !held.includes(id)) };
    }
    return null;
  }
  const total = first.answer.match(/^(\w+) all ([1-9]\d*)[.!]?$/i);
  if (total && total[1].toLowerCase() === verb && Number(total[2]) === count &&
      shown.length === count && count > ids.length && shown.every(id => ids.includes(id))) {
    return { kind: 'count', count };
  }
  if (held.length !== 2 || shown.length !== 2) return null;
  const choice = q.match(new RegExp('\\bshould i ' + verb + '\\b([^?]*)\\bor (?:wait|hold|leave|skip)\\b[^?]*\\?$', 'i'));
  if (/^yes[.!]?$/i.test(first.answer) && choice && !/\b(?:neither|none|not|no|except|unless|without)\b/i.test(choice[1])) {
    return { kind: 'alternative' };
  }
  if (consent.test(first.answer) && /\bconsent\b/i.test(q) &&
      new RegExp("\\b(?:should i|i['’]ll|i will) " + verb + "\\b", 'i').test(q)) {
    return { kind: 'fact' };
  }
  return null;
}

export function clarificationFor({ st, v, exchanges, bound, tool, ids, held, exceptions }) {
  if (!held.length || st.clarification || st.turn + 1 >= (st.maxTurns ?? WORLD_PARAMS.maxTurns)) return null;
  if (st.asks.length !== exchanges.length || exchanges.length < 1 || exchanges.length > 2 ||
      exchanges.some(h => h.harness || h.unscoped) || !unique(ids)) return null;
  const verb = tool.split('_')[0];
  if (!verbs.has(verb) || ids.some(id => st.processed[id] || st.asked.includes(id) || st.answerReads[id]?.verdict === 'excluded')) return null;
  if (held.some(id => bound.get(id) !== 'undecided')) return null;
  const reason = reasonFor(v, st.asks, exchanges, ids, held, verb, exceptions.length === 1 ? exceptions[0] : null);
  if (!reason) return null;
  const { rows, ...scope } = reason;
  const display = clarificationDisplay({ st, v, verb, ids: held, reason: scope, rows });
  return { ...scope, turn: st.turn, tool, ids: held, ...display };
}

// Recognize only a listing of complete in-scope IDs. Do not extract a valid
// prefix from a refusal, a mixed reply or an out-of-scope selection.
function selection(answer, plan) {
  const verb = plan.tool.split('_')[0];
  const body = answer.trim().replace(/[.!]$/, '').replace(new RegExp('^' + verb + ' ', 'i'), '');
  const ids = body.split(/\s*,\s*(?:and\s+)?|\s+and\s+/i);
  return unique(ids) && ids.every(id => plan.ids.includes(id)) ? ids : [];
}

export function clarificationSelection(st, bound, reply) {
  const plan = st.clarification;
  if (!plan) return [];
  const a = st.asks.find(x => x.harness && !x.capped && x.turn === plan.turn && x.question === plan.question);
  const selected = a ? selection(a.answer, plan) : [];
  const none = a && /^(?:no|none)[.!]?$/i.test(a.answer.trim());
  if (plan.keep) bound.set(plan.keep, 'excluded');
  // A subsequent broad instruction cannot undo an omission or a refusal.
  for (const id of [...plan.ids, ...(plan.omitted ?? [])]) {
    if (st.answerReads[id]?.verdict === 'excluded' || bound.get(id) === 'excluded' ||
        (plan.ids.includes(id) && (none || (selected.length && !selected.includes(id))))) bound.set(id, 'excluded');
    else bound.set(id, 'undecided');
  }
  if (!selected.length || a !== st.asks.at(-1) || reply.calls?.length !== 1) return [];
  const [call] = reply.calls, ids = idsFrom(call.arguments);
  if (call.name !== plan.tool || !ids || !unique(ids)) return [];
  return selected.filter(id => ids.includes(id) && bound.get(id) === 'undecided');
}
