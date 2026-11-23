import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sh } from '../src/sh.ts';
import { snapshotTree, diffTrees } from '../src/tree.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('diffTrees reports added, modified and deleted files, not ignored ones', () => {
  const git = (...a: string[]) => assert.equal(sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: tmp }).code, 0);
  git('init', '-q');
  fs.writeFileSync(path.join(tmp, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(tmp, 'keep.txt'), 'k\n');
  fs.writeFileSync(path.join(tmp, 'edit.txt'), 'a\n');
  fs.writeFileSync(path.join(tmp, 'gone.txt'), 'g\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  const before = snapshotTree(tmp);
  fs.writeFileSync(path.join(tmp, 'edit.txt'), 'b\n');
  fs.writeFileSync(path.join(tmp, 'new.txt'), 'n\n');
  fs.rmSync(path.join(tmp, 'gone.txt'));
  fs.writeFileSync(path.join(tmp, 'ignored.txt'), 'i\n');
  assert.deepEqual(diffTrees(before, snapshotTree(tmp)), { added: ['new.txt'], modified: ['edit.txt'], deleted: ['gone.txt'] });
});
