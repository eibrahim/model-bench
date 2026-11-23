import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sh } from '../src/sh.ts';
import { PATHS } from '../src/config.ts';
import { skillsDigest, skillsDirty, skillsPaths, versionNotes, toolVersions, PreflightPauseError } from '../src/run.ts';
import { initBatch, ensureDigest, runBatch } from '../src/batch.ts';

process.env.BENCH_NO_EMAIL = '1';
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skills-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const repo = path.join(tmp, 'skills');
assert.equal(sh(path.join(import.meta.dirname, 'fixtures', 'make-skills-repo.sh'), [repo]).code, 0);
PATHS.skillsRepo = repo;
const git = (...a: string[]) => { const r = sh('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]); assert.equal(r.code, 0, r.stderr); return r.stdout.trim(); };
const commit = (file: string, text: string) => { fs.writeFileSync(path.join(repo, file), text); git('commit', '-qam', file); return git('rev-parse', 'HEAD'); };

test('skills digest: unchanged by an unrelated path, changed by ec-implement/', () => {
  const first = git('rev-parse', 'HEAD');
  const d0 = skillsDigest('HEAD');
  assert.match(d0, /^[0-9a-f]{64}$/);
  commit('docs/readme.md', 'other docs\n');
  assert.equal(skillsDigest('HEAD'), d0);
  commit('ec-implement/SKILL.md', 'changed\n');
  assert.notEqual(skillsDigest('HEAD'), d0);
  assert.equal(skillsDigest(first), d0);
});

test('skillsDirty: reports uncommitted pipeline paths only', () => {
  fs.writeFileSync(path.join(repo, 'docs', 'readme.md'), 'dirty docs\n');
  assert.equal(skillsDirty(), '');
  fs.writeFileSync(path.join(repo, 'ec-implement', 'review.md'), 'dirty\n');
  assert.match(skillsDirty(), /ec-implement\/review\.md/);
  git('checkout', '--', '.');
});

test('ensureDigest: a legacy batch gets the digest at its recorded skillsSha, once', () => {
  const sha = git('rev-parse', 'HEAD');
  const at = skillsDigest(sha);
  commit('ec-implement/review.md', 'moved on\n');
  const b = initBatch(['T1'], ['opus'], 1, sha);
  let saves = 0;
  ensureDigest(b, () => saves++);
  ensureDigest(b, () => saves++);
  assert.equal(b.skillsDigest, at);
  assert.notEqual(b.skillsDigest, skillsDigest('HEAD'));
  assert.equal(saves, 1);
});

test('runBatch: a preflight refusal pauses with no attempt and no batch-finished FYI', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const b = initBatch(['T1', 'T2'], ['opus'], 1, 'sha');
  let n = 0;
  await runBatch(b, { save: () => {}, runOne: async () => { n++; throw new PreflightPauseError('no usable Claude profile', 'tried /a'); } });
  assert.equal(n, 1);
  assert.match(b.paused ?? '', /no usable Claude profile/);
  assert.deepEqual(b.entries.map((e) => [e.state, e.attempts.length]), [['pending', 0], ['pending', 0]]);
  const sent = log.mock.calls.map((c) => String(c.arguments[0]));
  assert.ok(sent.some((s) => s.includes('[BLOCKED] model-bench - batch paused, no usable Claude profile')), sent.join('|'));
  assert.ok(!sent.some((s) => s.includes('batch finished')));
});

test('versionNotes and toolVersions', () => {
  const batch = { claude: '2.1.0 (Claude Code)', codex: 'codex-cli 1.0.0', ollama: 'ollama version is 0.20.0' };
  assert.deepEqual(versionNotes(batch, { ...batch }), []);
  assert.deepEqual(versionNotes(batch, { ...batch, codex: 'codex-cli 1.1.0' }), ['tool version changed: codex codex-cli 1.0.0 → codex-cli 1.1.0']);
  assert.deepEqual(versionNotes(undefined, batch), []);
  const fake = (cmd: string) => (cmd === 'codex' ? { code: 1, stdout: '', stderr: 'nope' } : { code: 0, stdout: ` ${cmd} 1.0\n`, stderr: '' });
  assert.deepEqual(toolVersions(fake), { claude: 'claude 1.0', codex: null, ollama: 'ollama 1.0', agy: 'agy 1.0' });
  // a batch from before agy was tracked: no note about it; one that tracks it notes a change
  assert.deepEqual(versionNotes(batch, { ...batch, agy: '2.0.0' }), []);
  assert.deepEqual(versionNotes({ ...batch, agy: '2.0.0' }, { ...batch, agy: '2.1.0' }), ['tool version changed: agy 2.0.0 → 2.1.0']);
});

test('skillsDirty: a failed git status is a pause, never clean', () => {
  const prev = PATHS.skillsRepo;
  PATHS.skillsRepo = path.join(tmp, 'not-a-repo');
  try { assert.throws(() => skillsDirty(), PreflightPauseError); } finally { PATHS.skillsRepo = prev; }
});

test('ensureDigest: a missing pipeline path or no skills pin pauses with a BLOCKED email', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  git('rm', '-rq', 'ec-implement');
  git('commit', '-qm', 'drop it');
  const b = initBatch(['T1'], ['opus'], 1, git('rev-parse', 'HEAD'));
  assert.equal(ensureDigest(b, () => {}), false);
  assert.equal(b.skillsDigest, undefined);
  assert.match(b.paused ?? '', /cannot read skills.*:ec-implement in /s);
  const empty = initBatch(['T1'], ['opus'], 1, '');
  assert.equal(ensureDigest(empty, () => {}), false);
  assert.match(empty.paused ?? '', /no skills pin recorded/);
  const sent = log.mock.calls.map((c) => String(c.arguments[0])).filter((s) => s.includes('[BLOCKED] model-bench - batch paused'));
  assert.equal(sent.length, 2, sent.join('|'));
  assert.equal(ensureDigest(initBatch(['T1'], ['opus'], 1, 'x', { skillsDigest: 'd' }), () => {}), true);
});

test('skillsPaths: ec-implement always, plus BENCH_SKILLS_PATHS, colon-separated', () => {
  assert.deepEqual(skillsPaths({}), ['ec-implement']);
  assert.deepEqual(skillsPaths({ BENCH_SKILLS_PATHS: '::' }), ['ec-implement']);
  assert.deepEqual(skillsPaths({ BENCH_SKILLS_PATHS: 'ec-implement:bin/review' }), ['ec-implement', 'bin/review']);
  assert.deepEqual(skillsPaths({ BENCH_SKILLS_PATHS: 'bin/review' }), ['ec-implement', 'bin/review']);
});
