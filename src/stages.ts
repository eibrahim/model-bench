import fs from 'node:fs';
import path from 'node:path';
import type { ParsedLog, ToolCall } from './parse/types.ts';
import type { PassRecord } from './worker.ts';

export interface Stage { name: string; start: string; end: string; kind: 'coder' | 'review' | 'gates' | 'fable' }

const GATE_RE = /\b(npm test|node --test|npm run check)\b/;
export const isReview = (t: ToolCall) => t.tool === 'Bash' && t.input.includes('codex-review');
export const isGate = (t: ToolCall) => t.tool === 'Bash' && !isReview(t) && !t.input.includes('bench-worker') && GATE_RE.test(t.input);

/** One review launch: an attached Bash call, or a detached script's log under `<cache>/<repo>-reviews/`. */
export interface ReviewRound {
  start: string; end: string; outcome: string | null; findings: number; driver: 'codex' | 'claude' | null; log: string | null;
  body: string | null; text: string; // body: the round's `===== <dir>/rN.md =====` file; text: the output or log it came from
}

// The orchestrator's review outcome lines (see README, "The orchestrator skill"); ROUND CAP and BASE INTEGRATED mean no review ran.
const OUTCOME_RE = /^(FINDINGS \((\d+)\)|NO-FINDINGS-SIGNAL|UNREVIEWED|ROUND CAP|BASE INTEGRATED).*$/m;
export const ranReview = (r: ReviewRound) => !/^(ROUND CAP|BASE INTEGRATED)/.test(r.outcome ?? '');

function round(text: string, start: string, end: string, log: string | null): ReviewRound {
  const m = OUTCOME_RE.exec(text);
  const driver = /^# Claude Review/m.test(text) ? 'claude' : /^# Codex (Adversarial )?Review/m.test(text) ? 'codex' : null;
  const body = /^===== (\S+\/r\d+\.md) =====$/m.exec(text)?.[1] ?? null;
  return { start, end, outcome: m?.[0] ?? null, findings: Number(m?.[2] ?? 0), driver, log, body, text };
}

// The Bash call (at or before k) that wrote or ran a .log or .sh the call at k names, e.g. `... | tee "$S/review-r1.log"`.
function launchOf(calls: ToolCall[], k: number): ToolCall | undefined {
  const names = [...calls[k].input.matchAll(/[\w.-]+\.(?:log|sh)\b/g)].map((m) => m[0].replaceAll('.', '\\.'));
  if (!names.length) return undefined;
  const re = new RegExp(`(?:\\btee\\s+(?:-a\\s+)?|>>?\\s*|\\b(?:bash|sh|nohup)\\s+)["']?[^\\s"'|;&]*(?:${names.join('|')})`);
  for (let j = k; j >= 0; j--) if (calls[j].tool === 'Bash' && /review/i.test(calls[j].input) && re.test(calls[j].input)) return calls[j];
  return undefined;
}

// Rounds Fable saw: a tool result with an outcome line and the round's `===== <dir>/rN.md =====` body header, from
// codex-review itself or Fable's own wrapper and its log. An outcome-only partial read (`grep -m1 FINDINGS`, `head -1`)
// identifies no round, so it is not counted. Reads of `<cache>/*-reviews/` logs are left to detachedRounds.
// shortcut: a round runs from its launch call (else the reading call itself) to the result showing its outcome, so the
// wait between the review finishing and Fable reading it counts as review; read finished-at from the round log if that matters.
export function resultRounds(fable: ParsedLog): ReviewRound[] {
  const calls = fable.toolCalls;
  return calls.flatMap((t, k) => {
    const out = t.output ?? '';
    if (!OUTCOME_RE.test(out) || t.input.includes('-reviews/')) return [];
    const r = round(out, launchOf(calls, k)?.at ?? t.at, t.endAt ?? t.at, null);
    return r.body ? [r] : [];
  });
}

// Distinct identified rounds, detached logs first: one per body file, else per log file (Fable often reads a log twice).
export function reviewRounds(fable: ParsedLog, detached: ReviewRound[] = []): ReviewRound[] {
  const key = (r: ReviewRound) => r.body ?? r.log;
  const out: ReviewRound[] = [];
  for (const r of [...detached, ...resultRounds(fable)]) if (!out.some((o) => key(o) === key(r))) out.push(r);
  return out;
}

// Rounds for the record: Fable's BENCH RESULT count when it exceeds the identified rounds (it may have shown a round
// only partially), with a note whenever the two disagree.
export function countRounds(identified: number, reported: number | null): { rounds: number; notes: string[] } {
  if (reported === null || reported === identified) return { rounds: identified, notes: [] };
  return { rounds: Math.max(identified, reported), notes: [`Fable reported ${reported} rounds; harness identified ${identified}`] };
}

// Length of the union of the stages' intervals, so overlapping stages count once.
export function spanMs(stages: Stage[]): number {
  let total = 0, end = -Infinity;
  for (const s of [...stages].sort((a, b) => a.start.localeCompare(b.start))) {
    const a = Date.parse(s.start), b = Date.parse(s.end);
    if (b > end) { total += b - Math.max(a, end); end = b; }
  }
  return total;
}

// Detached rounds: one per `*.log` in `<cacheDir>/*-reviews/` written since `since`, owned by this run.
// A log is this run's when its sibling script's first-line `cd` or its REVIEW_IDENTITY worktree satisfies `owns`.
export function detachedRounds(cacheDir: string, since: Date, owns: (worktree: string) => boolean): ReviewRound[] {
  const ls = (d: string) => { try { return fs.readdirSync(d); } catch { return []; } };
  const out: ReviewRound[] = [];
  for (const dir of ls(cacheDir).filter((d) => d.endsWith('-reviews')).map((d) => path.join(cacheDir, d))) {
    for (const f of ls(dir).filter((f) => f.endsWith('.log'))) {
      const log = path.join(dir, f), st = fs.statSync(log);
      if (st.mtimeMs < since.getTime()) continue;
      const text = fs.readFileSync(log, 'utf8');
      const script = log.replace(/\.log$/, '.sh');
      const cd = fs.existsSync(script) ? /^cd\s+"?([^"\s]+)"?/.exec(fs.readFileSync(script, 'utf8'))?.[1] : undefined;
      const wt = cd ?? /^REVIEW_IDENTITY .*\bworktree=(\S+)/m.exec(text)?.[1];
      if (!wt || !owns(wt)) continue;
      // A later rep's `>` overwrite of the same `<ticket>-r<n>.log` keeps the earlier run's birthtime, so the start is
      // the run script's first `review running HH:MM:SS` heartbeat (local time, printed at launch) when there is one.
      const hb = /^review running (\d\d):(\d\d):(\d\d)/m.exec(text);
      let start = st.birthtimeMs;
      if (hb) {
        const d = new Date(st.mtimeMs); d.setHours(+hb[1], +hb[2], +hb[3], 0);
        start = d.getTime() > st.mtimeMs ? d.getTime() - 86_400_000 : d.getTime(); // launched the day before mtime
      }
      start = Math.min(Math.max(start, since.getTime()), st.mtimeMs);
      out.push(round(text, new Date(start).toISOString(), st.mtime.toISOString(), log));
    }
  }
  return out;
}

// Coder stages come from the pass records, review stages from the review rounds, gate stages from Fable's Bash calls.
export function stagesFrom(fable: ParsedLog, passes: PassRecord[], rounds: ReviewRound[] = reviewRounds(fable)): Stage[] {
  const out: Stage[] = passes.map((p) => ({ name: `coder pass ${p.n} (${p.kind})`, start: p.startedAt, end: p.endedAt, kind: 'coder' }));
  rounds.filter(ranReview).sort((a, b) => a.start.localeCompare(b.start))
    .forEach((r, k) => out.push({ name: `review round ${k + 1}`, start: r.start, end: r.end, kind: 'review' }));
  fable.toolCalls.filter(isGate).forEach((t, k) => out.push({ name: `gates ${k + 1}`, start: t.at, end: t.endAt ?? t.at, kind: 'gates' }));
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

// Sum of the n in ec-implement's `FINDINGS (n)` outcome lines.
export const findingsIn = (rounds: ReviewRound[]): number => rounds.reduce((s, r) => s + r.findings, 0);

export function gatesIn(fable: ParsedLog): { passed: boolean; detail: string }[] {
  return fable.toolCalls.filter(isGate).map((t) => ({ passed: !t.isError, detail: t.input }));
}
