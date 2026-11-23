# Sandbox: security model

model-bench runs untrusted coders (local and frontier models with full shell access) on a shared Mac that also holds
real checkouts, private benchmark kits and other people's sessions. Instructions in a prompt do not keep a coder in its
worktree: in one run a local coder guessed the path of a real checkout, edited and committed there, and discarded
uncommitted work with `git checkout`. The harness therefore runs the orchestrator and everything it starts under a
macOS seatbelt profile (`src/jail.ts`).

## Threat model

- **Accidental wanderer: contained.** A coder that guesses paths, runs git in the wrong directory, runs a package
  manager that writes outside its run, or points tests at a local database is stopped by the OS, whatever it was told.
- **Deliberately hostile coder: detected after the fact where possible.** The profile keeps one deliberate escape open
  (below). The audit voids a run whose logs show the known escape forms; it cannot catch every disguise.

## What the profile does

The profile is generated per run and passed inline (`sandbox-exec -p`), never read from a file a coder could replace.
Children inherit it: the orchestrator, the coder, git, test runners and the reviewer's wrapper all run inside it.

- Everything is allowed by default, then:
- **Writes are denied everywhere** (from `/` down, so also Homebrew, `/Applications` and shared folders), except
  `/dev` and:
  - the run dir;
  - temp dirs;
  - the Claude profile in use (for the primary account, `default`, which runs with `CLAUDE_CONFIG_DIR` unset: `~/.claude`
    plus `~/.claude.json` and its temp-and-rename and lock files, under the same rules as a numbered profile);
  - the state entries of the Codex homes (sessions, history, sqlite stores, caches, locks, credentials), but not the
    homes themselves, so no new file such as `.env` and no swapped symlink. Plain Codex has one home, `CODEX_HOME` or
    `~/.codex`; with `BENCH_CODEX_LAUNCHER` set, the homes are those of the numbered `~/bin/codexN` launchers;
  - the state dir of an optional Codex launcher (`BENCH_CODEX_LAUNCHER_STATE`, with `BENCH_CODEX_LAUNCHER`);
  - review log dirs;
  - the Antigravity home `~/.gemini`, for every coder, except its settings, `AGENTS.md`/`GEMINI.md`, config, trusted
    folders, binaries, skills, updater and its cross-conversation memory;
  - the `-wal`/`-shm` files of Codex's memories databases, create only: SQLite cannot open a WAL database without them,
    and the last outside connection to close deletes them. They may be created as regular files where absent (never as
    links); an existing one, and the databases themselves, stay read-only.
- **Agent config inside those dirs stays read-only.** In a Claude profile: settings, `CLAUDE.md`, commands, agents,
  skills, plugins, hooks and top-level shell scripts. In a Codex home: `config.toml`, hooks, rules, `AGENTS.md`, skills
  and plugins. Both the symlink and its target are denied.
- **Reads are denied** of the real checkouts, the private kits, every other run dir and `~/.ssh`.
- **Connections are denied** to:
  - unsandboxed daemons: ssh (tcp 22), docker / OrbStack, the ssh agent, tmux, agent app and Claude Code session
    sockets, the Codex IPC socket, the 1Password agent;
  - OrbStack ssh (tcp 32222), the 1Password CLI daemon and the OpenAI computer-use service;
  - fixed service ports, on every host, whether or not they listen: 22, 3306, 3773 (an agent app), 4317, 4381, 5432-5499, 6379,
    8443, 8770-8779, 9200, 9222, 9229, 27017, 32222, 44450;
  - **every TCP port listening when the profile is built** (`netstat`, or `lsof` if that fails), except Ollama (11434). A port bound to loopback only
    is denied on localhost. A port bound to any other address of this Mac (its LAN, Tailscale or OrbStack address, or
    `*`) is denied on every host, because SBPL can name no host but `*` and `localhost`; 80 and 443 are only ever denied
    on localhost.
- **Loopback is otherwise open.** A server that a sandboxed process starts (a test's `listen(0)`) listens on a new port,
  so the project's own tests can connect to it.
- Other sessions' sockets in `/private/tmp` (tmux, Claude Code) cannot be removed or replaced.
- **Only `sandbox-exec` and `/bin/ps` may start outside the sandbox.** A sandboxed process cannot apply a second
  sandbox, and the reviewer (Codex) wraps each of its commands in its own read-only seatbelt. `/bin/ps` is setuid root,
  which seatbelt refuses to exec sandboxed, so without this rule nothing in the sandbox could run it.

After the orchestrator exits, the harness kills every process group of the run, and only those: a group is killed only
if it descends from the run's orchestrator or works inside the run dir, so a planted pid cannot make it kill anything else. It then reads and scores the worktree:
git runs inside the run's sandbox with fsmonitor and hooks off, and the hidden tests run there too, in their own process group that is killed afterwards. Every log the harness reads
from the run dir, during the run (the watchdog) and after it, must resolve inside the run dir through no symlink; the
one exception is the read of Fable's result line right after Fable exits, before the run's groups are killed, which
reads `fable.jsonl` by its plain path. The detached review logs in `$BENCH_REVIEW_CACHE/*-reviews` (default `~/.cache`) (outside the run dir, and
writable from inside the sandbox) are read by plain path too, so a planted link there is followed. It writes its own
files into the run dir only through symlink-refusing temp-and-rename writes; a planted symlink voids the run
(`run-dir-tampered`).

## Accepted residual risks

- **Deliberate escape through `sandbox-exec`.** A coder that runs `sandbox-exec` with its own permissive profile is not
  sandboxed. SBPL cannot restrict that exec to the reviewer's arguments. The audit voids a run whose orchestrator or
  coder commands show `sandbox-exec`, a link or copy of it, `codex sandbox`, or a Codex run that widens its own sandbox (`--add-dir`, `-s`/`--sandbox`
  `workspace-write` or `danger-full-access`, `--full-auto`, `--approve-for-me`, `writable_roots`, `sandbox_mode=`).
  An obfuscated name (a variable, an encoded string) is not caught.
- **`ps` runs outside the sandbox.** It only reads: it can show every user's command lines and, with `ps -E`,
  environments, which can hold tokens, as it would unsandboxed. It writes nothing and starts nothing.
- **Nested Codex runs: detected, not prevented.** Codex wraps each command in its own seatbelt, started through the
  allowed `sandbox-exec`, so even its read-only sandbox reads outside ours, the private kits included. The audit voids a
  run whose orchestrator or coder runs `codex exec|e|review|app-server` (any `codexN`, any path, with or without flags)
  in command position. `codex-review`, which the orchestrator calls for reviews, and the harness's own coder spawn do
  not count. A disguised call (a variable, an alias, a script file) is not caught.
- **Ports that are not seen.** Listeners come from `netstat` (root daemons included; `lsof`, this user's processes only, is the fallback). A service started after the profile is built is reachable. A listener on an ephemeral port that
  exits during the run frees its port, which a test's `listen(0)` could then get and find denied (a rare failure, not
  an escape). A non-loopback listener's port is denied on remote hosts too.
- **HTTPS via Tailscale serve.** Tailscale serve on :443 can reach a local service on this machine, and port 443 can't be
  denied by port number without blocking all HTTPS.
- **A planted log link stops the watchdog.** If the coder replaces `fable.jsonl`, `passes.jsonl` or a pass log with a
  symlink, each watchdog tick refuses it and logs an error, so hang alerts and the time caps stop for the rest of the
  run. The run is voided (`run-dir-tampered`) when it ends.
- **Memories WAL files.** Where the memories database's `-wal` is absent, a sandboxed process can create it with
  content of its own, which the next unsandboxed Codex session would replay into its memories. Only a deliberate
  attacker would do this.
- **macOS app messaging.** `open`, `osascript` and other LaunchServices or Apple Events requests are answered by
  processes outside the sandbox, so they can run commands there. The profile does not deny them.
- **Writable Claude profile state.** `shell-snapshots/` and `.claude.json` (which holds MCP server config) in the
  Claude profile (for `default`, `~/.claude/` and `~/.claude.json`) stay writable because the CLI writes them on every run. A later unsandboxed session reads them.
- **Review log dirs.** `$BENCH_REVIEW_CACHE/*-reviews` (default `~/.cache`) is writable for any project name, because the pipeline picks the name at
  run time.
- **Detached children.** A child that calls `setsid` or double-forks leaves the run's process group, so the harness's
  group kill can miss it. It stays inside the sandbox, but it can outlive the run and keep writing to the run dir and
  the allowed state dirs. Such a child could also plant a symlink between the harness's check and its write, which the
  run-dir-tampered check assumes cannot happen once the groups are gone.
- **Codex state read by later sessions.** The writable Codex state includes plugin MCP launcher files and shell
  snapshots that a later unsandboxed Codex session loads. Only a deliberate attacker would plant something there.

## Known limitations

Three gaps are known and not fixed. Each needs an unusual setup.

- **A Codex home in an odd place can end up writable beyond its state entries.** A Codex home should get writes to its state entries
  only. The harness therefore refuses to start when a Codex home sits inside a folder the sandbox leaves writable. That
  check compares plain paths against the folders granted whole and against the other accounts' state entries. It does
  not look at the state folders that become writable through a numbered launcher's symlinks, or at rules that contain a
  wildcard (such as `*.lock`). A Codex home placed in one of those is not refused, and it is then writable beyond its
  state entries.
- **A launcher's Codex home is read from the script's text.** The harness does not run a `~/bin/codexN` launcher to
  learn its `CODEX_HOME`. It takes the first `CODEX_HOME=` that starts a word in the file. A commented-out line is read
  like a real one, and a value followed directly by `;` keeps the semicolon. The sandbox then prepares the wrong folder,
  and Codex cannot write its state in the real one.
- **`BENCH_REVIEW_CACHE` inside a write-protected folder is not caught before the run.** If it points inside this
  checkout, the skills repo or another folder the sandbox denies writes to, the checks before the run still pass.
  Review rounds that run in the background then cannot write their logs, and the problem shows only when a run reaches
  review.
