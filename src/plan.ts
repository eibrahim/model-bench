import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PATHS, required } from './config.ts';
import { benchEnv } from './env.ts';
import { pickClaudeProfile } from './run.ts';
import { fableArgs, planPrompt } from './prompt.ts';
import { benchJail, sandboxed } from './jail.ts';
import { buildSandbox, installDeps } from './sandbox.ts';
import { loadTicket } from './ticket.ts';

// Builds a parent sandbox, runs Fable through Stage 3, copies the plan into the private ticket dir.
export function makePlan(id: string): { planPath: string; bytes: number; ms: number; dir: string } {
  const t = loadTicket(id);
  const src = required('sourceRepo'); // before the old plan dir is removed
  const dir = path.join(PATHS.runsDir, 'plans', id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const { repo } = buildSandbox(src, t.parentSha, dir);
  const d = installDeps(repo);
  if (d.code !== 0) throw new Error(`deps failed: ${d.output}`);
  const planOut = path.join(dir, 'plan.md');
  const log = fs.openSync(path.join(dir, 'fable.jsonl'), 'w');
  const err = fs.openSync(path.join(dir, 'fable.stderr'), 'w');
  const claudeProfile = pickClaudeProfile();
  const env = benchEnv({ coder: null, pinModel: 'claude-fable-5-2', claudeProfile });
  // The sandbox denies reads of the private ticket dir, so Fable reads its copy.
  fs.copyFileSync(path.join(t.dir, 'ticket.md'), path.join(dir, 'ticket.md'));
  const jail = sandboxed('claude', fableArgs('plan'), benchJail(dir, claudeProfile));
  const t0 = Date.now();
  const r = spawnSync(jail.cmd, jail.args, { cwd: repo, env, input: planPrompt(path.join(dir, 'ticket.md'), planOut), stdio: ['pipe', log, err] });
  const ms = Date.now() - t0;
  if (r.status !== 0 || !fs.existsSync(planOut)) throw new Error(`plan run failed (exit ${r.status}); see ${dir}/fable.jsonl and fable.stderr`);
  fs.copyFileSync(planOut, path.join(t.dir, 'plan.md'));
  return { planPath: path.join(t.dir, 'plan.md'), bytes: fs.statSync(planOut).size, ms, dir };
}
