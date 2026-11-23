import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunDirTamperedError, assertNoLinks, runPath, safeCopy, safeWrite } from '../src/safefs.ts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'safefs-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('safeWrite writes via temp + rename and leaves no temp file', () => {
  const run = path.join(tmp, 'a'); fs.mkdirSync(run);
  safeWrite(run, path.join(run, 'sub', 'run.json'), '{"x":1}\n');
  safeWrite(run, path.join(run, 'sub', 'run.json'), '{"x":2}\n');
  assert.equal(fs.readFileSync(path.join(run, 'sub', 'run.json'), 'utf8'), '{"x":2}\n');
  assert.deepEqual(fs.readdirSync(path.join(run, 'sub')), ['run.json']);
});

test('a planted symlink at the target, a parent or the run dir itself is refused, and the victim is untouched', () => {
  const run = path.join(tmp, 'b'), victim = path.join(tmp, 'victim'), vdir = path.join(tmp, 'vdir');
  fs.mkdirSync(run); fs.mkdirSync(vdir); fs.writeFileSync(victim, 'precious\n');
  fs.symlinkSync(victim, path.join(run, 'final.diff'));
  assert.throws(() => safeWrite(run, path.join(run, 'final.diff'), 'x'), RunDirTamperedError);
  fs.symlinkSync(vdir, path.join(run, 'reviews'));
  assert.throws(() => safeCopy(run, victim, path.join(run, 'reviews', 'r1.log')), /run-dir-tampered: .*reviews is a symlink/);
  const linkedRun = path.join(tmp, 'c'); fs.symlinkSync(vdir, linkedRun);
  assert.throws(() => safeWrite(linkedRun, path.join(linkedRun, 'run.json'), 'x'), RunDirTamperedError);
  assert.throws(() => assertNoLinks(run, path.join(tmp, 'elsewhere')), /outside/);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'precious\n');
  assert.deepEqual(fs.readdirSync(vdir), []);
});

test('runPath: a log name from passes.jsonl must stay inside the run dir and not pass a symlink', () => {
  const run = path.join(tmp, 'd'); fs.mkdirSync(run);
  fs.writeFileSync(path.join(run, 'pass-1.out.jsonl'), '');
  fs.symlinkSync(path.join(tmp, 'victim'), path.join(run, 'pass-2.out.jsonl'));
  assert.equal(runPath(run, 'pass-1.out.jsonl'), path.join(run, 'pass-1.out.jsonl'));
  assert.throws(() => runPath(run, '../../../.ssh/id_ed25519'), RunDirTamperedError);
  assert.throws(() => runPath(run, '/Users/x/.ssh/id_ed25519'), RunDirTamperedError);
  assert.throws(() => runPath(run, 'pass-2.out.jsonl'), RunDirTamperedError);
});
