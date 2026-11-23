import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { required } from './config.ts';
import { runHidden, stageHidden } from './hidden.ts';
import { runGroup } from './proc.ts';
import { benchJail, sandboxed } from './jail.ts';
import { buildSandbox, installDeps } from './sandbox.ts';
import { sh } from './sh.ts';
import { loadTicket } from './ticket.ts';

export interface KitCheck { parentFailed: boolean; parentFailures: string[]; mergedPassed: boolean; fullSuiteMergedPassed: boolean; fullSuiteFlakyOnly?: string[]; checkedAt: string }

function sandboxWithDeps(sha: string, dest: string): string {
  const { repo } = buildSandbox(required('sourceRepo'), sha, dest);
  const r = installDeps(repo);
  if (r.code !== 0) throw new Error(`npm ${r.ran} failed at ${sha}: ${r.output}`);
  return repo;
}

// Files named in a full-suite failure listing, if every one is known-flaky; else null.
export function failuresConfinedTo(output: string, knownFlaky: string[]): string[] | null {
  const files = [...new Set([...output.matchAll(/test at (\S+?\.[cm]?[jt]s):\d+/g)].map((m) => m[1]))];
  const rel = (f: string) => knownFlaky.find((k) => f === k || f.endsWith('/' + k));
  return files.length > 0 && files.every(rel) ? files.map((f) => rel(f) as string) : null;
}

export async function kitCheck(id: string): Promise<KitCheck> {
  const t = loadTicket(id);
  const hidden = path.join(t.dir, 'hidden');
  const fetch = sh('git', ['-C', required('sourceRepo'), 'fetch', 'origin']);
  if (fetch.code !== 0) throw new Error(`git fetch failed: ${fetch.stderr}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kitcheck-'));
  try {
    const fs1 = path.join(tmp, 'parent'), fs2 = path.join(tmp, 'merged');
    fs.mkdirSync(fs1); fs.mkdirSync(fs2);
    const jail = benchJail(tmp);
    const parent = await runHidden(sandboxWithDeps(t.parentSha, fs1), hidden, jail);
    const mergedRepo = sandboxWithDeps(t.mergedSha, fs2);
    const merged = await runHidden(mergedRepo, hidden, jail);
    // Full suite runs with the hidden files present.
    const staged = stageHidden(mergedRepo, hidden, tmp);
    let full: { code: number; stdout: string; stderr: string };
    try {
      const w = sandboxed('npm', ['test'], jail);
      full = await runGroup(w.cmd, w.args, { cwd: mergedRepo, env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    } finally {
      staged.cleanup();
    }
    const flakyOnly = full.code === 0 ? null : failuresConfinedTo(full.stdout + full.stderr, t.knownFlaky ?? []);
    const result: KitCheck = {
      parentFailed: parent.passed < parent.total,
      parentFailures: parent.failedNames,
      mergedPassed: merged.total > 0 && merged.passed === merged.total,
      fullSuiteMergedPassed: full.code === 0 || !!flakyOnly,
      ...(flakyOnly ? { fullSuiteFlakyOnly: flakyOnly } : {}),
      checkedAt: new Date().toISOString(),
    };
    const file = path.join(t.dir, 'ticket.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), kitCheck: result }, null, 2) + '\n');
    return result;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
