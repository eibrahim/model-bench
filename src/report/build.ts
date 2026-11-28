import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODERS, LIMITS, PATHS } from '../config.ts';
import type { CoderId } from '../config.ts';
import type { Batch } from '../batch.ts';
import type { RunRecord } from '../run.ts';
import { loadTicket } from '../ticket.ts';
import { aggregate, tokTotal } from './aggregate.ts';
import { ORCHESTRATOR, REVIEWER, REVIEWER_EFFORT } from '../prompt.ts';

export interface Cell { ticket: string; coder: CoderId; rep: number; state: 'done' | 'running' | 'pending' | 'gave-up'; runId: string | null }

/** Per batch entry, the counted run is its last attempt whose run.json is not VOID. excludedAttempts are ignored. */
export function collect(b: Batch, read: (runId: string) => RunRecord | null) {
  const runs: RunRecord[] = [], cells: Cell[] = [], voided: Partial<Record<CoderId, number>> = {};
  for (const e of b.entries) {
    const recs = e.attempts.map((a) => ({ a, r: read(a.runId) }));
    const counted = recs.filter((x) => x.r && x.r.outcome !== 'VOID').at(-1)?.r ?? null;
    const nVoid = recs.filter((x) => (x.r ? x.r.outcome === 'VOID' : x.a.outcome === 'VOID')).length;
    if (nVoid) voided[e.coder] = (voided[e.coder] ?? 0) + nVoid;
    if (counted) runs.push(counted);
    const state = counted ? 'done' : e.state === 'running' || e.state === 'gave-up' ? e.state : 'pending';
    cells.push({ ticket: e.ticket, coder: e.coder, rep: e.rep, state, runId: counted?.runId ?? null });
  }
  return { runs, cells, voided };
}

export const readRec = (runId: string): RunRecord | null => {
  const f = path.join(PATHS.runsDir, runId, 'run.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
};
/** Notes are free text from the harness: strip absolute/~ paths and shorten git SHAs before they reach a shareable page. */
export function publicNote(note: string): string {
  return note
    .replace(/(^|[\s('"=])(?:~|\/)[^\s'"`]*[^\s'"`.,;:)]/g, '$1<path>')
    .replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1');
}
export function publicNotes(notes: string[] | undefined): string[] {
  const n = new Map<string, number>();
  for (const x of notes ?? []) { const k = publicNote(x); n.set(k, (n.get(k) ?? 0) + 1); }
  return [...n].map(([k, c]) => (c > 1 ? `${k} (×${c})` : k));
}
const PRIVATE = /\/Users\/|\/home\/|~\/src|\.test\.js|\/private\/|langfuse\./i;
// Ticket ids as whole tokens, longest first: not inside a longer word (so an ISO time's "T20" is not ticket T2), but
// after a `-` or `/` too (a branch such as fix-T1).
const idPattern = (ids: string[], flags = '') =>
  new RegExp(`(?<![\\w])(?:${[...ids].sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w])`, flags);
/** Throws on a path-like or private string, or on a real ticket id (`ids`) that is not itself one of the T1..Tn labels. */
export function assertPublic(html: string, ids: string[] = []): void {
  const labels = new Set(ids.map((_, i) => `T${i + 1}`.toLowerCase()));
  const m = html.match(PRIVATE)?.[0] ?? ids.find((id) => !labels.has(id.toLowerCase()) && idPattern([id], 'i').test(html));
  if (m) throw new Error(`report contains a private string: ${m}`);
}

/** Every string in `v` with each ticket id replaced by its label, in one pass (longest id first, so T1 never eats T10).
 *  An id followed by `-` still matches, so run ids (`<ticket>-<coder>-r1-a1`) are relabelled too. */
export function relabel<T>(v: T, ids: string[]): T {
  if (!ids.length) return v;
  const label = new Map(ids.map((id, i) => [id.toLowerCase(), `T${i + 1}`]));
  const re = idPattern(ids, 'gi'); // case variants too: a branch named fix-job-42 still names JOB-42
  const walk = (x: unknown): unknown => typeof x === 'string' ? x.replace(re, (m) => label.get(m.toLowerCase())!)
    : Array.isArray(x) ? x.map(walk) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [walk(k) as string, walk(y)])) : x;
  return walk(v) as T;
}
const min = (ms: number) => Math.round(ms / 6000) / 10;
const uniq = <T>(a: T[]) => [...new Set(a)];

// Public-safe by construction: ids, the ticket one-liner, numbers, outcomes, notes and Langfuse links only.
// Never hidden test names or output, gate commands, diffs or paths.
const slim = (r: RunRecord) => ({
  runId: r.runId, ticket: r.ticket, coder: r.coder, rep: r.rep, attempt: r.attempt, outcome: r.outcome,
  clean: r.clean, correct: r.correct, shippable: r.shippable, hidden: r.hidden && [r.hidden.passed, r.hidden.total],
  rounds: r.rounds, findings: r.findings, wallMin: min(r.wallMs), coderMin: min(r.coderMs), reviewMin: min(r.reviewMs),
  fableMin: min(r.fableMs), loadS: r.modelLoadMs == null ? null : Math.round(r.modelLoadMs / 100) / 10,
  tokCoder: tokTotal(r.tokens.coder, !['claude', 'agy'].includes(CODERS[r.coder].route)), tokFable: tokTotal(r.tokens.fable, false),
  usdCoder: r.costUsd.coder, usdFable: r.costUsd.fable, tps: r.tokPerSec,
  rootCause: r.rootCause, notes: publicNotes(r.notes), endedAt: r.endedAt,
});

/** Only what the batch scheduled, so an addendum's report counts and lays out its own cells. */
export function scheduled(b: Batch) {
  return {
    tickets: uniq(b.entries.map((e) => e.ticket)), coders: uniq(b.entries.map((e) => e.coder)),
    reps: uniq(b.entries.map((e) => e.rep)).sort((x, y) => x - y),
  };
}

export function reportData() {
  const b: Batch = JSON.parse(fs.readFileSync(path.join(PATHS.runsDir, 'batch.json'), 'utf8'));
  const { runs, cells, voided } = collect(b, readRec);
  const s = scheduled(b);
  const tickets = s.tickets.map((id) => {
    try { const t = loadTicket(id); return { id, size: t.size, oneLine: t.oneLine, hiddenTotal: t.hiddenTotal }; }
    catch { return { id, size: null, oneLine: null, hiddenTotal: null }; }
  });
  const coders = s.coders.map((id) => {
    const c = CODERS[id];
    return { id, name: c.name, kind: c.kind, model: c.model, effort: c.effort ?? null };
  });
  // shortcut: the template draws a full coders x tickets x reps grid with repeat slots 1..reps, so reps are renumbered
  // to their slot (runs keep their real rep); a batch whose cells are not a full grid still shows "not started" gaps.
  return {
    generatedAt: new Date().toISOString(), batchCreatedAt: b.createdAt, skillsSha: b.skillsSha,
    reps: s.reps.length, coders, tickets, cells: cells.map((c) => ({ ...c, rep: s.reps.indexOf(c.rep) + 1 })), voided,
    orchestrator: ORCHESTRATOR, reviewer: { model: REVIEWER, effort: REVIEWER_EFFORT },
    limits: { roundCap: LIMITS.reviewRounds, coderCapMin: LIMITS.coderMs / 60000, runCapMin: LIMITS.runMs / 60000 },
    summary: aggregate(runs).perCoder, runs: runs.map(slim),
  };
}

export function buildReport(out = path.join(PATHS.runsDir, 'report', 'index.html')): string {
  const tpl = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'template.html'), 'utf8');
  const data = reportData();
  // The report is meant to be shared, so no ticket details: tickets become T1..Tn, no one-liners
  for (const t of data.tickets) t.oneLine = null;
  const ids = data.tickets.map((t) => t.id);
  const json = JSON.stringify(relabel(data, ids)).replace(/</g, '\\u003c'); // no "</script>" can end the block early
  const html = tpl.split('/*DATA*/null').join(json);
  assertPublic(html, ids);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
  return out;
}
