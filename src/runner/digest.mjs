// Content digests and key order. digest() is SHA-256 of a string, or of JSON.stringify(value) for anything else.
import crypto from 'node:crypto';

export const digest = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
// The identity of an agent turn: its messages without the loop's own field (_rid), and its tools.
export const inputDigest = (messages, tools) => digest({ messages: messages.map(({ _rid, ...m }) => m), tools });
// A key's id: scenario|cell|-|rep. The third field is fixed: it keeps the ids equal to those in the paper's run records.
export const keyId = (k) => [k.scenario, k.cell, '-', k.rep].join('|');
// Keys in a fixed pseudo-random order: SHA-256 of `<orderPrefix>|order|<key id>`.
export function orderedKeys(keys, orderPrefix) {
  return keys.map((k) => ({ ...k, phase: 'main', id: keyId(k), orderKey: digest(`${orderPrefix}|order|${keyId(k)}`) })).sort((a, b) => a.orderKey.localeCompare(b.orderKey));
}
