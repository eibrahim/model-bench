import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sh } from '../src/sh.ts';

const fixtures = path.join(import.meta.dirname, 'fixtures');
const bench = path.join(import.meta.dirname, '..', 'bin', 'bench');
const git = (cwd: string, ...a: string[]) => { const r = sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd }); assert.equal(r.code, 0, r.stderr); return r.stdout.trim(); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

for (const sig of ['SIGTERM', 'SIGHUP'] as const) test(`batch run: ${sig} kills the current run's Fable group, exits non-zero, leaves the entry running`, async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sig-')));
  const src = path.join(tmp, 'src'); fs.mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(src, 'a.txt'), 'a\n'); git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'A');
  const sha = git(src, 'rev-parse', 'HEAD');
  const kit = path.join(tmp, 'private', 'tickets', 'T0'); fs.mkdirSync(path.join(kit, 'hidden'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'ticket.json'), JSON.stringify({ parentSha: sha, mergedSha: sha, size: 'warm-up', oneLine: 't', hiddenTotal: 1 }));
  fs.writeFileSync(path.join(kit, 'ticket.md'), '# t\n'); fs.writeFileSync(path.join(kit, 'plan.md'), '# plan\n');
  const skills = path.join(tmp, 'skills');
  assert.equal(sh(path.join(fixtures, 'make-skills-repo.sh'), [skills]).code, 0);
  const runs = path.join(tmp, 'runs'); fs.mkdirSync(runs);
  fs.writeFileSync(path.join(runs, 'batch.json'), JSON.stringify({ createdAt: '', skillsSha: git(skills, 'rev-parse', 'HEAD'), paused: null, entries: [{ ticket: 'T0', coder: 'opus', rep: 1, attempts: [], state: 'pending' }] }));
  const pidFile = path.join(tmp, 'fable.pid');
  const child = spawn(process.execPath, [bench, 'batch', 'run'], { stdio: 'ignore', env: {
    ...process.env, BENCH_PRIVATE_DIR: path.join(tmp, 'private'), BENCH_RUNS_DIR: runs, BENCH_SOURCE_REPO: src, BENCH_SKILLS_REPO: skills,
    BENCH_FAKE_FABLE: path.join(fixtures, 'sleep-fable.sh'), SLEEP_FABLE_PID: pidFile,
    BENCH_SKIP_PROFILE_CHECK: '1', BENCH_CLAUDE_PROFILE: '/nonexistent', BENCH_NO_EMAIL: '1', BENCH_NO_LANGFUSE: '1', BENCH_REVIEW_CACHE: path.join(tmp, 'cache'),
  } });
  const exit = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
  for (let i = 0; i < 300 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
  const pids = () => fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number);
  const fable = pids()[0];
  assert.ok(alive(fable));
  child.kill(sig);
  const code = await exit;
  assert.notEqual(code, 0);
  assert.equal(alive(fable), false);
  const entry = JSON.parse(fs.readFileSync(path.join(runs, 'batch.json'), 'utf8')).entries[0];
  assert.deepEqual([entry.state, entry.attempts.length], ['running', 0]); // the killed run is not recorded and no retry starts
  assert.deepEqual(pids().filter(alive), [], 'no Fable the test started is still alive');
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
