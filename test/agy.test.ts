import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAgyLog } from '../src/parse/agy.ts';
import { signalOf } from '../src/parse/signal.ts';
import { progressed, QUOTA_RE } from '../src/watchdog.ts';
import { audit } from '../src/audit.ts';
import { CODERS, PATHS } from '../src/config.ts';
import { initBatch, mergeBatch } from '../src/batch.ts';
import { benchJail, sandboxProfile } from '../src/jail.ts';
import { emptyLog } from '../src/parse/lines.ts';

const fx = path.join(import.meta.dirname, 'fixtures', 'agy-stream.jsonl');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
PATHS.sourceRepo = path.join(tmp, 'source-repo');

test('parseAgyLog: model, tool calls, result usage (output already includes thinking), final text', async () => {
  const p = await parseAgyLog(fx);
  assert.deepEqual(p.modelsSeen, ['gemini-4-neon-high']);
  assert.deepEqual(p.toolCalls.map((t) => [t.tool, t.input]), [['run_command', 'cat a.txt'], ['read_file', '{"Path":"/tmp/agy-fixture/a.txt"}']]);
  assert.match(p.toolCalls[0].output ?? '', /Command exited with code 0/);
  assert.equal(p.toolCalls[0].isError, false);
  assert.deepEqual(p.tokens, { input: 25000, output: 300, cacheRead: 36000, cacheWrite: 0 });
  assert.equal(p.finalText, 'DONE\n');
  assert.deepEqual(p.errors, []);
  assert.equal(p.badLines, 0);
});

test('parseAgyLog: a killed pass (no result) sums the steps; an ERROR result is an error', async () => {
  const lines = fs.readFileSync(fx, 'utf8').trim().split('\n');
  const killed = path.join(tmp, 'killed.jsonl');
  fs.writeFileSync(killed, lines.slice(0, -1).join('\n') + '\n');
  assert.deepEqual((await parseAgyLog(killed)).tokens, { input: 22000, output: 180, cacheRead: 18000, cacheWrite: 0 });
  const failed = path.join(tmp, 'failed.jsonl');
  fs.writeFileSync(failed, '{"event":"result","result":{"status":"ERROR","response":"","error":"quota exhausted for model"}}\n');
  assert.deepEqual((await parseAgyLog(failed)).errors, ['quota exhausted for model']);
  // an error result without usage keeps what the finished steps counted
  const failedLate = path.join(tmp, 'failed-late.jsonl');
  fs.writeFileSync(failedLate, lines.slice(0, -1).join('\n') + '\n{"event":"result","result":{"status":"ERROR","response":"","error":"quota exhausted for model"}}\n');
  assert.deepEqual((await parseAgyLog(failedLate)).tokens, { input: 22000, output: 180, cacheRead: 18000, cacheWrite: 0 });
});

test('agy signal: an ERROR result is signal (quota trips the watchdog), tool output and prose are not', () => {
  const text = fs.readFileSync(fx, 'utf8');
  assert.equal(signalOf(text, 'agy'), '');
  const err = '{"event":"result","result":{"status":"ERROR","error":"You have hit your limit for this model"}}';
  assert.match(signalOf(err, 'agy'), /hit your limit/);
  assert.ok(QUOTA_RE.test(signalOf(err, 'agy')));
  assert.ok(progressed('{"event":"step_update","step_update":{"state":"ACTIVE"}}\n'));
});

test('audit: an agy run_command reading the real source-repo checkout is an outside read', () => {
  const w = { ...emptyLog(), modelsSeen: ['gemini-4-neon-high'], toolCalls: [{ at: '', tool: 'run_command', input: `cat ${PATHS.sourceRepo}/package.json` }] };
  const v = audit({ passes: [], fable: emptyLog(), workers: [w], finalDiffPaths: [], endTree: {}, coder: CODERS.neon, forbiddenRoots: [PATHS.sourceRepo] });
  assert.ok(v.some((r) => r.code === 'outside-read' && /^worker 1 run_command/.test(r.detail)), JSON.stringify(v));
  assert.ok(!v.some((r) => r.code === 'wrong-model'));
});

test('mergeBatch records a newly added tool version and keeps the original ones', () => {
  const old = initBatch(['T1'], ['opus'], 1, 'sha', { toolVersions: { claude: 'a', codex: 'b', ollama: 'c' } });
  const m = mergeBatch(old, initBatch(['T1'], ['neon'], 1, 'sha2', { toolVersions: { claude: 'NEW', codex: 'NEW', ollama: 'NEW', agy: '2.0.0' } }));
  assert.deepEqual(m.toolVersions, { claude: 'a', codex: 'b', ollama: 'c', agy: '2.0.0' });
  assert.deepEqual(m.entries.map((e) => e.coder), ['opus', 'neon']);
});

test('benchJail: ~/.gemini is writable, its config and cross-run memory are not', () => {
  const p = sandboxProfile(benchJail(path.join(tmp, 'run'), 'default'));
  const g = path.join(fs.realpathSync(os.homedir()), '.gemini'); // the profile resolves the home, whether or not ~/.gemini exists yet
  const gReal = fs.existsSync(g) ? fs.realpathSync(g) : g;
  const allow = p.split('\n').find((l) => l.startsWith('(allow file-write*') && l.includes(gReal))!;
  const deny = p.split('\n').find((l) => l.startsWith('(deny file-write*') && l.includes('GEMINI.md'))!;
  assert.ok(allow && deny);
  for (const f of ['antigravity-cli/implicit', 'antigravity-cli/skills', 'antigravity-cli/updater', 'settings.json']) assert.ok(deny.includes(f), f);
  assert.ok(deny.includes('conversation_summaries'));
  assert.ok(!deny.includes('antigravity-cli/bin'), 'agy rewrites its run_command shim there on every command');
});
