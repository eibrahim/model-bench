export interface Tokens { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface ToolCall {
  at: string; tool: string; input: string; isError?: boolean; endAt?: string; output?: string; // endAt/output: from the matching tool result (Claude logs)
  paths?: string[]; // structured tools (Claude logs): their path params only, which the audit checks instead of `input`
}
export interface ParsedLog {
  modelsSeen: string[]; tokens: Tokens; costUsd: number | null; toolCalls: ToolCall[];
  firstAt: string | null; lastAt: string | null; badLines: number; apiRetries: number; errors: string[];
  finalText: string | null; // the coder's last word: Claude's result text, Codex's last agent_message
}
