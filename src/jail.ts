// OS sandbox (macOS seatbelt) for Fable and everything it starts: no writes outside the run dir and the allowed state
// dirs (from / down), no reads of real checkouts, private kits or other runs, no connects to services outside it.
// Children inherit it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultForbiddenRoots } from './audit.ts';
import { PATHS } from './config.ts';
import { PreflightPauseError } from './run.ts';
import { sh } from './sh.ts';
import { SAFE_GIT } from './tree.ts';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
/** Paths: a plain path covers itself and everything under it; a `*` matches within one name (settings*.json). */
export interface JailOpts {
  runDir: string; allowWrite: string[]; denyWrite?: string[]; denyRead: string[];
  denyConnect?: string[]; // unix sockets of unsandboxed daemons (docker, ssh-agent, tmux)
  denyTcp?: string[]; // "host:port" (host `*` or `localhost`) of services outside the sandbox; see tcpDenials
  allowCreate?: string[]; // regular files that may be created where absent (never linked): a read-only WAL DB's -wal/-shm
}

// Service ports denied whether or not they listen when the profile is built: ssh, databases, search, an agent app, OrbStack ssh,
// local agent apps (8770-8779), the issue tracker.
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
export const SERVICE_PORTS = [22, 3306, 3773, 6379, 9200, 27017, 32222, 44450, 4317, 4381, 8443, 9222, 9229, ...range(5432, 5499), ...range(8770, 8779)];
const OLLAMA_PORT = 11434;

/** `netstat -anv -p tcp` LISTEN rows as lsof -Fn lines (`n<addr>:<port>`); unlike lsof it includes root daemons' listeners. */
export function netstatListeners(out: string): string {
  const rows: string[] = [];
  for (const l of out.split('\n')) {
    const f = l.trim().split(/\s+/);
    if (!f[0]?.startsWith('tcp') || !f.includes('LISTEN')) continue;
    const m = /^(.*)\.(\d+)$/.exec(f[3] ?? '');
    if (m) rows.push(`n${m[1].includes(':') ? `[${m[1]}]` : m[1]}:${m[2]}`);
  }
  return rows.join('\n') + '\n';
}

/** The TCP ports listening now: netstat, or lsof (this user's processes only) if netstat fails. */
function listening(): string {
  const n = sh('/usr/sbin/netstat', ['-anv', '-p', 'tcp']);
  if (n.code === 0 && n.stdout.includes('LISTEN')) return netstatListeners(n.stdout);
  const r = sh('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fn']);
  if (r.code > 1) throw new PreflightPauseError('sandbox profile failed', `netstat and lsof could not list listening ports (exit ${r.code}): ${r.stderr.trim()}`);
  return r.stdout;
}

/** TCP denials: SERVICE_PORTS on every host, and each port listening when the profile is built, except Ollama. A port
 *  bound to loopback only is denied on localhost; one bound to any other address (the Mac's LAN, Tailscale or OrbStack
 *  address, or *) on every host, since SBPL names no other host. 80 and 443 are never denied on every host. Ports a
 *  sandboxed process opens later (a test's listen(0)) are new, so they stay reachable. */
export function tcpDenials(lsof = listening()): string[] {
  const host = new Map<number, string>(SERVICE_PORTS.map((p) => [p, '*']));
  for (const m of lsof.matchAll(/^n(.+):(\d+)$/gm)) {
    const p = Number(m[2]);
    if (host.get(p) !== '*') host.set(p, /^(?:127\.|\[::1\]$|localhost$)/.test(m[1]) || p === 80 || p === 443 ? 'localhost' : '*');
  }
  host.delete(OLLAMA_PORT);
  return [...host].map(([p, h]) => `${h}:${p}`);
}

// Seatbelt matches resolved paths: resolve the nearest existing ancestor and keep the rest.
function real(p: string): string {
  try { return fs.realpathSync(p); } catch { const d = path.dirname(p); return d === p ? p : path.join(real(d), path.basename(p)); }
}
const q = (p: string) => JSON.stringify(p);
const rx = (p: string) => p.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&');
const under = (p: string, dir: string) => p.startsWith(dir + '/');
// A socket is not resolved itself (/var/run/docker.sock is a symlink); its dir is.
const resolve = (p: string, keepLast: boolean) => (p.includes('*') || keepLast ? path.join(real(path.dirname(p)), path.basename(p)) : real(p));
const glob = (p: string) => `#"^${rx(p).replace(/\\\*/g, '[^/]*')}(/|$)"`;
const filter = (p: string, o: { keepLast?: boolean; sock?: boolean } = {}) => {
  const r = resolve(p, !!(o.keepLast || o.sock));
  return r.includes('*') ? `(${o.sock ? 'path-regex' : 'regex'} ${glob(r)})` : `(subpath ${q(r)})`;
};

/** SBPL profile. Later rules win over earlier ones (checked on macOS 27), so the order is: allow all, deny every write
 *  (toolchains in /opt/homebrew and /usr/local, /Applications and /Users/Shared too), re-allow /dev and the writable dirs,
 *  re-deny config inside them, deny the private roots, re-allow the run dir. */
export function sandboxProfile(o: JailOpts): string {
  const run = real(o.runDir);
  const L = ['(version 1)', '(allow default)', '(deny file-write* (subpath "/"))', '(allow file-write* (subpath "/dev"))'];
  if (o.allowWrite.length) L.push(`(allow file-write* ${o.allowWrite.map((p) => filter(p)).join(' ')})`);
  // Both the link and its target: unlinking or replacing a symlinked config (<numbered home>/config.toml -> ~/.codex/...) writes the link path.
  if (o.denyWrite?.length) L.push(`(deny file-write* ${[...new Set(o.denyWrite.flatMap((p) => [filter(p, { keepLast: true }), filter(p)]))].join(' ')})`);
  // SQLite opens a WAL database only if its -wal and -shm exist, and the last outside connection to close deletes them
  // (codex's memories DBs: a launcher's account probe then exits with SQLITE_CANTOPEN). Creating them, as regular files and not
  // links, is allowed; writing an existing one stays denied.
  if (o.allowCreate?.length) {
    const f = [...new Set(o.allowCreate.map((p) => filter(p, { keepLast: true })))].join(' ');
    L.push(`(allow file-write-create (require-all (require-any ${f}) (vnode-type REGULAR-FILE)))`, `(deny file-link ${f})`);
  }
  for (const d of o.denyRead.map(real)) {
    if (!under(run, d)) { L.push(`(deny file-read* file-write* (subpath ${q(d)}))`); continue; }
    // The run dir is inside d: deny only below d, and keep run's ancestors readable, or getcwd() fails in the run dir.
    L.push(`(deny file-read* file-write* (regex #"^${rx(d)}/"))`);
    for (let a = path.dirname(run); under(a, d); a = path.dirname(a)) L.push(`(allow file-read* (literal ${q(a)}))`);
  }
  L.push(`(allow file-read* file-write* (subpath ${q(run)}))`);
  // ssh to this Mac or other hosts, and the local services (dev databases, an agent app, OrbStack ssh) run outside the sandbox.
  // Loopback stays open otherwise: a project's tests connect to servers they start themselves.
  L.push(`(deny network-outbound ${[...new Set(['*:22', ...(o.denyTcp ?? [])])].map((t) => `(remote tcp ${q(t)})`).join(' ')})`);
  for (const p of o.denyConnect ?? []) L.push(`(deny network-outbound (remote unix-socket ${filter(p, { sock: true })}))`);
  // A sandboxed process cannot apply a second sandbox (sandbox_apply: EPERM), so codex's own seatbelt (codex-review's
  // read-only reviewer) needs sandbox-exec to start outside this one. SBPL cannot narrow this to an argument, and a
  // signing-identifier filter adds nothing: the literal already pins the sealed system binary, and a symlink resolves to it.
  // shortcut: anything that runs sandbox-exec with its own permissive profile escapes. The audit voids a run whose Fable,
  // coder or reviewer logs show a literal sandbox-exec or `codex sandbox` call; an obfuscated call is not caught.
  L.push(`(allow process-exec (literal ${q(SANDBOX_EXEC)}) (with no-sandbox))`);
  // ps is setuid root (seatbelt refuses to exec setuid binaries sandboxed: EPERM). It only reads; it writes and starts nothing.
  L.push('(allow process-exec (literal "/bin/ps") (with no-sandbox))');
  return L.join('\n') + '\n';
}

/** Refuses loudly, never runs unsandboxed: no sandbox-exec or a profile that does not compile is a PreflightPauseError. */
export function checkProfile(profile: string): void {
  if (!fs.existsSync(SANDBOX_EXEC)) throw new PreflightPauseError('no OS sandbox', `${SANDBOX_EXEC} is missing; refusing to run Fable unsandboxed`);
  // The profile travels in argv (ARG_MAX is 1 MiB on macOS 27, shared with env); a typical profile is far smaller.
  if (Buffer.byteLength(profile) > 256 * 1024) throw new PreflightPauseError('sandbox profile failed', `profile is ${Buffer.byteLength(profile)} bytes, too large for argv`);
  const r = sh(SANDBOX_EXEC, ['-p', profile, '/usr/bin/true']);
  if (r.code !== 0) throw new PreflightPauseError('sandbox profile failed', `${SANDBOX_EXEC} refused the profile (exit ${r.code}): ${r.stderr.trim()}`);
}

/** Checks the profile and wraps cmd in sandbox-exec with the profile inline (-p): never a file in the run dir, which a
 *  coder could replace or symlink before the harness's own sandboxed steps read it. */
export function sandboxed(cmd: string, args: string[], o: JailOpts): { cmd: string; args: string[] } {
  const profile = sandboxProfile(o);
  checkProfile(profile);
  return { cmd: SANDBOX_EXEC, args: ['-p', profile, cmd, ...args] };
}

/** git for the harness's reads of a coder's worktree after Fable exits: inside the run's sandbox, so the repo's own
 *  config (filters, textconv, fsmonitor, hooks) cannot run anything outside it. */
export function jailedGit(o: JailOpts): string[] {
  const w = sandboxed('git', SAFE_GIT, o);
  return [w.cmd, ...w.args];
}

/** With BENCH_CODEX_LAUNCHER: the CODEX_HOME of each executable ~/bin/codexN launcher (the accounts it can pick),
 *  ~/.codex excluded: numbered homes link their state into it, and that is widened separately. Else []. */
export function numberedHomes(bin = path.join(os.homedir(), 'bin'), home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(launcherHomes(bin, home, env).filter((l) => l.explicit && path.resolve(l.home) !== path.join(home, '.codex')).map((l) => l.home))];
}
/** Each launcher's home; `explicit` when the launcher sets CODEX_HOME itself (a numbered account), not inherited. */
function launcherHomes(bin: string, home: string, env: NodeJS.ProcessEnv): { home: string; explicit: boolean }[] {
  if (!env.BENCH_CODEX_LAUNCHER) return [];
  let names: string[] = [];
  try { names = fs.readdirSync(bin).filter((n) => /^codex[1-9][0-9]*$/.test(n)).sort(); } catch { /* no ~/bin */ }
  const read = (n: string) => { try { fs.accessSync(path.join(bin, n), fs.constants.X_OK); return fs.readFileSync(path.join(bin, n), 'utf8'); } catch { return null; } };
  return names.flatMap((n) => { const t = read(n); if (t === null) return []; // dangling or not executable: not a launcher
    // CODEX_HOME=... at a word start (`export CODEX_HOME=`, `exec env CODEX_HOME=... codex`). None: inherited, else ~/.codex.
    const set = /(?:^|\s)CODEX_HOME=["']?([^"'\s]+)/m.exec(t)?.[1]?.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
    return [{ home: set ?? (env.CODEX_HOME || path.join(home, '.codex')), explicit: !!set }]; });
}

/** The Codex homes a run may write state to: every home a numbered launcher selects (~/.codex too, if one uses it), else
 *  plain codex's own home (CODEX_HOME or ~/.codex). Each gets state-only writes (codexHomeState). */
export function codexHomes(bin = path.join(os.homedir(), 'bin'), home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const l = [...new Set(launcherHomes(bin, home, env).map((x) => x.home))];
  return l.length ? l : [env.CODEX_HOME || path.join(home, '.codex')];
}

const CODEX_CONFIG = ['config.toml', 'hooks.json', 'hooks', 'rules', 'AGENTS.md', 'skills', 'plugins'];
// What a codex turn writes (seen in practice): session, log and state stores. A numbered home links most of these into
// ~/.codex, so they are allowed in each target dir too; config, packages (the codex binary) and memories are not.
const CODEX_STATE = ['sessions', 'archived_sessions', 'session_index.jsonl', 'history.jsonl', 'shell_snapshots', '.tmp', 'tmp', 'cache', 'log', 'logs', 'sqlite',
  'models_cache*.json', '.codex-global-state.json*', '..codex-global-state.json*', 'version.json', 'installation_id', '*.lock', 'thread-writer-locks', 'mcp-oauth-locks',
  ...['logs', 'state', 'thread_history', 'goals', 'queue'].map((n) => `${n}_*.sqlite*`)];
const HOME_STATE = ['auth.json*', '.auth-*']; // the account's own credentials, refreshed by temp-and-rename; never ~/.codex's

/** A codex home and the dirs its symlinked entries point into (a numbered home -> ~/.codex). */
const globRe = (name: string) => new RegExp(`^${name.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
// One hop, and never the link path itself, even when the target does not exist yet.
const linkTarget = (e: string) => { const t = path.resolve(path.dirname(e), fs.readlinkSync(e)); return path.join(real(path.dirname(t)), path.basename(t)); };
const isLink = (p: string) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** The writable state of one numbered codex home: a real entry by its path, a symlinked one by its target only (so the
 *  link itself cannot be swapped), an absent literal name by its path. Everything else in the home (.env, config) is not. */
export function codexHomeState(h: string): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(h); } catch { /* a missing home: only the literal names */ }
  const out: string[] = [];
  for (const p of [...CODEX_STATE, ...HOME_STATE]) {
    const hits = names.filter((n) => globRe(p).test(n));
    for (const n of hits) out.push(isLink(path.join(h, n)) ? linkTarget(path.join(h, n)) : path.join(h, n));
    if (!hits.some((n) => isLink(path.join(h, n))) && (p.includes('*') || !hits.length)) out.push(path.join(h, p));
  }
  return [...new Set(out)];
}

export function codexDirs(h: string): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(h); } catch { return [h]; }
  // Only links of state entries count, so a config file linked into a dotfiles repo does not make that repo writable.
  const state = names.filter((n) => [...CODEX_STATE, ...HOME_STATE].some((p) => globRe(p).test(n)));
  return [...new Set([h, ...state.map((n) => path.join(h, n)).filter((e) => fs.lstatSync(e).isSymbolicLink()).map((e) => real(path.dirname(path.resolve(h, fs.readlinkSync(e)))))])]; // one hop, not the whole chain
}
const CLAUDE_CONFIG = ['settings*.json', 'CLAUDE.md', '*.sh', 'commands', 'agents', 'skills', 'plugins', 'hooks'];
// agy (the neon coder) always uses ~/.gemini and writes state all over it, including its run_command shim in
// antigravity-cli/bin, so the home is writable except config and the binaries. Its cross-conversation memory (implicit
// memories, conversation summaries) stays read-only, like codex's memories, so one run cannot learn from another;
// agy logs the failed writes and carries on.
const GEMINI_READONLY = ['settings.json', 'AGENTS.md', 'GEMINI.md', 'config', 'trustedFolders.json', 'bin', 'antigravity/bin', 'antigravity/lib',
  ...['antigravity-cli', 'antigravity'].flatMap((d) => ['settings.json', 'skills', 'updater', 'implicit', 'conversation_summaries.db*', 'jetbox_summaries_proto.pb'].map((f) => `${d}/${f}`))];

/** The bench policy for one run (or plan) dir. Config that an unsandboxed session would later load stays read-only. */
export function benchJail(runDir: string, claudeProfile?: string): JailOpts {
  const h = os.homedir(), codex = codexHomes(), numbered = numberedHomes().length > 0;
  // The launcher's own state dir, if it keeps one (BENCH_CODEX_LAUNCHER_STATE, with BENCH_CODEX_LAUNCHER only).
  const launcherState = process.env.BENCH_CODEX_LAUNCHER && process.env.BENCH_CODEX_LAUNCHER_STATE ? [path.resolve(process.env.BENCH_CODEX_LAUNCHER_STATE)] : [];
  // Numbered homes link most state into ~/.codex: that dir's state is writable too, never the whole dir. Plain codex's
  // own home needs no such widening (its symlinked entries are covered one by one in codexHomeState).
  const linked = numbered ? numberedHomes().flatMap(codexDirs).filter((d) => !codex.includes(d)) : [];
  // The default account: ~/.claude, plus its config file in ~, saved by temp-and-rename (~/.claude.json.tmp.<pid>.<hex>).
  const claude = claudeProfile === 'default' ? path.join(h, '.claude') : claudeProfile;
  const claudeState = !claude ? [] : claudeProfile === 'default' ? [claude, path.join(h, '.claude.json'), path.join(h, '.claude.json.tmp.*'), path.join(h, '.claude.json.lock')] : [claude];
  const gemini = path.join(h, '.gemini');
  // A Codex home (existing or not: codex would create it) inside a dir granted whole would lose its state-only rule and
  // config protection: refuse it.
  const whole = ['/private/tmp', '/private/var/folders', runDir, ...claudeState.filter((p) => !p.includes('*')), gemini,
    ...launcherState].map(real);
  const reviews = real(PATHS.reviewCacheDir);
  for (const c of codex.map(real)) {
    const others = codex.filter((o) => real(o) !== c).flatMap(codexHomeState).map(real); // another account's writable state
    const g = [...whole, ...others].find((w) => c === w || under(c, w)) ?? (under(c, reviews) && /-reviews$/.test(c.slice(reviews.length + 1).split('/')[0]) ? `${reviews}/*-reviews` : undefined);
    if (g) throw new PreflightPauseError('Codex home in a writable dir', `${c} is inside ${g}, which the sandbox leaves writable as a whole; move the Codex home`);
  }
  return {
    runDir,
    denyRead: [...defaultForbiddenRoots(), path.join(h, '.ssh')], // source-repo, its worktrees, private kits, every run dir but this one
    allowWrite: ['/private/tmp', '/private/var/folders', ...claudeState, ...codex.flatMap(codexHomeState),
      ...[...new Set(linked)].flatMap((d) => CODEX_STATE.map((f) => path.join(d, f))),
      ...launcherState, // the Codex launcher's own state
      path.join(PATHS.reviewCacheDir, '*-reviews'), // the orchestrator's detached review logs: <cache>/<name>-reviews
      gemini],
    denyWrite: ['/private/tmp/tmux-*', '/private/tmp/cc-socks', // other sessions' sockets: no unlink or replace
      // Code the harness itself runs, even under a writable temp dir: the pinned skill, this checkout, the configured commands.
      ...[PATHS.skillsRepo, PATHS.repoRoot, process.env.BENCH_NOTIFY_CMD, process.env.BENCH_CODEX_LAUNCHER].filter((p): p is string => !!p && path.isAbsolute(p)),
      ...codex.flatMap((c) => CODEX_CONFIG.map((f) => path.join(c, f))), ...codex.map((c) => path.join(c, 'memories*')), ...(claude ? CLAUDE_CONFIG.map((f) => path.join(claude, f)) : []),
      ...GEMINI_READONLY.map((f) => path.join(gemini, f))],
    denyConnect: ['/var/run/docker.sock', path.join(h, '.orbstack', 'run'), path.join(h, '.ssh'), '/var/run/com.apple.launchd.*', '/private/tmp/tmux-*',
      '/private/tmp/cc-socks', '/tmp/cc-socks', ...new Set([path.join(h, '.codex', 'ipc'), ...codex.map((c) => path.join(c, 'ipc'))]), path.join(h, 'Library', 'Group Containers', '*1password*'),
      path.join(h, '.config', 'op', 'op-daemon.sock'), path.join(h, 'Library', 'Group Containers', '*com.openai.sky.CUAService*', 'IPC')],
    denyTcp: tcpDenials(),
    allowCreate: [...new Set([...codex, ...linked])].flatMap((d) => ['memories*.sqlite-wal', 'memories*.sqlite-shm'].map((f) => path.join(d, f))),
  };
}
