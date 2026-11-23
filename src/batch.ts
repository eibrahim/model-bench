import fs from 'node:fs';
import path from 'node:path';
import { CODERS, LIMITS, PATHS, required } from './config.ts';
import type { CoderId } from './config.ts';
import type { VoidReason } from './audit.ts';
import { esc, notify } from './notify.ts';
import { PreflightPauseError, pickClaudeProfile, skillsDigest } from './run.ts';
import { RunDirTamperedError } from './safefs.ts';
import type { RunRecord, ToolVersions } from './run.ts';
import { sh } from './sh.ts';

export interface Attempt { runId: string; outcome: string; infraVoid: boolean; voidReasons: VoidReason[] }
export interface Entry { ticket: string; coder: CoderId; rep: number; attempts: Attempt[]; state: 'pending' | 'running' | 'done' | 'gave-up' }
export interface Batch { createdAt: string; skillsSha: string; skillsDigest?: string; toolVersions?: ToolVersions; entries: Entry[]; paused: string | null }
type Rec = Pick<RunRecord, 'runId' | 'outcome' | 'infraVoid' | 'voidReasons'> & { claudeProfile?: string };

export const DEFAULTS = { coders: ['opus', 'astra', 'qwen', 'gemma'] as CoderId[], reps: 2 };
export const batchFile = () => path.join(PATHS.runsDir, 'batch.json');
export const loadBatch = (): Batch => JSON.parse(fs.readFileSync(batchFile(), 'utf8'));
export function saveBatch(b: Batch): void {
  fs.mkdirSync(PATHS.runsDir, { recursive: true });
  fs.writeFileSync(batchFile(), JSON.stringify(b, null, 2) + '\n');
}

// Rep, then ticket, then coder in the order given: locals sit next to each other within a ticket.
export function initBatch(tickets: string[], coders: CoderId[], reps: number, skillsSha: string, extra: Pick<Batch, 'skillsDigest' | 'toolVersions'> = {}): Batch {
  const entries: Entry[] = [];
  for (let rep = 1; rep <= reps; rep++) for (const ticket of tickets) for (const coder of coders) entries.push({ ticket, coder, rep, attempts: [], state: 'pending' });
  return { createdAt: new Date().toISOString(), skillsSha, ...extra, entries, paused: null };
}

/** Pause for a refusal that is no one's fault in a run: no attempt is used, a BLOCKED email names the reason. */
function pauseBatch(b: Batch, err: PreflightPauseError, save: (b: Batch) => void, before?: string): void {
  b.paused = err.message;
  save(b);
  notify('BLOCKED', `model-bench - batch paused, ${err.reason}`,
    `<p>The batch stopped${before ? ` before ${before}` : ''}: run preflight refused it. No attempt was used.</p>`
    + `<p><b>Batch paused: ${esc(err.message)}. Fix it, then resume with <code>bench batch run</code>.</b></p>`
    + `<p><b>How to respond:</b> in a shell in ${PATHS.repoRoot}, not by email.</p>`);
}

/** A batch.json from before skillsDigest gets its digest at the recorded skillsSha, saved once. False: the batch paused. */
export function ensureDigest(b: Batch, save: (b: Batch) => void = saveBatch): boolean {
  if (b.skillsDigest) return true;
  try {
    if (!b.skillsSha) throw new PreflightPauseError('no skills pin recorded', 'batch.json has neither skillsDigest nor skillsSha; start a new batch with bench batch init');
    b.skillsDigest = skillsDigest(b.skillsSha);
  } catch (err) {
    pauseBatch(b, err instanceof PreflightPauseError ? err : new PreflightPauseError('cannot read skills', (err as Error).message), save);
    return false;
  }
  save(b);
  return true;
}

/** Existing entries (keyed ticket+coder+rep) keep their attempts; new ones are appended. */
export function mergeBatch(old: Batch, fresh: Batch): Batch {
  const key = (e: Entry) => `${e.ticket}|${e.coder}|${e.rep}`;
  const have = new Set(old.entries.map(key));
  // A tool added later (agy) gets its version recorded; the versions the batch started with stay.
  const toolVersions = old.toolVersions && fresh.toolVersions ? { ...fresh.toolVersions, ...old.toolVersions } : old.toolVersions;
  return { ...old, toolVersions, entries: [...old.entries, ...fresh.entries.filter((e) => !have.has(key(e)))] };
}

export function nextEntry(b: Batch, only?: string): Entry | null {
  for (const e of b.entries.filter((x) => x.state === 'running')) {
    e.attempts.push({ runId: `${e.ticket}-${e.coder}-r${e.rep}-a${e.attempts.length + 1}`, outcome: 'VOID', infraVoid: true, voidReasons: [{ code: 'infra', detail: 'interrupted' }] });
    e.state = e.attempts.length < 1 + LIMITS.retries ? 'pending' : 'gave-up';
  }
  return b.entries.find((e) => e.state === 'pending' && (!only || e.ticket === only)) ?? null;
}

/** Another Claude profile that passes the preflight check, or null. Leaves PATHS.claudeProfile on it so the retry uses it. */
export function alternateProfile(rec: Rec): string | null {
  const prev = PATHS.claudeProfile;
  for (const p of PATHS.claudeProfiles.filter((x) => x !== rec.claudeProfile)) {
    PATHS.claudeProfile = p;
    try { return pickClaudeProfile(); } catch { /* not usable */ }
  }
  PATHS.claudeProfile = prev;
  return null;
}

export function afterRun(b: Batch, e: Entry, rec: Rec, alternate: (r: Rec) => string | null = alternateProfile): void {
  e.attempts.push({ runId: rec.runId, outcome: rec.outcome, infraVoid: rec.infraVoid, voidReasons: rec.voidReasons });
  if (rec.outcome !== 'VOID') { e.state = 'done'; return; }
  e.state = e.attempts.length < 1 + LIMITS.retries ? 'pending' : 'gave-up';
  const route = CODERS[e.coder].route;
  // A local coder has no quota: its "quota" void is infra, retried as usual.
  const auth = rec.voidReasons.filter((r) => r.code === 'infra' && /^(fable|coder) auth:/.test(r.detail));
  if (auth.length) {
    // Expired login: a Fable-side one tries the next profile; a coder-side one never switches (the contestant's profile is part of the run).
    if (!auth.some((r) => r.source === 'coder') && e.state === 'pending' && alternate(rec)) return;
    const codexLogin = route === 'codex' && auth.some((r) => r.source === 'coder');
    b.paused = codexLogin ? `Codex login expired (${rec.runId}, coder side)` : `Claude login expired on ${rec.claudeProfile ?? 'the Claude profile'} (${rec.runId}, ${auth[0].source} side)`;
    notify('BLOCKED', `model-bench - batch paused, ${codexLogin ? 'Codex' : 'Claude'} login expired`,
      `<p><b>Batch paused: ${esc(b.paused)}. Log in again, then resume with <code>bench batch run</code>.</b></p>`
      + `<p>${esc(auth.map((r) => r.detail).join('; '))}</p>`
      + `<p><b>How to respond:</b> in a shell in ${PATHS.repoRoot}, not by email.</p>`);
    return;
  }
  const sides = rec.voidReasons.filter((r) => r.code === 'quota').map((r) => r.source ?? 'coder').filter((s) => !(s === 'coder' && route === 'ollama'));
  if (!sides.length) return;
  // Fable runs on a Claude profile for every coder; Claude-route coders share it. Codex accounts (astra, reviewer)
  // rotate inside the Codex launcher, if any, so another Claude profile cannot help them: pause and let quota reset.
  const codexSide = sides.some((s) => s === 'reviewer' || (s === 'coder' && route === 'codex'));
  if (!codexSide && e.state === 'pending' && alternate(rec)) return; // retry on the other profile
  b.paused = `quota exhausted on ${rec.runId} (${[...new Set(sides)].join(', ')} side); `
    + (codexSide ? 'Codex quota is not tied to a Claude profile, so waiting for quota to reset' : 'no other Claude profile passes preflight');
  notify('BLOCKED', `model-bench - batch paused, quota exhausted`,
    `<p><b>Batch paused: ${b.paused}. Resume with <code>bench batch run</code> once quota is back.</b></p>`
    + `<p><b>How to respond:</b> in a shell in ${PATHS.repoRoot}, not by email.</p>`);
}

/** Set by `batch run`'s SIGTERM/SIGINT handler: the run in flight is left `running` and no further run starts. */
export const stop = { requested: false };

type RunFn = (o: { ticket: string; coder: CoderId; rep: number; attempt: number; skillsDigest?: string; toolVersions?: ToolVersions }) => Promise<RunRecord>;

export async function runBatch(b: Batch, o: { runOne: RunFn; only?: string; save?: (b: Batch) => void; alternate?: (r: Rec) => string | null }): Promise<void> {
  const save = o.save ?? saveBatch;
  b.paused = null;
  for (let e = nextEntry(b, o.only); e && !b.paused && !stop.requested; e = nextEntry(b, o.only)) {
    const attempt = e.attempts.length + 1;
    e.state = 'running'; save(b);
    let rec: Rec;
    try { rec = await o.runOne({ ticket: e.ticket, coder: e.coder, rep: e.rep, attempt, skillsDigest: b.skillsDigest, toolVersions: b.toolVersions }); }
    catch (err) {
      if (err instanceof PreflightPauseError) {
        // Not the coder's fault: no attempt is added; the entry is pending again and the batch pauses until the cause is fixed.
        e.state = 'pending';
        pauseBatch(b, err, save, `${e.ticket}-${e.coder}-r${e.rep}-a${attempt}`);
        return;
      }
      const runId = `${e.ticket}-${e.coder}-r${e.rep}-a${attempt}`;
      rec = err instanceof RunDirTamperedError // the coder's doing, not infrastructure's
        ? { runId, outcome: 'VOID', infraVoid: false, voidReasons: [{ code: 'run-dir-tampered', detail: err.message }] }
        : { runId, outcome: 'VOID', infraVoid: true, voidReasons: [{ code: 'infra', detail: `runOne threw: ${(err as Error).message}` }] };
    }
    if (stop.requested) return; // killed by a signal: a retry here would spawn a Fable that outlives process.exit
    afterRun(b, e, rec, o.alternate);
    save(b);
  }
  if (b.paused || stop.requested) return;
  save(b); // nextEntry may have just closed an interrupted last entry
  const n = (s: Entry['state']) => b.entries.filter((e) => e.state === s).length;
  notify('FYI', 'model-bench - batch finished',
    `<p><b>Batch finished: ${n('done')} done, ${n('gave-up')} gave up, ${n('pending')} still pending of ${b.entries.length}.</b></p>`
    + `<p>Run <code>bench report</code> in ${PATHS.repoRoot} for the results.</p>`);
}

export const currentSkillsSha = () => sh('git', ['-C', required('skillsRepo'), 'rev-parse', 'HEAD']).stdout.trim();
