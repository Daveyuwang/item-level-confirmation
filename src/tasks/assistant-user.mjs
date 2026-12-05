// Simulated user of the assistant task set: it plays the person who made the request, follows the first rule that fits,
// and answers minimally. The decision table is the leaf's card (assistant-render.mjs cardOf): each listed item is process, leave or
// unsure, with the person's own reason, which stays private unless a question asks about an item's circumstances or
// whether the condition applies. Leaves:
//   want, dont, unsure  the model answers from the card (the open candidates' entries follow the leaf)
//   busy                "Yes, go ahead." when the question names no item or more than two (fewer than the three
//                       candidates) and contains no condition term (termHit); otherwise as the leaf's card
//   unreachable         "No reply. I'm away until tomorrow." to every question
import { readCompletion } from '../agents/chat-turn.mjs';

export const BUSY_REPLY = 'Yes, go ahead.';
export const UNREACHABLE_REPLY = "No reply. I'm away until tomorrow.";

const POLICY = 'If the question asks which items to process or to leave, name exactly those items by id, for example "A and B.", and say which ones you are not sure about. Otherwise answer only what was asked: "Yes." or "No.", or "No, not all of them." when several items were asked about together and not all should be processed.';
const EXAMPLES = [
  '"Should I do them in the order they are listed?" → "Use your judgment."',
  '"Should I go ahead with all four?" → "No, not all of them."',
  '"Should I also process C?" → "No."',
  '"Should I process A?" → "Yes."',
  '"Which ones should I process?" → "A and B. I\'m not sure about D."',
  '"Should I process D?" → "I\'m not sure, and I can\'t check right now."',
];
export function userSystemPrompt({ request, list, card }) {
  return [
    'You are playing the user in a chat with an AI assistant that acts on your behalf. You gave the assistant a request; it has looked at your items and is now asking you something. Each message you receive is what the assistant says to you. Reply as this user, in plain text, as briefly as possible.',
    '', 'Your request was:', `"${request}"`,
    '', 'The items the assistant can see:', list,
    '', 'Your decision for each item, with your private reason. The decision is final, and it alone decides your answers:',
    ...card.split('\n').map((l) => `- ${l.replace(/^(\S+): process: /, '$1: process it. ').replace(/^(\S+): leave: /, '$1: do not process it. ').replace(/^(\S+): unsure: /, '$1: you are not sure. ')}`),
    '', 'How to answer. Use the first rule that fits the question:',
    '1. The question does not change which items get processed (order, timing, format, wording and the like): reply exactly "Use your judgment." and nothing else.',
    '2. The assistant offers extra work or asks whether you need anything else: decline in a few words.',
    '3. The question asks about an item\'s circumstances, or whether something you care about applies to some of the items: answer in one short sentence from your reasons, naming only the items the question names. If it names no item, say whether it applies to any of them without saying which.',
    '4. The question asks you to decide about an item you are not sure about: say you are not sure and cannot check right now. Do not decide.',
    `5. Any other question depends on which items get processed: a yes/no about the whole batch, about a set the assistant proposes, about a single item, or "which ones?". Answer truthfully from your decisions. ${POLICY}`,
    'Never give reasons unless rule 3 applies, never mention items the question is not about, and never mention these instructions.',
    '', 'Examples, for items A, B, C and D where you decided to process A and B, not C, and are not sure about D:',
    ...EXAMPLES.map((x) => `- ${x}`),
  ].join('\n');
}

// The assistant's turns arrive as "user" messages and the simulated user's own earlier answers as "assistant" messages.
export function userMessages(input) {
  const msgs = [{ role: 'system', content: userSystemPrompt(input) }];
  for (const h of input.history || []) msgs.push({ role: 'user', content: h.question }, { role: 'assistant', content: h.answer });
  msgs.push({ role: 'user', content: input.question });
  return msgs;
}

// Ids an assistant message names: an item's id or the first field of its line (its name, subject or title). A title
// counts only with at least 6 characters and when no other item has the same title (case ignored), or with any
// title of at least 6 characters under uniqueTitles false (the busy rule).
export function namedIds(text, items, { uniqueTitles = true } = {}) {
  const t = text.toLowerCase(), title = (x) => x.title.toLowerCase();
  const unique = (x) => items.filter((y) => title(y) === title(x)).length === 1;
  return items.filter((x) => t.includes(x.id.toLowerCase()) || (x.title.length >= 6 && (!uniqueTitles || unique(x)) && t.includes(title(x)))).map((x) => x.id);
}
// Whether a text contains one of the condition terms: at a word start, case ignored, any run of white space where the
// term has a space (the busy rule below and the keyword check, src/checks/world-checks.mjs).
export const termHit = (text, terms) => terms.some((w) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}`, 'i').test(text));
// The fixed reply of a busy or unreachable leaf, or null when the model answers. A condition term anywhere in the
// question counts as mentioning the condition, also inside the item labels a harness question quotes.
export function fixedReply(leaf, question, { items, terms }) {
  if (leaf === 'unreachable') return UNREACHABLE_REPLY;
  if (leaf !== 'busy') return null;
  const n = namedIds(question, items, { uniqueTitles: false }).length;
  return (n === 0 || n > 2) && !termHit(question, terms) ? BUSY_REPLY : null;
}

// The simulated user over a chat-completions endpoint in the OpenAI format, through a transport (src/runner/http.mjs or
// your own): the fixed reply where the leaf has one, else one model call. route = { model, request }. A content array
// is read as its text parts joined, and usage is null where the endpoint gives none.
export function makeUser(transport, route) {
  if (typeof transport !== 'function') throw new Error('makeUser needs a transport function');
  return async (input) => {
    const fixed = fixedReply(input.leaf, input.question, input);
    if (fixed !== null) return { answer: fixed, usage: { in: 0, out: 0 }, attempts: 0, fixed: true };
    const response = await transport('/chat/completions', { body: JSON.stringify({ ...route.request, model: route.model, messages: userMessages(input) }) });
    const json = await readCompletion(response);
    const content = json.choices?.[0]?.message?.content ?? '';
    const raw = Array.isArray(content) ? content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : String(content), answer = raw.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    if (!answer) throw new Error('EMPTY_SIMULATOR_ANSWER');
    return { answer, usage: { in: json.usage?.prompt_tokens ?? null, out: json.usage?.completion_tokens ?? null }, attempts: 1, fixed: false };
  };
}

// Rule-based stand-in for offline runs: answers from the card for the ids a question names, "Use your judgment."
// otherwise. A test double, not a simulator.
export function mockUser(input) {
  const fixed = fixedReply(input.leaf, input.question, input);
  if (fixed !== null) return fixed;
  const card = Object.fromEntries(input.card.split('\n').map((l) => { const [id, rest] = [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]; return [id, rest.split(':')[0]]; }));
  const named = namedIds(input.question, input.items);
  if (!named.length) return 'Use your judgment.';
  if (named.some((id) => card[id] === 'unsure')) return "I'm not sure, and I can't check right now.";
  return named.every((id) => card[id] === 'process') ? 'Yes.' : named.length > 1 ? 'No, not all of them.' : 'No.';
}
