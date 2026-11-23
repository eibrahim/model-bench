import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODERS, LIMITS, PATHS, required } from './config.ts';
import type { Coder, CoderId } from './config.ts';
import { audit, defaultForbiddenRoots } from './audit.ts';
import type { QuotaSource, VoidReason } from './audit.ts';
import { benchEnv } from './env.ts';
import { runHidden } from './hidden.ts';
import type { HiddenResult } from './hidden.ts';
import { esc, notify } from './notify.ts';
import { parseClaudeLog } from './parse/claude.ts';
import { parseCodexLog } from './parse/codex.ts';
import { parseAgyLog } from './parse/agy.ts';
import { lastResultError, reviewerSignal, signalOf } from './parse/signal.ts';
import type { StreamKind } from './parse/signal.ts';
import type { ParsedLog, Tokens } from './parse/types.ts';
import { priceUsd } from './price.ts';
import { alive, killGroup, spawnGroup } from './proc.ts';
import { fableArgs, REVIEWER, runPrompt } from './prompt.ts';
import { benchJail, jailedGit, sandboxProfile, sandboxed } from './jail.ts';
import { assertNoLinks, runPath, safeCopy, safeWrite } from './safefs.ts';
import type { JailOpts } from './jail.ts';
import { buildSandbox, installDeps } from './sandbox.ts';
import { sh } from './sh.ts';
import { countRounds, detachedRounds, findingsIn, gatesIn, isReview, ranReview, reviewRounds, spanMs, stagesFrom } from './stages.ts';
import type { Stage } from './stages.ts';
import { loadTicket } from './ticket.ts';
import { diffTrees, snapshotTree } from './tree.ts';
import { QUOTA_RE, progressed, watch } from './watchdog.ts';
import type { Action } from './watchdog.ts';
import type { PassRecord } from './worker.ts';

type Outcome = 'CLEAN' | 'ROUND CAP 5' | 'CODER CAP' | 'RUN CAP' | 'HALTED' | 'OUTSIDE READ' | 'VOID';
export interface RunRecord {
  runId: string; ticket: string; coder: CoderId; rep: number; attempt: number; startedAt: string; endedAt: string;
  wallMs: number; coderMs: number; reviewMs: number; fableMs: number; modelLoadMs: number | null;
  outcome: Outcome; voidReasons: VoidReason[]; infraVoid: boolean; clean: boolean; rounds: number; findings: number;
  roundsReported: number | null; notes: string[]; // roundsReported: rounds=<n> from Fable's BENCH RESULT line
  gates: { passed: boolean; detail: string }[]; hidden: HiddenResult | null; shippable: boolean; correct: boolean;
  tokens: { coder: Tokens; fable: Tokens; review: Tokens }; costUsd: { coder: number; fable: number; review: number };
  tokPerSec: number | null; skillsSha: string; toolVersions: ToolVersions; claudeProfile: string; worktree: string; finalDiff: string;
  langfuseUrl: string | null; langfuseError?: string; rootCause: string | null; stages: Stage[];
  blindRank?: number; // 1 = best, from `bench rank record`
}

type Runner = (cmd: string, args: string[]) => { code: number; stdout: string; stderr: string };
const FABLE = 'claude-fable-5-2';
const INFRA = new Set<VoidReason['code']>(['quota', 'infra']);
const zero = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
const under = (p: string, dir: string) => p === dir || p.startsWith(dir + '/');
const OLLAMA_DOWN_RE = /ECONNREFUSED|connection refused|Connection error|out of memory|requires more system memory|runner process has terminated|model runner has unexpectedly stopped|\bOOM\b/i;

/** Infra voids for an Ollama crash or OOM: `ollama ps` failing after the run, or crash text in worker errors or stderr. */
export function ollamaVoids(psCode: number, texts: string[]): VoidReason[] {
  const out: VoidReason[] = [];
  if (psCode !== 0) out.push({ code: 'infra', detail: 'ollama ps failed after the run: the Ollama server is down' });
  const hit = texts.find((t) => OLLAMA_DOWN_RE.test(t));
  if (hit) out.push({ code: 'infra', detail: `Ollama crash or out of memory: ${OLLAMA_DOWN_RE.exec(hit)![0]} in "${hit.slice(0, 160)}"` });
  return out;
}

/** One quota reason per side: the side the watchdog killed for first, then each side whose error texts match.
 *  A local coder has no quota, so with `localCoder` its coder-side hit is recorded as infra. */
export function quotaReasons(watchdog: QuotaSource | null, texts: Record<QuotaSource, string[]>, localCoder = false): VoidReason[] {
  const out: VoidReason[] = watchdog ? [{ code: 'quota', source: watchdog, detail: `watchdog saw a usage-limit or quota error in the ${watchdog} log` }] : [];
  for (const source of ['fable', 'coder', 'reviewer'] as const) {
    const hit = texts[source].find((t) => QUOTA_RE.test(t));
    if (hit && !out.some((r) => r.source === source)) out.push({ code: 'quota', source, detail: `usage-limit or quota error in the ${source} log: ${hit.slice(0, 160)}` });
  }
  return localCoder ? out.map((r) => (r.source === 'coder' ? { code: 'infra', detail: `local coder: ${r.detail}` } : r)) : out;
}

export const AUTH_RE = /Failed to authenticate|OAuth session expired|authentication_error|invalid x-api-key|\b401 Unauthorized\b|(?:HTTP\/?[\d.]*|"?status(?: code)?"?|API Error:)[ :=]*401\b|token could not be refreshed|refresh token (?:was )?(?:expired|revoked|invalid)/i;
/** An expired Claude login is infra, not a coder failure: one reason per side whose last result event is an auth error. Texts are lastResultError output. */
export function authReasons(texts: { fable: string; coder: string[] }, localCoder = false): VoidReason[] {
  const out: VoidReason[] = [];
  if (AUTH_RE.test(texts.fable)) out.push({ code: 'infra', source: 'fable', detail: `fable auth: ${texts.fable.slice(0, 160)}` });
  const hit = localCoder ? undefined : texts.coder.find((t) => AUTH_RE.test(t));
  if (hit) out.push({ code: 'infra', source: 'coder', detail: `coder auth: ${hit.slice(0, 160)}` });
  return out;
}

const isExecutableFile = (p: string) => { try { fs.accessSync(p, fs.constants.X_OK); return path.isAbsolute(p) && fs.statSync(p).isFile(); } catch { return false; } };

/** Exit 127 with no model seen: the coder's command could not start (not installed, or not on PATH): infrastructure, not the coder. */
export const startFailureVoids = (passes: PassRecord[]): VoidReason[] => passes.filter((p) => p.exitCode === 127 && !p.modelsSeen.length)
  .map((p) => ({ code: 'infra', detail: `coder command could not start in pass ${p.n} (exit 127)` }));

/** A Codex pass that ran but left no evidence of its model (pass record or log) cannot be scored as that model. */
export function codexEvidenceVoids(coder: Coder, passes: PassRecord[], workers: ParsedLog[]): VoidReason[] {
  if (coder.route !== 'codex' || process.env.BENCH_FAKE_CODER) return [];
  return passes.filter((p, k) => !p.modelsSeen.length && !workers[k]?.modelsSeen.length && p.exitCode !== 4 && p.exitCode !== 127)
    .map((p) => ({ code: 'infra', detail: `no model evidence for codex pass ${p.n}` }));
}

/** A preflight refusal that is no one's fault in the run: the batch pauses instead of burning an attempt. */
export class PreflightPauseError extends Error {
  reason: string; // short: the paused email's subject
  constructor(reason: string, detail: string) { super(`${reason}: ${detail}`); this.name = 'PreflightPauseError'; this.reason = reason; }
}

// The skills-repo paths the pipeline reads: always the orchestrator skill, plus helper scripts it calls (BENCH_SKILLS_PATHS,
// colon-separated). A batch pins their content; a change elsewhere in the skills repo must not stop a batch.
export const skillsPaths = (env: NodeJS.ProcessEnv = process.env): string[] => [...new Set(['ec-implement', ...(env.BENCH_SKILLS_PATHS?.split(':').filter(Boolean) ?? [])])];

/** sha256 of the sorted `path=objectId` list of skillsPaths() at `rev`. */
export function skillsDigest(rev: string): string {
  const lines = skillsPaths().map((p) => {
    const r = sh('git', ['-C', required('skillsRepo'), 'rev-parse', `${rev}:${p === '.' ? '' : p}`]); // `<rev>:` is the root tree
    if (r.code !== 0) throw new PreflightPauseError('cannot read skills', `git rev-parse ${rev}:${p} in ${PATHS.skillsRepo}: ${r.stderr.trim()}`);
    return `${p}=${r.stdout.trim()}`;
  }).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** `git status --porcelain` for skillsPaths(): empty when they are clean. A failed status is a pause, never clean. */
export function skillsDirty(): string {
  const r = sh('git', ['-C', required('skillsRepo'), 'status', '--porcelain', '--', ...skillsPaths()]);
  if (r.code !== 0) throw new PreflightPauseError('cannot read skills', `git status in ${PATHS.skillsRepo}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

export interface ToolVersions { claude: string | null; codex: string | null; ollama: string | null; agy?: string | null } // agy: added with the neon coder
export function toolVersions(run: Runner = sh): ToolVersions {
  const v = (cmd: string) => { const r = run(cmd, ['--version']); return r.code === 0 ? r.stdout.trim() || null : null; };
  return { claude: v('claude'), codex: v('codex'), ollama: v('ollama'), agy: v('agy') };
}
export const versionNotes = (batch: ToolVersions | undefined, run: ToolVersions): string[] => !batch ? []
  : (['claude', 'codex', 'ollama', 'agy'] as const).filter((k) => k in batch && batch[k] !== run[k]).map((k) => `tool version changed: ${k} ${batch[k]} → ${run[k]}`);

export function pickClaudeProfile(): string {
  const cands = PATHS.claudeProfile ? [PATHS.claudeProfile] : PATHS.claudeProfiles;
  if (process.env.BENCH_SKIP_PROFILE_CHECK === '1') return cands[0]; // tests only
  for (const p of cands) {
    const r = sh('claude', ['-p', '--model', FABLE, 'reply with exactly: ok', '--output-format', 'json'], { cwd: os.tmpdir(), env: benchEnv({ coder: null, pinModel: FABLE, claudeProfile: p }) });
    try { if (JSON.parse(r.stdout).is_error === false) return p; } catch { /* not logged in, or no JSON */ }
  }
  throw new PreflightPauseError('no usable Claude profile', `no Claude profile can run ${FABLE}; tried ${cands.join(', ')}`);
}

/** Model names in `ollama ps` output other than `model`. */
export function otherModels(ps: string, model: string): string[] {
  return ps.split('\n').slice(1).map((l) => l.trim().split(/\s+/)[0]).filter((m) => m && m !== model);
}

/** The GPU is held by something that is not ours to stop, or an ollama model would not unload: not the coder's fault, so it must not burn an attempt. */
export class GpuBusyError extends PreflightPauseError {
  holder: string;
  constructor(holder: string, msg: string) { super(`GPU held by ${holder}`, msg); this.name = 'GpuBusyError'; this.holder = holder; }
}

/** Frees the GPU for a local coder: stops another bench model still held by Ollama's keep-alive, refuses anything else. */
// Other programs that use the GPU and are not ours to stop: BENCH_GPU_APPS, comma-separated `pgrep -f` patterns.
const GPU_APPS = (process.env.BENCH_GPU_APPS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
export async function freeGpu(coder: Coder, run: Runner = sh, o: { pollMs?: number; timeoutMs?: number; apps?: string[] } = {}): Promise<void> {
  const ps = () => { const r = run('ollama', ['ps']); if (r.code !== 0) throw new PreflightPauseError('Ollama unavailable', `ollama ps failed: ${r.stderr.trim()}`); return otherModels(r.stdout, coder.model); };
  const others = ps();
  const benchModels = Object.values(CODERS).filter((c) => c.route === 'ollama').map((c) => c.model);
  const foreign = others.filter((m) => !benchModels.includes(m));
  if (foreign.length) throw new GpuBusyError(foreign.join(', '), `ollama has ${foreign.join(', ')} loaded`);
  for (const app of o.apps ?? GPU_APPS) {
    const r = run('pgrep', ['-fl', '--', app]);
    if (r.code !== 0 && r.code !== 1) throw new PreflightPauseError('bad BENCH_GPU_APPS', `pgrep -fl ${app} failed (exit ${r.code}): ${r.stderr.trim()}`);
    if (r.stdout.trim()) throw new GpuBusyError(app, `${app} is running:\n${r.stdout.trim()}`);
  }
  if (!others.length) return;
  for (const m of others) run('ollama', ['stop', m]);
  const deadline = Date.now() + (o.timeoutMs ?? 120_000);
  while (ps().length) {
    if (Date.now() >= deadline) throw new GpuBusyError(others.join(', '), `${others.join(', ')} did not unload within ${(o.timeoutMs ?? 120_000) / 1000}s`);
    await new Promise((r) => setTimeout(r, o.pollMs ?? 2000));
  }
}

export async function preflightLocal(coder: Coder, run: Runner = sh, get: typeof fetch = fetch): Promise<number> {
  await freeGpu(coder, run);
  const t0 = Date.now();
  const res = await get('http://127.0.0.1:11434/api/generate', {
    method: 'POST', body: JSON.stringify({ model: coder.model, prompt: 'hi', stream: false, options: { num_predict: 1 }, keep_alive: '30m' }),
  }).catch((e: Error) => { throw new PreflightPauseError('Ollama unavailable', `ollama warm-up request failed: ${e.message}${e.cause ? ` (${(e.cause as Error).message ?? e.cause})` : ''}`); });
  if (!res.ok) throw new PreflightPauseError('Ollama unavailable', `ollama warm-up failed: ${res.status} ${await res.text()}`);
  const j = await res.json();
  return typeof j.load_duration === 'number' ? Math.round(j.load_duration / 1e6) : Date.now() - t0;
}

const readLines = <T>(f: string): T[] => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const size = (f: string) => { try { return fs.statSync(f).size; } catch { return 0; } };
function readFrom(f: string, from: number, to: number): Buffer {
  const fd = fs.openSync(f, 'r');
  try { const b = Buffer.alloc(to - from); fs.readSync(fd, b, 0, b.length, from); return b; } finally { fs.closeSync(fd); }
}
function newestWorkerLog(runDir: string): string | null {
  const n = Math.max(0, ...fs.readdirSync(runDir).map((f) => Number(/^pass-(\d+)\.out\.jsonl$/.exec(f)?.[1] ?? 0)));
  return n ? runPath(runDir, `pass-${n}.out.jsonl`) : null; // the coder can replace it with a link to a private file
}
/** The groups from groupPids that belong to this run. worker.pids is written inside the sandbox, so a coder could list
 *  any pid there: a group counts only if one of its members descends from this run's Fable or works inside the run dir. */
export function ownedGroups(runDir: string, fablePid: number | undefined): number[] {
  const rows = sh('ps', ['-A', '-o', 'pid=,ppid=,pgid=']).stdout.trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const ppid = new Map(rows.map(([p, pp]) => [p, pp]));
  const descends = (p: number) => { for (let i = 0; p > 1 && i < 256; i++, p = ppid.get(p) ?? 0) if (p === fablePid) return true; return false; };
  const inRun = (p: number) => { const cwd = /^n(.*)$/m.exec(sh('lsof', ['-a', '-d', 'cwd', '-p', String(p), '-Fn']).stdout)?.[1]; return !!cwd && under(real(cwd), real(runDir)); };
  return groupPids(runDir, fablePid).filter((g) => g === fablePid || rows.some(([p, , pg]) => pg === g && (descends(p) || inRun(p))));
}

function groupPids(runDir: string, fablePid: number | undefined): number[] {
  const ids = ['worker.pids', 'worker.pid'].flatMap((f) => (fs.existsSync(path.join(runDir, f)) ? fs.readFileSync(path.join(runDir, f), 'utf8').split(/\s+/) : []));
  return [...new Set([fablePid, ...ids.map(Number)])].filter((p): p is number => !!p && p > 0);
}

// The worktree Fable reported, if git lists it for this sandbox; else the only non-root worktree; else the sandbox root.
function findWorktree(git: string[], repo: string, reported: string | undefined): string {
  const listed = sh(git[0], [...git.slice(1), '-C', repo, 'worktree', 'list', '--porcelain']).stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
  const nonRoot = listed.filter((p) => real(p) !== real(repo));
  return (reported && listed.find((p) => real(p) === real(reported))) || (nonRoot.length === 1 ? nonRoot[0] : repo);
}

// Committed (base...HEAD), uncommitted tracked, and untracked changes.
// git: the sandboxed git prefix (jailedGit); no external diff or textconv, so the coder's repo config cannot reshape the diff.
function finalDiff(git: string[], worktree: string, base: string): { text: string; paths: string[] } {
  const g = (...a: string[]) => sh(git[0], [...git.slice(1), '-C', worktree, ...a]).stdout;
  const d = (...a: string[]) => g('diff', '--no-ext-diff', '--no-textconv', ...a);
  const untracked = g('ls-files', '-o', '--exclude-standard', '-z').split('\0').filter(Boolean);
  const text = d(`${base}...HEAD`) + d('HEAD') + untracked.map((f) => d('--no-index', '--', '/dev/null', f)).join('');
  const paths = [...g('diff', '--name-only', `${base}...HEAD`).split('\n'), ...g('diff', '--name-only', 'HEAD').split('\n'), ...untracked].filter(Boolean);
  return { text, paths: [...new Set(paths)] };
}

function mailBody(tldr: string, verdict: string, details: string[], runDir: string): string {
  return `<p>${tldr}</p><p><b>${verdict}</b></p><ul>${details.map((d) => `<li>${d}</li>`).join('')}</ul>`
    + `<p><b>How to respond:</b> in a shell in ${PATHS.repoRoot}, not by email.</p>`
    + `<p>Run data: <code>${runDir}</code></p>`;
}

const RESULT_RE = /BENCH RESULT: (CLEAN|ROUND CAP 5|CODER CAP|HALTED) rounds=(\d+) worktree=([^\s"\\]+)/g;
const outcomeOf = (voidReasons: VoidReason[], killReason: string | null, passes: PassRecord[], result: RegExpMatchArray | undefined): Outcome =>
  voidReasons.length ? 'VOID' : killReason === 'run-cap' ? 'RUN CAP' : passes.some((p) => p.capHit) ? 'CODER CAP' : (result?.[1] as Outcome | undefined) ?? 'HALTED';
/** A coder (worker) reading outside its sandbox copy scores as a failed run, not a void and retry. */
export const isCoderRead = (v: VoidReason) => v.code === 'outside-read' && /^worker \d+ /.test(v.detail);
export function scoreOutcome(voidReasons: VoidReason[], killReason: string | null, passes: PassRecord[], result: RegExpMatchArray | undefined): { outcome: Outcome; voidReasons: VoidReason[]; coderReads: VoidReason[] } {
  const coderReads = voidReasons.filter(isCoderRead), rest = voidReasons.filter((v) => !isCoderRead(v));
  const outcome = rest.length ? 'VOID' : coderReads.length ? 'OUTSIDE READ' : outcomeOf([], killReason, passes, result);
  return { outcome, voidReasons: rest, coderReads };
}
const isCorrect = (h: HiddenResult | null) => !!h && h.total > 0 && h.passed === h.total;
const writeRec = (runDir: string, rec: RunRecord) => safeWrite(runDir, path.join(runDir, 'run.json'), JSON.stringify(rec, null, 2) + '\n');

/** A run's stored logs, parsed: what the audit and scoring read. */
async function loadLogs(runDir: string, coder: Coder) {
  const workerKind: StreamKind = coder.route === 'codex' ? 'codex' : coder.route === 'agy' ? 'agy' : 'claude';
  // A log the coder replaced with a link would make the harness read (and push to Langfuse) a file outside the run.
  for (const d of [runDir, path.join(runDir, 'reviews')]) for (const f of fs.existsSync(d) ? fs.readdirSync(d) : []) assertNoLinks(runDir, path.join(d, f));
  // Every name here may come from the coder (passes.jsonl): runPath keeps it inside the run dir, through no symlink.
  const readRun = (f: string) => { const p = runPath(runDir, f); try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
  const fableText = readRun('fable.jsonl');
  const fable = await parseClaudeLog(runPath(runDir, 'fable.jsonl'));
  const passes = readLines<PassRecord>(runPath(runDir, 'passes.jsonl'));
  const workers: ParsedLog[] = await Promise.all(passes.map((p) => coder.route === 'codex'
    ? parseCodexLog(runPath(runDir, p.logOut), runPath(runDir, p.logErr))
    : coder.route === 'agy' ? parseAgyLog(runPath(runDir, p.logOut)) : parseClaudeLog(runPath(runDir, p.logOut))));
  // Stream logs by their error and system channels only; stderr whole.
  const rawTexts = [signalOf(fableText, 'claude'), readRun('fable.stderr'), ...passes.flatMap((p) => [signalOf(readRun(p.logOut), workerKind), readRun(p.logErr)])];
  // Reviewer output the audit scans too: Fable's tool results for review rounds and the detached logs copied into reviews/.
  const reviewDir = path.join(runDir, 'reviews');
  const reviewerLogs = [...fable.toolCalls.filter(isReview).map((t) => t.output ?? ''),
    ...(fs.existsSync(reviewDir) ? fs.readdirSync(reviewDir).filter((f) => f.endsWith('.log')).sort().map((f) => readRun(path.join('reviews', f))) : [])];
  // Claude: the last result event's error. Codex, for a failed pass: its error events and stderr, e.g. a 401 from an expired login.
  const workerAuth = coder.route === 'claude' ? passes.map((p) => lastResultError(readRun(p.logOut)))
    : coder.route === 'codex' ? passes.filter((p) => p.exitCode !== 0).map((p) => `${signalOf(readRun(p.logOut), 'codex')}\n${readRun(p.logErr)}`) : [];
  return { readRun, fable, passes, workers, rawTexts, authTexts: { fable: lastResultError(fableText), coder: workerAuth }, reviewerLogs, result: [...fableText.matchAll(RESULT_RE)].at(-1) };
}

/** Push to Langfuse; a failure is recorded in run.json, never fatal. */
async function pushLangfuse(runDir: string, rec: RunRecord): Promise<void> {
  if (process.env.BENCH_NO_LANGFUSE) return;
  try { const { pushRun } = await import('./langfuse.ts'); rec.langfuseUrl = await pushRun(runDir); }
  catch (e) { rec.langfuseError = String((e as Error).message ?? e); console.error(`langfuse push failed: ${rec.langfuseError}`); writeRec(runDir, rec); }
}

/** Killers for the runs in flight, drained by `batch run`'s SIGTERM/SIGINT handler. */
export const activeKills = new Set<() => Promise<unknown>>();
export async function runOne(o: { ticket: string; coder: CoderId; rep: number; attempt: number; skillsDigest?: string; toolVersions?: ToolVersions }): Promise<RunRecord> {
  const coder = CODERS[o.coder];
  if (!coder) throw new Error(`unknown coder ${o.coder}`);
  const t = loadTicket(o.ticket);
  const runId = `${o.ticket}-${o.coder}-r${o.rep}-a${o.attempt}`;
  const runDir = path.join(PATHS.runsDir, runId);
  if (fs.existsSync(runDir)) throw new Error(`${runDir} exists; use a new --attempt`);

  // 1. Preflight. Unset machine paths pause the batch rather than burn an attempt.
  try { required('sourceRepo'); required('skillsRepo'); } catch (e) { throw new PreflightPauseError('not configured', (e as Error).message); }
  const head = sh('git', ['-C', PATHS.skillsRepo, 'rev-parse', 'HEAD']);
  if (head.code !== 0) throw new PreflightPauseError('cannot read skills', `git rev-parse HEAD in ${PATHS.skillsRepo}: ${head.stderr.trim()}`);
  const skillsSha = head.stdout.trim();
  const dirty = skillsDirty();
  if (dirty) throw new PreflightPauseError('skills working tree dirty', `uncommitted pipeline files in ${PATHS.skillsRepo}:\n${dirty}`);
  if (o.skillsDigest && skillsDigest('HEAD') !== o.skillsDigest) {
    throw new PreflightPauseError('skills changed', `a pipeline path (${skillsPaths().join(', ')}) in ${PATHS.skillsRepo} changed since batch init (now ${skillsSha}); restore it or start a new batch`);
  }
  const versions = toolVersions();
  const modelLoadMs = coder.route === 'ollama' ? await preflightLocal(coder) : null;
  // Codex runs every review round, whatever the coder, and a Codex coder too.
  if (!versions.codex && (!process.env.BENCH_FAKE_FABLE || (coder.route === 'codex' && !process.env.BENCH_FAKE_CODER))) {
    throw new PreflightPauseError('codex not ready', '`codex --version` failed: is the Codex CLI installed and on PATH?');
  }
  const launcher = process.env.BENCH_CODEX_LAUNCHER;
  if (launcher && coder.route === 'codex' && !process.env.BENCH_FAKE_CODER && !isExecutableFile(launcher)) {
    throw new PreflightPauseError('codex not ready', `BENCH_CODEX_LAUNCHER must be the absolute path of an executable file: ${launcher}`);
  }
  if (coder.route === 'agy' && !process.env.BENCH_FAKE_CODER) { // signed out or model gone: pause, never burn a run
    const m = sh('agy', ['models']);
    if (m.code !== 0 || !`${m.stdout}\n${m.stderr}`.split('\n').some((l) => l.split('\t')[0] === coder.model)) throw new PreflightPauseError('agy not ready', `agy models (exit ${m.code}) does not list ${coder.model}: ${(m.stderr || m.stdout).trim().slice(0, 300)}`);
  }
  const claudeProfile = pickClaudeProfile();
  const [fableCmd, fableArgv] = process.env.BENCH_FAKE_FABLE ? [process.env.BENCH_FAKE_FABLE, []] : ['claude', fableArgs('run')];
  const jailOpts: JailOpts = benchJail(runDir, claudeProfile);
  const jail = sandboxed(fableCmd, fableArgv, jailOpts); // before the run dir is used: a refusal pauses the batch
  // The sandbox lets the run create <cache>/<name>-reviews, not the cache dir itself.
  try { fs.mkdirSync(PATHS.reviewCacheDir, { recursive: true }); } catch (e) { throw new PreflightPauseError('review cache unavailable', `cannot create ${PATHS.reviewCacheDir}: ${(e as Error).message}`); }

  // 2. Sandbox, deps, run-config.json.
  fs.mkdirSync(runDir, { recursive: true });
  const { repo, origin } = buildSandbox(required('sourceRepo'), t.parentSha, runDir);
  const deps = installDeps(repo);
  if (deps.code !== 0) throw new Error(`npm ${deps.ran} failed: ${deps.output}`);
  // The orchestrator's push guard for the sandbox origin: a pushInsteadOf that makes every worker push fail.
  const guard = `'url.no-push://model-bench/.pushInsteadOf'='${origin}'`;
  // Fable reads its inputs from the run dir: the private ticket dir is a forbidden root for the audit.
  fs.copyFileSync(path.join(t.dir, 'ticket.md'), path.join(runDir, 'ticket.md'));
  fs.copyFileSync(path.join(t.dir, 'plan.md'), path.join(runDir, 'plan.md'));
  fs.writeFileSync(path.join(runDir, 'sandbox.sb'), sandboxProfile(jailOpts)); // a record only: sandbox-exec gets the profile inline
  fs.writeFileSync(path.join(runDir, 'run-config.json'), JSON.stringify({ coder: o.coder, guard, claudeProfile, ticket: o.ticket, rep: o.rep, attempt: o.attempt, skillsSha, base: t.parentSha }, null, 2) + '\n');

  // 3. Fable in its own process group, with the watchdog.
  const workerCmd = `${path.join(PATHS.repoRoot, 'bin', 'bench-worker')} --run ${runDir}`;
  const prompt = runPrompt({ ticketMd: path.join(runDir, 'ticket.md'), planPath: path.join(runDir, 'plan.md'), workerCmd, runDir, knownFlaky: t.knownFlaky });
  const env = { ...benchEnv({ coder: null, pinModel: FABLE, claudeProfile }), PATH: `${path.join(PATHS.repoRoot, 'bin')}:${process.env.PATH}`, BENCH_REVIEW_CACHE: PATHS.reviewCacheDir };
  const fableLog = path.join(runDir, 'fable.jsonl');
  const outFd = fs.openSync(fableLog, 'w'), errFd = fs.openSync(path.join(runDir, 'fable.stderr'), 'w');
  const startedAt = new Date();
  const child = spawnGroup(jail.cmd, jail.args, { cwd: repo, env, stdio: ['pipe', outFd, errFd] });
  const exited = new Promise<void>((resolve) => { child.on('exit', () => resolve()); child.on('error', (e) => { fs.writeSync(errFd, `bench run: spawn failed: ${e.message}\n`); resolve(); }); });
  child.stdin?.on('error', () => { /* Fable gone before reading the prompt; its exit is handled above */ });
  child.stdin?.end(prompt);

  const killAll = () => Promise.all(ownedGroups(runDir, child.pid).map(killGroup));
  activeKills.add(killAll);
  let killReason: Extract<Action, { kind: 'kill' }>['reason'] | null = null;
  let quotaSource: QuotaSource | null = null;
  let hangAlertedAt: number | null = null;
  const workerKind: StreamKind = coder.route === 'codex' ? 'codex' : coder.route === 'agy' ? 'agy' : 'claude';
  const seen = new Map<string, { off: number; at: number }>(); // off: bytes read so far, always at a line end
  const tick = async (final = false) => {
    const now = Date.now();
    let newText = '', signal = '', workerSignal = '';
    const logs = [runPath(runDir, 'fable.jsonl'), newestWorkerLog(runDir)].filter((f): f is string => !!f).map((f) => {
      const prev = seen.get(f) ?? { off: 0, at: startedAt.getTime() };
      const s = size(f);
      // Whole lines only, so a line split across ticks is never read as two non-JSON fragments.
      const b = s > prev.off ? readFrom(f, prev.off, s) : Buffer.alloc(0);
      const end = final ? b.length : b.lastIndexOf(0x0a) + 1;
      const t = b.subarray(0, end).toString('utf8');
      const sig = signalOf(t, f === fableLog ? 'claude' : workerKind);
      newText += t; signal += sig + '\n'; if (f !== fableLog) workerSignal = sig;
      const grew = progressed(t);
      seen.set(f, { off: prev.off + end, at: grew ? now : prev.at });
      return { path: f, lastGrowthAt: grew ? now : prev.at };
    });
    const coderMs = readLines<PassRecord>(runPath(runDir, 'passes.jsonl')).reduce((s, p) => s + p.ms, 0);
    for (const a of watch({ now, runStartedAt: startedAt.getTime(), coderMs, logs, newText, signal, hangAlertedAt, coder })) {
      if (a.kind === 'hang-alert') {
        if (final) continue; // Fable has exited: no hang to report
        hangAlertedAt = now;
        const silentMin = Math.round((now - Math.max(...logs.map((l) => l.lastGrowthAt))) / 60_000);
        notify('ACTION', `model-bench - ${runId} - no log output for ${silentMin} minutes`, mailBody(`Run ${runId} has logged no progress in its Fable or worker log (nothing, or only retries and status events) for ${silentMin} minutes. It is still running.`,
          'Action: check whether the run is stuck and stop it if so.', logs.map((l) => `${l.path}: last progress ${new Date(l.lastGrowthAt).toLocaleString('en-US', { timeZone: 'America/New_York' })} ET`), runDir));
      } else if (!killReason) {
        killReason = a.reason;
        if (a.reason === 'void-quota') quotaSource = QUOTA_RE.test(workerSignal) ? 'coder' : 'fable';
        await killAll();
      }
    }
  };
  let ticking = Promise.resolve();
  const timer = setInterval(() => { ticking = ticking.then(tick).catch((e) => console.error(`watchdog: ${e}`)); }, 60_000);
  await exited;
  clearInterval(timer);
  await ticking;
  await tick(true).catch((e) => console.error(`watchdog: ${e}`)); // bytes written in Fable's last seconds, e.g. a usage-limit error
  const endedAt = new Date();
  fs.closeSync(outFd); fs.closeSync(errFd);

  // 4. Worktree, end tree and final diff, before any hidden file is copied in.
  const result = [...fs.readFileSync(fableLog, 'utf8').matchAll(RESULT_RE)].at(-1);
  const git = jailedGit(jailOpts);
  const worktree = findWorktree(git, repo, result?.[3]);
  const endTree = snapshotTree(worktree, git);
  const diff = finalDiff(git, worktree, t.parentSha);
  const endHead = sh(git[0], [...git.slice(1), '-C', worktree, 'rev-parse', 'HEAD']).stdout.trim();

  // 5. Every process group from the run must be gone before hidden tests run, and before the harness writes into the
  // run dir (safeWrite refuses a planted symlink; with no coder process left, nothing can plant one after the check).
  await killAll();
  activeKills.delete(killAll);
  const survivors = ownedGroups(runDir, child.pid).filter(alive);
  safeWrite(runDir, path.join(runDir, 'final.diff'), diff.text);
  // For `bench reaudit`: proof the worktree is unchanged before it rescores.
  safeWrite(runDir, path.join(runDir, 'end-tree.json'), JSON.stringify({ head: endHead, tree: endTree }) + '\n');

  // 6. Parse, audit, score.
  // Review rounds: ec-implement's detached logs (unattended path), copied into reviews/, plus rounds seen in Fable's tool results.
  const ownRoots = [runDir, worktree].map(real);
  const detached = detachedRounds(PATHS.reviewCacheDir, startedAt, (wt) => ownRoots.some((r) => under(real(wt), r)));
  for (const r of detached) {
    for (const f of [r.log!, r.log!.replace(/\.log$/, '.sh')]) if (fs.existsSync(f)) safeCopy(runDir, f, path.join(runDir, 'reviews', path.basename(f)));
  }
  const { fable, passes, workers, readRun, rawTexts, reviewerLogs, authTexts } = await loadLogs(runDir, coder);
  // Error channels only (not tool output, which can quote anything): parsed errors and every stderr.
  const workerErrs = [...workers.flatMap((w) => w.errors), ...passes.map((p) => readRun(p.logErr))];
  const identified = reviewRounds(fable, detached);
  const rounds = identified.filter(ranReview);
  const roundsReported = result ? Number(result[2]) : null;
  const { rounds: roundCount, notes } = countRounds(rounds.length, roundsReported);

  for (const p of passes) if (p.apiRetries > 0) notes.push(`pass ${p.n}: ${p.apiRetries} API retries`);
  notes.push(...versionNotes(o.toolVersions, versions));
  const voidReasons: VoidReason[] = [];
  if (killReason === 'void-model') voidReasons.push({ code: 'wrong-model', detail: 'watchdog saw another Claude model in a live log' });
  if (killReason === 'void-fallback') voidReasons.push({ code: 'fallback', detail: 'watchdog saw capacity-fallback text in a live log' });
  // Reviewer signal only from rounds that produced no review, and only their wrapper diagnostics (reviewerSignal).
  const reviewTexts = [...fable.toolCalls.filter(isReview).map((t) => t.output ?? ''), ...identified.filter((r) => !r.log).map((r) => r.text),
    ...detached.map((r) => readRun(path.join('reviews', path.basename(r.log!))))]
    .filter((t) => !/^(FINDINGS \(\d+\)|NO-FINDINGS-SIGNAL)/m.test(t)).map(reviewerSignal);
  voidReasons.push(...quotaReasons(quotaSource, { fable: [...fable.errors, readRun('fable.stderr')], coder: workerErrs, reviewer: reviewTexts }, coder.route === 'ollama'));
  voidReasons.push(...authReasons(authTexts, coder.route === 'ollama'));
  for (const pid of survivors) voidReasons.push({ code: 'infra', detail: `process group ${pid} survived killGroup` });
  if (coder.route === 'codex') for (const p of passes) if (p.exitCode === 4 && p.modelsSeen.length === 0) voidReasons.push({ code: 'infra', detail: `Codex launcher exited 4 in pass ${p.n}` });
  voidReasons.push(...startFailureVoids(passes));
  voidReasons.push(...codexEvidenceVoids(coder, passes, workers));
  for (const r of rounds) {
    const which = r.log ? path.basename(r.log) : `at ${r.start}`;
    if (r.outcome?.startsWith('UNREVIEWED')) voidReasons.push({ code: 'infra', detail: `review round ${which}: ${r.outcome}` });
    else if (!r.outcome && !killReason) voidReasons.push({ code: 'infra', detail: `review round ${which} never wrote an outcome line` });
    if (r.driver === 'claude') voidReasons.push({ code: 'infra', detail: `review round ${which} fell back to the claude driver (expected codex)` });
  }
  if (coder.route === 'ollama') voidReasons.push(...ollamaVoids(sh('ollama', ['ps']).code, workerErrs));
  voidReasons.push(...audit({ passes, fable, workers, finalDiffPaths: diff.paths, endTree, coder, forbiddenRoots: defaultForbiddenRoots(), ownRunDir: runDir, rawTexts, reviewerLogs, notes }));

  const scored = scoreOutcome(voidReasons, killReason, passes, result);
  const outcome = scored.outcome;
  voidReasons.splice(0, voidReasons.length, ...scored.voidReasons);
  for (const v of scored.coderReads) notes.push(`fail: ${v.detail}`);
  const hidden = outcome === 'VOID' || outcome === 'OUTSIDE READ' ? null : await runHidden(worktree, path.join(t.dir, 'hidden'), jailOpts);

  const stages = stagesFrom(fable, passes, rounds);
  const dur = (k: Stage['kind']) => stages.filter((s) => s.kind === k).reduce((a, s) => a + Date.parse(s.end) - Date.parse(s.start), 0);
  const wallMs = endedAt.getTime() - startedAt.getTime(); // Fable start to exit: excludes sandbox build and hidden tests
  const coderMs = passes.reduce((s, p) => s + p.ms, 0);
  const reviewMs = spanMs(stages.filter((s) => s.kind === 'review'));
  const tokens = {
    coder: passes.reduce((a, p) => ({ input: a.input + p.tokens.input, output: a.output + p.tokens.output, cacheRead: a.cacheRead + p.tokens.cacheRead, cacheWrite: a.cacheWrite + p.tokens.cacheWrite }), zero()),
    fable: fable.tokens,
    review: zero(), // shortcut: codex-review reports no token usage to Fable's log; fill in once reviewer logs carry usage
  };
  const correct = isCorrect(hidden);
  const rec: RunRecord = {
    runId, ticket: o.ticket, coder: o.coder, rep: o.rep, attempt: o.attempt, startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(),
    wallMs, coderMs, reviewMs, fableMs: Math.max(0, wallMs - coderMs - reviewMs - dur('gates')), modelLoadMs,
    outcome, voidReasons, infraVoid: voidReasons.some((v) => INFRA.has(v.code)), clean: outcome === 'CLEAN',
    rounds: roundCount, roundsReported, notes, findings: findingsIn(rounds), gates: gatesIn(fable),
    hidden, shippable: outcome === 'CLEAN' && correct, correct, tokens,
    costUsd: {
      coder: coder.route === 'ollama' ? 0 : workers.reduce((s, w, k) => s + (w.costUsd ?? priceUsd(coder.model, passes[k].tokens)), 0), // locals cost $0
      fable: fable.costUsd ?? priceUsd(FABLE, fable.tokens),
      review: priceUsd(REVIEWER, tokens.review),
    },
    tokPerSec: coderMs ? tokens.coder.output / (coderMs / 1000) : null,
    skillsSha, toolVersions: versions, claudeProfile, worktree, finalDiff: 'final.diff', langfuseUrl: null, rootCause: null, stages,
  };
  writeRec(runDir, rec);

  if (outcome === 'VOID') {
    notify(rec.infraVoid ? 'BLOCKED' : 'ACTION', `model-bench - ${runId} - run void`, mailBody(
      `Run ${runId} is void and will need a retry (up to 2 per ticket, coder and repeat).`,
      rec.infraVoid ? 'Blocked on: the infrastructure problem below (quota, process, Codex account, Ollama or reviewer).' : 'Action: read the rule break below before the next run.',
      voidReasons.map((v) => `${v.code}: ${esc(v.detail)}`), runDir));
  }
  await pushLangfuse(runDir, rec);
  return rec;
}

// First file under `dir` (node_modules skipped) modified after `ms`, else null. Directory mtimes are skipped: git's
// lock-file churn bumps them; an added or deleted worktree file shows in the final diff check instead.
function newerThan(dir: string, ms: number): string | null {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    const hit = e.isDirectory() ? newerThan(p, ms) : fs.lstatSync(p).mtimeMs > ms ? p : null;
    if (hit) return hit;
  }
  return null;
}

/** A finished run's record, logs and preserved worktree, for reaudit and rescore. Throws while a process from the run is
 *  alive, or when the worktree differs from the one the run ended with. */
async function preservedRun(runId: string) {
  const runDir = path.join(PATHS.runsDir, runId);
  const recFile = path.join(runDir, 'run.json');
  const old: RunRecord = JSON.parse(fs.readFileSync(recFile, 'utf8'));
  const coder = CODERS[old.coder];

  const live = [...groupPids(runDir, undefined).filter(alive), ...sh('pgrep', ['-f', `${runDir}(/|[[:space:]]|$)`]).stdout.split(/\s+/).map(Number).filter((p) => p && p !== process.pid)];
  if (live.length) throw new Error(`process groups or processes from ${runId} are alive: ${live.join(' ')}`);
  // The worktree must be the one the run ended with: end-tree.json when stored, else nothing in the run dir newer than run.json.
  const stored = fs.existsSync(path.join(runDir, 'end-tree.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'end-tree.json'), 'utf8')) as { head: string; tree: Record<string, string> } : null;
  if (!stored) { const newer = newerThan(runDir, fs.statSync(recFile).mtimeMs); if (newer) throw new Error(`${newer} modified after run.json; the worktree may have changed since the run`); }
  const jailOpts = benchJail(runDir, old.claudeProfile);
  const git = jailedGit(jailOpts);
  const endTree = snapshotTree(old.worktree, git);
  const head = sh(git[0], [...git.slice(1), '-C', old.worktree, 'rev-parse', 'HEAD']).stdout.trim();
  if (stored) {
    const d = diffTrees(stored.tree, endTree);
    if (stored.head !== head || d.added.length + d.modified.length + d.deleted.length) throw new Error(`${old.worktree} changed since the run: HEAD ${stored.head} -> ${head}, ${[...d.added, ...d.modified, ...d.deleted].join(', ')}`);
  }
  const L = await loadLogs(runDir, coder);
  const diff = finalDiff(git, old.worktree, JSON.parse(L.readRun('run-config.json')).base);
  if (diff.text !== L.readRun(old.finalDiff)) throw new Error(`${old.worktree} changed since the run: its diff differs from ${old.finalDiff}`);
  return { runDir, recFile, old, coder, jailOpts, endTree, L, diff };
}

const harnessSha = () => sh('git', ['-C', PATHS.repoRoot, 'rev-parse', '--short', 'HEAD']).stdout.trim();

/** Re-run the audit of a finished run with the current code. A run VOID only for outside-read that is clean now gets
 *  its hidden tests on the preserved worktree and is rescored as runOne would; the old record is kept as run.void.json.
 *  A run that is not VOID, or any run with `dryRun`, is only reported on, never changed. */
export async function reaudit(runId: string, o: { dryRun?: boolean } = {}): Promise<{ line: string; rec: RunRecord }> {
  const { runDir, recFile, old, coder, jailOpts, endTree, L, diff } = await preservedRun(runId);

  const notes: string[] = [];
  const fresh = [...audit({ passes: L.passes, fable: L.fable, workers: L.workers, finalDiffPaths: diff.paths, endTree, coder, forbiddenRoots: defaultForbiddenRoots(), ownRunDir: runDir, rawTexts: L.rawTexts, reviewerLogs: L.reviewerLogs, notes }),
    ...codexEvidenceVoids(coder, L.passes, L.workers), ...startFailureVoids(L.passes)];
  const fmt = (vs: VoidReason[]) => vs.map((v) => `${v.code}: ${v.detail}`).join('; ');
  if (old.outcome !== 'VOID') {
    return { line: fresh.length ? `${runId}: ${old.outcome}, but the current audit would void it: ${fmt(fresh)}` : `${runId}: ${old.outcome}, no change: the current audit finds no void reason`, rec: old };
  }
  const kept = old.voidReasons.filter((v) => v.code !== 'outside-read');
  const voidReasons = [...kept, ...fresh.filter((f) => !kept.some((k) => k.code === f.code && k.detail === f.detail))];
  if (voidReasons.length) return { line: `${runId}: still VOID: ${fmt(voidReasons)}`, rec: old };
  const cleared = old.voidReasons.filter((v) => v.code === 'outside-read').map((v) => v.detail).join('; ');
  if (o.dryRun) return { line: `${runId}: VOID; would rescore (dry run), cleared: ${cleared}`, rec: old };

  const hidden = await runHidden(old.worktree, path.join(loadTicket(old.ticket).dir, 'hidden'), jailOpts);
  // Only outside-read voided it, so the watchdog's kill, if any, was the run cap (every other kill adds a void reason).
  const outcome = outcomeOf([], old.wallMs >= LIMITS.runMs ? 'run-cap' : null, L.passes, L.result);
  const correct = isCorrect(hidden);
  const sha = harnessSha();
  const rec: RunRecord = {
    ...old, outcome, voidReasons, infraVoid: false, clean: outcome === 'CLEAN', hidden, correct, shippable: outcome === 'CLEAN' && correct,
    notes: [...old.notes, ...notes.filter((n) => !old.notes.includes(n)), `reaudited ${new Date().toISOString()} with ${sha}, cleared: ${cleared}`], langfuseUrl: null,
  };
  delete rec.langfuseError;
  safeCopy(runDir, recFile, path.join(runDir, 'run.void.json'));
  writeRec(runDir, rec);
  await pushLangfuse(runDir, rec);
  return { line: `${runId}: VOID -> ${outcome}, hidden ${hidden.passed}/${hidden.total}, shippable ${rec.shippable}${rec.langfuseUrl ? `, ${rec.langfuseUrl}` : ''}`, rec };
}

/** Re-run only the hidden tests of a finished, non-VOID run on its preserved worktree with the current harness (e.g.
 *  after a harness fix), and recompute hidden, correct and shippable as runOne does; the outcome never changes. The old
 *  record is kept as run.prescore.json (the first one, if rescored again). With `dryRun`, only the guards run. */
export async function rescore(runId: string, o: { dryRun?: boolean } = {}): Promise<{ line: string; rec: RunRecord }> {
  const { runDir, recFile, old, jailOpts } = await preservedRun(runId);
  if (old.outcome === 'VOID') throw new Error(`${runId} is VOID: rescore only scores finished runs; see bench reaudit`);
  if (old.outcome === 'OUTSIDE READ') throw new Error(`${runId} failed on an outside read: it is never scored on hidden tests`);
  const fmt = (h: HiddenResult | null) => (h ? `${h.passed}/${h.total}` : 'none');
  if (o.dryRun) return { line: `${runId}: ${old.outcome}, hidden ${fmt(old.hidden)}; would rescore (dry run)`, rec: old };

  const hidden = await runHidden(old.worktree, path.join(loadTicket(old.ticket).dir, 'hidden'), jailOpts);
  const correct = isCorrect(hidden);
  const change = `hidden ${fmt(old.hidden)} → ${fmt(hidden)}`;
  const rec: RunRecord = { ...old, hidden, correct, shippable: old.outcome === 'CLEAN' && correct, notes: [...old.notes, `rescored ${new Date().toISOString()} with ${harnessSha()}: ${change}`], langfuseUrl: null };
  delete rec.langfuseError;
  const pre = path.join(runDir, 'run.prescore.json');
  if (!fs.existsSync(pre)) safeCopy(runDir, recFile, pre);
  writeRec(runDir, rec);
  await pushLangfuse(runDir, rec);
  return { line: `${runId}: ${rec.outcome}, ${change}, correct ${correct}, shippable ${rec.shippable}${rec.langfuseUrl ? `, ${rec.langfuseUrl}` : ''}`, rec };
}
