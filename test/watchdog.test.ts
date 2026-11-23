import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watch, progressed } from '../src/watchdog.ts';
import type { WatchInput } from '../src/watchdog.ts';
import { CODERS, LIMITS } from '../src/config.ts';
import { signalOf, signalText } from '../src/parse/signal.ts';

const T0 = 1_000_000_000;
const base = (o: Partial<WatchInput> = {}): WatchInput => ({
  now: T0 + 60_000, runStartedAt: T0, coderMs: 0, logs: [{ path: 'a.log', lastGrowthAt: T0 + 59_000 }],
  newText: '', signal: '', hangAlertedAt: null, coder: CODERS.qwen, ...o,
});
const kinds = (i: WatchInput) => watch(i).map(a => a.kind === 'kill' ? `kill:${a.reason}` : a.kind);
// New log text as run.ts feeds it: raw for model checks, the error and system channels for quota and fallback.
const fed = (text: string, kind: 'claude' | 'codex' = 'claude', o: Partial<WatchInput> = {}) => kinds(base({ newText: text, signal: signalOf(text, kind), ...o }));
const init = (model: string) => JSON.stringify({ type: 'system', subtype: 'init', model }) + '\n';
const asst = (model: string) => JSON.stringify({ type: 'assistant', message: { model, content: [] } }) + '\n';

test('quiet run gives no actions', () => assert.deepEqual(watch(base()), []));
test('run-cap', () => assert.deepEqual(kinds(base({ now: T0 + LIMITS.runMs, logs: [{ path: 'a', lastGrowthAt: T0 + LIMITS.runMs - 1 }] })), ['kill:run-cap']));
test('hang-alert when every log is stale', () => {
  const now = T0 + LIMITS.hangMs + 5_000;
  assert.deepEqual(kinds(base({ now, logs: [{ path: 'a', lastGrowthAt: T0 }, { path: 'b', lastGrowthAt: T0 }] })), ['hang-alert']);
});
test('no hang-alert if one log grew recently', () => {
  const now = T0 + LIMITS.hangMs + 5_000;
  assert.deepEqual(kinds(base({ now, logs: [{ path: 'a', lastGrowthAt: T0 }, { path: 'b', lastGrowthAt: now - 1000 }] })), []);
});
test('hang-alert re-arms: once per further 30 minutes of silence, and again after the logs grow', () => {
  const at = T0 + LIMITS.hangMs + 5_000; // first alert
  const silent = (now: number, lastGrowthAt = T0) => kinds(base({ now, hangAlertedAt: at, logs: [{ path: 'a', lastGrowthAt }] }));
  assert.deepEqual(silent(at + 60_000), []);
  assert.deepEqual(silent(at + 29 * 60_000), []);
  assert.deepEqual(silent(at + 30 * 60_000), ['hang-alert']);
  const grew = at + 5 * 60_000;
  assert.deepEqual(silent(grew + LIMITS.hangMs - 1_000, grew), []);
  assert.deepEqual(silent(grew + LIMITS.hangMs + 1_000, grew), ['hang-alert']);
});
// A local model whose every request times out: Claude Code keeps writing thinking_tokens and api_retry events,
// so the log grows with no progress.
const sys = (subtype: string, extra = {}) => JSON.stringify({ type: 'system', subtype, session_id: 's', ...extra }) + '\n';
test('progressed: Claude Code system events (retries, thinking-token counts, hooks) are not progress', () => {
  assert.equal(progressed(''), false);
  assert.equal(progressed(sys('api_retry', { attempt: 3, error: 'unknown' }) + sys('thinking_tokens', { estimated_tokens: 9 }) + sys('hook_started')), false);
  assert.equal(progressed(sys('api_retry') + asst('gemma4:31b')), true);
  assert.equal(progressed(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message' } }) + '\n'), true); // codex
  assert.equal(progressed('plain text line\n'), true);
  const j = (o: object) => JSON.stringify(o) + '\n';
  for (const type of ['assistant', 'user', 'result', 'item.started', 'item.completed', 'turn.completed']) assert.equal(progressed(j({ type })), true, type);
  for (const type of ['system', 'rate_limit_event', 'thread.started', 'turn.started', 'mystery']) assert.equal(progressed(j({ type })), false, type);
});
test('a run stuck in api_retry raises the hang alert (replayed minute ticks)', () => {
  const MIN = 60_000, start = T0;
  // minute -> text appended to the worker log; Fable is silent throughout (waiting on the worker)
  const worker = new Map<number, string>([[0, asst('gemma4:31b')], [3, sys('thinking_tokens')]]);
  for (let m = 6; m <= 60; m += 7) worker.set(m, sys('api_retry', { attempt: (m + 1) / 7 }));
  let at = start, alerted: number | null = null; const fired: number[] = [];
  for (let m = 1; m <= 60; m++) {
    const now = start + m * MIN, t = worker.get(m) ?? '';
    if (progressed(t)) at = now;
    if (watch(base({ now, runStartedAt: start, hangAlertedAt: alerted, logs: [{ path: 'fable', lastGrowthAt: start }, { path: 'pass', lastGrowthAt: at }] })).some((a) => a.kind === 'hang-alert')) { alerted = now; fired.push(m); }
  }
  assert.deepEqual(fired, [11, 41]); // 10 min after the last assistant line, then 30 min later
});
test('void-model on init and assistant events', () => {
  assert.deepEqual(kinds(base({ newText: init('claude-sonnet-4-6') })), ['kill:void-model']);
  assert.deepEqual(kinds(base({ newText: asst('claude-haiku-4-5') })), ['kill:void-model']);
});
test('fable and the coder own model never void', () => {
  assert.deepEqual(kinds(base({ newText: init('claude-fable-5-2') + asst('claude-fable-5-2') })), []);
  assert.deepEqual(kinds(base({ coder: CODERS.opus, newText: init('claude-opus-5-5') + asst('claude-opus-5-5') })), []);
});
test('model names in other event types or non-Anthropic names are ignored', () => {
  const other = JSON.stringify({ type: 'user', message: { model: 'claude-sonnet-4-6' } }) + '\n';
  const tool = JSON.stringify({ type: 'tool_result', model: 'claude-haiku-4-5' }) + '\n';
  assert.deepEqual(kinds(base({ newText: other + tool + asst('qwen3-coder-next:latest') + 'not json "model":"claude-haiku-4-5"\n' })), []);
});
test('void-fallback', () => assert.deepEqual(fed('Falling back to Sonnet 4.6'), ['kill:void-fallback']));
test('void-quota', () => {
  for (const t of ['You hit your usage limit', "You've hit your limit · resets 5pm", 'api_error:rate_limit', 'rate_limit_error', 'quota exceeded', 'insufficient_quota'])
    assert.deepEqual(fed(t), ['kill:void-quota'], t);
});

const j = (o: object) => JSON.stringify(o) + '\n';
test('quota and fallback text in tool results, tool inputs or prose triggers nothing', () => {
  const claude = j({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'throw new Error("quota exhausted"); // falling back to sonnet' }] } })
    + j({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'grep -rn "usage limit" src' } }, { type: 'text', text: 'The code says: falling back to haiku when the usage limit is hit.' }] } })
    + j({ type: 'system', subtype: 'hook_response', stdout: 'quota exhausted', output: 'falling back to sonnet' })
    + j({ type: 'system', subtype: 'task_notification', summary: 'usage limit test: falling back to sonnet' })
    + j({ type: 'result', subtype: 'success', is_error: false, result: 'Handled the usage limit; no longer falling back to sonnet.' });
  assert.deepEqual(fed(claude, 'claude', { coder: CODERS.opus }), []);
  const codex = j({ type: 'item.completed', item: { type: 'command_execution', command: 'rg "usage limit"', aggregated_output: 'src/a.js: usage limit reached; quota exceeded', exit_code: 0 } })
    + j({ type: 'item.completed', item: { type: 'agent_message', text: 'I fixed the usage limit message.' } });
  assert.deepEqual(fed(codex, 'codex', { coder: CODERS.astra }), []);
});

test('error and system channels trigger quota and fallback', () => {
  assert.deepEqual(fed(j({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Claude AI usage limit reached|0' })), ['kill:void-quota']);
  assert.deepEqual(fed(j({ type: 'assistant', message: { id: 'm', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' }] }, isApiErrorMessage: true })), ['kill:void-quota']);
  assert.deepEqual(fed(j({ type: 'assistant', message: { id: 'm', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }], error: 'rate_limit' } })), ['kill:void-quota']);
  assert.deepEqual(fed(j({ type: 'system', subtype: 'model_fallback', message: 'Opus is overloaded, falling back to claude-sonnet-4-6' })), ['kill:void-fallback']);
  assert.deepEqual(fed(j({ type: 'turn.failed', error: { message: 'You have hit your usage limit' } }), 'codex', { coder: CODERS.astra }), ['kill:void-quota']);
  assert.deepEqual(fed(j({ type: 'error', message: 'insufficient_quota' }), 'codex', { coder: CODERS.astra }), ['kill:void-quota']);
  assert.deepEqual(fed(j({ type: 'item.completed', item: { type: 'error', message: 'quota exceeded' } }), 'codex', { coder: CODERS.astra }), ['kill:void-quota']);
});

test('signalText: a plain line is signal, a truncated JSON line is not', () => {
  assert.equal(signalText('Warning: falling back to sonnet', 'claude'), 'Warning: falling back to sonnet');
  assert.equal(signalText('{"type":"user","message":{"content":"quota exhaus', 'claude'), '');
  assert.equal(signalText('', 'codex'), '');
});
