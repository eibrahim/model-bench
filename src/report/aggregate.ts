import { CODERS } from '../config.ts';
import type { CoderId } from '../config.ts';
import type { Tokens } from '../parse/types.ts';
import type { RunRecord } from '../run.ts';

export interface CoderSummary {
  shippable: number; correct: number; total: number; passAtLeastOnce: number; passEveryTime: number;
  medianWallMin: number; medianCoderMin: number; medianRounds: number; fableTokPerRun: number; costUsd: number;
  medianBlindRank: number | null; // null until bench rank record has ranked a run
}
export interface Summary { perCoder: Record<CoderId, CoderSummary>; perCell: Record<string /* ticket|coder */, RunRecord[]> }

export const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return !s.length ? 0 : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

/** Tokens processed. OpenAI and Ollama usage count cached tokens inside input; Anthropic and agy report them on top. */
export const tokTotal = (t: Tokens, cacheInInput: boolean): number =>
  t.input + t.output + (cacheInInput ? 0 : t.cacheRead + t.cacheWrite);

/** Per-coder totals over counted (non-VOID) runs; pass-at-least-once and pass-every-time count tickets. */
export function aggregate(runs: RunRecord[]): Summary {
  const perCell: Record<string, RunRecord[]> = {};
  for (const r of runs) (perCell[`${r.ticket}|${r.coder}`] ??= []).push(r);
  for (const rs of Object.values(perCell)) rs.sort((a, b) => a.rep - b.rep);
  const perCoder = {} as Record<CoderId, CoderSummary>;
  for (const id of Object.keys(CODERS) as CoderId[]) {
    const rs = runs.filter((r) => r.coder === id);
    if (!rs.length) continue;
    const cells = Object.entries(perCell).filter(([k]) => k.endsWith(`|${id}`)).map(([, v]) => v);
    perCoder[id] = {
      shippable: rs.filter((r) => r.shippable).length,
      correct: rs.filter((r) => r.correct).length,
      total: rs.length,
      passAtLeastOnce: cells.filter((c) => c.some((r) => r.shippable)).length,
      passEveryTime: cells.filter((c) => c.every((r) => r.shippable)).length,
      medianWallMin: median(rs.map((r) => r.wallMs / 60000)),
      medianCoderMin: median(rs.map((r) => r.coderMs / 60000)),
      medianRounds: median(rs.map((r) => r.rounds)),
      fableTokPerRun: sum(rs.map((r) => tokTotal(r.tokens.fable, false))) / rs.length,
      costUsd: sum(rs.map((r) => r.costUsd.coder + r.costUsd.fable + r.costUsd.review)),
      medianBlindRank: rs.some((r) => r.blindRank != null) ? median(rs.flatMap((r) => r.blindRank ?? [])) : null,
    };
  }
  return { perCoder, perCell };
}
