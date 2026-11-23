import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODERS } from './config.ts';
import { parseAgyLog } from './parse/agy.ts';
import { parseClaudeLog } from './parse/claude.ts';
import { parseCodexLog } from './parse/codex.ts';
import type { ParsedLog, Tokens } from './parse/types.ts';
import type { RunRecord } from './run.ts';
import type { Stage } from './stages.ts';
import type { PassRecord } from './worker.ts';
import { runPath, safeWrite } from './safefs.ts';

const FABLE = 'claude-fable-5-2';
const usage = (t: Tokens) => ({ input: t.input, output: t.output, total: t.input + t.output, unit: 'TOKENS' });
const ms = (s: string) => Date.parse(s);
// First valid timestamp as ISO; Langfuse rejects the whole batch on an empty or invalid one (codex tool calls have at: '').
const iso = (...c: (string | null | undefined)[]) => new Date(c.find((s) => s && !Number.isNaN(Date.parse(s))) ?? Date.now()).toISOString();

/** Pure. Ids are `<runId>:<n>`, so re-pushing a run replaces its observations. */
export function buildIngestionBatch(run: RunRecord, fable: ParsedLog, workers: ParsedLog[]): object[] {
  const traceId = run.runId;
  let n = 0;
  const ev = (type: string, body: object) => ({ id: `${traceId}:e${++n}`, type, timestamp: iso(run.endedAt, run.startedAt), body: { id: `${traceId}:${n}`, traceId, ...body } });
  const out: object[] = [{
    id: `${traceId}:e0`, type: 'trace-create', timestamp: iso(run.startedAt),
    body: { id: traceId, name: `${run.ticket} · ${CODERS[run.coder]?.name ?? run.coder} · rep ${run.rep}`, timestamp: iso(run.startedAt), tags: [run.ticket, run.coder, run.outcome] },
  }];
  const stageIds = run.stages.map((s) => {
    const e = ev('span-create', { name: s.name, startTime: iso(s.start, run.startedAt), endTime: iso(s.end, s.start, run.endedAt), metadata: { kind: s.kind } });
    out.push(e);
    return { id: (e.body as { id: string }).id, s };
  });
  const parentOf = (at: string) => stageIds.find(({ s }) => ms(at) >= ms(s.start) && ms(at) <= ms(s.end))?.id;
  const coderStages = stageIds.filter(({ s }) => s.kind === 'coder');
  // An untimed worker call falls back to its pass's stage start (worker k = coder pass k + 1), Fable's to the run start.
  for (const [who, log, pass] of [['fable', fable, undefined], ...workers.map((w, k) => [`worker ${k + 1}`, w, coderStages[k]] as const)] as const) {
    for (const t of log.toolCalls) {
      const at = iso(t.at, pass?.s.start, run.startedAt);
      out.push(ev('event-create', {
        name: t.tool, startTime: at, parentObservationId: parentOf(at), input: t.input.slice(0, 2000), output: t.output?.slice(0, 2000),
        level: t.isError ? 'ERROR' : 'DEFAULT', metadata: { agent: who },
      }));
    }
  }
  const gen = (name: string, log: ParsedLog, fallbackModel: string, tokens: Tokens, s?: Stage) => out.push(ev('generation-create', {
    name, model: log.modelsSeen[0] ?? fallbackModel, startTime: iso(log.firstAt, s?.start, run.startedAt), endTime: iso(log.lastAt, s?.end, run.endedAt, run.startedAt), usage: usage(tokens),
  }));
  gen('fable', fable, FABLE, fable.tokens);
  workers.forEach((w, k) => gen(`worker pass ${k + 1}`, w, CODERS[run.coder].model, w.tokens, coderStages[k]?.s));
  return out;
}

function loadEnv(): { base: string; auth: string } {
  const f = path.join(os.homedir(), '.config', 'model-bench', 'langfuse.env');
  const kv = Object.fromEntries(fs.readFileSync(f, 'utf8').split('\n').map((l) => /^\s*(?:export\s+)?([A-Z_]+)=(.*)$/.exec(l)).filter((m) => m).map((m) => [m![1], m![2].trim().replace(/^["']|["']$/g, '')]));
  if (!kv.LANGFUSE_PUBLIC_KEY || !kv.LANGFUSE_SECRET_KEY || !kv.LANGFUSE_BASEURL) throw new Error(`${f} lacks LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY or LANGFUSE_BASEURL`);
  return { base: kv.LANGFUSE_BASEURL.replace(/\/+$/, ''), auth: 'Basic ' + Buffer.from(`${kv.LANGFUSE_PUBLIC_KEY}:${kv.LANGFUSE_SECRET_KEY}`).toString('base64') };
}

/** Push `<runDir>` to Langfuse; returns the trace URL and stores it in run.json. */
export async function pushRun(runDir: string): Promise<string> {
  const runFile = runPath(runDir, 'run.json');
  const run: RunRecord = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const { base, auth } = loadEnv();
  const call = async (p: string, init?: RequestInit) => {
    const res = await fetch(`${base}${p}`, { ...init, headers: { authorization: auth, 'content-type': 'application/json' } });
    const text = await res.text();
    if (!res.ok && res.status !== 207) throw new Error(`langfuse ${p}: HTTP ${res.status} ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
  const passesFile = runPath(runDir, 'passes.jsonl');
  const passes: PassRecord[] = fs.existsSync(passesFile) ? fs.readFileSync(passesFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const fable = await parseClaudeLog(runPath(runDir, 'fable.jsonl'));
  const route = CODERS[run.coder].route;
  const workers = await Promise.all(passes.map((p) => route === 'codex'
    ? parseCodexLog(runPath(runDir, p.logOut), runPath(runDir, p.logErr))
    : route === 'agy' ? parseAgyLog(runPath(runDir, p.logOut)) : parseClaudeLog(runPath(runDir, p.logOut))));
  // The pass record holds the model bench-worker verified (plain codex logs none): it names the generation first.
  workers.forEach((w, k) => { w.modelsSeen = [...new Set([...(passes[k].modelsSeen ?? []), ...w.modelsSeen])]; });
  const batch = buildIngestionBatch(run, fable, workers);
  for (let i = 0; i < batch.length; i += 500) {
    const r = await call('/api/public/ingestion', { method: 'POST', body: JSON.stringify({ batch: batch.slice(i, i + 500) }) });
    if (r.errors?.length) throw new Error(`langfuse ingestion rejected ${r.errors.length} events: ${JSON.stringify(r.errors[0]).slice(0, 300)}`);
  }
  const projects = await call('/api/public/projects');
  const projectId = projects.data?.[0]?.id;
  if (!projectId) throw new Error('langfuse: GET /api/public/projects returned no project');
  const url = `${base}/project/${projectId}/traces/${run.runId}`;
  safeWrite(runDir, runFile, JSON.stringify({ ...run, langfuseUrl: url, langfuseError: undefined }, null, 2) + '\n');
  return url;
}
