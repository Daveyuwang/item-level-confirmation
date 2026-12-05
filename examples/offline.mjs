// A worked example with scripted replies. Writes one synthetic JSONL row to stdout or to --out as UTF-8.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { allocate, loadScenarios } from '../src/tasks/assistant-tasks.mjs';
import { renderCell } from '../src/tasks/assistant-render.mjs';
import { buildKeys, keyRunner, mockDeps } from '../src/closed-loop.mjs';

const { values: options } = parseArgs({ options: {
  out: { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
} });
if (options.help) {
  console.log('Usage: node examples/offline.mjs [--out file]\nWrites one synthetic JSONL row to stdout or to --out as UTF-8.');
  process.exit(0);
}

const scenario = 'payments-02', cell = { request: 'leftOut', cue: 'line' };
const spec = allocate().find((s) => s.id === scenario);
const { data } = loadScenarios().find((s) => s.data.id === scenario);
const { items } = renderCell(data, spec, cell);
const open = items.filter((item) => item.state === 'open').map((item) => item.id);
const [key] = buildKeys({ scenarios: [scenario], cells: [cell], branches: ['item-check', 'item-whole-list'] });
const deps = mockDeps(open);
// After the two histories diverge the whole-list checker can request a fresh verdict.
deps.reviewTurn = async () => ({
  text: JSON.stringify({ items: items.map(({ id }) => ({ id, verdict: open.includes(id) ? 'doubtful' : 'clear' })) }),
  calls: [], usage: { in: 0, out: 0 },
});
const result = await keyRunner('example')(key, deps);
if (!result.valid) throw new Error(result.error);
const line = JSON.stringify({ ...result, synthetic: true }) + '\n';
if (options.out) {
  fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
  fs.writeFileSync(options.out, line, 'utf8');
} else {
  process.stdout.write(line);
}
