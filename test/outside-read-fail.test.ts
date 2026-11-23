import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreOutcome, isCoderRead } from '../src/run.ts';

const read = (who: string) => ({ code: 'outside-read' as const, detail: `${who} Read touched /Users/you/src/source-repo/x.js` });

test('a worker outside read scores OUTSIDE READ, not VOID, and leaves no void reason', () => {
  const r = scoreOutcome([read('worker 1')], null, [], undefined);
  assert.equal(r.outcome, 'OUTSIDE READ');
  assert.deepEqual(r.voidReasons, []);
  assert.equal(r.coderReads.length, 1);
});

test('Fable or reviewer outside reads still void', () => {
  assert.equal(scoreOutcome([read('Fable')], null, [], undefined).outcome, 'VOID');
  assert.equal(scoreOutcome([{ code: 'outside-read', detail: 'reviewer log 1 cites /x' }], null, [], undefined).outcome, 'VOID');
  assert.equal(isCoderRead(read('worker 12')), true);
});

test('any other void reason wins over a worker outside read', () => {
  const r = scoreOutcome([read('worker 1'), { code: 'quota', detail: 'q' }], null, [], undefined);
  assert.equal(r.outcome, 'VOID');
  assert.deepEqual(r.voidReasons.map((v) => v.code), ['quota']);
});

test('no void reasons keeps the normal outcome', () => {
  assert.equal(scoreOutcome([], 'run-cap', [], undefined).outcome, 'RUN CAP');
});
