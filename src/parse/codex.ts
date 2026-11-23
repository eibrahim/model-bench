import fs from 'node:fs';
import path from 'node:path';
import { addModel, eachJson, emptyLog } from './lines.ts';
import type { ParsedLog } from './types.ts';

/** Plain `codex exec` prints no model line. Its session rollout, `<codexHome>/sessions/<date dirs>/rollout-<...>-<thread id>.jsonl`,
 *  names the model of each turn (`turn_context` events); the thread id comes from the run's own log. */
export function codexSessionModels(stdoutPath: string, codexHome: string): string[] {
  let id: string | undefined;
  let text = '';
  try { text = fs.readFileSync(stdoutPath, 'utf8'); } catch { return []; }
  for (const l of text.split('\n')) { try { const e = JSON.parse(l); if (e?.type === 'thread.started' && typeof e.thread_id === 'string') { id = e.thread_id; break; } } catch { /* not JSON */ } }
  if (!id) return [];
  // Dir by dir, so one unreadable old dir does not hide this pass's rollout.
  const walk = (d: string): string[] => { let es: fs.Dirent[]; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return []; }
    return es.flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(`-${id}.jsonl`) ? [path.join(d, e.name)] : [])); };
  const files = walk(path.join(codexHome, 'sessions'));
  const models = new Set<string>();
  const read = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }; // gone or unreadable: no evidence
  for (const f of files) for (const l of read(f).split('\n')) {
    if (!l.includes('"turn_context"')) continue;
    try { const e = JSON.parse(l); if (e.type === 'turn_context' && typeof e.payload?.model === 'string') models.add(e.payload.model); } catch { /* partial line */ }
  }
  return [...models];
}

export async function parseCodexLog(stdoutPath: string, stderrPath: string): Promise<ParsedLog> {
  const log = emptyLog();
  try {
    for (const m of fs.readFileSync(stderrPath, 'utf8').matchAll(/codex-account: verified ([^\s/]+)\/\S+/g)) addModel(log, m[1]);
  } catch { /* missing stderr: no model */ }
  await eachJson(stdoutPath, log, (ev) => {
    if (ev.type === 'turn.completed' && ev.usage) {
      log.tokens.input += ev.usage.input_tokens ?? 0;
      log.tokens.output += ev.usage.output_tokens ?? 0;
      log.tokens.cacheRead += ev.usage.cached_input_tokens ?? 0;
      log.tokens.cacheWrite += ev.usage.cache_write_input_tokens ?? 0;
    } else if (ev.type === 'item.completed' && ev.item) {
      const it = ev.item;
      if (it.type === 'command_execution') log.toolCalls.push({ at: '', tool: 'command_execution', input: String(it.command ?? ''), isError: typeof it.exit_code === 'number' && it.exit_code !== 0 });
      else if (it.type === 'agent_message' && typeof it.text === 'string') log.finalText = it.text;
      else if (it.type === 'error' && typeof it.message === 'string') { const r = /^model rerouted: \S+ -> (\S+)/.exec(it.message); if (r) addModel(log, r[1]); } // the server ran another model
      else if (it.type === 'file_change') log.toolCalls.push({ at: '', tool: 'file_change', input: JSON.stringify(it.changes ?? []) });
    } else if (ev.type === 'turn.failed') log.errors.push(String(ev.error?.message ?? 'turn.failed'));
  });
  return log;
}
