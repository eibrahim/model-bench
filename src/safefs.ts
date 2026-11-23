// Harness writes into a run dir a coder could write to: never through a symlink it planted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The run dir was tampered with: a path the harness writes is, or passes through, a symlink. The run is VOID. */
export class RunDirTamperedError extends Error {
  constructor(detail: string) { super(`run-dir-tampered: ${detail}`); this.name = 'RunDirTamperedError'; }
}

/** Throws if root, or any existing path component from root down to p, is a symlink. */
export function assertNoLinks(root: string, p: string): void {
  const rel = path.relative(root, p);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new RunDirTamperedError(`${p} is outside ${root}`);
  let cur = root;
  for (const part of ['', ...rel.split(path.sep).filter(Boolean)]) {
    if (part) cur = path.join(cur, part);
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch { return; } // the rest does not exist yet
    if (st.isSymbolicLink()) throw new RunDirTamperedError(`${cur} is a symlink`);
  }
}

/** Write p (inside root) via a temp file in the same dir and a rename, which replaces an entry and never follows it.
 *  shortcut: check-then-write is racy, so call it only once every coder process is gone (runOne kills them first). */
export function safeWrite(root: string, p: string, data: string | Buffer): void {
  assertNoLinks(root, p);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  assertNoLinks(root, p);
  const tmp = path.join(path.dirname(p), `.${path.basename(p)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, data, { flag: 'wx' }); // O_EXCL: fails on any existing entry, link or not
  fs.renameSync(tmp, p);
}

export const safeCopy = (root: string, src: string, p: string) => safeWrite(root, p, fs.readFileSync(src));

/** A file the coder could have named or replaced (passes.jsonl's log names, the run's logs): its path inside root, with
 *  no symlink on the way, or RunDirTamperedError. The harness reads these unsandboxed and may push them to Langfuse. */
export function runPath(root: string, rel: string): string {
  const p = path.resolve(root, rel);
  assertNoLinks(root, p);
  return p;
}
