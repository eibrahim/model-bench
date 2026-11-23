import fs from 'node:fs';
import readline from 'node:readline';
import type { ParsedLog } from './types.ts';

export function emptyLog(): ParsedLog {
  return { modelsSeen: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: null, toolCalls: [], firstAt: null, lastAt: null, badLines: 0, apiRetries: 0, errors: [], finalText: null };
}

// Calls fn for each JSON object line; unparseable lines are counted in log.badLines, never thrown.
export async function eachJson(path: string, log: ParsedLog, fn: (ev: any) => void): Promise<void> {
  const rl = readline.createInterface({ input: fs.createReadStream(path, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let ev: any;
    try { ev = JSON.parse(line); } catch { log.badLines++; continue; }
    if (ev && typeof ev === 'object') { try { fn(ev); } catch { log.badLines++; } }
  }
}

export function addModel(log: ParsedLog, m: unknown): void {
  if (typeof m === 'string' && m && !log.modelsSeen.includes(m)) log.modelsSeen.push(m);
}
