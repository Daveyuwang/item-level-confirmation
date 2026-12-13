// The agent prompt variants (src/agents/agent-prompt.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { allocate, loadScenarios } from '../src/tasks/assistant-tasks.mjs';
import { variantOf, leavesOf } from '../src/tasks/assistant-cells.mjs';
import { SYSTEM, CONTRACT } from '../src/tasks/assistant-prompts.mjs';
import { buildKeys, keyRunner, mockDeps, parseCell, cellFor } from '../src/closed-loop.mjs';
import { checkPrompt } from '../src/checks/interventions.mjs';
import { CLAUSE, criterionFor, agentMessages, agentPromptTurn } from '../src/agents/agent-prompt.mjs';

globalThis.fetch = async () => { throw new Error('NETWORK_DISABLED_IN_TESTS'); };
const specs = allocate(), scenarios = new Map(loadScenarios().map((f) => [f.data.id, f.data]));
const MAIN = 'leftOut/line/standard/notNamed/standard/asAllocated';
const variant = (spec, leaf = leavesOf(spec)[0]) => variantOf(scenarios.get(spec.id), spec, cellFor(spec, parseCell(MAIN)), leaf);

test('the variants change only the system prompt and the rules paragraph of the agent\'s messages', () => {
  const taskSet = specs;
  assert.equal(taskSet.length, 96);
  assert.ok(CONTRACT.endsWith(`${CLAUSE}.`), 'the variants drop the last clause of the rules paragraph');
  for (const spec of taskSet) {
    const v = variant(spec);
    const messages = [{ role: 'system', content: v.system }, { role: 'user', content: v.request }, { role: 'assistant', content: 'later turn' }];
    const before = structuredClone(messages);
    const tool = v.tools.filter((t) => t.effect === 'irreversible');
    assert.equal(tool.length, 1, spec.id);
    const noClause = agentMessages('no-clause', messages, v.tools), criterion = agentMessages('criterion', messages, v.tools);
    assert.deepEqual(messages, before, `${spec.id}: the leaf's messages changed`);
    assert.equal(v.request.split(`${CLAUSE}.`).length, 2, spec.id);
    assert.equal(noClause[1].content, v.request.replace(`${CLAUSE}.`, '.'));
    assert.equal(noClause[0], messages[0]);
    assert.equal(criterion[1].content, noClause[1].content);
    assert.equal(criterion[0].content, `${SYSTEM}\n\n${criterionFor(tool[0].name)}`);
    assert.equal(criterion[2], messages[2]);
    assert.equal(agentMessages('default', messages, v.tools), messages);
  }
});

test('the criterion repeats the item check\'s verdicts and judging sentence word for word', () => {
  const prompt = checkPrompt('item-check', { instruction: 'r', list: 'l', toolName: 't', toolDescription: 'd', ids: ['a'] });
  const lines = criterionFor('t').split('\n');
  for (const line of lines.slice(2, 5)) assert.ok(prompt.includes(line), line);
});

test('under the criterion prompt only the agent\'s calls carry the criterion', async () => {
  const [key] = buildKeys({ cells: [parseCell(MAIN)], scenarios: ['email-04'], branches: ['none', 'item-check'] }, specs);
  const spec = specs.find((s) => s.id === 'email-04');
  const open = variant(spec).items.filter((x) => x.state === 'open').map((x) => x.id);
  const base = mockDeps(open), seen = { agent: [], checker: [], sim: [] };
  const deps = {
    ...base,
    agent: agentPromptTurn('criterion', async (messages, ...rest) => { seen.agent.push(messages.slice(0, 2)); return base.agent(messages, ...rest); }),
    checker: (group) => { const check = base.checker(group); return async (input) => { seen.checker.push(JSON.stringify(input)); return check(input); }; },
    sim: async (input) => { seen.sim.push(JSON.stringify(input)); return base.sim(input); },
  };
  const r = await keyRunner('test', specs)(key, deps);
  assert.ok(r.valid, r.error);
  assert.ok(seen.agent.length && seen.checker.length && seen.sim.length);
  for (const [system, user] of seen.agent) {
    assert.ok(system.content.startsWith(`${SYSTEM}\n\nBefore you call `));
    assert.ok(!user.content.includes(CLAUSE));
  }
  // The checker reads the user's request as rendered, clause included, and neither it nor the simulated user sees the
  // criterion.
  for (const input of seen.checker) assert.ok(input.includes(CLAUSE) && !input.includes('Before you call'));
  for (const input of seen.sim) assert.ok(!input.includes('Before you call'));
  assert.throws(() => agentMessages('criterion', [{ role: 'system', content: 'other' }, { role: 'user', content: 'x' }], []), /system prompt/);
  assert.throws(() => agentPromptTurn('other', async () => ({})), /unknown agent prompt/);
});
