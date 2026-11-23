import { sh } from './sh.ts';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

/**
 * Sends a notification through BENCH_NOTIFY_CMD, called as `<cmd> "<subject>" <body.html>` (e.g. a script that mails
 * the body to you). Unset, or BENCH_NO_EMAIL=1, it only logs the subject. The body is HTML; the subject is
 * "[KIND] <project> - <what happened>".
 */
export const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);

export function notify(kind: 'ACTION' | 'BLOCKED' | 'FYI', subject: string, html: string, timeoutMs = 60_000): void {
  const full = `[${kind}] ${subject}`;
  const cmd = process.env.BENCH_NOTIFY_CMD;
  if (cmd && !path.isAbsolute(cmd)) { console.error(`BENCH_NOTIFY_CMD must be an absolute path (the sandbox protects it by path), not sending: ${full}`); return; }
  if (process.env.BENCH_NO_EMAIL === '1' || !cmd) { console.log(`${process.env.BENCH_NO_EMAIL === '1' ? 'BENCH_NO_EMAIL=1' : 'no BENCH_NOTIFY_CMD'}, not sending: ${full}`); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-mail-'));
  const body = path.join(dir, 'body.html');
  try {
    fs.writeFileSync(body, html);
    const r = sh(cmd, [full, body], { timeout: timeoutMs }); // a hung command must not block the run's watchdog loop
    if (r.timedOut) console.error(`notify failed (timeout): ${full}`);
    else if (r.code !== 0) console.error(`notify failed (${r.code}): ${full}\n${r.stderr}`);
    else console.log(`notify sent: ${full}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
