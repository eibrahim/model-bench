import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planPrompt, runPrompt, fableArgs } from '../src/prompt.ts';
import { failuresConfinedTo } from '../src/kitcheck.ts';

const base = { ticketMd: '/p/ticket.md', planPath: '/p/plan.md', workerCmd: '/bin/bench-worker --run /r', runDir: '/r' };

test('runPrompt carries every required instruction', () => {
  const p = runPrompt(base);
  for (const s of ['approved-plan', '/p/plan.md', '/p/ticket.md', 'Linear is not available', base.workerCmd, '--kind implement', '--kind fix',
    'Stage 4.5', 'Stage 5', 'Stage 6', 'never edit', 'never use subagents', 'whatever round limit the skill sets', 'stop after completed review round 5',
    'ROUND CAP 5', '--model gpt-6.1-sol --effort medium', 'no push', 'no follow-up tickets', 'exits with 70 or 71', 'CODER CAP', 'BENCH RESULT: <CLEAN|ROUND CAP 5|CODER CAP|HALTED> rounds=<n> worktree=<abs path>']) {
    assert.ok(p.includes(s), `missing: ${s}`);
  }
  assert.ok(!p.includes('Known-flaky'));
});

test('runPrompt adds the known-flaky clause only when listed', () => {
  const p = runPrompt({ ...base, knownFlaky: ['test/a.test.js', 'test/b.test.js'] });
  assert.ok(p.includes('Known-flaky tests unrelated to this ticket: test/a.test.js, test/b.test.js. If only these fail in Stage 5, re-run them once; never send them to the worker as a defect, never ask the worker to change them.'));
  assert.ok(!runPrompt({ ...base, knownFlaky: [] }).includes('Known-flaky'));
});

test('planPrompt asks for approach-level plan, pre-approved, saved to planOut', () => {
  const p = planPrompt('/p/ticket.md', '/out/plan.md');
  for (const s of ['level of approach', 'no exact new function names', 'through Stage 3', 'pre-approved', 'no human', '/out/plan.md', '/p/ticket.md']) assert.ok(p.includes(s), `missing: ${s}`);
});

test('fableArgs differs by Write permission only', () => {
  const head = ['-p', '--model', 'claude-fable-5-2', '--effort', 'high', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--disallowedTools'];
  assert.deepEqual(fableArgs('run'), [...head, 'Edit', 'Write', 'NotebookEdit', 'Agent']);
  assert.deepEqual(fableArgs('plan'), [...head, 'Edit', 'NotebookEdit', 'Agent']);
});

test('failuresConfinedTo accepts only failures inside the known-flaky files', () => {
  const out = (f: string[]) => '✖ failing tests:\n' + f.map((x) => `test at ${x}:12:3\n✖ boom`).join('\n');
  const flaky = ['test/flaky-timer.test.js'];
  assert.deepEqual(failuresConfinedTo(out(['test/flaky-timer.test.js']), flaky), ['test/flaky-timer.test.js']);
  assert.equal(failuresConfinedTo(out(['test/flaky-timer.test.js', 'test/x.test.js']), flaky), null);
  assert.equal(failuresConfinedTo('no failure listing', flaky), null);
  assert.equal(failuresConfinedTo(out(['test/x.test.js']), []), null);
});
