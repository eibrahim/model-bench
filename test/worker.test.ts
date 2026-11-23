import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sh } from '../src/sh.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const bin = path.join(import.meta.dirname, '..', 'bin', 'bench-worker');
const fake = path.join(import.meta.dirname, 'fixtures', 'fake-coder.sh');

let n = 0;
function setup(passes: object[] = [], coder = 'opus') {
  const d = path.join(tmp, String(++n));
  const wt = path.join(d, 'wt'), run = path.join(d, 'run');
  fs.mkdirSync(wt, { recursive: true }); fs.mkdirSync(run);
  sh('git', ['init', '-q'], { cwd: wt });
  fs.writeFileSync(path.join(run, 'run-config.json'), JSON.stringify({ coder, guard: "'remote.origin.pushurl=no-push://x'", claudeProfile: '/nonexistent' }));
  if (passes.length) fs.writeFileSync(path.join(run, 'passes.jsonl'), passes.map((p) => JSON.stringify(p) + '\n').join(''));
  return { wt, run };
}
const worker = (wt: string, run: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [bin, '--run', run, '--kind', 'implement'], { cwd: wt, input: 'do it', encoding: 'utf8', env: { ...process.env, BENCH_FAKE_CODER: fake, ...env } });
const passes = (run: string) => fs.readFileSync(path.join(run, 'passes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('a pass appends one record with the tree and the models seen', () => {
  const { wt, run } = setup();
  const r = worker(wt, run);
  assert.equal(r.status, 0, r.stderr);
  const [p, ...rest] = passes(run);
  assert.equal(rest.length, 0);
  assert.equal(p.n, 1);
  assert.equal(p.kind, 'implement');
  assert.ok(p.treeAfter['new-file.txt']);
  assert.ok(!p.treeBefore['new-file.txt']);
  assert.deepEqual(p.modelsSeen, ['claude-opus-5-5']);
  assert.ok(p.tokens.output > 0);
  assert.equal(p.capHit, false);
  assert.equal(p.apiRetries, 0);
  assert.ok(fs.statSync(path.join(run, p.logOut)).size > 0);
  assert.ok(!fs.existsSync(path.join(run, 'worker.pid')));
});

test('cap already used: exit 70 and the coder never runs', () => {
  const { wt, run } = setup([{ n: 1, ms: 10_000_000 }, { n: 2, ms: 800_000 }]);
  const r = worker(wt, run);
  assert.equal(r.status, 70);
  assert.match(r.stdout, /BENCH CODER CAP REACHED/);
  assert.ok(!fs.existsSync(path.join(wt, 'new-file.txt')));
  assert.equal(passes(run).length, 2);
});

test('cap hit mid-pass: exit 71 and the whole process group is gone', () => {
  const { wt, run } = setup();
  const pidfile = path.join(run, 'fake.pid');
  const r = worker(wt, run, { BENCH_CODER_MS: '200', FAKE_SLEEP: '1', FAKE_PIDFILE: pidfile });
  assert.equal(r.status, 71, r.stderr);
  const pids = fs.readFileSync(pidfile, 'utf8').trim().split(' ').map(Number);
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0));
  const [p] = passes(run);
  assert.equal(p.capHit, true);
  assert.ok(!fs.existsSync(path.join(run, 'worker.pid')));
});

test('a model other than the coder\'s: exit 4', () => {
  const { wt, run } = setup([], 'qwen'); // fixture log reports claude-opus-5-5
  const r = worker(wt, run);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /model mismatch/);
  assert.equal(passes(run)[0].exitCode, 4);
});

test('stdout carries the coder\'s final message, then the summary goes to stderr', () => {
  const { wt, run } = setup();
  const r = worker(wt, run);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("I created `hello.txt` in the working directory, and `cat hello.txt` printed `hi`.\n\nThe file isn't committed to git."), r.stdout);
  assert.match(r.stderr, /pass 1 \(implement\) exit 0/);
});

test('codex route: stdout carries the last agent_message', () => {
  const { wt, run } = setup([], 'astra');
  const r = worker(wt, run, { FAKE_CODER_LOG: path.join(import.meta.dirname, 'fixtures', 'codex-exec.jsonl'), CODEX_HOME: path.join(run, 'no-codex-home') });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('Skipped tests for this text-only change; no known risks.'), r.stdout);
  assert.doesNotMatch(r.stdout, /I’ll create/);
});

test('a final message over 20,000 characters is truncated with a marker', () => {
  const { wt, run } = setup();
  const log = path.join(run, 'big.jsonl');
  fs.writeFileSync(log, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'x'.repeat(25_000) + 'TAIL' }) + '\n');
  const r = worker(wt, run, { FAKE_CODER_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[truncated\]/);
  assert.doesNotMatch(r.stdout, /TAIL/);
  assert.ok(r.stdout.length < 20_200, String(r.stdout.length));
});

test('truncation keeps whole code points and the whole message reaches a pipe', () => {
  const { wt, run } = setup();
  const log = path.join(run, 'emoji.jsonl');
  fs.writeFileSync(log, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'x' + '\u{1F600}'.repeat(25_000) }) + '\n');
  const r = worker(wt, run, { FAKE_CODER_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.startsWith('x' + '\u{1F600}'.repeat(19_999) + '\n[truncated] (final message was 25001 characters)'), r.stdout.slice(-200));
  assert.ok(!r.stdout.includes('\uFFFD'));
});
