import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODERS } from '../src/config.ts';
import { freeGpu, GpuBusyError, PreflightPauseError } from '../src/run.ts';
import { initBatch, runBatch } from '../src/batch.ts';

process.env.BENCH_NO_EMAIL = '1';
const HEAD = 'NAME ID SIZE PROCESSOR UNTIL\n';
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
// A fake runner: `ps` outputs are consumed in order (the last repeats); records every call.
function fake(psOut: string[], pgrep = '') {
  const calls: string[] = []; let i = 0;
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'ollama' && args[0] === 'ps') return ok(psOut[Math.min(i++, psOut.length - 1)]);
    if (cmd === 'pgrep') return ok(pgrep);
    return ok();
  };
  return { run, calls };
}
const fast = { pollMs: 1, timeoutMs: 50 };

test('another bench model loaded: it is stopped, then preflight proceeds', async () => {
  const f = fake([HEAD + 'qwen3-coder-next:latest abc 50 GB 100% GPU 4 minutes\n', HEAD + 'qwen3-coder-next:latest abc 50 GB 100% GPU 4 minutes\n', HEAD]);
  await freeGpu(CODERS.gemma, f.run, fast);
  assert.ok(f.calls.includes('ollama stop qwen3-coder-next:latest'));
});

test('a model that never unloads times out as GpuBusyError', async () => {
  const f = fake([HEAD + 'qwen3-coder-next:latest abc 50 GB 100% GPU 4 minutes\n']);
  await assert.rejects(freeGpu(CODERS.gemma, f.run, fast), GpuBusyError);
});

test('a non-bench model loaded: GpuBusyError, nothing stopped', async () => {
  const f = fake([HEAD + 'llama3:8b abc 5 GB 100% GPU 4 minutes\n']);
  await assert.rejects(freeGpu(CODERS.gemma, f.run, fast), (e: GpuBusyError) => e instanceof GpuBusyError && e.holder === 'llama3:8b');
  assert.ok(!f.calls.some((c) => c.startsWith('ollama stop')));
});

test('another GPU app running (BENCH_GPU_APPS): GpuBusyError', async () => {
  const f = fake([HEAD], '123 node other-gpu-app run');
  await assert.rejects(freeGpu(CODERS.gemma, f.run, { ...fast, apps: ['other-gpu-app'] }), (e: GpuBusyError) => e.holder === 'other-gpu-app');
});

test('a BENCH_GPU_APPS pattern pgrep rejects is a pause, not a free GPU', async () => {
  const run = (cmd: string, args: string[]) => (cmd === 'pgrep' ? { code: 2, stdout: '', stderr: 'pgrep: bad pattern' } : ok(cmd === 'ollama' && args[0] === 'ps' ? HEAD : ''));
  await assert.rejects(freeGpu(CODERS.gemma, run, { ...fast, apps: ['['] }), (e: Error) => e instanceof PreflightPauseError && !(e instanceof GpuBusyError) && /bad BENCH_GPU_APPS/.test(e.message));
});

test('a free GPU needs no stop', async () => {
  const f = fake([HEAD]);
  await freeGpu(CODERS.gemma, f.run, fast);
  assert.ok(!f.calls.some((c) => c.startsWith('ollama stop')));
});

test('runBatch: GpuBusyError pauses, adds no attempt, entry is still pending', async () => {
  const b = initBatch(['T1'], ['gemma'], 1, 'sha');
  let n = 0;
  await runBatch(b, { save: () => {}, runOne: async () => { n++; throw new GpuBusyError('qwen3-coder-next:latest', 'x'); } });
  assert.equal(n, 1);
  assert.match(b.paused ?? '', /GPU held by qwen3-coder-next:latest/);
  assert.equal(b.entries[0].attempts.length, 0);
  assert.equal(b.entries[0].state, 'pending');
});

test('Ollama down: ps failure, a refused warm-up connection and a failed warm-up are preflight pauses', async () => {
  const { preflightLocal, PreflightPauseError } = await import('../src/run.ts');
  const down = (cmd: string) => (cmd === 'ollama' ? { code: 1, stdout: '', stderr: 'could not connect' } : ok());
  await assert.rejects(freeGpu(CODERS.gemma, down, fast), PreflightPauseError);
  const free = fake([HEAD]).run;
  await assert.rejects(preflightLocal(CODERS.gemma, free, async () => { throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:11434') }); }),
    (e: Error) => e instanceof PreflightPauseError && /ECONNREFUSED/.test(e.message));
  await assert.rejects(preflightLocal(CODERS.gemma, free, async () => new Response('model not found', { status: 404 })), (e: Error) => e instanceof PreflightPauseError && /404/.test(e.message));
  assert.equal(await preflightLocal(CODERS.gemma, free, async () => Response.json({ load_duration: 2e9 })), 2000);
});

test('AUTH_RE: a 401 status is an auth failure, a number containing 401 is not', async () => {
  const { AUTH_RE } = await import('../src/run.ts');
  assert.ok(AUTH_RE.test('unexpected status 401 Unauthorized'));
  assert.ok(!AUTH_RE.test('input has 40100 tokens, over the context window'));
  assert.ok(!AUTH_RE.test('config.toml: expected a value at line 401, column 7'));
  for (const s of ['API Error: 401 {"type":"error"}', 'HTTP 401', 'Your access token could not be refreshed', '{"type":"error","status":401,"message":"invalid_token"}']) assert.ok(AUTH_RE.test(s), s);
});
