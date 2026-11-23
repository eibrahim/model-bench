import fs from 'node:fs';
import path from 'node:path';
import type { Batch } from './batch.ts';
import { parseClaudeLog } from './parse/claude.ts';
import { stagesFrom } from './stages.ts';
import type { PassRecord } from './worker.ts';

const et = (ms: number) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' ET';
const mins = (ms: number) => `${Math.round(ms / 60_000)} min`;

export async function statusText(b: Batch, live?: { runDir: string }): Promise<string> {
  const lines = b.entries.map((e) => `${e.ticket} ${e.coder} r${e.rep} ${e.state} ${e.attempts.at(-1)?.outcome ?? '-'}`);
  if (b.paused) lines.push(`PAUSED: ${b.paused}`);
  const running = b.entries.find((e) => e.state === 'running');
  if (running && live && !fs.existsSync(path.join(live.runDir, 'run-config.json'))) lines.push(`running ${running.ticket} ${running.coder} r${running.rep}: setting up`);
  else if (running && live) {
    const f = (n: string) => path.join(live.runDir, n);
    const start = fs.statSync(f('run-config.json')).mtimeMs;
    const passes = fs.existsSync(f('passes.jsonl')) ? fs.readFileSync(f('passes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as PassRecord) : [];
    const logs = fs.readdirSync(live.runDir).filter((n) => /\.jsonl$/.test(n) && n !== 'passes.jsonl').map((n) => fs.statSync(f(n)).mtimeMs);
    const stage = fs.existsSync(f('fable.jsonl')) ? stagesFrom(await parseClaudeLog(f('fable.jsonl')), passes).at(-1) : undefined;
    lines.push(`running ${running.ticket} ${running.coder} r${running.rep} since ${et(start)}: elapsed ${mins(Date.now() - start)}, coder ${mins(passes.reduce((s, p) => s + p.ms, 0))}, `
      + `stage ${stage?.name ?? 'none yet'}, ${logs.length ? mins(Date.now() - Math.max(...logs)) : 'n/a'} since last log growth`);
  }
  return lines.join('\n');
}
