import type { Tokens } from './parse/types.ts';

// $ per 1M tokens.
// OpenAI: developers.openai.com/api/docs/pricing, standard tier, short context (<=272K input), checked 2026-11-18.
// Claude: Anthropic model table (claude-api skill, cached 2026-11-03); cache write = 2x input (Claude Code writes 1-hour cache).
// Claude routes normally use the log's own costUsd; these rows are the fallback when a killed run left no result event.
const PER_M: Record<string, { input: number; cacheRead: number; cacheWrite: number; output: number }> = {
  'claude-fable-5-2': { input: 8, cacheRead: 0.2, cacheWrite: 16, output: 40 },
  'claude-opus-5-5': { input: 4, cacheRead: 0.2, cacheWrite: 8, output: 20 },
  // shortcut: the <=100K-prompt tier ($0.50 / $2.50 above it) and cache read at 10% of input; only used when a killed run left no costUsd.
  'claude-haiku-5-5': { input: 0.1, cacheRead: 0.01, cacheWrite: 0.2, output: 0.5 },
  'gpt-6-astra': { input: 10, cacheRead: 1, cacheWrite: 12.5, output: 50 },
  'gpt-6.1-sol': { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
  'qwen3-coder-next:latest': { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  'gemma4:31b': { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  // Gemini API standard list price (third-party pages, checked 2026-11-22; thinking bills as output). agy itself runs on the
  // Antigravity subscription and reports no $, so this is API-equivalent like every other row.
  'gemini-4-neon-high': { input: 3, cacheRead: 0.15, cacheWrite: 0, output: 15 },
};

// shortcut: ignores OpenAI's long-context (>272K input) surcharge; upgrade if a single Codex turn passes 272K input.
export function priceUsd(model: string, t: Tokens): number {
  const p = PER_M[model];
  if (!p) throw new Error(`no price for ${model}`);
  // OpenAI usage counts cached tokens inside input_tokens; Anthropic reports them separately.
  const input = model.startsWith('gpt-') ? Math.max(0, t.input - t.cacheRead - t.cacheWrite) : t.input;
  return (input * p.input + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite + t.output * p.output) / 1e6;
}
