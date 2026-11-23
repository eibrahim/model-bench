import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseClaudeLog } from '../src/parse/claude.ts';
import { codexSessionModels, parseCodexLog } from '../src/parse/codex.ts';

const fx = (n: string) => path.join(import.meta.dirname, 'fixtures', n);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'parse-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('claude stream', async () => {
  const p = await parseClaudeLog(fx('claude-stream.jsonl'));
  assert.deepEqual(p.modelsSeen, ['claude-opus-5-5']);
  assert.ok(p.toolCalls.length >= 1);
  assert.equal(p.toolCalls[0].tool, 'Bash');
  assert.ok(p.tokens.output > 0);
  assert.ok(p.costUsd! > 0);
  assert.ok(p.firstAt && p.lastAt);
  assert.equal(p.badLines, 0);
  assert.match(p.finalText ?? '', /^I created `hello.txt`/);
});

test('ollama claude stream', async () => {
  const p = await parseClaudeLog(fx('ollama-claude-stream.jsonl'));
  assert.deepEqual(p.modelsSeen, ['qwen3-coder-next:latest']);
  assert.ok(p.toolCalls.length >= 30);
  // structured tools carry only their path params; Bash has none, so the audit scans its command.
  const edit = p.toolCalls.find((t) => t.tool === 'Edit')!, read = p.toolCalls.find((t) => t.tool === 'Read')!;
  assert.deepEqual(edit.paths, [edit.input]);
  assert.deepEqual(read.paths, [read.input]);
  assert.equal(p.toolCalls.find((t) => t.tool === 'Bash')!.paths, undefined);
});

test('claude tool paths: Glob pattern and Grep path count, Grep pattern and Edit content do not', async () => {
  const f = path.join(tmp, 'tools.jsonl');
  const use = (name: string, input: object) => JSON.stringify({ type: 'assistant', message: { id: 'm', model: 'm', content: [{ type: 'tool_use', id: name, name, input }] } });
  fs.writeFileSync(f, [use('Glob', { pattern: '~/x/**', path: '/a' }), use('Grep', { pattern: '~/y', path: '/b' }),
    use('Edit', { file_path: '/c', old_string: "'~/z'", new_string: "'~/z'" }), use('NotebookEdit', { notebook_path: '/d', new_source: 'x' }),
    use('TodoWrite', { todos: [] }), use('mcp__fs__read', { path: '/e' })].join('\n') + '\n');
  assert.deepEqual((await parseClaudeLog(f)).toolCalls.map((t) => t.paths), [['/a', '~/x/**'], ['/b'], ['/c'], ['/d'], undefined, undefined]);
});

test('codex exec', async () => {
  const p = await parseCodexLog(fx('codex-exec.jsonl'), fx('codex-account.stderr'));
  assert.deepEqual(p.modelsSeen, ['gpt-6-astra']);
  assert.ok(p.tokens.input > 0);
  assert.equal(p.costUsd, null);
  assert.equal(p.toolCalls.length, 1);
  assert.equal(p.toolCalls[0].tool, 'command_execution');
  assert.match(p.finalText ?? '', /^Created `hello2.txt`/);
});

test('truncated last line counts as one bad line', async () => {
  const lines = fs.readFileSync(fx('claude-stream.jsonl'), 'utf8').trimEnd().split('\n');
  const last = lines.pop()!;
  const f = path.join(tmp, 't.jsonl');
  fs.writeFileSync(f, [...lines, last.slice(0, last.length / 2)].join('\n'));
  const p = await parseClaudeLog(f);
  assert.equal(p.badLines, 1);
  assert.deepEqual(p.modelsSeen, ['claude-opus-5-5']);
});

test('synthetic error messages do not count as a model', async () => {
  const synth = JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:06.000Z', message: { id: 'msg_synth', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'API Error: 429 rate limited' }], usage: { input_tokens: 0, output_tokens: 0 }, error: 'rate_limit' } });
  const f = path.join(tmp, 's.jsonl');
  fs.writeFileSync(f, fs.readFileSync(fx('claude-stream.jsonl'), 'utf8').trimEnd() + '\n' + synth + '\n');
  const p = await parseClaudeLog(f);
  assert.deepEqual(p.modelsSeen, ['claude-opus-5-5']);
  assert.ok(p.errors.includes('api_error:rate_limit'));
});

test('claude tokens: last usage per message id, result usage per segment, a trailing segment from its messages', async () => {
  const u = (i: number, o: number, cr: number, cw: number) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });
  const msg = (id: string, usage: object) => ({ type: 'assistant', timestamp: '2026-11-18T10:00:00.000Z', message: { id, model: 'claude-opus-5-5', role: 'assistant', content: [], usage } });
  const lines = [
    // Segment 1: usage grows as content streams; the result carries the segment's real output count.
    msg('a', u(5, 2, 100, 10)), msg('a', u(5, 40, 100, 10)), { type: 'result', subtype: 'success', usage: u(5, 120, 100, 10) },
    // Segment 2, after a re-invocation: result usage is this segment's, not cumulative.
    msg('b', u(3, 1, 200, 0)), msg('b', u(3, 30, 200, 0)), { type: 'result', subtype: 'success', usage: u(3, 300, 200, 0) },
    // An error result with zero usage does not erase its segment's messages.
    msg('d', u(1, 7, 0, 0)), { type: 'result', subtype: 'error_during_execution', is_error: true, usage: u(0, 0, 0, 0) },
    // Killed before a result: the messages' last snapshots.
    msg('c', u(2, 4, 50, 0)), msg('c', u(2, 25, 50, 0)),
  ];
  const f = path.join(tmp, 'tokens.jsonl');
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.deepEqual((await parseClaudeLog(f)).tokens, { input: 11, output: 452, cacheRead: 350, cacheWrite: 10 });
});

test('system/api_retry events are counted', async () => {
  const retry = (attempt: number) => JSON.stringify({ type: 'system', subtype: 'api_retry', attempt, max_retries: 9, error: 'unknown' });
  const f = path.join(tmp, 'retry.jsonl');
  fs.writeFileSync(f, [retry(1), retry(2), retry(3)].join('\n') + '\n');
  assert.equal((await parseClaudeLog(f)).apiRetries, 3);
  assert.equal((await parseClaudeLog(fx('claude-stream.jsonl'))).apiRetries, 0);
});

test('codexSessionModels: plain codex, the model from the session rollout named by the log\'s thread id', () => {
  const home = path.join(tmp, 'codex-home'), day = path.join(home, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const id = '00000000-0000-4000-8000-000000000001'; // the thread id in codex-exec.jsonl
  fs.writeFileSync(path.join(day, `rollout-2026-01-02T10-00-00-${id}.jsonl`), [
    JSON.stringify({ type: 'session_meta', payload: { id } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-astra', effort: 'high' } }),
    JSON.stringify({ type: 'response_item', payload: { text: '"model":"quoted-in-output"' } }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(day, 'rollout-2026-01-02T10-00-00-other.jsonl'), JSON.stringify({ type: 'turn_context', payload: { model: 'other' } }) + '\n');
  assert.deepEqual(codexSessionModels(fx('codex-exec.jsonl'), home), ['gpt-6-astra']);
  assert.deepEqual(codexSessionModels(fx('codex-exec.jsonl'), path.join(tmp, 'no-home')), []);
});

test('codex: a server reroute to another model is a model seen', async () => {
  const f = path.join(tmp, 'reroute.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'model rerouted: gpt-6-astra -> gpt-other (Capacity)' } }) + '\n');
  assert.deepEqual((await parseCodexLog(f, path.join(tmp, 'none.stderr'))).modelsSeen, ['gpt-other']);
});
