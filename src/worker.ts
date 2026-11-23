// bench-worker --run <runDir> [--kind implement|fix]: runs one coder pass for the run's contestant.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { CODERS, LIMITS } from './config.ts';
import type { CoderId } from './config.ts';
import { benchEnv } from './env.ts';
import { snapshotTree } from './tree.ts';
import { parseClaudeLog } from './parse/claude.ts';
import { codexSessionModels, parseCodexLog } from './parse/codex.ts';
import { addModel } from './parse/lines.ts';
import { parseAgyLog } from './parse/agy.ts';
import type { Tokens } from './parse/types.ts';

export interface PassRecord {
  n: number; kind: 'implement' | 'fix'; startedAt: string; endedAt: string; ms: number; exitCode: number;
  logOut: string; logErr: string; modelsSeen: string[]; tokens: Tokens;
  treeBefore: Record<string, string>; treeAfter: Record<string, string>; capHit: boolean; apiRetries: number;
}

const { values } = parseArgs({ options: { run: { type: 'string' }, kind: { type: 'string', default: 'implement' } } });
if (!values.run || (values.kind !== 'implement' && values.kind !== 'fix')) {
  process.stderr.write('usage: bench-worker --run <runDir> [--kind implement|fix]\n');
  process.exit(2);
}
const runDir = path.resolve(values.run);
const kind = values.kind;
const cfg: { coder: CoderId; guard: string; claudeProfile: string } = JSON.parse(fs.readFileSync(path.join(runDir, 'run-config.json'), 'utf8'));
const coder = CODERS[cfg.coder];
if (!coder) throw new Error(`unknown coder in run-config.json: ${cfg.coder}`);

const passesPath = path.join(runDir, 'passes.jsonl');
const earlier: { ms: number }[] = fs.existsSync(passesPath) ? fs.readFileSync(passesPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const capMs = Number(process.env.BENCH_CODER_MS) || LIMITS.coderMs; // override is for tests only
const remaining = capMs - earlier.reduce((s, p) => s + p.ms, 0);
if (remaining <= 0) { console.log('BENCH CODER CAP REACHED'); process.exit(70); }

const n = earlier.length + 1;
const logOut = `pass-${n}.out.jsonl`, logErr = `pass-${n}.err.log`;
const cwd = process.cwd();

const env = { ...benchEnv({ coder, pinModel: coder.model, claudeProfile: coder.route === 'codex' ? undefined : cfg.claudeProfile }), GIT_CONFIG_PARAMETERS: cfg.guard };
const claudeArgs = ['-p', '--model', coder.model, ...(coder.effort ? ['--effort', coder.effort] : []), '--dangerously-skip-permissions', '--output-format', 'stream-json', '--verbose'];
const [cmd, ...args] = process.env.BENCH_FAKE_CODER ? [process.env.BENCH_FAKE_CODER]
  : coder.route === 'codex'
    // BENCH_CODEX_LAUNCHER: an optional wrapper (e.g. one that picks among several Codex accounts), called as
    // `<launcher> --model M --effort E -- codex exec ...`; unset, codex runs directly with the same model and effort.
    ? [...(process.env.BENCH_CODEX_LAUNCHER ? [process.env.BENCH_CODEX_LAUNCHER, '--model', coder.model, '--effort', coder.effort ?? 'high', '--', 'codex', 'exec']
      : ['codex', 'exec', '-m', coder.model, '-c', `model_reasoning_effort="${coder.effort ?? 'high'}"`]), '--json', '--dangerously-bypass-approvals-and-sandbox',
      '-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false', '-c', `shell_environment_policy.set.GIT_CONFIG_PARAMETERS=${JSON.stringify(cfg.guard)}`]
    : coder.route === 'agy'
      // agy takes the prompt only as -p's argument (it never reads stdin), so pass Fable's piped prompt on; -p goes last.
      ? ['agy', '--model', coder.model, '--output-format', 'stream-json', '--dangerously-skip-permissions', '-p', fs.readFileSync(0, 'utf8')]
      : ['claude', ...claudeArgs];

if (coder.route === 'agy' && !process.env.BENCH_FAKE_CODER && !args.at(-1)?.trim()) { process.stderr.write('bench-worker: empty prompt; pipe the brief on stdin\n'); process.exit(2); }
const treeBefore = snapshotTree(cwd);
const outFd = fs.openSync(path.join(runDir, logOut), 'w'), errFd = fs.openSync(path.join(runDir, logErr), 'w');
const pidFile = path.join(runDir, 'worker.pid');
const startedAt = new Date();
const child = spawn(cmd, args, { cwd, env, detached: true, stdio: [coder.route === 'agy' ? 'ignore' : 'inherit', outFd, errFd] });
if (child.pid) { fs.writeFileSync(pidFile, String(child.pid)); fs.appendFileSync(path.join(runDir, 'worker.pids'), `${child.pid}\n`); } // worker.pids outlives the pass so bench run can check every group is gone

const killGroup = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch { /* group already gone */ } };
let capHit = false;
let hardKill: NodeJS.Timeout | undefined;
const capTimer = setTimeout(() => { capHit = true; killGroup('SIGTERM'); hardKill = setTimeout(() => killGroup('SIGKILL'), 10_000); }, remaining);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => killGroup(sig)); // the group is detached, so pass our own stop on

const exit: { code: number | null; signal: NodeJS.Signals | null } = await new Promise((resolve) => {
  child.on('error', (e) => { fs.writeSync(errFd, `bench-worker: spawn failed: ${e.message}\n`); resolve({ code: 127, signal: null }); });
  child.on('exit', (code, signal) => resolve({ code, signal }));
});
clearTimeout(capTimer); clearTimeout(hardKill);
if (capHit) killGroup('SIGKILL'); // stragglers in the group that ignored SIGTERM
const endedAt = new Date();
fs.rmSync(pidFile, { force: true });
fs.closeSync(outFd); fs.closeSync(errFd);

const parsed = coder.route === 'codex' ? await parseCodexLog(path.join(runDir, logOut), path.join(runDir, logErr))
  : coder.route === 'agy' ? await parseAgyLog(path.join(runDir, logOut)) : await parseClaudeLog(path.join(runDir, logOut));
const childCode = exit.code ?? 128 + (exit.signal ? os.constants.signals[exit.signal] : 0);
// Without a launcher there is no verified-model line on stderr: read the model from codex's own session record.
if (coder.route === 'codex' && !process.env.BENCH_CODEX_LAUNCHER) {
  for (const m of codexSessionModels(path.join(runDir, logOut), env.CODEX_HOME || path.join(os.homedir(), '.codex'))) addModel(parsed, m);
}
const mismatch = parsed.modelsSeen.some((m) => m !== coder.model);
const exitCode = capHit ? 71 : mismatch ? 4 : childCode;

const rec: PassRecord = {
  n, kind, startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), ms: endedAt.getTime() - startedAt.getTime(), exitCode,
  logOut, logErr, modelsSeen: parsed.modelsSeen, tokens: parsed.tokens, treeBefore, treeAfter: snapshotTree(cwd), capHit, apiRetries: parsed.apiRetries,
};
fs.appendFileSync(passesPath, JSON.stringify(rec) + '\n');
// Fable decides what happened from this output, so it gets the coder's own final message.
const MAX_FINAL = 20_000;
// writeSync, not console.log: an async pipe write can be cut off by process.exit. Truncate by code point.
const final = Array.from(parsed.finalText ?? '');
if (final.length) fs.writeSync(1, (final.length > MAX_FINAL ? `${final.slice(0, MAX_FINAL).join('')}\n[truncated] (final message was ${final.length} characters)` : final.join('')) + '\n');
if (capHit) fs.writeSync(1, 'BENCH CODER CAP REACHED\n');
if (mismatch) console.error(`bench-worker: model mismatch: expected ${coder.model}, saw ${parsed.modelsSeen.join(', ')}`);
console.error(`bench-worker: pass ${n} (${kind}) exit ${exitCode}; logs ${path.join(runDir, logOut)}`);
process.exit(exitCode);
