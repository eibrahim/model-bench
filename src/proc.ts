import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

/** Spawn in its own process group (pgid = pid) so killGroup reaches every descendant. */
export function spawnGroup(cmd: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
  return spawn(cmd, args, { ...opts, detached: true });
}

export const alive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** SIGTERM the group, wait up to 10 s, then SIGKILL. */
export async function killGroup(pid: number): Promise<void> {
  try { process.kill(-pid, 'SIGTERM'); } catch { return; }
  for (let t = 0; t < 10_000 && alive(pid); t += 100) await sleep(100);
  if (alive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
}

/** Run to exit in its own process group, collecting output, then kill whatever the command left running in that group
 *  (a hidden test's background server must not outlive scoring). A child that calls setsid escapes the group. */
export async function runGroup(cmd: string, args: string[], opts: SpawnOptions): Promise<{ code: number; stdout: string; stderr: string }> {
  const c = spawnGroup(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  c.stdout!.setEncoding('utf8').on('data', (d) => { stdout += d; });
  c.stderr!.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const closed = new Promise((r) => c.on('close', r));
  // 'exit', not 'close': a background child holding the pipes open would keep 'close' from ever firing.
  const code = await new Promise<number>((resolve) => {
    c.on('error', (e) => { stderr += e.message; resolve(-1); });
    c.on('exit', (n, sig) => resolve(n ?? (sig ? 128 : -1)));
  });
  if (c.pid) await killGroup(c.pid);
  // With the group gone the pipes close and every buffered byte has arrived; a setsid child could still hold them.
  await Promise.race([closed, sleep(5000)]);
  c.stdout!.destroy(); c.stderr!.destroy();
  return { code, stdout, stderr };
}
