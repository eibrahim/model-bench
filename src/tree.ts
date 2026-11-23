import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sh } from './sh.ts';

// For git run on a coder-made repo: its config must not start an fsmonitor daemon or a hook.
export const SAFE_GIT = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

/** git: the command prefix (the harness passes its sandboxed git). */
export function snapshotTree(worktree: string, git: string[] = ['git', ...SAFE_GIT]): Record<string, string> {
  const r = sh(git[0], [...git.slice(1), 'ls-files', '-co', '--exclude-standard', '-z'], { cwd: worktree });
  if (r.code !== 0) throw new Error(`git ls-files failed in ${worktree}: ${r.stderr}`);
  const out: Record<string, string> = {};
  for (const f of r.stdout.split('\0')) {
    if (!f) continue;
    let buf: Buffer;
    try { buf = fs.readFileSync(path.join(worktree, f)); } catch { continue; } // deleted tracked file, or a directory (submodule)
    out[f] = crypto.createHash('sha256').update(buf).digest('hex');
  }
  return out;
}

export function diffTrees(a: Record<string, string>, b: Record<string, string>): { added: string[]; modified: string[]; deleted: string[] } {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return {
    added: keys.filter((k) => !(k in a)),
    modified: keys.filter((k) => k in a && k in b && a[k] !== b[k]),
    deleted: keys.filter((k) => !(k in b)),
  };
}
