import { LIMITS } from './config.ts';
import type { Coder } from './config.ts';

// newText: new raw log lines, for model checks. signal: their error and system channels (signalOf), for quota and fallback.
export interface WatchInput { now: number; runStartedAt: number; coderMs: number; logs: { path: string; lastGrowthAt: number }[]; newText: string; signal: string; hangAlertedAt: number | null; coder: Coder }
export type Action = { kind: 'hang-alert' } | { kind: 'kill'; reason: 'run-cap' | 'void-model' | 'void-fallback' | 'void-quota' };

const FABLE = 'claude-fable-5-2';
export const FALLBACK_RE = /fall(ing)?\s*back to .*(sonnet|haiku)/i;
// api_error:rate_limit is how parseClaudeLog records Claude Code's synthetic usage-limit message.
export const QUOTA_RE = /usage limit|hit your limit|rate_limit_error|api_error:rate_limit|quota (exceeded|exhausted)|insufficient_quota/i;

// Models named by system/init and assistant events only; other event types may quote any model name.
function modelsSeen(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"model"')) continue;
    try {
      const e = JSON.parse(line);
      if (e?.type === 'system' && e.subtype === 'init' && typeof e.model === 'string') out.push(e.model);
      else if (e?.type === 'assistant' && typeof e.message?.model === 'string') out.push(e.message.model);
    } catch { /* partial or non-JSON line */ }
  }
  return out;
}

// Allowlist: Claude Code's system events (api_retry, thinking_tokens, hooks) keep coming while every request to the model
// fails (a retry event every few minutes), and other bookkeeping events say nothing about work.
const PROGRESS_TYPES = new Set(['assistant', 'user', 'result', 'item.started', 'item.completed', 'turn.completed', 'step_update']); // step_update: agy's `event`
const isProgress = (l: string) => { try { const e = JSON.parse(l); return PROGRESS_TYPES.has(e?.type ?? e?.event); } catch { return l.trim() !== ''; } };
/** True when new whole log lines show progress, the growth the hang alert counts. */
export const progressed = (text: string) => text.split('\n').some(isProgress);

export function watch(i: WatchInput): Action[] {
  const a: Action[] = [];
  if (i.now - i.runStartedAt >= LIMITS.runMs) a.push({ kind: 'kill', reason: 'run-cap' });
  const last = i.hangAlertedAt;
  const armed = last === null || i.logs.some(l => l.lastGrowthAt > last) || i.now - last >= LIMITS.hangRepeatMs;
  if (armed && i.logs.length > 0 && i.logs.every(l => i.now - l.lastGrowthAt > LIMITS.hangMs)) a.push({ kind: 'hang-alert' });
  if (modelsSeen(i.newText).some(m => m.startsWith('claude-') && m !== FABLE && m !== i.coder.model)) a.push({ kind: 'kill', reason: 'void-model' });
  if (FALLBACK_RE.test(i.signal)) a.push({ kind: 'kill', reason: 'void-fallback' });
  if (QUOTA_RE.test(i.signal)) a.push({ kind: 'kill', reason: 'void-quota' });
  return a;
}
