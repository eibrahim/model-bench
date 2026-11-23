// The error and system channels of a stream log, for quota and fallback detection. Tool inputs, tool results and
// model prose are skipped: they quote source code, and the source repo's own code may name quota and fallback phrases.
export type StreamKind = 'claude' | 'codex' | 'agy';

// System events that carry hook, subagent or session content rather than a Claude Code notice.
// shortcut: a denylist of the subtypes seen in real logs; revisit if Claude Code adds a system subtype that carries content.
const CONTENT_SYSTEM = new Set(['init', 'hook_started', 'hook_response', 'thinking_tokens', 'task_started', 'task_progress', 'task_notification']);
const strs = (...v: unknown[]) => v.flatMap((x) => (Array.isArray(x) ? x : [x])).map((x) => (typeof x === 'string' ? x : x == null ? '' : JSON.stringify(x))).filter(Boolean).join('\n');

/** The signal text of one log line, or '' when the line is not an error or system channel. */
export function signalText(line: string, kind: StreamKind): string {
  const l = line.trim();
  if (!l) return '';
  let ev: any;
  try { ev = JSON.parse(l); } catch { return l.startsWith('{') ? '' : l; } // a truncated JSON line is not signal; a CLI warning is
  if (!ev || typeof ev !== 'object') return l;
  if (kind === 'agy') return ev.event === 'result' && ev.result?.status !== 'SUCCESS' ? strs(ev.result?.status, ev.result?.error) : ev.event === 'error' ? l : '';
  if (kind === 'codex') {
    if (ev.type === 'error' || ev.type === 'turn.failed') return l;
    return ev.type === 'item.completed' && ev.item?.type === 'error' ? strs(ev.item.message) : '';
  }
  if (ev.type === 'result') return strs(ev.subtype, ev.error, ev.errors, ev.is_error ? ev.result : null);
  if (ev.type === 'system') return CONTENT_SYSTEM.has(ev.subtype) ? '' : l;
  if (ev.type === 'assistant') {
    const m = ev.message ?? {};
    if (!(ev.error || ev.isApiErrorMessage || m.error || m.isApiErrorMessage || m.model === '<synthetic>')) return '';
    // api_error:<code> is how parseClaudeLog records an API error, so QUOTA_RE reads both the same way.
    const codes = [ev.error, m.error].filter((e) => typeof e === 'string').map((e) => `api_error:${e}`);
    return strs(...codes, (Array.isArray(m.content) ? m.content : []).map((c: any) => (c?.type === 'text' ? c.text : null)));
  }
  return '';
}

export const signalOf = (text: string, kind: StreamKind): string => text.split('\n').map((l) => signalText(l, kind)).filter(Boolean).join('\n');

/** The error text of a Claude stream's last `result` event, or '' when it is not an error (a result in tool output is not a result event). */
export function lastResultError(text: string): string {
  const last = text.split('\n').filter((l) => l.startsWith('{') && l.includes('"result"')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e?.type === 'result').at(-1);
  return last?.is_error ? signalText(JSON.stringify(last), 'claude') : '';
}

// Wrapper diagnostics in ec-implement's review block, never the review body, which can quote any code.
const WRAPPER_RE = /^(codex-account:|codex-review:|\[[^\]]+\] Codex error:)/;
/** Reviewer signal from a review block's output: the `===== stderr =====` tail and codex-account / codex-review / `[ts] Codex error:` lines. */
export function reviewerSignal(text: string): string {
  const out: string[] = [];
  let tail = false;
  for (const l of text.split('\n')) {
    if (l === '===== stderr =====') { tail = true; continue; }
    if (tail && /^===== .* =====$/.test(l)) tail = false;
    if (tail || WRAPPER_RE.test(l)) out.push(l);
  }
  return out.join('\n');
}
