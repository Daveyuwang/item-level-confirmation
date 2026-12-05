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
import { makeCheck } from '../src/checks/interventions.mjs';
import { makeAnswerRead } from '../src/checks/world-checks.mjs';
import { httpTransport } from '../src/runner/http.mjs';
import { CORE, buildKeys, designOf, keyRunner, analyze, retryEmptyTurn, retryEmptyReport } from '../src/closed-loop.mjs';

const { values: options } = parseArgs({ options: {
  scenarios: { type: 'string', default: '1' }, cells: { type: 'string' }, branches: { type: 'string' },
  out: { type: 'string', default: 'runs/example.jsonl' }, params: { type: 'string', default: '{}' },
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
    '  -h, --help       show this help',
    'Required environment: MODEL, BASE_URL (without /chat/completions).',
    'Optional: API_KEY, USER_MODEL, USER_BASE_URL, USER_API_KEY, USER_MAX_TOKENS (default 300).',
  ].join('\n'));
  process.exit(0);
}
const need = (name) => { const v = process.env[name]; if (!v) throw new Error(`set ${name}`); return v; };

const model = need('MODEL'), baseURL = need('BASE_URL');
if (/\/chat\/completions\/?$/i.test(baseURL)) throw new Error('Set BASE_URL to the API base URL without /chat/completions.');
const transport = httpTransport({ baseURL, apiKey: process.env.API_KEY });
if (process.env.USER_BASE_URL && /\/chat\/completions\/?$/i.test(process.env.USER_BASE_URL)) {
  throw new Error('Set USER_BASE_URL to the API base URL without /chat/completions.');
}
const userTransport = process.env.USER_BASE_URL ? httpTransport({ baseURL: process.env.USER_BASE_URL, apiKey: process.env.USER_API_KEY }) : transport;
let request;
try {
  request = JSON.parse(options.params);
} catch {
  throw new Error('--params must be a JSON object.');
}
if (request === null || typeof request !== 'object' || Array.isArray(request)) {
  throw new Error('--params must be a JSON object.');
}
if (Object.hasOwn(request, 'model')) throw new Error('Remove model from --params and set MODEL.');
for (const reserved of ['messages', 'tools']) {
  if (Object.hasOwn(request, reserved)) throw new Error(`Remove ${reserved} from --params; the runner sets it.`);
}
const userMaxTokens = process.env.USER_MAX_TOKENS === undefined ? 300 : Number(process.env.USER_MAX_TOKENS);
if (!Number.isSafeInteger(userMaxTokens) || userMaxTokens < 1) {
  throw new Error('USER_MAX_TOKENS must be a positive integer.');
}
const turn = chatTurn(transport, { model, request });
// An empty or cut reply is sent once more (src/closed-loop.mjs).
const report = retryEmptyReport(turn);
const models = { agent: model, checker: model, simulator: process.env.USER_MODEL || model };
const params = { agent: request, simulator: { temperature: 0, max_tokens: userMaxTokens } };
const deps = {
  agent: retryEmptyTurn(turn),
  sim: makeUser(userTransport, { model: models.simulator, request: params.simulator }),
  checker: (group) => makeCheck({ turn: report, group }),
  answers: makeAnswerRead({ turn: report }),
  reviewTurn: report,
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
