import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initBatch, nextEntry, afterRun, mergeBatch, runBatch, stop } from '../src/batch.ts';
import type { Entry } from '../src/batch.ts';

process.env.BENCH_NO_EMAIL = '1';
const rec = (e: Entry, over: object = {}) => ({ runId: `${e.ticket}-${e.coder}-r${e.rep}-a${e.attempts.length + 1}`, outcome: 'CLEAN', infraVoid: false, voidReasons: [], ...over }) as Parameters<typeof afterRun>[2];
const none = () => null;
const quotaRec = (e: Entry, source: 'fable' | 'coder' | 'reviewer') => rec(e, { outcome: 'VOID', infraVoid: true, voidReasons: [{ code: 'quota', source, detail: 'limit' }] });
const never = () => { throw new Error('should not try another profile'); };

test('initBatch orders rep, then ticket, then coder, locals adjacent', () => {
  const b = initBatch(['T1', 'T2'], ['opus', 'astra', 'qwen', 'gemma'], 2, 'sha');
  assert.equal(b.entries.length, 16);
  assert.deepEqual(b.entries.slice(0, 5).map((e) => `${e.ticket}/${e.coder}/${e.rep}`),
    ['T1/opus/1', 'T1/astra/1', 'T1/qwen/1', 'T1/gemma/1', 'T2/opus/1']);
  assert.ok(b.entries.slice(0, 8).every((e) => e.rep === 1) && b.entries.slice(8).every((e) => e.rep === 2));
});

test('mergeBatch keeps existing entries and appends new ones', () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  b.entries[0].state = 'done';
  const m = mergeBatch(b, initBatch(['T1', 'T2'], ['opus'], 1, 'other'));
  assert.deepEqual(m.entries.map((e) => `${e.ticket}:${e.state}`), ['T1:done', 'T2:pending']);
  assert.equal(m.skillsSha, 'sha');
});

test('a running entry becomes pending with an interrupted attempt', () => {
  const b = initBatch(['T1'], ['opus', 'astra'], 1, 'sha');
  b.entries[0].state = 'running';
  assert.equal(nextEntry(b), b.entries[0]);
  assert.equal(b.entries[0].state, 'pending');
  assert.deepEqual(b.entries[0].attempts.map((a) => [a.outcome, a.voidReasons[0].detail]), [['VOID', 'interrupted']]);
});

test('valid run is done; three infra voids give up', () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  const e = b.entries[0];
  for (let i = 0; i < 3; i++) {
    assert.equal(e.state, 'pending');
    afterRun(b, e, rec(e, { outcome: 'VOID', infraVoid: true, voidReasons: [{ code: 'infra', detail: 'x' }] }), none);
  }
  assert.equal(e.state, 'gave-up');
  const f = initBatch(['T1'], ['opus'], 1, 'sha').entries[0];
  afterRun({ entries: [f] } as never, f, rec(f), none);
  assert.equal(f.state, 'done');
});

test('void-quota with no alternate profile pauses; with one it retries', () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  const e = b.entries[0];
  afterRun(b, e, quotaRec(e, 'fable'), () => '/p2');
  assert.equal(b.paused, null);
  assert.equal(e.state, 'pending');
  afterRun(b, e, quotaRec(e, 'fable'), none);
  assert.match(b.paused ?? '', /quota/);
  assert.equal(e.state, 'pending');
});

test('runBatch loops with a fake runOne, retries a void, and honours --only', async () => {
  const { runBatch } = await import('../src/batch.ts');
  const b = initBatch(['T1', 'T2'], ['opus'], 1, 'sha');
  const calls: string[] = [];
  b.skillsDigest = 'dig';
  const runOne = async (o: { ticket: string; coder: string; rep: number; attempt: number; skillsDigest?: string }) => {
    calls.push(`${o.ticket}-a${o.attempt}-${o.skillsDigest}`);
    const void_ = o.attempt === 1;
    return { runId: `${o.ticket}-a${o.attempt}`, outcome: void_ ? 'VOID' : 'CLEAN', infraVoid: void_, voidReasons: void_ ? [{ code: 'infra', detail: 'x' }] : [] } as never;
  };
  await runBatch(b, { runOne, only: 'T2', save: () => {} });
  assert.deepEqual(calls, ['T2-a1-dig', 'T2-a2-dig']);
  assert.deepEqual(b.entries.map((e) => e.state), ['pending', 'done']);
});


test('quota void on the final attempt still pauses', () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  const e = b.entries[0];
  for (let i = 0; i < 2; i++) afterRun(b, e, rec(e, { outcome: 'VOID', infraVoid: true, voidReasons: [{ code: 'infra', detail: 'x' }] }), none);
  afterRun(b, e, quotaRec(e, 'coder'), () => '/p2');
  assert.equal(e.state, 'gave-up');
  assert.match(b.paused ?? '', /quota/);
});

test('Fable-side quota switches Claude profile for every coder', () => {
  for (const coder of ['opus', 'astra', 'qwen', 'gemma'] as const) {
    const b = initBatch(['T1'], [coder], 1, 'sha');
    const e = b.entries[0];
    let tried = 0;
    afterRun(b, e, quotaRec(e, 'fable'), () => { tried++; return '/p2'; });
    assert.equal(tried, 1, coder);
    assert.equal(b.paused, null, coder);
    assert.equal(e.state, 'pending', coder);
  }
});

test('opus coder-side quota switches Claude profile', () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  const e = b.entries[0];
  afterRun(b, e, quotaRec(e, 'coder'), () => '/p2');
  assert.equal(b.paused, null);
  assert.equal(e.state, 'pending');
});

test('astra coder-side quota pauses without trying another profile', () => {
  const b = initBatch(['T1'], ['astra'], 1, 'sha');
  const e = b.entries[0];
  afterRun(b, e, quotaRec(e, 'coder'), never);
  assert.match(b.paused ?? '', /quota/);
  assert.match(b.paused ?? '', /coder/);
});

test('reviewer-side quota pauses without trying another profile, even with a Fable-side one', () => {
  for (const reasons of [['reviewer'], ['fable', 'reviewer']] as const) {
    const b = initBatch(['T1'], ['opus'], 1, 'sha');
    const e = b.entries[0];
    afterRun(b, e, rec(e, { outcome: 'VOID', infraVoid: true, voidReasons: reasons.map((source) => ({ code: 'quota', source, detail: 'limit' })) }), never);
    assert.match(b.paused ?? '', /reviewer/);
  }
});

test('local coder-side quota is infra: plain retry, no pause, no profile switch', () => {
  for (const coder of ['qwen', 'gemma'] as const) {
    const b = initBatch(['T1'], [coder], 1, 'sha');
    const e = b.entries[0];
    afterRun(b, e, quotaRec(e, 'coder'), never);
    assert.equal(b.paused, null, coder);
    assert.equal(e.state, 'pending', coder);
  }
});

test('runBatch: any other runOne throw is an infra void attempt', async () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  await runBatch(b, { runOne: async () => { throw new Error('npm ci failed'); }, save: () => {}, alternate: none });
  assert.deepEqual(b.entries[0].attempts.map((a) => [a.infraVoid, a.voidReasons[0].code]), [[true, 'infra'], [true, 'infra'], [true, 'infra']]);
  assert.equal(b.entries[0].state, 'gave-up');
});

test('runBatch: a tampered run dir is a VOID run-dir-tampered attempt, not infra', async () => {
  const { RunDirTamperedError } = await import('../src/safefs.ts');
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  await runBatch(b, { runOne: async () => { throw new RunDirTamperedError('/r/final.diff is a symlink'); }, save: () => {}, alternate: none });
  const a = b.entries[0].attempts[0];
  assert.deepEqual([a.outcome, a.infraVoid, a.voidReasons[0].code], ['VOID', false, 'run-dir-tampered']);
  assert.match(a.voidReasons[0].detail, /final\.diff is a symlink/);
});

test('runBatch: a stop requested during a run records nothing and starts no further run', async () => {
  const b = initBatch(['T1'], ['opus', 'astra'], 1, 'sha');
  const started: string[] = [];
  await runBatch(b, { save: () => {}, runOne: async (o) => { started.push(o.coder); stop.requested = true; return { runId: 'x', outcome: 'VOID', infraVoid: true, voidReasons: [] } as any; } });
  stop.requested = false;
  assert.deepEqual(started, ['opus']);
  assert.deepEqual(b.entries.map((e) => [e.state, e.attempts.length]), [['running', 0], ['pending', 0]]);
});

test('runBatch: a stop requested before any run sends no batch-finished summary', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  stop.requested = true;
  try { await runBatch(initBatch(['T1'], ['opus'], 1, 'sha'), { save: () => {}, runOne: async () => { throw new Error('should not run'); } }); }
  finally { stop.requested = false; }
  assert.ok(!log.mock.calls.some((c) => String(c.arguments[0]).includes('batch finished')));
});

const authRec = (e: Entry, source: 'fable' | 'coder') => rec(e, { outcome: 'VOID', infraVoid: true, claudeProfile: '/p1', voidReasons: [{ code: 'infra', source, detail: `${source} auth: OAuth session expired` }] });

test('fable auth void tries the next profile, and pauses naming the profile when none is left', () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  const e = b.entries[0];
  afterRun(b, e, authRec(e, 'fable'), () => '/p2');
  assert.equal(b.paused, null);
  assert.equal(e.state, 'pending');
  afterRun(b, e, authRec(e, 'fable'), none);
  assert.match(b.paused ?? '', /Claude login expired on \/p1/);
});

test('coder auth void pauses without trying another profile', () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  afterRun(b, b.entries[0], authRec(b.entries[0], 'coder'), never);
  assert.match(b.paused ?? '', /Claude login expired on \/p1/);
});

test('an interrupted last entry that gives up is saved before the batch reports finished', async () => {
  const b = initBatch(['T1'], ['opus'], 1, 'sha');
  const e = b.entries[0];
  const v = { outcome: 'VOID', infraVoid: true, voidReasons: [{ code: 'infra' as const, detail: 'interrupted' }] };
  e.attempts.push({ runId: 'T1-opus-r1-a1', ...v }, { runId: 'T1-opus-r1-a2', ...v });
  e.state = 'running'; // killed during its third attempt
  let saved = '';
  await runBatch(b, { runOne: async () => { throw new Error('nothing is left to run'); }, save: (x) => { saved = JSON.stringify(x); } });
  assert.equal(JSON.parse(saved).entries[0].state, 'gave-up');
});
