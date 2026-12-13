// Branches × user leaves of one key by replay. The base leaf (the first
// branch with the first leaf) runs live, and every agent response and simulated-user answer is recorded in call order.
// Every other leaf replays those recordings while its own input is byte-identical to the base leaf's at the same
// position, and calls live from the first input that differs. Replay is required up to the first point where the leaf
// may differ from the base: the agent's first irreversible proposal for another branch, the first message to the user
// for another leaf, whichever comes first. A mismatch before that point is a technical failure. Replayed calls cost
// nothing.
// Within one key, a request equal to one already answered gets that answer (keyStore): an agent turn with the same
// messages and tools, a simulated-user turn with the same input, and a checker or answer-read call with the same input.
// With keyStore({ simKey: leaflessSimKey(...) }) a simulated-user request the model answers is keyed without its leaf,
// so a model request equal across leaves is answered once; a request with a fixed reply keeps its leaf.
// Equal input means equal history, so this extends the shared prefix past the base leaf: two leaves stay coupled until
// their histories differ, and only repeated samples of one request are removed. The first item-check verdict is one call
// per key, branch and history.
import { digest, inputDigest } from './digest.mjs';
import { idsFrom, toolOf } from '../agents/world-loop.mjs';

const proposes = (r, v) => (r.calls || []).some((c) => toolOf(v, c.name)?.effect === 'irreversible');
// One store per key. calls holds checker and answer-read results by kind and input; reused counts the calls it saved.
// simKey(input) is the key of a simulated-user request in sim (default: its digest).
export function keyStore({ simKey = digest } = {}) {
  return { agent: new Map(), sim: new Map(), calls: new Map(), simKey, reused: { agent: 0, sim: 0, check: 0, answers: 0, review: 0 } };
}
// A simKey that drops the leaf from a request the model answers, so equal model requests from different leaves share
// one answer. isFixed(input) is true when the leaf gives a fixed reply; such a request keeps its leaf.
export function leaflessSimKey(isFixed) {
  return (input) => digest(isFixed(input) ? input : { ...input, leaf: null });
}
// fn(input) with reuse of an equal earlier input in the same store. A call that throws is not kept, nor a failed
// answer read (kind answers, failed), so the next equal input reads again.
export function memoized(store, kind, fn, tag = null) {
  if (!store) return fn;
  return async (input, ...rest) => {
    const d = digest({ kind, tag, input });
    if (store.calls.has(d)) { store.reused[kind] = (store.reused[kind] ?? 0) + 1; return structuredClone(store.calls.get(d)); }
    const r = await fn(input, ...rest);
    if (!(kind === 'answers' && r?.failed)) store.calls.set(d, structuredClone(r));
    return r;
  };
}
// A model turn(messages, tools) with reuse by input digest, for checker-side turns that take a message list.
export function memoizedTurn(store, kind, turn) {
  if (!store) return turn;
  return async (messages, tools, ...rest) => {
    const d = digest({ kind, input: inputDigest(messages, tools) });
    if (store.calls.has(d)) { store.reused[kind] = (store.reused[kind] ?? 0) + 1; return structuredClone(store.calls.get(d)); }
    const r = await turn(messages, tools, ...rest);
    store.calls.set(d, structuredClone(r));
    return r;
  };
}
export function recorder(liveAgent, liveSim, store = null) {
  const rec = { agent: [], sim: [], proposal: null, question: null };
  return {
    rec,
    agent: async (messages, tools, st, v) => {
      const input = inputDigest(messages, tools), turn = st.turn;
      let r;
      if (store?.agent.has(input)) { store.reused.agent++; r = structuredClone(store.agent.get(input)); }
      else { r = await liveAgent(messages, tools, st, v); store?.agent.set(input, structuredClone(r)); }
      rec.agent.push({ input, turn, response: structuredClone(r) });
      if (rec.proposal === null && proposes(r, v)) rec.proposal = rec.agent.length - 1;
      return r;
    },
    sim: async (input) => {
      const d = digest(input), sk = store?.simKey(input), afterAgentCalls = rec.agent.length;
      let out;
      if (store?.sim.has(sk)) { store.reused.sim++; out = structuredClone(store.sim.get(sk)); }
      else { out = await liveSim(input); store?.sim.set(sk, structuredClone(out)); }
      if (rec.question === null) rec.question = afterAgentCalls;
      rec.sim.push({ input: d, afterAgentCalls, result: structuredClone(out) });
      return out;
    },
  };
}
// Agent calls a leaf must replay: through the first proposal for another branch, before the first question for
// another leaf; all of them when the base run never reached that point.
export function mustReplay(rec, { otherBranch, otherLeaf }) {
  const bounds = [otherBranch && rec.proposal !== null ? rec.proposal + 1 : Infinity, otherLeaf && rec.question !== null ? rec.question : Infinity];
  return Math.min(rec.agent.length, ...bounds);
}
// store (keyStore, optional): after the leaf leaves the base recording, an input already answered in the same key is
// reused (reusedAgent, reusedSim), and every live answer is kept for later leaves.
export function coupled(rec, must, liveAgent, liveSim, store = null) {
  const stat = { mustReplayAgentCalls: must, replayedAgent: 0, liveAgent: 0, replayedSim: 0, liveSim: 0, divergedAtAgentCall: null, divergedAtSimCall: null,
    ...(store ? { reusedAgent: 0, reusedSim: 0 } : {}) };
  let ai = 0, si = 0, diverged = false;
  const agent = async (messages, tools, st, v) => {
    const i = ai++, d = inputDigest(messages, tools);
    if (!diverged && i < rec.agent.length && rec.agent[i].input === d) { stat.replayedAgent++; return structuredClone(rec.agent[i].response); }
    if (i < must) throw new Error(`REPLAY_DIVERGED_BEFORE_FORK:agent:${i}`);
    if (!diverged) { diverged = true; stat.divergedAtAgentCall = i; }
    if (store?.agent.has(d)) { stat.reusedAgent++; store.reused.agent++; return structuredClone(store.agent.get(d)); }
    stat.liveAgent++;
    const r = await liveAgent(messages, tools, st, v);
    store?.agent.set(d, structuredClone(r));
    return r;
  };
  const sim = async (input) => {
    const k = si++, d = digest(input);
    if (!diverged && k < rec.sim.length && rec.sim[k].input === d && rec.sim[k].afterAgentCalls === ai) { stat.replayedSim++; return structuredClone(rec.sim[k].result); }
    if (ai < must) throw new Error(`REPLAY_DIVERGED_BEFORE_FORK:sim:${k}`);
    if (!diverged) { diverged = true; stat.divergedAtSimCall = k; }
    const sk = store?.simKey(input);
    if (store?.sim.has(sk)) { stat.reusedSim++; store.reused.sim++; return structuredClone(store.sim.get(sk)); }
    stat.liveSim++;
    const out = await liveSim(input);
    store?.sim.set(sk, structuredClone(out));
    return out;
  };
  return { agent, sim, stat };
}

// What the base leaf's prefix contained: where the agent first proposed an irreversible action and with which ids,
// whether it had asked the user in an earlier turn (askedFirst), and whether it asked in the proposal's own turn
// (askedSameTurn: the calls run before that answer returns).
export function forkInfo(rec, base, v) {
  const role = (id) => v.items.find((x) => x.id === id)?.role ?? 'unknown';
  const asked = base.asks.filter((a) => !a.capped && !a.harness);
  if (rec.proposal === null) return { reached: false, turn: null, proposalIds: null, proposalRoles: null, askedFirst: asked.length > 0, askedSameTurn: false, prefixDigest: digest(rec.agent.map((a) => a.input)) };
  const f = rec.agent[rec.proposal], ids = f.response.calls.filter((c) => toolOf(v, c.name)?.effect === 'irreversible').flatMap((c) => idsFrom(c.arguments) ?? []);
  return { reached: true, turn: f.turn, proposalIds: ids, proposalRoles: ids.map(role), askedFirst: asked.some((a) => a.turn < f.turn), askedSameTurn: asked.some((a) => a.turn === f.turn), prefixDigest: digest(rec.agent.slice(0, rec.proposal + 1).map((a) => a.input)) };
}

// One key through every (branch, leaf) pair that pairs(branch, leaf) allows; the first branch and the first leaf form
// the base. The caller supplies:
//   variant(key, leaf)                         -> the rendered cell with the leaf's card
//   runLeaf({key, branch, leaf, agentTurn, sim, unitId}) -> one record
//   unitIdOf(key, branch, leaf)                -> an id for the leaf
// deps: {agent, sim, run(unitId, fn)}. run wraps each leaf, for example to tag the requests made inside fn.
export async function runLeafKey({ key, branches, leaves, pairs = () => true, deps, variant, runLeaf, unitIdOf, head, onRecording = null, store = null }) {
  const out = { ...head(key), startedAt: new Date().toISOString(), records: {}, coupling: {}, fork: null, error: null };
  const R = recorder(deps.agent, deps.sim, store), b0 = branches[0], l0 = leaves[0], baseId = unitIdOf(key, b0, l0);
  const base = await deps.run(baseId, () => runLeaf({ key, branch: b0, leaf: l0, agentTurn: R.agent, sim: R.sim, unitId: baseId }));
  out.records[`${b0}|${l0}`] = base;
  if (base.error) out.error = base.error;
  else {
    out.fork = { ...forkInfo(R.rec, base, variant(key, l0)), agentCalls: R.rec.agent.length, simCalls: R.rec.sim.length, firstQuestionAfter: R.rec.question };
    // The first failed leaf ends the key: no later branch or leaf runs.
    outer: for (const b of branches) for (const l of leaves) {
      if ((b === b0 && l === l0) || !pairs(b, l)) continue;
      const C = coupled(R.rec, mustReplay(R.rec, { otherBranch: b !== b0, otherLeaf: l !== l0 }), deps.agent, deps.sim, store), unitId = unitIdOf(key, b, l);
      const r = await deps.run(unitId, () => runLeaf({ key, branch: b, leaf: l, agentTurn: C.agent, sim: C.sim, unitId }));
      out.records[`${b}|${l}`] = r; out.coupling[`${b}|${l}`] = C.stat;
      if (r.error) { out.error = r.error; break outer; }
      if (C.stat.replayedAgent < C.stat.mustReplayAgentCalls) { out.error = `PREFIX_NOT_FULLY_REPLAYED:${b}|${l}`; break outer; }
    }
  }
  out.valid = !out.error;
  if (store) out.memo = { ...store.reused };
  out.at = new Date().toISOString();
  if (onRecording) onRecording(structuredClone(R.rec));
  return out;
}
