import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sh } from '../src/sh.ts';
import { buildSandbox, depsCommand, installDeps } from '../src/sandbox.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const git = (cwd: string, ...a: string[]) => {
  const r = sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.trim();
};

test('buildSandbox keeps history up to sha and nothing later', () => {
  const src = path.join(tmp, 'src');
  fs.mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(src, 'a.txt'), 'a\n');
  git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'A');
  const A = git(src, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(src, 'secret.txt'), 'top secret B content\n');
  git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'B');
  const secretHash = git(src, 'hash-object', 'secret.txt');

  const dest = path.join(tmp, 'dest');
  fs.mkdirSync(dest);
  const { repo, origin } = buildSandbox(src, A, dest);

  assert.equal(git(repo, 'rev-list', '--all'), A);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), A);
  assert.ok(!git(repo, 'cat-file', '--batch-all-objects', '--batch-check').includes(secretHash));
  assert.ok(!fs.existsSync(path.join(repo, 'secret.txt')));
  assert.equal(git(origin, 'rev-list', '--all'), A);
  assert.ok(!fs.existsSync(path.join(repo, '.git', 'FETCH_HEAD')));
  assert.equal(git(repo, 'remote', 'get-url', 'origin'), origin);
  assert.ok(git(repo, 'reflog').split('\n').filter(Boolean).length <= 1);
  for (const r of [repo, origin]) { // no background auto-gc writing after a run is killed
    assert.equal(git(r, 'config', '--local', 'gc.auto'), '0', r);
    assert.equal(git(r, 'config', '--local', 'maintenance.auto'), 'false', r);
  }
});

test('buildSandbox preserves ancestor history and finds shas on non-checked-out refs', () => {
  const src = path.join(tmp, 'src3');
  fs.mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(src, 'file'), 'v0\n');
  git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'A0');
  const A0 = git(src, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(src, 'file'), 'v1\n');
  git(src, 'commit', '-q', '-am', 'A');
  const A = git(src, 'rev-parse', 'HEAD');
  // A lives only on a ref that is not checked out; HEAD moves to an unrelated branch.
  git(src, 'update-ref', 'refs/remotes/origin/main', A);
  git(src, 'checkout', '-q', '--orphan', 'other');
  git(src, 'commit', '-q', '--allow-empty', '-m', 'X');
  git(src, 'branch', '-D', 'main');

  const dest = path.join(tmp, 'dest3');
  fs.mkdirSync(dest);
  const { repo } = buildSandbox(src, A, dest);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), A);
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(git(repo, 'show', `${A0}:file`), 'v0');
});

test('depsCommand picks ci, install or nothing', () => {
  const d = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(tmp, 'deps-'));
    for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, k), v);
    return dir;
  };
  assert.deepEqual(depsCommand(d({ 'package-lock.json': '{}', 'package.json': '{}' })), ['npm', 'ci']);
  assert.deepEqual(depsCommand(d({ 'package.json': '{"devDependencies":{"x":"1"}}' })), ['npm', 'install', '--no-audit', '--no-fund']);
  assert.deepEqual(depsCommand(d({ 'package.json': '{"dependencies":{"x":"1"}}' })), ['npm', 'install', '--no-audit', '--no-fund']);
  assert.equal(depsCommand(d({ 'package.json': '{"dependencies":{}}' })), null);
  assert.equal(depsCommand(d({})), null);
  assert.deepEqual(installDeps(d({ 'package.json': '{}' })), { ran: 'none', code: 0, output: '' });
});

test('buildSandbox keeps tracked files matching .gitignore', () => {
  const src = path.join(tmp, 'src2');
  fs.mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(src, '.gitignore'), '*.local\n');
  fs.writeFileSync(path.join(src, 'keep.local'), 'x\n');
  git(src, 'add', '-A'); git(src, 'add', '-f', 'keep.local'); git(src, 'commit', '-q', '-m', 'A');
  const A = git(src, 'rev-parse', 'HEAD');
  const dest = path.join(tmp, 'dest2');
  fs.mkdirSync(dest);
  const { repo } = buildSandbox(src, A, dest);
  assert.ok(git(repo, 'ls-files').split('\n').includes('keep.local'));
});
