import fs from 'node:fs';
import path from 'node:path';
import { sh } from './sh.ts';

function must(r: { code: number; stderr: string }, what: string) {
  if (r.code !== 0) throw new Error(`${what} failed: ${r.stderr}`);
}

// No background auto-gc or maintenance: it would keep writing in the run dir after a run is killed.
function noAutoGc(r: string): void {
  must(sh('git', ['-C', r, 'config', 'gc.auto', '0']), 'config');
  must(sh('git', ['-C', r, 'config', 'maintenance.auto', 'false']), 'config');
}

export function buildSandbox(sourceRepo: string, sha: string, dest: string): { repo: string; origin: string } {
  const repo = path.join(dest, 'repo');
  const origin = path.join(dest, 'origin.git');
  // The source repo's object format (sha1 or sha256), not the user's default, or the fetch by SHA fails.
  const fmt = sh('git', ['-C', sourceRepo, 'rev-parse', '--show-object-format']).stdout.trim() || 'sha1';
  must(sh('git', ['init', '-q', '-b', 'main', `--object-format=${fmt}`, repo]), 'git init');
  must(sh('git', ['-C', repo, 'config', 'commit.gpgsign', 'false']), 'config');
  // A local identity, so commits work whatever the user's git config (user.useConfigOnly, no global identity).
  must(sh('git', ['-C', repo, 'config', 'user.name', 'model-bench']), 'config');
  must(sh('git', ['-C', repo, 'config', 'user.email', 'example@example.com']), 'config');
  must(sh('git', ['-C', repo, 'config', 'core.hooksPath', '/dev/null']), 'config');
  noAutoGc(repo);
  // Fetch by SHA brings only sha and its ancestors; allowAnySHA1InWant covers shas on non-branch refs.
  must(sh('git', ['-c', 'uploadpack.allowAnySHA1InWant=true', '-C', repo, 'fetch', '-q', '--no-tags', sourceRepo, sha]), 'git fetch');
  must(sh('git', ['-C', repo, 'checkout', '-q', '-B', 'main', 'FETCH_HEAD']), 'git checkout');
  fs.rmSync(path.join(repo, '.git', 'FETCH_HEAD'), { force: true });
  must(sh('git', ['-C', repo, 'reflog', 'expire', '--expire=now', '--all']), 'reflog expire');
  must(sh('git', ['-C', repo, 'gc', '--prune=now', '-q']), 'git gc');
  must(sh('git', ['init', '-q', '--bare', '-b', 'main', `--object-format=${fmt}`, origin]), 'git init --bare');
  noAutoGc(origin);
  must(sh('git', ['-C', repo, 'remote', 'add', 'origin', origin]), 'remote add');
  must(sh('git', ['-C', repo, 'push', '-q', '--no-verify', 'origin', 'main']), 'git push');
  return { repo, origin };
}

export function depsCommand(dir: string): string[] | null {
  if (fs.existsSync(path.join(dir, 'package-lock.json'))) return ['npm', 'ci'];
  const pj = path.join(dir, 'package.json');
  if (!fs.existsSync(pj)) return null;
  const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
  const has = (o: unknown) => !!o && Object.keys(o as object).length > 0;
  return has(j.dependencies) || has(j.devDependencies) ? ['npm', 'install', '--no-audit', '--no-fund'] : null;
}

export function installDeps(dir: string): { ran: 'ci' | 'install' | 'none'; code: number; output: string } {
  const cmd = depsCommand(dir);
  if (!cmd) return { ran: 'none', code: 0, output: '' };
  const r = sh(cmd[0], cmd.slice(1), { cwd: dir });
  return { ran: cmd[1] === 'ci' ? 'ci' : 'install', code: r.code, output: r.stdout + r.stderr };
}
