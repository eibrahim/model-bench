import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notify } from '../src/notify.ts';

test('notify is a no-op when BENCH_NO_EMAIL=1', () => {
  process.env.BENCH_NO_EMAIL = '1';
  const lines: string[] = [];
  const orig = console.log; console.log = (...a) => { lines.push(a.join(' ')); };
  try { notify('FYI', 'bench - test', '<p>x</p>'); } finally { console.log = orig; }
  assert.match(lines.join('\n'), /BENCH_NO_EMAIL.*\[FYI\] bench - test/);
});

test('notify logs a success line when BENCH_NOTIFY_CMD exits 0', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-notify-'));
  fs.writeFileSync(path.join(dir, 'send.sh'), '#!/bin/sh\n[ $# -eq 2 ] && [ -f "$2" ]\n', { mode: 0o755 });
  const prevEnv = process.env.BENCH_NO_EMAIL;
  delete process.env.BENCH_NO_EMAIL; process.env.BENCH_NOTIFY_CMD = path.join(dir, 'send.sh');
  const lines: string[] = [];
  const orig = console.log; console.log = (...a) => { lines.push(a.join(' ')); };
  try { notify('ACTION', 'model-bench - R - no log output for 10 minutes', '<p>x</p>'); } finally {
    console.log = orig; delete process.env.BENCH_NOTIFY_CMD; if (prevEnv !== undefined) process.env.BENCH_NO_EMAIL = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(lines, ['notify sent: [ACTION] model-bench - R - no log output for 10 minutes']);
});

test('notify gives up on a hung BENCH_NOTIFY_CMD and logs a timeout', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-notify-'));
  fs.writeFileSync(path.join(dir, 'send.sh'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const prevEnv = process.env.BENCH_NO_EMAIL;
  delete process.env.BENCH_NO_EMAIL; process.env.BENCH_NOTIFY_CMD = path.join(dir, 'send.sh');
  const lines: string[] = [];
  const orig = console.error; console.error = (...a) => { lines.push(a.join(' ')); };
  const t0 = Date.now();
  try { notify('ACTION', 'model-bench - R - hang', '<p>x</p>', 300); } finally {
    console.error = orig; delete process.env.BENCH_NOTIFY_CMD; if (prevEnv !== undefined) process.env.BENCH_NO_EMAIL = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(Date.now() - t0 < 5000);
  assert.deepEqual(lines, ['notify failed (timeout): [ACTION] model-bench - R - hang']);
});
