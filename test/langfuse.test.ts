import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIngestionBatch } from '../src/langfuse.ts';
import type { RunRecord } from '../src/run.ts';
import type { ParsedLog } from '../src/parse/types.ts';

const tk = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
const log = (tool: string, at: string, model: string): ParsedLog => ({ modelsSeen: [model], tokens: tk, costUsd: null, toolCalls: [{ at, tool, input: 'x' }], firstAt: at, lastAt: at, badLines: 0, errors: [] });
const run = {
  runId: 'T0-opus-r1-a1', ticket: 'T0', coder: 'opus', rep: 1, outcome: 'CLEAN', startedAt: '2026-11-18T10:00:00.000Z', endedAt: '2026-11-18T11:00:00.000Z',
  stages: [{ name: 'coder pass 1 (implement)', start: '2026-11-18T10:00:00.000Z', end: '2026-11-18T10:10:00.000Z', kind: 'coder' }, { name: 'review round 1', start: '2026-11-18T10:20:00.000Z', end: '2026-11-18T10:30:00.000Z', kind: 'review' }],
} as unknown as RunRecord;
const build = () => buildIngestionBatch(run, log('Bash', '2026-11-18T10:25:00.000Z', 'claude-fable-5-2'), [log('Edit', '2026-11-18T10:05:00.000Z', 'claude-opus-5-5')]) as any[];

test('one trace, a span per stage, events parented to the containing stage', () => {
  const b = build();
  assert.equal(b.filter((e) => e.type === 'trace-create').length, 1);
  assert.equal(b.find((e) => e.type === 'trace-create').body.name, 'T0 · Opus · rep 1');
  const spans = b.filter((e) => e.type === 'span-create');
  assert.equal(spans.length, 2);
  const ev = b.filter((e) => e.type === 'event-create');
  assert.equal(ev.find((e) => e.body.name === 'Bash').body.parentObservationId, spans[1].body.id);
  assert.equal(ev.find((e) => e.body.name === 'Edit').body.parentObservationId, spans[0].body.id);
  assert.equal(b.filter((e) => e.type === 'generation-create').length, 2);
  for (const e of b.filter((e) => e.type !== 'trace-create')) assert.equal(e.body.traceId, run.runId);
});

test('ids are deterministic and unique', () => {
  const ids = (b: any[]) => b.flatMap((e) => [e.id, e.body.id]);
  assert.deepEqual(ids(build()), ids(build()));
  const all = build().map((e) => e.id);
  assert.equal(new Set(all).size, all.length);
});

test('codex-style run without tool timestamps: every event has valid ISO timestamps', () => {
  const codex: ParsedLog = { modelsSeen: ['gpt-6-astra'], tokens: tk, costUsd: null, toolCalls: [{ at: '', tool: 'command_execution', input: 'ls' }], firstAt: null, lastAt: null, badLines: 0, errors: [] };
  const astra = { ...run, coder: 'astra', runId: 'T0-astra-r1-a1' } as RunRecord;
  const b = buildIngestionBatch(astra, log('Bash', '', 'claude-fable-5-2'), [codex]) as any[];
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  for (const e of b) {
    assert.match(e.timestamp, iso, e.id);
    for (const k of ['timestamp', 'startTime', 'endTime']) if (k in e.body) assert.match(e.body[k], iso, `${e.id} ${k}`);
  }
  const ev = b.filter((e) => e.type === 'event-create');
  assert.equal(ev.find((e) => e.body.name === 'command_execution').body.startTime, run.stages[0].start); // its coder pass's start
  assert.equal(ev.find((e) => e.body.name === 'Bash').body.startTime, run.startedAt);
  assert.equal(b.find((e) => e.body.name === 'worker pass 1').body.endTime, run.stages[0].end);
});
