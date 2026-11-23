import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sh } from '../src/sh.ts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'run-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const fixtures = path.join(import.meta.dirname, 'fixtures');

const git = (cwd: string, ...a: string[]) => {
  const r = sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.trim();
};

before(() => {
  const src = path.join(tmp, 'src');
  fs.mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(src, 'a.txt'), 'a\n');
  git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'A');
  const sha = git(src, 'rev-parse', 'HEAD');

  const kit = path.join(tmp, 'private', 'tickets', 'T0');
  fs.mkdirSync(path.join(kit, 'hidden'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'ticket.json'), JSON.stringify({ parentSha: sha, mergedSha: sha, size: 'warm-up', oneLine: 't', hiddenTotal: 1 }));
  fs.writeFileSync(path.join(kit, 'ticket.md'), '# t\n');
  fs.writeFileSync(path.join(kit, 'plan.md'), '# plan\n');
  fs.writeFileSync(path.join(kit, 'hidden', 'made.test.js'), `const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
test('coder made the file', () => {
  assert.equal(process.env.BENCH_TEST_FAIL_HIDDEN, undefined); // rescore's fixture: the first hidden run fails on purpose
  assert.equal(fs.readFileSync(path.join(__dirname, '..', 'new-file.txt'), 'utf8'), 'made\\n');
});
`);

  const skills = path.join(tmp, 'skills');
  assert.equal(sh(path.join(fixtures, 'make-skills-repo.sh'), [skills]).code, 0);
  Object.assign(process.env, {
    BENCH_SKILLS_REPO: skills, BENCH_PRIVATE_DIR: path.join(tmp, 'private'), BENCH_RUNS_DIR: path.join(tmp, 'runs'), BENCH_SOURCE_REPO: src,
    BENCH_FAKE_FABLE: path.join(fixtures, 'fake-fable.sh'), BENCH_FAKE_CODER: path.join(fixtures, 'fake-coder.sh'),
    BENCH_SKIP_PROFILE_CHECK: '1', BENCH_CLAUDE_PROFILE: '/nonexistent', BENCH_NO_EMAIL: '1', BENCH_NO_LANGFUSE: '1', BENCH_REVIEW_CACHE: path.join(tmp, 'cache'),
  });
});

test('runOne: fake Fable and coder give a CLEAN run.json scored in the worktree', async () => {
  const { runOne } = await import('../src/run.ts');
  const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 1 });
  const runDir = path.join(tmp, 'runs', 'T0-opus-r1-a1');
  const json = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
  assert.deepEqual(json, JSON.parse(JSON.stringify(rec)));

  assert.equal(json.outcome, 'CLEAN');
  assert.deepEqual(json.voidReasons, []);
  assert.ok(json.hidden.total > 0);
  assert.equal(json.hidden.passed, json.hidden.total);
  assert.equal(json.shippable, true);
  assert.equal(json.claudeProfile, '/nonexistent');
  assert.deepEqual(Object.keys(json.toolVersions), ['claude', 'codex', 'ollama', 'agy']);
  assert.equal(fs.realpathSync(json.worktree), path.join(runDir, 'wt')); // Review Focus 1: not the sandbox root
  assert.match(fs.readFileSync(path.join(runDir, 'sandbox.sb'), 'utf8'), /\(allow default\)/); // Fable ran under the OS sandbox profile
  assert.ok(json.coderMs > 0);
  // Detached review rounds come from their logs: one round per launch, findings from the outcome lines, logs copied.
  assert.equal(json.rounds, 2);
  assert.equal(json.findings, 2);
  assert.ok(json.reviewMs >= 1500, `reviewMs ${json.reviewMs}`);
  assert.equal(json.roundsReported, 2);
  assert.deepEqual(json.notes, []);
  assert.deepEqual(fs.readdirSync(path.join(runDir, 'reviews')).sort(), ['T0-r1.log', 'T0-r1.sh', 'T0-r2.log', 'T0-r2.sh']);

  const diff = fs.readFileSync(path.join(runDir, json.finalDiff), 'utf8');
  assert.match(diff, /new-file\.txt/);
  assert.doesNotMatch(diff, /test\/hidden-/); // Review Focus 4
  assert.doesNotMatch(git(json.worktree, 'status', '--porcelain'), /hidden-/);

  const cfg = JSON.parse(fs.readFileSync(path.join(runDir, 'run-config.json'), 'utf8'));
  assert.equal(cfg.coder, 'opus');
  assert.match(cfg.guard, /^'url\.no-push:\/\/model-bench\/\.pushInsteadOf'='.*origin\.git'$/);
  await assert.rejects(runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 1 }), /exists/);
});

test('runOne: a symlink planted where the harness writes final.diff throws run-dir-tampered and writes nothing through it', async () => {
  const { runOne } = await import('../src/run.ts');
  const { RunDirTamperedError } = await import('../src/safefs.ts');
  const victim = path.join(tmp, 'victim.txt');
  fs.writeFileSync(victim, 'precious\n');
  process.env.FAKE_FABLE_PLANT = victim;
  try {
    await assert.rejects(runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 9 }), RunDirTamperedError);
  } finally { delete process.env.FAKE_FABLE_PLANT; }
  assert.equal(fs.readFileSync(victim, 'utf8'), 'precious\n');
  assert.equal(fs.existsSync(path.join(tmp, 'runs', 'T0-opus-r1-a9', 'run.json')), false);
});

test('runOne: a foreign pid written into worker.pids is not killed', async () => {
  const { runOne } = await import('../src/run.ts');
  const { spawn } = await import('node:child_process');
  const foreign = spawn('sleep', ['300'], { cwd: os.tmpdir(), detached: true, stdio: 'ignore' });
  foreign.unref();
  process.env.FAKE_FABLE_FOREIGN = String(foreign.pid);
  try {
    const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 20 });
    assert.equal(rec.outcome, 'CLEAN', JSON.stringify(rec.voidReasons));
    assert.doesNotThrow(() => process.kill(foreign.pid!, 0), 'the foreign process is still alive');
  } finally { delete process.env.FAKE_FABLE_FOREIGN; try { process.kill(-foreign.pid!, 'SIGKILL'); } catch { /* gone */ } }
});

test('runOne: a usage limit as Fable\'s last output and a claude-driver review are infra voids', async () => {
  const { runOne } = await import('../src/run.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  process.env.FAKE_FABLE_MODE = 'void';
  try {
    const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 2 });
    assert.equal(rec.outcome, 'VOID');
    assert.equal(rec.infraVoid, true);
    assert.equal(rec.hidden, null);
    assert.deepEqual(rec.voidReasons.filter((v) => v.code !== 'no-worker-pass' && v.code !== 'fable-edit').map((v) => v.code), ['quota', 'infra']);
    assert.match(rec.voidReasons.find((v) => v.code === 'quota')!.detail, /watchdog/); // the final tick saw it
    assert.equal(rec.voidReasons.find((v) => v.code === 'quota')!.source, 'fable');
    assert.match(rec.voidReasons.find((v) => v.code === 'infra')!.detail, /claude driver/);
  } finally { delete process.env.FAKE_FABLE_MODE; }
});

test('runOne: a usage limit in a worker pass log is a coder-side quota void', async () => {
  const { runOne } = await import('../src/run.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  const log = path.join(tmp, 'quota-coder.jsonl');
  fs.writeFileSync(log, fs.readFileSync(path.join(fixtures, 'claude-stream.jsonl'), 'utf8')
    + JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 5pm" }) + '\n');
  process.env.FAKE_CODER_LOG = log;
  try {
    const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 3 });
    assert.equal(rec.outcome, 'VOID');
    assert.deepEqual(rec.voidReasons.filter((v) => v.code === 'quota').map((v) => v.source), ['coder']);
  } finally { delete process.env.FAKE_CODER_LOG; }
});

test('quotaReasons: one reason per side whose error texts match, the watchdog side first', async () => {
  const { quotaReasons } = await import('../src/run.ts');
  assert.deepEqual(quotaReasons(null, { fable: ['ok'], coder: ['fine'], reviewer: [] }), []);
  assert.deepEqual(quotaReasons(null, { fable: [], coder: [], reviewer: ['ERROR: insufficient_quota'] }).map((r) => [r.code, r.source]), [['quota', 'reviewer']]);
  const both = quotaReasons('coder', { fable: ['usage limit reached'], coder: ['usage limit reached'], reviewer: [] });
  assert.deepEqual(both.map((r) => r.source), ['coder', 'fable']);
  assert.match(both[0].detail, /watchdog/);
  // A local coder has no quota: its coder-side hit is recorded as infra.
  const local = quotaReasons('coder', { fable: [], coder: ['usage limit'], reviewer: [] }, true);
  assert.deepEqual(local.map((r) => [r.code, r.source]), [['infra', undefined]]);
});

test('reviewerSignal: wrapper diagnostics and the stderr tail only, never the review body', async () => {
  const { reviewerSignal } = await import('../src/parse/signal.ts');
  const block = ['UNREVIEWED (exit 2)', '===== /tmp/r.md =====', 'Codex error: You\'ve hit your usage limit (quoted in the body)', '  codex-review: indented source line, usage limit',
    '[2026-11-18T03:00:00.000Z] Codex error: quota exceeded', '===== stderr =====', 'some tail line: insufficient_quota', '===== next =====', 'after the tail: usage limit',
    'codex-account: acct-b, 0% remaining', 'codex-review: CAPACITY on acct-b'].join('\n');
  assert.deepEqual(reviewerSignal(block).split('\n'), ['[2026-11-18T03:00:00.000Z] Codex error: quota exceeded', 'some tail line: insufficient_quota', 'codex-account: acct-b, 0% remaining', 'codex-review: CAPACITY on acct-b']);
  assert.equal(reviewerSignal('tools/review:42:# notes on a usage limit'), '');
});

test('runOne: API retries in a coder pass become a run note', async () => {
  const { runOne } = await import('../src/run.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  const retry = JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 9, error: 'unknown' });
  const log = path.join(tmp, 'retry-coder.jsonl');
  fs.writeFileSync(log, fs.readFileSync(path.join(fixtures, 'claude-stream.jsonl'), 'utf8') + retry + '\n' + retry + '\n');
  process.env.FAKE_CODER_LOG = log;
  try {
    const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 99 });
    assert.ok(rec.notes.includes('pass 1: 2 API retries'), rec.notes.join('|'));
  } finally { delete process.env.FAKE_CODER_LOG; }
});

test('runOne: quota and fallback phrases in tool results and prose leave the run CLEAN', async () => {
  const { runOne } = await import('../src/run.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  const toolResult = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'if (quota exhausted) { log("falling back to sonnet"); } // usage limit' }] } });
  const log = path.join(tmp, 'quoting-coder.jsonl');
  fs.writeFileSync(log, fs.readFileSync(path.join(fixtures, 'claude-stream.jsonl'), 'utf8') + toolResult + '\n');
  // Fable also reports one round more than the harness identifies: a run note, not a void.
  Object.assign(process.env, { FAKE_CODER_LOG: log, FAKE_FABLE_EXTRA: toolResult, FAKE_FABLE_ROUNDS: '3' });
  try {
    const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 4 });
    assert.deepEqual(rec.voidReasons, []);
    assert.equal(rec.outcome, 'CLEAN');
    assert.equal(rec.rounds, 3); // max(identified, reported)
    assert.equal(rec.roundsReported, 3);
    assert.deepEqual(rec.notes, ['Fable reported 3 rounds; harness identified 2']);
  } finally { delete process.env.FAKE_CODER_LOG; delete process.env.FAKE_FABLE_EXTRA; delete process.env.FAKE_FABLE_ROUNDS; }
});

test('runOne: a Fable grep of codex-review quoting "usage limit" is no reviewer quota', async () => {
  const { runOne } = await import('../src/run.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  const call = JSON.stringify({ type: 'assistant', message: { id: 'g1', model: 'claude-fable-5-2', role: 'assistant', content: [{ type: 'tool_use', id: 'tg', name: 'Bash', input: { command: 'grep -rn "usage limit" ~/tools/bin/codex-review' } }] } });
  const out = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tg', content: '42:# a failed review whose cause was a usage limit is retried later' }] } });
  process.env.FAKE_FABLE_EXTRA = `${call}\n${out}`;
  try {
    const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 5 });
    assert.deepEqual(rec.voidReasons, []);
  } finally { delete process.env.FAKE_FABLE_EXTRA; }
});

test('runOne: a detached review log whose stderr tail reports no Codex quota is reviewer quota', async () => {
  const { runOne } = await import('../src/run.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  process.env.FAKE_FABLE_MODE = 'review-quota';
  try {
    const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 6 });
    assert.deepEqual(rec.voidReasons.filter((v) => v.code === 'quota').map((v) => v.source), ['reviewer']);
  } finally { delete process.env.FAKE_FABLE_MODE; }
});

test('runOne: astra pass stderr with no account quota left is coder quota, and the batch pauses', async () => {
  const { runOne } = await import('../src/run.ts');
  const { initBatch, afterRun } = await import('../src/batch.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  process.env.FAKE_CODER_STDERR = 'codex-account: quota exhausted on every account';
  try {
    const rec = await runOne({ ticket: 'T0', coder: 'astra', rep: 1, attempt: 1 });
    assert.deepEqual(rec.voidReasons.filter((v) => v.code === 'quota').map((v) => v.source), ['coder']);
    const b = initBatch(['T0'], ['astra'], 1, 'sha');
    afterRun(b, b.entries[0], rec, () => { throw new Error('should not try another profile'); });
    assert.match(b.paused ?? '', /quota/);
  } finally { delete process.env.FAKE_CODER_STDERR; }
});

// reaudit a run voided by the old outside-read rule, from its stored logs and preserved fake-coder worktree.
const voidRun = (runDir: string, extra: object[] = []) => {
  const f = path.join(runDir, 'run.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  Object.assign(rec, { outcome: 'VOID', voidReasons: [{ code: 'outside-read', detail: 'worker 1 Bash touched /Users/you/src/source-repo' }, ...extra], hidden: null, correct: false, shippable: false, clean: false });
  fs.writeFileSync(f, JSON.stringify(rec, null, 2) + '\n');
  return rec;
};

test('reaudit: refuses while a process from the run is alive, keeps other void reasons, else rescores and keeps run.void.json', async () => {
  const { runOne, reaudit } = await import('../src/run.ts');
  const { spawnGroup, killGroup } = await import('../src/proc.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 7 });
  const runDir = path.join(tmp, 'runs', 'T0-opus-r1-a7');
  const f = path.join(runDir, 'run.json');

  const infra = voidRun(runDir, [{ code: 'infra', detail: 'ollama ps failed' }]);
  const r1 = await reaudit('T0-opus-r1-a7');
  assert.match(r1.line, /still VOID.*infra: ollama ps failed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), infra);
  assert.equal(fs.existsSync(path.join(runDir, 'run.void.json')), false);

  const old = voidRun(runDir);
  const sleeper = spawnGroup('sleep', ['30'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(runDir, 'worker.pids'), `${sleeper.pid}\n`);
  try { await assert.rejects(reaudit('T0-opus-r1-a7'), /alive/); } finally { await killGroup(sleeper.pid!); }

  const dry = await reaudit('T0-opus-r1-a7', { dryRun: true });
  assert.match(dry.line, /VOID; would rescore \(dry run\), cleared: worker 1 Bash/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), old);
  assert.equal(fs.existsSync(path.join(runDir, 'run.void.json')), false);

  const r = await reaudit('T0-opus-r1-a7');
  assert.match(r.line, /VOID -> CLEAN, hidden 1\/1, shippable true/);
  const json = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(json, JSON.parse(JSON.stringify(r.rec)));
  assert.equal(json.outcome, 'CLEAN');
  assert.deepEqual(json.voidReasons, []);
  assert.deepEqual([json.hidden.passed, json.hidden.total, json.correct, json.shippable, json.clean], [1, 1, true, true, true]);
  assert.match(json.notes.at(-1), /^reaudited \d{4}-\d\d-\d\dT.* with [0-9a-f]{7,}, cleared: worker 1 Bash touched \/Users\/you\/src\/source-repo$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, 'run.void.json'), 'utf8')), old);
  assert.doesNotMatch(git(json.worktree, 'status', '--porcelain'), /hidden-/);
  assert.match((await reaudit('T0-opus-r1-a7')).line, /CLEAN, no change/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), json);
});

test('reaudit: refuses when the worktree changed since the run (end-tree.json, or newer files without it)', async () => {
  const { runOne, reaudit } = await import('../src/run.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 8 });
  const runDir = path.join(tmp, 'runs', 'T0-opus-r1-a8');
  voidRun(runDir);
  // A directory's mtime is git bookkeeping (index.lock churn), not a change: only file mtimes count without end-tree.json.
  const endTree = fs.readFileSync(path.join(runDir, 'end-tree.json'));
  fs.rmSync(path.join(runDir, 'end-tree.json'));
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(runDir, 'reviews'), later, later);
  assert.match((await reaudit('T0-opus-r1-a8', { dryRun: true })).line, /would rescore/);
  fs.writeFileSync(path.join(runDir, 'end-tree.json'), endTree);
  fs.appendFileSync(path.join(rec.worktree, 'a.txt'), 'later\n');
  await assert.rejects(reaudit('T0-opus-r1-a8'), /changed since the run/);
  fs.rmSync(path.join(runDir, 'end-tree.json'));
  await assert.rejects(reaudit('T0-opus-r1-a8'), /modified after run\.json/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')).outcome, 'VOID');
});

// rescore re-runs only the hidden tests of a finished run, e.g. after a harness fix.
test('rescore: refuses VOID or live runs, dry run changes nothing, else reruns hidden only and keeps run.prescore.json', async () => {
  const { runOne, rescore } = await import('../src/run.ts');
  const { spawnGroup, killGroup } = await import('../src/proc.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  process.env.BENCH_TEST_FAIL_HIDDEN = '1';
  try { await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 30 }); } finally { delete process.env.BENCH_TEST_FAIL_HIDDEN; }
  const id = 'T0-opus-r1-a30', runDir = path.join(tmp, 'runs', id), f = path.join(runDir, 'run.json');
  const old = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual([old.outcome, old.hidden.passed, old.hidden.total, old.correct, old.shippable], ['CLEAN', 0, 1, false, false]);
  const raw = fs.readFileSync(f);

  fs.writeFileSync(f, JSON.stringify({ ...old, outcome: 'VOID' }));
  await assert.rejects(rescore(id), /VOID/);
  fs.writeFileSync(f, raw);

  const sleeper = spawnGroup('sleep', ['30'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(runDir, 'worker.pids'), `${sleeper.pid}\n`);
  try { await assert.rejects(rescore(id), /alive/); } finally { await killGroup(sleeper.pid!); }

  assert.match((await rescore(id, { dryRun: true })).line, /would rescore \(dry run\)/);
  assert.deepEqual(fs.readFileSync(f), raw);
  assert.equal(fs.existsSync(path.join(runDir, 'run.prescore.json')), false);

  const r = await rescore(id);
  assert.match(r.line, /hidden 0\/1 → 1\/1, correct true, shippable true/);
  const json = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(json, JSON.parse(JSON.stringify(r.rec)));
  assert.deepEqual([json.outcome, json.hidden.passed, json.hidden.total, json.correct, json.shippable], ['CLEAN', 1, 1, true, true]);
  assert.match(json.notes.at(-1), /^rescored \d{4}-\d\d-\d\dT.*Z with [0-9a-f]{7,}: hidden 0\/1 → 1\/1$/);
  assert.deepEqual(fs.readFileSync(path.join(runDir, 'run.prescore.json')), raw);
  assert.doesNotMatch(git(json.worktree, 'status', '--porcelain'), /hidden-/);

  fs.appendFileSync(path.join(json.worktree, 'a.txt'), 'later\n');
  await assert.rejects(rescore(id), /changed since the run/);
});

test('runOne: a skills digest mismatch pauses the batch with no attempt and no run dir', async () => {
  const { runOne } = await import('../src/run.ts');
  const { initBatch, runBatch } = await import('../src/batch.ts');
  const b = initBatch(['T0'], ['opus'], 2, 'sha', { skillsDigest: 'f'.repeat(64) });
  b.entries[0].state = 'done'; // rep 1's a1 dir exists from an earlier test
  await runBatch(b, { runOne, save: () => {} });
  assert.match(b.paused ?? '', /skills changed/);
  assert.deepEqual([b.entries[1].state, b.entries[1].attempts.length], ['pending', 0]);
  assert.equal(fs.existsSync(path.join(tmp, 'runs', 'T0-opus-r2-a1')), false);
});

test('runOne: a dirty pipeline path in the skills repo is a preflight pause', async () => {
  const { runOne, PreflightPauseError } = await import('../src/run.ts');
  const f = path.join(tmp, 'skills', 'ec-implement', 'SKILL.md');
  fs.appendFileSync(f, 'local edit\n');
  try { await assert.rejects(runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 50 }), (e: Error) => e instanceof PreflightPauseError && /dirty/.test(e.message)); }
  finally { git(path.join(tmp, 'skills'), 'checkout', '--', '.'); }
  assert.equal(fs.existsSync(path.join(tmp, 'runs', 'T0-opus-r1-a50')), false);
});

test('runOne: tool versions that differ from the batch are a run note, not a void', async () => {
  const { runOne } = await import('../src/run.ts');
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  const rec = await runOne({ ticket: 'T0', coder: 'opus', rep: 1, attempt: 51, toolVersions: { claude: 'claude-old', codex: 'codex-cli 0.0.1', ollama: 'ollama-old' } });
  assert.equal(rec.outcome, 'CLEAN');
  assert.ok(rec.notes.includes(`tool version changed: codex codex-cli 0.0.1 → ${rec.toolVersions.codex}`), rec.notes.join('|'));
});

test('authReasons: an auth error in the last result event is an infra void; tool output is not', async () => {
  const { authReasons } = await import('../src/run.ts');
  const { lastResultError } = await import('../src/parse/signal.ts');
  const line = (o: object) => JSON.stringify(o) + '\n';
  const authLog = line({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' });
  const toolLog = line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Failed to authenticate: 401' }] } })
    + line({ type: 'result', subtype: 'success', is_error: false, result: 'Failed to authenticate' });
  const r = authReasons({ fable: lastResultError(authLog), coder: [lastResultError(toolLog)] });
  assert.deepEqual(r.map((v) => [v.code, v.source]), [['infra', 'fable']]);
  assert.match(r[0].detail, /^fable auth: [\s\S]*OAuth session expired/);
  assert.deepEqual(authReasons({ fable: '', coder: [lastResultError(toolLog)] }), []);
  assert.deepEqual(authReasons({ fable: '', coder: ['401'] }, true), []);
});
