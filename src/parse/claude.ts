import { addModel, eachJson, emptyLog } from './lines.ts';
import type { ParsedLog, ToolCall } from './types.ts';

const PATH_KEYS = ['file_path', 'path', 'notebook_path', 'cwd'];
const PATH_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS']); // other tools (MCP etc.) are scanned whole

export async function parseClaudeLog(path: string): Promise<ParsedLog> {
  const log = emptyLog();
  // Stream-json repeats an assistant message per content block; keep each id's last usage until the segment's result.
  const segment = new Map<string, any>();
  const add = (u: any) => {
    log.tokens.input += u.input_tokens ?? 0;
    log.tokens.output += u.output_tokens ?? 0;
    log.tokens.cacheRead += u.cache_read_input_tokens ?? 0;
    log.tokens.cacheWrite += u.cache_creation_input_tokens ?? 0;
  };
  const byToolId = new Map<string, ToolCall>();
  await eachJson(path, log, (ev) => {
    const at: string = typeof ev.timestamp === 'string' ? ev.timestamp : '';
    if (at) { log.firstAt ??= at; log.lastAt = at; }
    if (ev.type === 'system' && ev.subtype === 'init') addModel(log, ev.model);
    else if (ev.type === 'system' && ev.subtype === 'api_retry') log.apiRetries++;
    else if (ev.type === 'assistant' && ev.message) {
      const m = ev.message;
      if (m.model !== '<synthetic>') addModel(log, m.model); // Claude Code's own API-error/rate-limit/interrupt messages, not a model
      if (m.id && m.usage) segment.set(m.id, m.usage);
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type === 'tool_use') {
          const i = c.input ?? {};
          const tc: ToolCall = { at, tool: String(c.name), input: typeof i.command === 'string' ? i.command : typeof i.file_path === 'string' ? i.file_path : JSON.stringify(i) };
          // Content fields (old_string, new_string, content, a Grep regex) are code text, not accesses.
          if (PATH_TOOLS.has(c.name)) tc.paths = [...PATH_KEYS, ...(c.name === 'Glob' ? ['pattern'] : [])].map((k) => i[k]).filter((v): v is string => typeof v === 'string');
          log.toolCalls.push(tc);
          if (c.id) byToolId.set(c.id, tc);
        } else if (c?.type === 'text' && m.error && typeof c.text === 'string') log.errors.push(c.text);
      }
      if (typeof m.error === 'string') log.errors.push(`api_error:${m.error}`);
    } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        const tc = c?.type === 'tool_result' ? byToolId.get(c.tool_use_id) : undefined;
        if (!tc) continue;
        if (c.is_error) tc.isError = true;
        tc.endAt = at;
        tc.output = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '';
      }
    } else if (ev.type === 'result') {
      // A result's usage covers its own segment (each re-invocation gets one), and only it has the real output count:
      // the messages' output_tokens stay at their first-block value. Per field, the larger of the two, so a zero-usage
      // error result keeps its segment's messages.
      if (ev.usage) {
        const msgs = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as Record<string, number>;
        for (const u of segment.values()) for (const k in msgs) msgs[k] += u[k] ?? 0;
        for (const k in msgs) msgs[k] = Math.max(msgs[k], ev.usage[k] ?? 0);
        add(msgs);
        segment.clear();
      }
      if (typeof ev.total_cost_usd === 'number') log.costUsd = ev.total_cost_usd;
      if (typeof ev.result === 'string') log.finalText = ev.result;
      if (ev.is_error) log.errors.push(String(ev.subtype ?? 'error'));
      if (ev.is_error && typeof ev.result === 'string') log.errors.push(ev.result); // e.g. the usage-limit message
    }
  });
  for (const u of segment.values()) add(u); // a segment cut off before its result
  return log;
}
