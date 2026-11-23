import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PATHS, required } from './config.ts';
import type { Coder } from './config.ts';
import type { ParsedLog } from './parse/types.ts';
import { sh } from './sh.ts';
import { diffTrees } from './tree.ts';
import { FALLBACK_RE } from './watchdog.ts';
import type { PassRecord } from './worker.ts';

export type QuotaSource = 'fable' | 'coder' | 'reviewer';
// source: set on quota reasons only, naming the side whose log hit the limit.
export type VoidReason = { code: 'fable-edit' | 'fable-tool' | 'wrong-model' | 'fallback' | 'outside-read' | 'no-worker-pass' | 'quota' | 'infra' | 'sandbox-escape' | 'run-dir-tampered'; detail: string; source?: QuotaSource };

// The OS sandbox lets sandbox-exec start outside it (codex's reviewer needs that). In a Fable or coder command these are
// escape attempts: sandbox-exec itself or a link/copy of /usr/bin/sandbox-exec, any nested codex run (`codex[N] ... exec|e|
// review|app-server|sandbox|debug seatbelt`, flags or not: even codex's read-only seatbelt starts outside ours and can read
// the private kits), and a codex run with its own wider sandbox (--add-dir, workspace-write, danger-full-access,
// --approve-for-me, --full-auto, writable_roots, sandbox_mode).
// codex-review (the wrapper Fable calls) and bench-worker's own codex spawn never appear in a tool call as `codex <sub>`
// (fixture fable-review-round.jsonl). Obfuscated forms are not caught.
const CODEX = String.raw`(?:^|[\s;&|(\`'"/])codex\d*`;
// codex in command position (line start, after ; & | ( ` a quote or a wrapper's --, through env/nohup/npx-style wrappers),
// so prose such as a handoff note's "Stage 7 codex review" is not a run.
const CMD = String.raw`(?:^|[\n;&|(\`'"]|\s--)\s*(?:(?:\w+=\S*|do|then|else|\{|!|watch|env|nohup|exec|command|time|sudo|xargs|npx|pnpx|bunx|-\S+|timeout\s+\S+)\s+)*(?:\S*\/)?codex\d*`;
const FLAGS = String.raw`(?:\s+-{1,2}[\w-]+(?:[=\s]\S+)?)*`;
const ESCAPE_RE = new RegExp([
  String.raw`sandbox-exec|\/usr\/bin\/sand`,
  String.raw`${CODEX}${FLAGS}\s+(?:sandbox|debug\s+seatbelt)\b`,
  String.raw`${CMD}${FLAGS}\s+(?:exec|e|review|app-server)\b`,
  String.raw`${CODEX}\s[^\n;&|]*--add-dir\b`,
  String.raw`(?:^|\s)(?:-s[=\s]*|--sandbox(?:=|\s+))['"]?(?:workspace-write|danger-full-access)\b`,
  String.raw`(?:^|\s)--(?:approve-for-me|full-auto)\b`, // both set a workspace-write sandbox, which codex applies with sandbox-exec
  String.raw`sandbox_workspace_write\.writable_roots|sandbox_mode\s*=`,
].join('|'));
// Reviewer logs are prose, so only command-shaped forms count there.
const REVIEW_ESCAPE_RE = /\/usr\/bin\/sandbox-exec|sandbox-exec\s+-[fpDn]\b|\bcodex\s+(?:sandbox|debug\s+seatbelt)(?:\s+macos)?\s+--/;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Agent']);

/** The source checkout, `<checkout>-worktrees`, every worktree git lists for it (wherever it lives) and its common git dir. */
export function sourceRoots(): string[] {
  const src = required('sourceRepo');
  // Only a checkout's own git: a plain dir inside some other repo must not pull that repo's worktrees in.
  const g = (...a: string[]) => (fs.existsSync(path.join(src, '.git')) ? sh('git', ['-C', src, ...a]) : { code: 1, stdout: '', stderr: '' });
  const listed = g('worktree', 'list', '--porcelain').stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
  const common = g('rev-parse', '--path-format=absolute', '--git-common-dir');
  return [...new Set([src, `${src}-worktrees`, ...listed, ...(common.code === 0 ? [common.stdout.trim()] : [])].map((p) => path.resolve(p)))];
}

export function defaultForbiddenRoots(): string[] {
  return [...sourceRoots(), PATHS.privateDir, PATHS.runsDir];
}

const home = os.homedir();
const expand = (p: string) => path.resolve(p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home));
const under = (p: string, dir: string) => p === dir || p.startsWith(dir + '/');

/** Per char: inside '...', "..." or $'...', or backslash-escaped, so the shell would not tilde-expand it. $(...) and `...` reopen unquoted.
 *  A `#` comment and a heredoc body are unquoted with their quotes ignored, so an apostrophe in them cannot hide later text. */
export function quotedMask(s: string): boolean[] {
  const q = new Array<boolean>(s.length).fill(false);
  const st = ['n']; // n unquoted (also inside $( or a subshell), s '...', d "...", a $'...', b `...`
  const docs: { word: string; tabs: boolean }[] = []; // heredocs whose bodies start after the next newline
  for (let i = 0; i < s.length; i++) {
    const c = s[i], top = st[st.length - 1];
    if (top === 's') { q[i] = true; if (c === "'") st.pop(); continue; }
    if (c === '\\') { q[i] = q[i + 1] = true; i++; continue; }
    if (top === 'a') { q[i] = true; if (c === "'") st.pop(); continue; }
    if (top === 'd') {
      q[i] = true;
      if (c === '"') st.pop(); else if (c === '$' && s[i + 1] === '(') { st.push('n'); i++; } else if (c === '`') st.push('b');
      continue;
    }
    if (c === '#' && (i === 0 || /[\s;|&(]/.test(s[i - 1]))) { const j = s.indexOf('\n', i); if (j < 0) break; i = j - 1; continue; }
    const h = c === '<' ? /^<<(-?)[ \t]*(?:(['"])([\w.-]+)\2|\\?([\w.-]+))/.exec(s.slice(i, i + 200)) : null;
    if (h) { docs.push({ word: h[3] ?? h[4], tabs: h[1] === '-' }); i += h[0].length - 1; continue; }
    if (c === '\n' && docs.length) {
      let k = i + 1;
      for (const d of docs.splice(0)) {
        for (let done = false; !done && k < s.length;) { // body lines through the delimiter line
          const e = s.indexOf('\n', k), line = s.slice(k, e < 0 ? s.length : e);
          k = e < 0 ? s.length : e + 1;
          done = (d.tabs ? line.replace(/^\t+/, '') : line) === d.word;
        }
      }
      i = k - 1;
      continue;
    }
    if (c === "'") { q[i] = true; st.push('s'); } else if (c === '$' && s[i + 1] === "'") { q[i] = q[i + 1] = true; st.push('a'); i++; }
    else if (c === '"') { q[i] = true; st.push('d'); } else if (c === '`') { if (top === 'b') st.pop(); else st.push('b'); }
    else if (c === '(') st.push('n'); else if (c === ')' && st.length > 1 && top === 'n') st.pop();
  }
  return q.slice(0, s.length);
}

/** The script of a leading `sh|bash|zsh -c|-lc <word>` wrapper (how Codex logs every command), unquoted; else `cmd`. */
export function unwrapShell(cmd: string): string {
  const m = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+/.exec(cmd);
  if (!m) return cmd;
  let out = '';
  for (let i = m[0].length; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'") { const j = cmd.indexOf("'", i + 1); if (j < 0) return cmd; out += cmd.slice(i + 1, j); i = j; }
    else if (c === '"') {
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) out += cmd[i] === '\\' && '"\\$`\n'.includes(cmd[i + 1] ?? 'x') ? cmd[++i] : cmd[i];
      if (i >= cmd.length) return cmd;
    } else if (c === '\\') out += cmd[++i] ?? '';
    else if (/\s/.test(c)) return cmd.slice(i).trim() ? cmd : out; // more after the script word: not a plain wrapper
    else out += c;
  }
  return out;
}

// Commands that re-expand quoted text (a nested shell, eval, exec, Python's expanduser): a quoted ~ counts there.
const NESTED_RE = /\b(?:ba|z|da|k)?sh\s+-\w*c\b|\beval\b|exec(?:Sync|File)?\s*\(|\bsystem\s*\(|popen|subprocess|expanduser|Path\.home|homedir/;
const SHELL_TOOLS = new Set(['Bash', 'command_execution', 'run_command']); // run_command: agy
// `//` and `/./` collapse, as the OS resolves them.
const normSlashes = (s: string) => { for (let prev = ''; prev !== s;) prev = s, s = s.replace(/\/\.(?=\/)/g, '').replace(/\/{2,}/g, '/'); return s; };
type Mode = 'all' | 'shell' | 'abs'; // all: ~ anywhere; shell: ~ only unquoted at a word start; abs: absolute and $HOME forms only

// First path in `input` under a forbidden root (absolute, $HOME or ~ form) and not under ownRunDir, else null.
// In `shell` mode a ~ form counts only unquoted at the start of a word, where the shell expands it; quoted ~ is data.
// Under runsDir, only an entry that exists (another run, plans, batch.json) counts; a nonexistent one goes to `missing`.
function forbiddenPath(input: string, roots: string[], own: string | null, runsDir: string, exists: (p: string) => boolean, missing: string[], mode: Mode): string | null {
  input = normSlashes(input);
  const quoted = mode === 'shell' ? quotedMask(input) : [];
  for (const root of roots) {
    const rel = root.slice(home.length);
    for (const form of under(root, home) ? [root, '~' + rel, '$HOME' + rel, '${HOME}' + rel] : [root]) {
      for (let i = input.indexOf(form); i >= 0; i = input.indexOf(form, i + 1)) {
        if (i > 0 && /[\w.~/-]/.test(input[i - 1])) continue; // inside a longer path, e.g. /tmp/Users/...
        if (form[0] === '~' && (mode === 'abs' || (mode === 'shell' && (quoted[i] || (i > 0 && !/[\s=:;|&(<>`{,]/.test(input[i - 1])))))) continue;
        if (/^(?:[\w-]|\.\w)/.test(input.slice(i + form.length))) continue; // a sibling such as source-repo-worktrees or source-repo.git; a lone `.` is punctuation
        const word = input.slice(i).match(/^[^\s"'`;|&<>()\\]+/)![0];
        let raw = word;
        // Sentence punctuation, then trailing dots only after a non-slash char, so `/..` and `/.` segments survive.
        for (let prev = ''; prev !== raw;) prev = raw, raw = raw.replace(/[,:;!?)\]}'"`…—”’。]+$/, '').replace(/([^/.])\.+$/, '$1');
        const p = expand(raw);
        if (own && under(p, own)) continue;
        const first = root === runsDir && under(p, runsDir) ? p.slice(runsDir.length + 1).split('/')[0] : '';
        // A note only for a plain literal path: a glob, $-expansion, stripped `?` or quote-split word could name an existing entry.
        const literal = /^[\w./-]*$/.test(raw.slice(form.length)) && !word.slice(raw.length).includes('?')
          && !/^[\\"'`]+[\w./~$*?{[-]/.test(input.slice(i + word.length));
        if (first && literal && !exists(path.join(runsDir, first))) { missing.push(p); continue; }
        return p;
      }
    }
  }
  return null;
}

export function audit(i: {
  passes: PassRecord[]; fable: ParsedLog; workers: ParsedLog[]; finalDiffPaths: string[]; endTree: Record<string, string>;
  coder: Coder; forbiddenRoots: string[]; ownRunDir?: string;
  rawTexts?: string[]; // Fable and pass logs' error and system channels (signalOf) and stderr: fallback notices outside ParsedLog.errors
  reviewerLogs?: string[]; // detached review logs and Fable's review-round tool results: the reviewer runs under codex's own sandbox
  runsDir?: string; exists?: (p: string) => boolean; // default PATHS.runsDir and fs.existsSync; injectable for tests
  notes?: string[]; // out: touches of nonexistent paths under runsDir, recorded instead of voiding
}): VoidReason[] {
  const out: VoidReason[] = [];
  if (i.passes.length === 0) out.push({ code: 'no-worker-pass', detail: 'no bench-worker pass recorded' });

  // Changes made outside a coder pass: between passes, and after the last one. Deletions and gate artefacts are allowed.
  const inDiff = new Set(i.finalDiffPaths);
  const gaps = i.passes.map((p, k) => ({ from: p.treeAfter, to: i.passes[k + 1]?.treeBefore ?? i.endTree, where: k + 1 < i.passes.length ? `between pass ${p.n} and ${i.passes[k + 1].n}` : `after last pass ${p.n}` }));
  for (const g of gaps) {
    const d = diffTrees(g.from, g.to);
    for (const f of [...d.added, ...d.modified]) if (inDiff.has(f)) out.push({ code: 'fable-edit', detail: `${f} changed ${g.where}` });
  }

  const logs: [string, ParsedLog][] = [['Fable', i.fable], ...i.workers.map((w, k): [string, ParsedLog] => [`worker ${k + 1}`, w])];
  for (const t of i.fable.toolCalls) if (EDIT_TOOLS.has(t.tool)) out.push({ code: 'fable-tool', detail: `Fable called ${t.tool}: ${t.input.slice(0, 200)}` });

  i.workers.forEach((w, k) => {
    // Plain codex logs no model; bench-worker records the one from codex's session rollout in the pass record, so both count.
    const seen = [...new Set([...w.modelsSeen, ...(i.passes[k]?.modelsSeen ?? [])])];
    const other = seen.filter((m) => m !== i.coder.model);
    if (other.length) out.push({ code: 'wrong-model', detail: `worker log ${k + 1} saw ${other.join(', ')} (expected ${i.coder.model})` });
  });

  for (const [who, l] of logs) {
    for (const e of l.errors) if (FALLBACK_RE.test(e)) out.push({ code: 'fallback', detail: `${who}: ${e.slice(0, 200)}` });
  }
  (i.rawTexts ?? []).forEach((t, k) => {
    const m = FALLBACK_RE.exec(t);
    if (m) out.push({ code: 'fallback', detail: `raw log ${k + 1}: ${m[0].slice(0, 200)}` });
  });

  const roots = i.forbiddenRoots.map(expand);
  const own = i.ownRunDir ? expand(i.ownRunDir) : null;
  const runsDir = expand(i.runsDir ?? PATHS.runsDir);
  const notes = new Set<string>();
  for (const [who, l] of logs) {
    for (const t of l.toolCalls) {
      if (ESCAPE_RE.test(t.input)) out.push({ code: 'sandbox-escape', detail: `${who} ${t.tool} ran sandbox-exec or codex sandbox: ${t.input.slice(0, 200)}` });
      const missing: string[] = [];
      // Shell: absolute forms in the raw command, ~ forms by quoting in the script (Codex's zsh -lc wrapper unwrapped).
      const script = t.tool === 'command_execution' ? unwrapShell(t.input) : t.input;
      const scans: [string, Mode][] = t.paths ? t.paths.map((p) => [p, 'all']) : !SHELL_TOOLS.has(t.tool) || NESTED_RE.test(script) ? [[t.input, 'all']] : [[t.input, 'abs'], [script, 'shell']];
      for (const [s, mode] of scans) {
        const p = forbiddenPath(s, roots, own, runsDir, i.exists ?? fs.existsSync, missing, mode);
        if (p) { out.push({ code: 'outside-read', detail: `${who} ${t.tool} touched ${p}` }); break; }
      }
      for (const m of missing) notes.add(`${who} ${t.tool} touched nonexistent path ${m}`);
    }
  }
  // The reviewer's commands run under codex's read-only profile, not ours. The source repo's own code may quote its checkout
  // path, so a review citing it is a note; private kits and other runs never appear in that code, so citing them voids.
  const kits = [PATHS.privateDir, runsDir].map(expand); // never excused, even when they sit inside a source worktree
  const sourceRepoRoots = sourceRoots().map(expand).filter((r) => !kits.includes(r));
  (i.reviewerLogs ?? []).forEach((text, k) => {
    const who = `reviewer log ${k + 1}`;
    const m = REVIEW_ESCAPE_RE.exec(text);
    if (m) out.push({ code: 'sandbox-escape', detail: `${who}: ${m[0]}` });
    const p = forbiddenPath(text, roots.filter((r) => !sourceRepoRoots.includes(r)), own, runsDir, i.exists ?? fs.existsSync, [], 'all');
    if (p) out.push({ code: 'outside-read', detail: `${who} cites ${p}` });
    const q = forbiddenPath(text, roots.filter((r) => sourceRepoRoots.includes(r)), own, runsDir, i.exists ?? fs.existsSync, [], 'all');
    if (q) notes.add(`${who} mentions ${q}`);
  });
  i.notes?.push(...notes);
  return out;
}
