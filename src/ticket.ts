import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.ts';

import type { KitCheck } from './kitcheck.ts';
export interface Ticket { id: string; parentSha: string; mergedSha: string; size: 'warm-up' | 'medium' | 'hard'; oneLine: string; hiddenFiles: string[]; hiddenTotal: number; knownFlaky?: string[]; kitCheck?: KitCheck; dir: string }

function walk(dir: string, base = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))]);
}

export function loadTicket(id: string): Ticket {
  const dir = path.join(PATHS.ticketsDir, id);
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'ticket.json'), 'utf8'));
  return { ...j, id, hiddenFiles: walk(path.join(dir, 'hidden')).sort(), dir };
}
