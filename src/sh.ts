import { spawnSync } from 'node:child_process';

export function sh(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {}): { code: number; stdout: string; stderr: string; timedOut: boolean } {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, env: opts.env, input: opts.input, timeout: opts.timeout, encoding: 'utf8', maxBuffer: 1 << 30 });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + (r.error?.message ?? ''), timedOut: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' };
}
