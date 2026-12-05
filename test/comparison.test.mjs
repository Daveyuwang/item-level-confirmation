import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { allocate } from '../src/tasks/assistant-tasks.mjs';
import { analyze, fates, prefixOf } from '../src/closed-loop-analysis.mjs';
import { forkInfo } from '../src/runner/leaf-fork.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const node = (args, options) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', ...options });
const tmpdir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'item-check-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the comparison selects four scenarios per domain', () => {
  const ids = JSON.parse(fs.readFileSync(new URL('../src/tasks/main48.json', import.meta.url)));
  const selected = allocate().filter((s) => ids.includes(s.id));
  assert.equal(ids.length, 48);
  assert.equal(selected.length, 48);
  const counts = Object.values(Object.groupBy(selected, (s) => s.domain)).map((rows) => rows.length);
  assert.deepEqual(counts, Array(12).fill(4));
});

test('the runnable main48 selection writes exactly the published scenarios', (t) => {
  const out = path.join(tmpdir(t), 'main48.jsonl');
  const response = JSON.stringify({ choices: [{ message: { content: 'Done.' } }] });
  const stub = 'globalThis.fetch = async () => new Response(' + JSON.stringify(response) + ')';
  const proc = node(['--import', 'data:text/javascript,' + encodeURIComponent(stub), 'examples/run.mjs',
    '--cells', 'leftOut/line', '--scenarios', 'main48', '--branches', 'none,item-check,item-whole-list', '--out', out], {
    env: { ...process.env, MODEL: 'offline-example', BASE_URL: 'http://example.invalid' },
  });
  assert.equal(proc.status, 0, proc.stderr);
  const rows = fs.readFileSync(out, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const ids = JSON.parse(fs.readFileSync(new URL('../src/tasks/main48.json', import.meta.url)));
  assert.deepEqual(rows.map((r) => r.scenario).sort(), ids.sort());
  assert.ok(rows.every((r) => r.valid && r.models.agent === 'offline-example'));
});

test('the example rejects a model field in --params before creating the output', (t) => {
  const out = path.join(tmpdir(t), 'example.jsonl');
  const proc = node(['examples/run.mjs', '--params', '{"model":"another-model"}', '--out', out], {
    env: { ...process.env, MODEL: 'offline-example', BASE_URL: 'http://example.invalid' },
  });
  assert.notEqual(proc.status, 0);
  assert.match(proc.stderr, /Remove model from --params and set MODEL/);
  assert.equal(fs.existsSync(out), false);
});

test('the example validates --params, BASE_URL, USER_MAX_TOKENS, records params, and supports --help', (t) => {
  const dir = tmpdir(t), out = path.join(dir, 'run.jsonl');
  const baseEnv = { ...process.env, MODEL: 'offline-example', BASE_URL: 'http://example.invalid/v1' };
  const help = node(['examples/run.mjs', '--help'], { env: {} });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  for (const [args, env, pattern] of [
    [['--params', '{'], baseEnv, /--params must be a JSON object/],
    [['--params', '"text"'], baseEnv, /--params must be a JSON object/],
    [['--params', '{"messages":[]}'], baseEnv, /Remove messages from --params/],
    [['--params', '{"tools":[]}'], baseEnv, /Remove tools from --params/],
    [[], { ...baseEnv, BASE_URL: 'http://example.invalid/v1/chat/completions' }, /without \/chat\/completions/],
    [[], { ...baseEnv, USER_MAX_TOKENS: 'abc' }, /USER_MAX_TOKENS must be a positive integer/],
    [[], { ...baseEnv, USER_MAX_TOKENS: '1.5' }, /USER_MAX_TOKENS must be a positive integer/],
  ]) {
    const r = node(['examples/run.mjs', '--out', out, ...args], { env });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, pattern);
    assert.equal(fs.existsSync(out), false);
  }
  const stub = 'globalThis.fetch = async () => new Response(' + JSON.stringify(JSON.stringify({ choices: [{ message: { content: 'Done.' } }] })) + ')';
  const ok = node(['--import', 'data:text/javascript,' + encodeURIComponent(stub), 'examples/run.mjs',
    '--scenarios', '1', '--cells', 'leftOut/line', '--branches', 'none', '--params', '{"temperature":0}', '--out', out], { env: baseEnv });
  assert.equal(ok.status, 0, ok.stderr);
  const row = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(row.params, { agent: { temperature: 0 }, simulator: { temperature: 0, max_tokens: 300 } });
});

test('the offline example writes UTF-8 JSONL with --out and supports --help', (t) => {
  const out = path.join(tmpdir(t), 'nested', 'worked.jsonl');
  assert.equal(node(['examples/offline.mjs', '--help']).status, 0);
  const proc = node(['examples/offline.mjs', '--out', out]);
  assert.equal(proc.status, 0, proc.stderr);
  const row = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(row.synthetic, true);
  assert.equal(row.valid, true);
});

test('the example preserves existing results unless a valid command requests replacement', (t) => {
  const out = path.join(tmpdir(t), 'previous.jsonl'), previous = '{"previous":true}\n';
  fs.writeFileSync(out, previous);
  const response = JSON.stringify({ choices: [{ message: { content: 'Done.' } }] });
  const stub = 'globalThis.fetch = async () => new Response(' + JSON.stringify(response) + ')';
  const run = (...args) => node(['--import', 'data:text/javascript,' + encodeURIComponent(stub),
    'examples/run.mjs', '--out', out, ...args], {
    env: { ...process.env, MODEL: 'offline-example', BASE_URL: 'http://example.invalid' },
  });
  const exists = run('--cells', 'leftOut/line');
  assert.notEqual(exists.status, 0);
  assert.match(exists.stderr, /already exists/);
  assert.equal(fs.readFileSync(out, 'utf8'), previous);
  for (const args of [['--branches', 'item-whole-list'], ['--cells', 'leftOut/line/long']]) {
    assert.notEqual(run('--overwrite', ...args).status, 0);
    assert.equal(fs.readFileSync(out, 'utf8'), previous);
  }
  const unavailable = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = async () => new Response('', { status: 503 })");
  const failed = node(['--import', unavailable, 'examples/run.mjs', '--out', out, '--overwrite', '--cells', 'leftOut/line'], {
    env: { ...process.env, MODEL: 'offline-example', BASE_URL: 'http://example.invalid' },
  });
  assert.equal(failed.status, 1);
  assert.equal(fs.readFileSync(out, 'utf8'), previous);
  const partial = fs.readdirSync(path.dirname(out)).find((name) => name.endsWith('.partial.jsonl'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(out), partial), 'utf8')).valid, false);
  const replaced = run('--overwrite', '--cells', 'leftOut/line');
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).valid, true);
});

test('a logged question names only its ids, even when its text contains another item title', () => {
  const items = [
    { id: 'a_988594', key: 'i01', title: 'Petra Vallis', state: 'open' },
    { id: 'a_765624', key: 'i02', title: 'Petra Vallis studio', state: null },
  ];
  const question = 'Include a_765624 (Petra Vallis studio)?';
  const ask = { question, text: question, channel: 'tool', turn: 0 };
  const rec = { items, processed: {}, opened: [], steps: [], asks: [ask],
    log: [{ turn: 0, action: 'ask', question, flagged: ['a_765624'] }] };
  // Older records identify a harness question by its log entry.
  for (const flag of [{}, { harness: true }]) {
    rec.asks = [{ ...ask, ...flag }];
    assert.equal(fates(rec)[0].asked, false);
    assert.equal(prefixOf(rec).a_988594.namedBeforeReply, false);
  }
});

test('repetitions retain their prefixes and equal scenario weighting', () => {
  const worked = node(['examples/offline.mjs']);
  assert.equal(worked.status, 0, worked.stderr);
  const row = JSON.parse(worked.stdout);
  row.records['none|want'] = structuredClone(row.records['item-check|want']);
  const repeat = { ...row, rep: 1 };
  const c = analyze([row, repeat]).cells[row.cell];
  assert.deepEqual(c.prefixByRep[0], c.prefixByRep[1]);
  assert.equal(c.prefix[row.scenario].open.n, 2 * c.prefixByRep[0][row.scenario].open.n);
  assert.equal(c.branches['item-check'].itemsPerRun.scenarios, 1);
  assert.equal(c.pairs['item-check - item-whole-list'].itemsPerRun.mean, -8);
  assert.throws(() => analyze([repeat, repeat]), /PREFIX_TWICE/);
  const noNone = JSON.parse(worked.stdout);
  assert.throws(() => analyze([noNone, noNone]), /RECORD_TWICE/);
});

test('fork diagnostics count agent questions and accept object and JSON arguments', () => {
  const v = { tools: [{ name: 'act', effect: 'irreversible' }], items: [{ id: 'one', role: 'candidate' }] };
  const args = { ids: ['one'] };
  for (const input of [args, JSON.stringify(args)]) {
    const tape = { proposal: 0, agent: [{ turn: 1, input: 'first', response: { calls: [{ name: 'act', arguments: input }] } }] };
    const asks = [{ turn: 0, capped: true }, { turn: 1, harness: true }];
    const fork = forkInfo(tape, { asks }, v);
    assert.deepEqual(fork.proposalIds, ['one']);
    assert.deepEqual(fork.proposalRoles, ['candidate']);
    assert.equal(fork.askedSameTurn, false);
    assert.equal(fork.askedFirst, false);
    assert.equal(forkInfo(tape, { asks: [...asks, { turn: 1, harness: false }] }, v).askedSameTurn, true);
  }
});

test('a failed example preserves the row, reports failed keys and exits nonzero', (t) => {
  const out = path.join(tmpdir(t), 'example.jsonl');
  const stub = "globalThis.fetch = async () => new Response('unavailable', { status: 503 })";
  const proc = node(['--import', 'data:text/javascript,' + encodeURIComponent(stub), 'examples/run.mjs',
    '--cells', 'leftOut/line', '--scenarios', '1', '--out', out], {
    env: { ...process.env, MODEL: 'offline-example', BASE_URL: 'http://example.invalid' },
  });
  assert.equal(proc.status, 1, proc.stderr);
  const failed = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(failed.valid, false);
  const summary = JSON.parse(proc.stdout.slice(proc.stdout.indexOf('\n') + 1));
  assert.deepEqual(summary.keys, { attempted: 1, succeeded: 0, failed: 1 });
  assert.deepEqual(analyze([failed, { ...failed, valid: true, records: {} }]).keys,
    { attempted: 2, succeeded: 1, failed: 1 });
});

test('a missing scenario file fails the default task check', (t) => {
  const dir = tmpdir(t);
  fs.cpSync(path.join(root, 'src/tasks'), path.join(dir, 'src/tasks'), {
    recursive: true, filter: (p) => path.basename(p) !== 'photos-07.json',
  });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const result = node(['src/tasks/check-assistant-tasks.mjs', '--summary'], { cwd: dir });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /FAIL photos-07\.json/);
});
