import fs from 'node:fs';
import path from 'node:path';
import { sandboxed } from './jail.ts';
import type { JailOpts } from './jail.ts';
import { assertNoLinks, safeCopy } from './safefs.ts';
import { runGroup } from './proc.ts';

export interface HiddenResult { passed: number; total: number; failedNames: string[]; output: string }

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]);
}

// Copies every hidden file (helpers too) flat to <worktree>/test/hidden-<basename>; only *.test.js are returned as `files` to run.
// root: the run dir holding the worktree; a symlink anywhere from it to a copy is RunDirTamperedError (nothing is written through it).
export function stageHidden(worktree: string, hiddenDir: string, root: string): { files: string[]; cleanup(): void } {
  const testDir = path.join(worktree, 'test');
  const copies: string[] = [];
  const cleanup = () => { for (const c of copies) fs.rmSync(c, { force: true }); };
  try {
    for (const f of listFiles(hiddenDir)) {
      const dst = path.join(testDir, `hidden-${path.basename(f)}`);
      if (copies.includes(dst)) throw new Error(`hidden files collide on ${dst}`);
      assertNoLinks(root, dst); // a symlinked test dir or a planted link voids the run (RunDirTamperedError)
      const st = fs.lstatSync(dst, { throwIfNoEntry: false });
      if (st) throw new Error(`${dst} already exists in the worktree; rename the hidden file`);
      safeCopy(root, f, dst);
      copies.push(dst);
    }
  } catch (e) { cleanup(); throw e; }
  return { files: copies.filter((c) => c.endsWith('.test.js')), cleanup };
}

/** Runs the hidden tests, which import the coder's code, inside the run's OS sandbox. */
// In its own process group, killed afterwards: a server or watcher the coder's code starts must not outlive scoring.
export async function runHidden(worktree: string, hiddenDir: string, jail: JailOpts): Promise<HiddenResult> {
  const staged = stageHidden(worktree, hiddenDir, jail.runDir);
  try {
    if (!staged.files.length) throw new Error(`no *.test.js in ${hiddenDir}: node --test would run the project's own tests instead`);
    const w = sandboxed('node', ['--test', '--test-reporter=tap', ...staged.files], jail);
    const r = await runGroup(w.cmd, w.args, { cwd: worktree, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }); // child must not think it is a subtest of an outer runner
    const output = r.stdout + r.stderr;
    const num = (k: string) => Number(new RegExp(`^# ${k} (\\d+)$`, 'm').exec(r.stdout)?.[1] ?? 0);
    // Skipped/todo tests are not failures: total = tests - skipped - todo; failures come from `not ok` lines.
    const failedNames = [...r.stdout.matchAll(/^\s*not ok \d+ - (.+?)(?: # .*)?$/gm)].map((m) => m[1]);
    return { passed: num('pass'), total: num('tests') - num('skipped') - num('todo'), failedNames, output };
  } finally {
    staged.cleanup();
  }
}
