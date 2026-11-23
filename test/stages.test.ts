import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseClaudeLog } from '../src/parse/claude.ts';
import { countRounds, detachedRounds, findingsIn, gatesIn, ranReview, resultRounds, reviewRounds, spanMs, stagesFrom } from '../src/stages.ts';
import type { Stage } from '../src/stages.ts';
import { priceUsd } from '../src/price.ts';
import { ollamaVoids, otherModels } from '../src/run.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stages-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
import type { PassRecord } from '../src/worker.ts';

const pass = (n: number, startedAt: string, endedAt: string) => ({ n, kind: n === 1 ? 'implement' : 'fix', startedAt, endedAt }) as PassRecord;

test('stages: coder, gates, review, coder, review in time order; rounds and findings', async () => {
  const fable = await parseClaudeLog(path.join(import.meta.dirname, 'fixtures', 'fable-stages.jsonl'));
  const passes = [pass(1, '2026-11-18T10:00:01.000Z', '2026-11-18T10:09:59.000Z'), pass(2, '2026-11-18T10:21:01.000Z', '2026-11-18T10:29:59.000Z')];
  const s = stagesFrom(fable, passes);
  assert.deepEqual(s.map((x) => x.kind), ['coder', 'gates', 'review', 'coder', 'review']);
  assert.equal(s.filter((x) => x.kind === 'review').length, 2); // rounds
  assert.deepEqual(s[2], { name: 'review round 1', start: '2026-11-18T10:13:00.000Z', end: '2026-11-18T10:20:00.000Z', kind: 'review' });
  assert.equal(findingsIn(resultRounds(fable)), 2); // the detached launch, the pgrep poll and the log read are not rounds
  assert.deepEqual(gatesIn(fable), [{ passed: true, detail: 'cd /wt && node --test' }]);
});

test('detachedRounds: one round per owned log, with outcome, findings, driver and log times', () => {
  const dir = path.join(tmp, 'repo-reviews');
  fs.mkdirSync(dir);
  const since = new Date(Date.now() - 120_000);
  // ec-implement's `date +%H:%M:%S` heartbeat, `s` seconds after the run start.
  const at = (s: number) => new Date(since.getTime() + s * 1000);
  const hb = (s: number) => `review running ${at(s).toTimeString().slice(0, 8)}\n`;
  const w = (f: string, t: string) => fs.writeFileSync(path.join(dir, f), t);
  w('T-r1.sh', 'cd "/runs/R/wt" || exit 1\n'); w('T-r1.log', hb(10) + 'FINDINGS (3)\n# Codex Review\n- [P2] a\n');
  w('T-r2.log', hb(20) + 'UNREVIEWED (exit 2)\nREVIEW_IDENTITY repository=/runs/R/wt worktree=/runs/R/wt base=b head=h\n# Claude Review\n');
  w('T-r3.sh', 'cd "/runs/R/wt" || exit 1\n'); w('T-r3.log', hb(30)); // still running: no outcome line
  w('other.sh', 'cd "/elsewhere" || exit 1\n'); w('other.log', 'FINDINGS (9)\n'); // another checkout's review
  w('old.sh', 'cd "/runs/R/wt" || exit 1\n'); w('old.log', 'FINDINGS (5)\n');
  fs.utimesSync(path.join(dir, 'old.log'), new Date(0), new Date(0)); // before the run started
  fs.writeFileSync(path.join(tmp, 'not-a-review.log'), 'FINDINGS (7)\n');
  // An earlier rep's log overwritten by this run keeps the old birthtime (back-dating mtime pulls APFS birthtime back too).
  w('T-r4.sh', 'cd "/runs/R/wt" || exit 1\n'); w('T-r4.log', 'FINDINGS (9)\n');
  fs.utimesSync(path.join(dir, 'T-r4.log'), new Date(0), new Date(0)); w('T-r4.log', hb(50));
  // No heartbeat line: falls back to the birthtime, clamped into [since, mtime].
  w('T-r5.sh', 'cd "/runs/R/wt" || exit 1\n'); w('T-r5.log', 'FINDINGS (9)\n');
  fs.utimesSync(path.join(dir, 'T-r5.log'), new Date(0), new Date(0)); w('T-r5.log', 'NO-FINDINGS-SIGNAL\n');
  const r = detachedRounds(tmp, since, (wt) => wt.startsWith('/runs/R/')).sort((a, b) => a.log!.localeCompare(b.log!));
  assert.deepEqual(r.map((x) => [path.basename(x.log!), x.outcome, x.findings, x.driver]), [
    ['T-r1.log', 'FINDINGS (3)', 3, 'codex'], ['T-r2.log', 'UNREVIEWED (exit 2)', 0, 'claude'], ['T-r3.log', null, 0, null], ['T-r4.log', null, 0, null],
    ['T-r5.log', 'NO-FINDINGS-SIGNAL', 0, null]]);
  // The heartbeat is the launch time (second resolution), not the overwritten log's stale birthtime or the run start.
  assert.deepEqual(r.slice(0, 4).map((x) => Math.floor(Date.parse(x.start) / 1000)), [10, 20, 30, 50].map((s) => Math.floor(at(s).getTime() / 1000)));
  assert.ok(r.every((x) => Date.parse(x.start) >= since.getTime() && Date.parse(x.start) <= Date.parse(x.end)));
  assert.equal(findingsIn(r), 3);
  assert.equal(stagesFrom({ toolCalls: [] } as any, [], r).filter((s) => s.kind === 'review').length, 5);
});

test('ollamaVoids: a down server or crash text in error channels is an infra void', () => {
  assert.deepEqual(ollamaVoids(0, ['ok', 'Tool ran']), []);
  assert.deepEqual(ollamaVoids(1, []).map((v) => v.code), ['infra']);
  for (const t of ['API Error: Connection error.', 'connect ECONNREFUSED 127.0.0.1:11434', 'llama runner process has terminated: signal: killed', 'model requires more system memory (80 GiB) than is available'])
    assert.equal(ollamaVoids(0, ['x', t]).length, 1, t);
});

test('priceUsd: OpenAI input includes cached tokens; locals are free; unknown models throw', () => {
  assert.equal(priceUsd('gpt-6-astra', { input: 1_000_000, cacheRead: 400_000, cacheWrite: 0, output: 100_000 }), 11.4);
  assert.equal(priceUsd('claude-opus-5-5', { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 0 }), 4.2);
  assert.equal(priceUsd('gemini-4-neon-high', { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 100_000 }), 4.65); // agy reports cache apart from input
  assert.equal(priceUsd('gemma4:31b', { input: 9e6, cacheRead: 0, cacheWrite: 0, output: 9e6 }), 0);
  assert.throws(() => priceUsd('mystery', { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }), /no price/);
});

test('otherModels lists loaded models other than the coder', () => {
  const ps = 'NAME                       ID              SIZE     PROCESSOR    UNTIL\nqwen3-coder-next:latest    abc    52 GB    100% GPU     4 minutes from now\ngemma4:31b    def    20 GB    100% GPU     Forever\n';
  assert.deepEqual(otherModels(ps, 'qwen3-coder-next:latest'), ['gemma4:31b']);
  assert.deepEqual(otherModels('NAME ID SIZE PROCESSOR UNTIL\n', 'gemma4:31b'), []);
});

// Synthetic Fable logs with typical shapes: Bash calls and their results at 10:<m>.
const at = (m: string) => `2026-11-18T10:${m}:00.000Z`;
let n = 0;
const call = (m: string, command: string, output: string) => {
  const id = `tu_${++n}`;
  return [{ type: 'assistant', timestamp: at(m), message: { id: `msg_${n}`, model: 'claude-fable-5-2', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
    { type: 'user', timestamp: at(m), message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } }];
};
const body = (outcome: string, d: string, k: number, items: string) => `${outcome}\nREVIEW_IDENTITY repository=/wt worktree=/wt base=bbb head=aaa\n`
  + `===== reviewed HEAD aaa BASE bbb IN /wt =====\n===== /tmp/${d}/r${k}.md =====\n# Codex Review\n\nTarget: branch diff against bbb\n${items}`;
const fableOf = (name: string, lines: object[]) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return parseClaudeLog(f);
};

// Fable's own wrapper: it writes a script, starts it in the background with `| tee <log>`,
// polls the log, and reads the outcome later. No command names codex-review.
test('review rounds from tool results: a wrapper script, a background launch, a log read twice', async () => {
  const r1 = body('FINDINGS (2)', 'd1', 1, '- [P2] x\n- [P3] y');
  const lines = [
    ...call('00', `cat > "$S/review-round.sh" <<'EOF'\ncd /wt || exit 1\nrun the review\nEOF`, ''),
    ...call('01', 'bash "$S/review-round.sh" 0 2>&1 | tee "$S/review-r1.log"', 'Command running in background with ID: b1.'),
    ...call('03', 'tail -1 "$S/review-r1.log"', 'review running 10:02:59'), // a poll: no outcome yet
    ...call('05', 'grep -c "review running" "$S/review-r1.log"; grep -v "^review running" "$S/review-r1.log"', `2\n${r1}`),
    ...call('06', 'cat "$S/review-r1.log"', `review running 10:02:59\n${r1}`), // the same round read again
    ...call('10', 'bash "$S/review-round.sh" 1 2>&1 | tee "$S/review-r2.log"', 'Command running in background with ID: b2.'),
    ...call('14', 'grep -v "^review running" "$S/review-r2.log"', body('NO-FINDINGS-SIGNAL (read the body below)', 'd2', 2, 'No defects.')),
  ];
  const f = path.join(tmp, 'wrapper.jsonl');
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const fable = await parseClaudeLog(f);
  const r = reviewRounds(fable);
  // Each round runs from the call that launched it (tee into its log) to the result that showed its outcome.
  assert.deepEqual(r.map((x) => [x.outcome, x.findings, x.driver, x.start, x.end]), [
    ['FINDINGS (2)', 2, 'codex', at('01'), at('05')], ['NO-FINDINGS-SIGNAL (read the body below)', 0, 'codex', at('10'), at('14')]]);
  assert.equal(findingsIn(r), 2);
  assert.equal(stagesFrom(fable, [], r).filter((s) => s.kind === 'review').length, 2);

  // A detached log holding round 1's body file is the same round: counted once, with the log's times.
  const dir = path.join(tmp, 'wrap-reviews');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'T-r1.sh'), 'cd "/wt" || exit 1\n');
  fs.writeFileSync(path.join(dir, 'T-r1.log'), r1 + '\n');
  const det = detachedRounds(tmp, new Date(Date.now() - 60_000), (wt) => wt === '/wt').filter((x) => x.log?.startsWith(dir));
  assert.equal(det.length, 1);
  const all = reviewRounds(fable, det);
  assert.equal(all.length, 2);
  assert.equal(all[0].log, path.join(dir, 'T-r1.log'));
});

test('spanMs: overlapping stages count once', () => {
  const st = (a: string, b: string): Stage => ({ name: 'r', kind: 'review', start: `2026-11-18T10:${a}:00.000Z`, end: `2026-11-18T10:${b}:00.000Z` });
  assert.equal(spanMs([st('20', '30'), st('00', '10'), st('05', '15'), st('06', '07')]), 25 * 60_000);
  assert.equal(spanMs([]), 0);
});

test('an outcome-only partial read is no round: grep FINDINGS then cat of the same log is one round', async () => {
  const fable = await fableOf('partial.jsonl', [
    ...call('01', 'bash "$S/review-round.sh" 0 2>&1 | tee "$S/review-r1.log"', 'Command running in background with ID: b1.'),
    ...call('05', 'grep -m1 FINDINGS "$S/review-r1.log"', 'FINDINGS (2)'),
    ...call('06', 'cat "$S/review-r1.log"', body('FINDINGS (2)', 'd1', 1, '- [P2] x\n- [P3] y')),
  ]);
  const r = reviewRounds(fable);
  assert.deepEqual(r.map((x) => [x.body, x.start, x.end]), [['/tmp/d1/r1.md', at('01'), at('06')]]);
  assert.equal(findingsIn(r), 2);
});

test('two outcome-only reads of different logs identify no round; rounds then come from Fable\'s report, with a note', async () => {
  const fable = await fableOf('outcome-only.jsonl', [
    ...call('05', 'head -1 "$S/review-r1.log"', 'FINDINGS (1)'),
    ...call('09', 'head -1 "$S/review-r2.log"', 'FINDINGS (1)'),
  ]);
  assert.deepEqual(reviewRounds(fable), []);
  assert.deepEqual(countRounds(0, 2), { rounds: 2, notes: ['Fable reported 2 rounds; harness identified 0'] });
  assert.deepEqual(countRounds(2, 2), { rounds: 2, notes: [] });
  assert.deepEqual(countRounds(2, null), { rounds: 2, notes: [] });
  assert.deepEqual(countRounds(3, 2), { rounds: 3, notes: ['Fable reported 2 rounds; harness identified 3'] });
});

test('FINDINGS (2), a fix pass, then a clean round: 2 rounds, 2 findings', async () => {
  const fable = await fableOf('fix-cycle.jsonl', [
    ...call('01', 'bash "$S/review-round.sh" 0 2>&1 | tee "$S/review-r1.log"', 'Command running in background with ID: b1.'),
    ...call('05', 'grep -v "^review running" "$S/review-r1.log"', body('FINDINGS (2)', 'd1', 1, '- [P2] x\n- [P3] y')),
    ...call('06', 'bench-worker --run /r --kind fix', 'pass 2 done'),
    ...call('10', 'bash "$S/review-round.sh" 1 2>&1 | tee "$S/review-r2.log"', 'Command running in background with ID: b2.'),
    ...call('14', 'grep -v "^review running" "$S/review-r2.log"', body('NO-FINDINGS-SIGNAL (read the body below)', 'd2', 2, 'No defects.')),
  ]);
  const r = reviewRounds(fable).filter(ranReview);
  assert.equal(r.length, 2);
  assert.equal(findingsIn(r), 2);
});
