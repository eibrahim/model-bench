import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate } from '../src/report/aggregate.ts';
import { collect, scheduled, publicNote, publicNotes, assertPublic, relabel } from '../src/report/build.ts';
import type { RunRecord } from '../src/run.ts';
import type { Batch } from '../src/batch.ts';

const tok = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0 });
const run = (coder: 'opus' | 'qwen', rep: number, o: Partial<RunRecord>): RunRecord => ({
  runId: `T1-${coder}-r${rep}-a1`, ticket: 'T1', coder, rep, attempt: 1, outcome: 'CLEAN', clean: true,
  shippable: true, correct: true, hidden: { passed: 8, total: 8, failedNames: [], output: '' }, rounds: rep,
  wallMs: rep * 600_000, coderMs: rep * 60_000, tokens: { coder: tok(100), fable: tok(1000 * rep), review: tok(0) },
  costUsd: { coder: 1, fable: 2, review: 0 }, notes: [], ...o,
} as RunRecord);

test('aggregate counts shippable, correct and pass-every-time per coder', () => {
  const s = aggregate([
    run('opus', 1, {}), run('opus', 2, {}),
    run('qwen', 1, {}),
    run('qwen', 2, { outcome: 'ROUND CAP 5', clean: false, shippable: false, correct: true }),
  ]);
  assert.deepEqual([s.perCoder.opus.passEveryTime, s.perCoder.qwen.passEveryTime], [1, 0]);
  assert.deepEqual([s.perCoder.opus.passAtLeastOnce, s.perCoder.qwen.passAtLeastOnce], [1, 1]);
  assert.deepEqual([s.perCoder.opus.shippable, s.perCoder.qwen.shippable], [2, 1]);
  assert.deepEqual([s.perCoder.opus.correct, s.perCoder.qwen.correct], [2, 2]);
  assert.equal(s.perCoder.opus.medianWallMin, 15);
  assert.equal(s.perCoder.opus.medianRounds, 1.5);
  assert.equal(s.perCoder.opus.fableTokPerRun, 1500);
  assert.equal(s.perCoder.opus.costUsd, 6);
  assert.deepEqual(s.perCell['T1|qwen'].map((r) => r.rep), [1, 2]);
});

test('aggregate: the brief case, one coder all shippable, the other one correct but not CLEAN', () => {
  const s = aggregate([
    run('opus', 1, {}), run('opus', 2, {}),
    run('qwen', 1, { outcome: 'HALTED', clean: false, shippable: false, correct: false }),
    run('qwen', 2, { outcome: 'ROUND CAP 5', clean: false, shippable: false, correct: true }),
  ]);
  assert.deepEqual([s.perCoder.opus.passEveryTime, s.perCoder.qwen.passEveryTime], [1, 0]);
  assert.deepEqual([s.perCoder.opus.shippable, s.perCoder.qwen.shippable], [2, 0]);
  assert.deepEqual([s.perCoder.opus.correct, s.perCoder.qwen.correct], [2, 1]);
});

test('collect counts the last non-VOID attempt, footnotes voids, and keeps pending entries', () => {
  const b = { createdAt: '', skillsSha: '', paused: null, entries: [
    { ticket: 'T1', coder: 'opus', rep: 1, state: 'done', attempts: [{ runId: 'a1' }, { runId: 'a2' }] },
    { ticket: 'T1', coder: 'qwen', rep: 1, state: 'done', attempts: [{ runId: 'q1' }], excludedAttempts: [{ runId: 'qx' }] },
    { ticket: 'T1', coder: 'gemma', rep: 1, state: 'running', attempts: [{ runId: 'g1' }] },
    { ticket: 'T2', coder: 'opus', rep: 1, state: 'pending', attempts: [] },
  ] } as unknown as Batch;
  const recs: Record<string, Partial<RunRecord>> = { a1: { outcome: 'VOID' }, a2: { outcome: 'CLEAN' }, q1: { outcome: 'HALTED' }, g1: { outcome: 'VOID' } };
  const c = collect(b, (id) => (recs[id] ? { runId: id, ...recs[id] } as RunRecord : null));
  assert.deepEqual(c.runs.map((r) => r.runId), ['a2', 'q1']);
  assert.deepEqual(c.cells.map((x) => `${x.coder}:${x.state}:${x.runId ?? '-'}`), ['opus:done:a2', 'qwen:done:q1', 'gemma:running:-', 'opus:pending:-']);
  assert.deepEqual(c.voided, { opus: 1, gemma: 1 });
});

test('scheduled keeps only the batch\'s own coders, tickets and repeats', () => {
  const e = (ticket: string, coder: string, rep: number) => ({ ticket, coder, rep, state: 'done', attempts: [] });
  const b = { createdAt: '', skillsSha: '', paused: null, entries: [
    e('T2', 'qwen', 3), e('T2', 'gemma', 3), e('T3', 'qwen', 4), e('T3', 'gemma', 4),
  ] } as unknown as Batch;
  assert.deepEqual(scheduled(b), { tickets: ['T2', 'T3'], coders: ['qwen', 'gemma'], reps: [3, 4] });
});

test('publicNote strips paths and shortens SHAs, keeps rescore and tool-version notes', () => {
  assert.equal(publicNote('worker 1 Read touched nonexistent path /Users/you/model-bench-runs/T1-coder-r1-a1-repo/src/x.js'), 'worker 1 Read touched nonexistent path <path>');
  assert.equal(publicNote('see ~/src/x, then (/tmp/a.b).'), 'see <path>, then (<path>).');
  const keep = ['tool version changed: codex codex-cli 1.0.0 → codex-cli 1.1.0', 'rescored hidden 3/8 → 8/8', 'reaudited T3'];
  for (const k of keep) assert.equal(publicNote(k), k);
  assert.equal(publicNote(`rescored at ${'a1b2c3d'}${'0'.repeat(33)}`), 'rescored at a1b2c3d');
});

test('publicNotes collapses duplicates after sanitizing', () => {
  assert.deepEqual(publicNotes(['read /a/b', 'read /c/d', 'other']), ['read <path> (×2)', 'other']);
});

test('assertPublic throws on a planted private string', () => {
  assert.throws(() => assertPublic('x /Users/you/y'));
  assert.throws(() => assertPublic('run fix-login-opus-r1-a1', ['fix-login']));
  assert.doesNotThrow(() => assertPublic('run T1-opus-r1-a1', ['T1']));
  assert.doesNotThrow(() => assertPublic('clean'));
});

test('relabel: exact one-pass ticket labels in every string, keys included', () => {
  const d = { tickets: [{ id: 'JOB-1' }, { id: 'JOB-10' }, { id: 'a"b' }], runs: [{ runId: 'JOB-10-opus-r1-a1', notes: ['see JOB-1 and a"b'] }], voided: { 'JOB-1': 1 } };
  const r = relabel(d, ['JOB-1', 'JOB-10', 'a"b']);
  assert.deepEqual(r, { tickets: [{ id: 'T1' }, { id: 'T2' }, { id: 'T3' }], runs: [{ runId: 'T2-opus-r1-a1', notes: ['see T1 and T3'] }], voided: { T1: 1 } });
  assert.deepEqual(relabel({ t: ['T2', 'T1'] }, ['T2', 'T1']), { t: ['T1', 'T2'] }); // a swap, not a chain
  assert.deepEqual(relabel({ at: '2026-11-18T20:00:00Z', id: 'T2-opus-r1-a1' }, ['T2', 'T1']), { at: '2026-11-18T20:00:00Z', id: 'T1-opus-r1-a1' }); // whole tokens only
  assert.doesNotThrow(() => assertPublic(JSON.stringify(relabel({ t: ['T2', 'T1'] }, ['T2', 'T1'])), ['T2', 'T1']));
  assert.doesNotThrow(() => assertPublic(JSON.stringify(relabel({ t: 'T2', at: '2026-11-18T21:00:00Z' }, ['T2'])), ['T2'])); // T2 alone becomes T1; T21 in a time is not T2
  assert.throws(() => assertPublic('run T2-opus-r1-a1', ['T2']));
  assert.deepEqual(relabel({ branch: 'fix-JOB-42', lower: 'fix-job-42' }, ['JOB-42']), { branch: 'fix-T1', lower: 'fix-T1' });
  assert.throws(() => assertPublic('fix-job-42', ['JOB-42']));
});
