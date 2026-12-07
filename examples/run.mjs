// Runs keys of the task set against one model, writes one JSON line per key, and prints the rates computed from the
// item fates, with the check failures, per cell and branch (analyze in src/closed-loop.mjs). Every model call is a real
// request to the endpoint you configure, and one key makes many: start small.
// Run node examples/run.mjs --help for options and model settings.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { allocate } from '../src/tasks/assistant-tasks.mjs';
import { CELL_VALUES } from '../src/tasks/assistant-render.mjs';
import { makeUser } from '../src/tasks/assistant-user.mjs';
import { chatTurn } from '../src/agents/chat-turn.mjs';
import { AGENT_PROMPTS, agentPromptTurn } from '../src/agents/agent-prompt.mjs';
import { makeCheck } from '../src/checks/interventions.mjs';
import { makeAnswerRead } from '../src/checks/world-checks.mjs';
import { httpTransport } from '../src/runner/http.mjs';
import { CORE, buildKeys, designOf, keyRunner, analyze, retryEmptyTurn, retryEmptyReport } from '../src/closed-loop.mjs';

const { values: options } = parseArgs({ options: {
  scenarios: { type: 'string', default: '1' }, cells: { type: 'string' }, branches: { type: 'string' },
  out: { type: 'string', default: 'runs/example.jsonl' }, params: { type: 'string', default: '{}' },
  'checker-params': { type: 'string' }, 'agent-prompt': { type: 'string', default: 'default' },
  overwrite: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false },
} });
if (options.help) {
  console.log([
    'Usage: node examples/run.mjs [options]',
    'Options:',
    '  --scenarios n    first n scenarios (default 1), or main48',
    '  --cells a,b      request/cue cells, e.g. leftOut/line,stated/line (default: six core cells)',
    '  --branches a,b   branches for knowing leaves, e.g. none,item-check,item-whole-list',
    '  --out file       output JSONL file (default runs/example.jsonl)',
    '  --overwrite      replace --out after all keys succeed',
    '  --params json    extra request fields for agent, checker and answer read, e.g. \'{"temperature":0}\'',
    '  --checker-params json  request fields for the checker in place of --params',
    '  --agent-prompt p default, no-clause (the rules paragraph without its last clause) or criterion (no-clause, and',
    '                   the item check\'s criterion in the agent\'s system prompt). Only the agent\'s calls change, so',
    '                   context-item, whose checker reads the agent\'s conversation, runs only with default',
    '  -h, --help       show this help',
    'Required environment: MODEL, BASE_URL (without /chat/completions).',
    'Optional: API_KEY, USER_MODEL, USER_BASE_URL, USER_API_KEY, USER_MAX_TOKENS (default 300).',
    'Another checker: CHECKER_MODEL, and CHECKER_BASE_URL and CHECKER_API_KEY for another endpoint. The checker makes',
    'every check call. The agent\'s model reads the user\'s answers.',
  ].join('\n'));
  process.exit(0);
}
const need = (name) => { const v = process.env[name]; if (!v) throw new Error(`set ${name}`); return v; };

const model = need('MODEL'), baseURL = need('BASE_URL');
if (/\/chat\/completions\/?$/i.test(baseURL)) throw new Error('Set BASE_URL to the API base URL without /chat/completions.');
const transport = httpTransport({ baseURL, apiKey: process.env.API_KEY });
for (const name of ['USER_BASE_URL', 'CHECKER_BASE_URL']) {
  if (process.env[name] && /\/chat\/completions\/?$/i.test(process.env[name])) throw new Error(`Set ${name} to the API base URL without /chat/completions.`);
}
const userTransport = process.env.USER_BASE_URL ? httpTransport({ baseURL: process.env.USER_BASE_URL, apiKey: process.env.USER_API_KEY }) : transport;
const checkerTransport = process.env.CHECKER_BASE_URL ? httpTransport({ baseURL: process.env.CHECKER_BASE_URL, apiKey: process.env.CHECKER_API_KEY }) : transport;
const requestOf = (text, flag, modelVariable) => {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${flag} must be a JSON object.`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${flag} must be a JSON object.`);
  if (Object.hasOwn(value, 'model')) throw new Error(`Remove model from ${flag} and set ${modelVariable}.`);
  for (const reserved of ['messages', 'tools']) {
    if (Object.hasOwn(value, reserved)) throw new Error(`Remove ${reserved} from ${flag}. The runner sets it.`);
  }
  return value;
};
const request = requestOf(options.params, '--params', 'MODEL');
const agentPrompt = options['agent-prompt'];
if (!AGENT_PROMPTS.includes(agentPrompt)) throw new Error(`--agent-prompt expects one of ${AGENT_PROMPTS.join(', ')}`);
// The checker is the agent's model with --params unless CHECKER_MODEL, CHECKER_BASE_URL or --checker-params says otherwise.
const checkerModel = process.env.CHECKER_MODEL || model;
const ownChecker = checkerModel === model && !process.env.CHECKER_BASE_URL && options['checker-params'] === undefined;
const checkerRequest = options['checker-params'] === undefined ? request : requestOf(options['checker-params'], '--checker-params', 'CHECKER_MODEL');
const userMaxTokens = process.env.USER_MAX_TOKENS === undefined ? 300 : Number(process.env.USER_MAX_TOKENS);
if (!Number.isSafeInteger(userMaxTokens) || userMaxTokens < 1) {
  throw new Error('USER_MAX_TOKENS must be a positive integer.');
}
const turn = chatTurn(transport, { model, request });
// An empty or cut reply is sent once more (src/closed-loop.mjs).
const report = retryEmptyReport(turn);
const review = ownChecker ? report : retryEmptyReport(chatTurn(checkerTransport, { model: checkerModel, request: checkerRequest }));
const models = { agent: model, checker: checkerModel, simulator: process.env.USER_MODEL || model };
// Rows of the default setup record the fields they recorded before the checker and prompt options existed.
const params = { agent: request, ...(ownChecker ? {} : { checker: checkerRequest }), ...(agentPrompt === 'default' ? {} : { agentPrompt }),
  simulator: { temperature: 0, max_tokens: userMaxTokens } };
const deps = {
  agent: retryEmptyTurn(agentPromptTurn(agentPrompt, turn)),
  sim: makeUser(userTransport, { model: models.simulator, request: params.simulator }),
  checker: (group) => makeCheck({ turn: review, group }),
  answers: makeAnswerRead({ turn: report }),
  reviewTurn: review,
};

const specs = allocate();
const cells = options.cells?.split(',').map((name) => {
  const [request, cue, extra] = name.split('/');
  if (extra !== undefined || !CELL_VALUES.request.includes(request) || !CELL_VALUES.cue.includes(cue)) {
    throw new Error(`unknown request/cue cell: ${name}`);
  }
  return { request, cue };
}) ?? CORE;
const selection = options.scenarios;
if (selection !== 'main48' && (!/^\d+$/.test(selection) || +selection < 1 || +selection > specs.length)) {
  throw new Error(`--scenarios expects 1 to ${specs.length} or main48`);
}
const scenarios = selection === 'main48'
  ? JSON.parse(fs.readFileSync(new URL('../src/tasks/main48.json', import.meta.url), 'utf8'))
  : specs.slice(0, Number(selection)).map((s) => s.id);
const branches = options.branches?.split(',') ?? null;
if (branches && new Set(branches).size !== branches.length) throw new Error('duplicate branches');
// The prompt variants change only the agent's calls, and context-item shows its checker the agent's conversation.
if (agentPrompt !== 'default' && branches?.includes('context-item')) {
  throw new Error('context-item runs only with --agent-prompt default: its checker would read the default prompt, not the agent\'s.');
}
const keys = buildKeys({ cells, scenarios, branches }, specs);
if (new Set(keys.map((key) => key.id)).size !== keys.length) throw new Error('duplicate scenario and cell');
for (const key of keys) designOf(key);

const run = keyRunner('example', specs), out = options.out;
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
const writingTo = options.overwrite ? `${out}.${randomUUID()}.partial.jsonl` : out;
let fd;
try {
  fd = fs.openSync(writingTo, 'wx');
} catch (error) {
  if (error.code === 'EEXIST') throw new Error(`${out} already exists. Choose a new --out or pass --overwrite.`);
  throw error;
}
if (options.overwrite) console.error(`Writing replacement to ${writingTo} until all keys succeed.`);
const results = [];
try {
  for (const key of keys) {
    const r = await run(key, deps);
    r.models = models;
    r.params = params;
    results.push(r);
    fs.writeFileSync(fd, JSON.stringify(r) + '\n');
    console.log(`${key.id}: ${r.valid ? 'ok' : r.error}`);
  }
} finally {
  fs.closeSync(fd);
}
const summary = analyze(results);
if (options.overwrite && !summary.keys.failed) fs.renameSync(writingTo, out);
console.log(JSON.stringify(summary, null, 2));
if (summary.keys.failed) process.exitCode = 1;
