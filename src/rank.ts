import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODERS, PATHS } from './config.ts';
import { esc } from './notify.ts';
import type { RunRecord } from './run.ts';
import { safeWrite } from './safefs.ts';

type Label = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';
export type RankKey = Record<string /* ticket */, Partial<Record<Label, string /* runId */>>>;
const LABELS: Label[] = ['A', 'B', 'C', 'D', 'E', 'F'];

// Anything that names a coder or model; longest first so a model id is redacted whole. 'claude', 'fable', 'gpt-6' also hint at a coder.
const NAMES = [...new Set([...Object.values(CODERS).flatMap((c) => [c.id, c.name, c.model]), 'claude-fable-5-2', 'claude', 'fable', 'gpt-6'])]
  .sort((a, b) => b.length - a.length);
const NAMES_RE = new RegExp(NAMES.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
export const redact = (s: string) => s.replace(NAMES_RE, '[redacted]');

/** Fisher-Yates driven by sha256(seed|ticket|i), so a seed always gives the same labels. */
function shuffle<T>(a: T[], seed: string): T[] {
  const out = [...a];
  for (let i = out.length - 1; i > 0; i--) {
    const j = createHash('sha256').update(`${seed}|${i}`).digest().readUInt32BE(0) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const lineClass = (l: string) => (l.startsWith('+') && !l.startsWith('+++') ? 'a' : l.startsWith('-') && !l.startsWith('---') ? 'd' : l.startsWith('@@') ? 'h' : '');
function page(ticket: string, diffs: [Label, string][]): string {
  const panel = ([label, diff]: [Label, string]) => {
    const lines = redact(diff).split('\n');
    return `<section><h2>${label} <small>${lines.length} lines</small></h2><pre>${lines.map((l) => `<span class="${lineClass(l)}">${esc(l)}</span>`).join('\n')}</pre></section>`;
  };
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Blind ranking ${esc(ticket)}</title><style>
body{font:14px system-ui,sans-serif;margin:16px;background:#fff;color:#111}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,560px),1fr));gap:16px}
section{border:1px solid #ccc;border-radius:6px;min-width:0}h2{margin:0;padding:8px 12px;border-bottom:1px solid #ccc;background:#f5f5f5}small{font-weight:normal;color:#666}
pre{margin:0;padding:8px;max-height:80vh;overflow:auto;font:12px/1.45 ui-monospace,monospace}pre span{display:block;white-space:pre}.a{background:#e6ffec}.d{background:#ffebe9}.h{color:#0550ae}
</style></head><body><h1>${esc(ticket)}: rank A-${diffs.at(-1)![0]}, best first</h1><p>Record with <code>bench rank record ${esc(ticket)} '${diffs.map(() => 'X').join('&gt;')}'</code> (quoted: a bare &gt; is a shell redirect)</p><main>${diffs.map(panel).join('')}</main></body></html>`;
}

/** One blind page per ticket over each coder's repeat-1 counted run (pass runs already filtered to non-VOID). */
export function prepareRanking(runs: RunRecord[], seed: string, runsDir = PATHS.runsDir): { pages: Record<string, string>; key: RankKey } {
  const pages: Record<string, string> = {}, key: RankKey = {};
  const byTicket = Map.groupBy(runs.filter((r) => r.rep === 1 && r.outcome !== 'VOID'), (r) => r.ticket);
  for (const [ticket, rs] of byTicket) {
    if (rs.length > LABELS.length) throw new Error(`${ticket}: ${rs.length} runs to rank, at most ${LABELS.length}`);
    const order = shuffle([...rs].sort((a, b) => a.runId.localeCompare(b.runId)), `${seed}|${ticket}`);
    key[ticket] = Object.fromEntries(order.map((r, i) => [LABELS[i], r.runId]));
    pages[ticket] = page(ticket, order.map((r, i) => [LABELS[i], fs.readFileSync(path.join(runsDir, r.runId, r.finalDiff), 'utf8')]));
  }
  return { pages, key };
}

/** order is best first, e.g. "C>A>D>B"; writes blindRank (1 = best) into each run.json named by the key. */
export function recordRanking(ticket: string, order: string, runsDir = PATHS.runsDir): void {
  const key: RankKey = JSON.parse(fs.readFileSync(path.join(runsDir, 'rank', 'key.json'), 'utf8'));
  const labels = key[ticket];
  if (!labels) throw new Error(`no ranking key for ${ticket}; run bench rank prepare first`);
  const want = Object.keys(labels).sort().join('>'), got = order.split('>').map((s) => s.trim().toUpperCase());
  if ([...got].sort().join('>') !== want) throw new Error(`bad order "${order}": rank every label of ${ticket} once, like ${want}`);
  got.forEach((l, i) => {
    const dir = path.join(runsDir, labels[l as Label]!), f = path.join(dir, 'run.json');
    safeWrite(dir, f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), blindRank: i + 1 }, null, 2) + '\n');
  });
}
