import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODERS } from '../src/config.ts';
import type { CoderId } from '../src/config.ts';
import { prepareRanking, recordRanking } from '../src/rank.ts';
import { aggregate } from '../src/report/aggregate.ts';
import type { RunRecord } from '../src/run.ts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rank-')));
const ids = Object.keys(CODERS) as CoderId[];
const rec = (ticket: string, coder: CoderId, rep = 1): RunRecord =>
  ({ runId: `${ticket}-${coder}-r${rep}-a1`, ticket, coder, rep, attempt: 1, outcome: 'CLEAN', finalDiff: 'final.diff' } as RunRecord);
const write = (r: RunRecord, diff: string) => {
  fs.mkdirSync(path.join(tmp, r.runId), { recursive: true });
  fs.writeFileSync(path.join(tmp, r.runId, 'run.json'), JSON.stringify(r));
  fs.writeFileSync(path.join(tmp, r.runId, 'final.diff'), diff);
};
const runs = ['T1', 'T2'].flatMap((t) => ids.map((c) => rec(t, c)));
for (const r of runs) write(r, `diff --git a/x b/x\n+const v = "<${r.ticket}>";\n`);
const leaky = rec('T3', 'opus');
write(leaky, '+// written by Opus (claude-opus-5-5) for qwen3-coder-next:latest via claude-fable-5-2\n');
const later = rec('T1', 'opus', 2); // repeat 2 is never ranked
write(later, '+repeat two\n');
const secrets = [...ids.flatMap((id) => [id, CODERS[id].name, CODERS[id].model]), 'claude-fable-5-2'];

test('the same seed gives the same labels; each ticket maps A, B, ... to its repeat-1 runs, one per coder', () => {
  const a = prepareRanking([...runs, later], 's1', tmp), b = prepareRanking([...runs, later], 's1', tmp);
  assert.deepEqual(a.key, b.key);
  assert.deepEqual(Object.keys(a.key).sort(), ['T1', 'T2']);
  assert.deepEqual(Object.values(a.key.T1).sort(), runs.filter((r) => r.ticket === 'T1').map((r) => r.runId).sort());
  assert.deepEqual(Object.keys(a.key.T1).sort(), ['A', 'B', 'C', 'D', 'E', 'F'].slice(0, ids.length));
  assert.match(prepareRanking(runs, 's1', tmp).pages.T1, new RegExp(`rank A-${'ABCDEF'[ids.length - 1]}, best first`));
  const seeds = ['s1', 's2', 's3', 's4', 's5'].map((s) => JSON.stringify(prepareRanking(runs, s, tmp).key));
  assert.ok(new Set(seeds).size > 1, 'different seeds shuffle differently');
});

test('pages are blind: no coder id, name or model id, and diffs are HTML-escaped', () => {
  const { pages } = prepareRanking([...runs, leaky], 's1', tmp);
  assert.deepEqual(Object.keys(pages).sort(), ['T1', 'T2', 'T3']);
  for (const html of Object.values(pages)) for (const s of secrets) assert.ok(!html.toLowerCase().includes(s.toLowerCase()), `page contains ${s}`);
  assert.match(pages.T3, /\[redacted\]/);
  assert.match(pages.T1, /&lt;T1&gt;/);
  assert.ok(!pages.T1.includes('"<T1>"'));
});

test('recordRanking writes blindRank (1 = best) through the key', () => {
  fs.mkdirSync(path.join(tmp, 'rank'), { recursive: true });
  const key = { A: 'T1-opus-r1-a1', B: 'T1-astra-r1-a1', C: 'T1-qwen-r1-a1', D: 'T1-gemma-r1-a1' };
  fs.writeFileSync(path.join(tmp, 'rank', 'key.json'), JSON.stringify({ X: key }));
  recordRanking('X', 'B>A>C>D', tmp);
  const rank = (id: string) => JSON.parse(fs.readFileSync(path.join(tmp, id, 'run.json'), 'utf8')).blindRank;
  assert.deepEqual([key.B, key.A, key.C, key.D].map(rank), [1, 2, 3, 4]);
});

test('recordRanking rejects bad orders and unknown tickets', () => {
  for (const bad of ['B>A>C', 'B>A>C>E', 'B>A>A>D', 'B>A>C>D>A', 'BACD', ''])
    assert.throws(() => recordRanking('X', bad, tmp), /order/, bad);
  assert.throws(() => recordRanking('NOPE', 'A>B>C>D', tmp), /NOPE/);
});

test('aggregate reports the median of blindRank, null when unranked', () => {
  const r = (coder: CoderId, blindRank?: number) => ({ ...rec('T1', coder), wallMs: 0, coderMs: 0, rounds: 0, tokens: { fable: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, costUsd: { coder: 0, fable: 0, review: 0 }, blindRank }) as RunRecord;
  const s = aggregate([r('opus', 1), r('opus', 2), r('opus'), r('qwen')]).perCoder;
  assert.equal(s.opus.medianBlindRank, 1.5);
  assert.equal(s.qwen.medianBlindRank, null);
});
