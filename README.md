# model-bench

model-bench compares coding models in one job: the implementation worker inside an agentic pipeline. An orchestrator
(Claude Fable, running an orchestrator skill) plans the work, sends every code change to a coder, runs the project's
checks and drives review rounds. The harness swaps only the coder from run to run, then scores the result with tests
the coder never saw.

It was built to answer one question about real tickets in one real repository: which coder ships a correct change,
and at what cost in time, tokens and money? It is a research harness, not a polished tool. Expect to read the code.

## What it measures

Each run takes one ticket, one coder and one repeat number. It produces a record (`run.json`) with:

- **Outcome.** `CLEAN` (the orchestrator reported a clean review verdict on its result line), `ROUND CAP 5` (five review rounds without one),
  `CODER CAP` (the coder used its time budget), `RUN CAP` (the orchestrator ran past its time cap), `HALTED` (the
  orchestrator stopped for another reason), `OUTSIDE READ` (a coder tool call named a forbidden path, such as the real checkout or the kits, even
  if the sandbox denied the read; it counts as a failed run), or `VOID` (the run is not valid and is retried).
- **Correct.** Every hidden test that ran passed, and at least one ran (skipped and todo tests are not counted).
- **Shippable.** `CLEAN` and correct. This is the headline number.
- Review rounds and findings, wall-clock time split into coder, review, gates and orchestrator time, tokens and
  API-equivalent cost for the coder and the orchestrator, coder tokens per second, and model load time for local
  models.

`bench report` turns a batch of runs into one HTML page: shippable runs per ticket and repeat, review rounds used,
time, tokens and cost per coder, and the failed runs with their notes.

## Fairness rules

The harness holds everything constant except the coder, and voids a run that breaks a rule.

- **Same orchestrator.** Every run uses the same orchestrator model and effort (`claude-fable-5-2`, high), started
  with `claude -p`. It may not edit files: Edit, Write, NotebookEdit and Agent are disallowed, and the audit voids a
  run in which a file in the final diff was added or modified between two coder passes or after the last one.
- **Same plan.** Each ticket gets one plan, made once (`bench plan`) and given to every coder.
- **Same reviewer.** Review rounds use one pinned reviewer model and effort (`gpt-6.1-sol`, medium), whatever the
  skill's default.
- **Same pipeline.** A batch records a digest of the orchestrator skill's files and refuses to run if they change
  mid-batch or have uncommitted edits. CLI versions are recorded, and a change is noted on the run.
- **Same caps.** Three hours of coder time and six hours of orchestrator time per run (from its start to its exit;
  dependency installs before it and hidden tests after it are not counted), enforced by the harness. Five review rounds, which
  the prompt asks the orchestrator to stop at (your skill must honour it; the harness records the rounds it sees). A
  run with no log progress for ten minutes raises an alert.
- **The coder is the model it claims to be.** Every Claude model slot (Opus, Sonnet, Haiku, subagents) is pinned to
  the coder's model. A model other than the coder's in a log's init or assistant events (or, for Codex, its verified
  model line, session record or a reroute notice) voids the run, and so does a notice of falling back to Sonnet or
  Haiku. Usage totals that list other models (Claude Code's own small helper calls) are ignored.
- **Hidden tests.** Each ticket has tests that are copied into the coder's worktree only after the run ends, and run
  inside the sandbox.
- **No peeking.** The orchestrator and coder run in a macOS sandbox that denies reads of the real checkout, the ticket
  kits and other runs (see [docs/sandbox.md](docs/sandbox.md)). The audit also scans every tool call for those paths.
- **Infrastructure failures are not the coder's fault.** A problem found before the run starts (no usable Claude login,
  Codex or Ollama missing, a busy GPU, a changed skill) pauses the batch without using an attempt. One that happens
  during a run (a quota limit, an expired login, a local model crash) makes that attempt `VOID`: the batch retries it,
  up to two retries per entry, or pauses for you to fix the cause (an expired login, or a quota that another Claude
  profile cannot cover). After a pause, `bench batch run` retries the entry only if it has attempts left; an entry
  whose last allowed attempt was void stays `gave-up`.
- **Local models start equal.** Before a local run, the harness unloads other benchmark models, refuses to run while a
  non-benchmark model or a listed GPU app holds the GPU, and warms the model up. Load time is recorded separately.
- **Blind ranking.** `bench rank prepare` writes one page per ticket with the diffs labelled A, B, C and model names
  redacted, so you can rank them by hand before you know which coder wrote which. `bench rank record` stores the order
  as `blindRank` in each `run.json`, and the report shows its median per coder as "Median rank". The benchmark this
  harness was built for did not rank its diffs this way: a separate script filled `blindRank` by a size rule (per
  ticket and repeat, shippable runs first, then fewest changed lines).

## Requirements

- **macOS.** The sandbox uses `/usr/bin/sandbox-exec` (seatbelt). Linux is not supported.
- **Node.js 22.18 or later in the 22 line, or 23.6 or later.** The harness runs its TypeScript sources directly, with no build step and no npm
  dependencies.
- **git** and **npm**.
- **Claude Code** (`claude`), signed in. The orchestrator always runs on it, and so do the Claude coders and the local
  coders.
- **Codex CLI** (`codex`), signed in. Review rounds use an OpenAI reviewer model through the orchestrator's review
  command, for every coder.
- For the coders you use:
  - **Codex CLI** for OpenAI models. Without `BENCH_CODEX_LAUNCHER`, the harness reads which model ran from Codex's
    session record (`$CODEX_HOME/sessions`, default `~/.codex/sessions`) and voids a pass it cannot verify.
  - **Ollama** for local models, serving on `127.0.0.1:11434`. Claude Code talks to it as an Anthropic-compatible
    endpoint.
  - **Antigravity CLI** (`agy`) for Gemini models.
- **An orchestrator skill that you supply.** See the next section.
- **Plain paths.** The worker command and the result line are parsed on whitespace and the push guard is passed in a
  quoted git setting, so the harness checkout, `BENCH_RUNS_DIR` and the worktrees under it must contain no spaces or
  quotes. Use real paths, not symlinks (on macOS `/tmp` is a link to `/private/tmp`): the audit matches the paths as
  configured.
- **The repo under test must be a Node.js project.** The harness installs dependencies with `npm ci` (or
  `npm install`), runs hidden tests with `node --test`, and counts `npm test`, `node --test` and `npm run check` as
  gate runs.

## The orchestrator skill

The harness does not include an orchestrator. It expects a Claude Code skill invoked as `/ec-implement`, kept in a git
repository (`BENCH_SKILLS_REPO`) and installed where the orchestrator's Claude profile loads it. Install it as a
symlink into that repository (for example `~/.claude/skills/ec-implement -> $BENCH_SKILLS_REPO/ec-implement`): the
batch pins the repository's copy, and it cannot tell if the profile loads a different one. Keep both the skills
repository and this harness outside the source checkout and its worktrees, `BENCH_PRIVATE_DIR` and `BENCH_RUNS_DIR`:
the sandbox denies reads there, so a skill or `bench-worker` inside them could not be read. The sibling directory `<source checkout>-worktrees` is reserved the
same way, whether or not git lists worktrees there. The prompts
in [src/prompt.ts](src/prompt.ts) tell it what to do. Your skill must follow this contract:

- **Plan mode** (`bench plan`): plan the ticket on the parent commit, write the plan to the path given, and stop
  before writing code.
- **Run mode** (`bench run`): start from the approved plan, and send every code change to the worker command the
  prompt names, run in the worktree with the brief for the coder on stdin, for example
  `printf '%s' "$BRIEF" | <harness>/bin/bench-worker --run <run dir> --kind implement` (`--kind fix` for every later
  pass). The worker prints the coder's final message. Never edit code itself.
- **Review rounds**: call a review command whose Bash call contains `codex-review`, and accept `--model` and
  `--effort`. Each round prints one outcome line (`FINDINGS (<n>)`, `NO-FINDINGS-SIGNAL`, `UNREVIEWED`, `ROUND CAP`
  or `BASE INTEGRATED`) and a `===== <dir>/r<n>.md =====` header before the review body. Rounds run in the
  background instead can write their logs to `$BENCH_REVIEW_CACHE/<name>-reviews/*.log` (default `~/.cache`); the harness finds the ones that belong
  to the run by a sibling `.sh` script whose first line is `cd <worktree>`, or a `REVIEW_IDENTITY ... worktree=<path>`
  line.
- **Reviewer failures**: a round that could not review prints `UNREVIEWED ...`. For a quota or rate-limit failure to
  be recorded as reviewer quota (an infrastructure void) rather than a generic failure, put the reviewer's error
  output after a line `===== stderr =====`, or on lines starting `codex-review:` or `codex-account:`, using one of
  the phrases the harness recognizes: `usage limit`, `hit your limit`, `rate_limit_error`, `quota exceeded`,
  `quota exhausted` or `insufficient_quota` (a bare `429` is not enough). A round shown in a tool result counts only
  with its `===== <dir>/r<n>.md =====` header, for example:

  ```
  UNREVIEWED (exit 2)
  ===== /tmp/reviews/r1.md =====
  # Codex Review
  ===== stderr =====
  codex-review: quota exhausted
  ```
- **Result**: end with exactly one line,
  `BENCH RESULT: <CLEAN|ROUND CAP 5|CODER CAP|HALTED> rounds=<n> worktree=<abs path>`.
- **No shipping**: stop after review. No push, no pull request, no deploy.

The prompts refer to the stages of the skill this harness was built with (Stage 3 is the plan, Stage 4 the first
implementation, Stage 5 the gates, Stage 7 review, Stage 8 and later shipping). If your skill is organised
differently, edit `src/prompt.ts`.

The batch pins the skill's directory, `ec-implement/`, in the skills repo. If the skill calls helper scripts kept in
the same repo, add them to `BENCH_SKILLS_PATHS`. A symlink inside a pinned path is pinned by its link text only, so
list its target as well.

## Configure

Machine paths come from environment variables. None has a personal default.

| Variable | Needed for | Meaning |
|---|---|---|
| `BENCH_SOURCE_REPO` | `kit-check`, `plan`, `run`, `batch`, `reaudit`, `rescore` | The git checkout of the repo under test. Tickets name commits in it. `kit-check` runs `git fetch origin` in it first, so it needs an `origin` remote. |
| `BENCH_SKILLS_REPO` | `run`, `batch` | The git repo that holds the orchestrator skill. |
| `BENCH_SKILLS_PATHS` | optional | Colon-separated extra paths in that repo for a batch to pin, such as helper scripts the skill calls. `ec-implement` is always pinned. |
| `BENCH_PRIVATE_DIR` | optional | Holds `tickets/<ID>/`. Default `private/` in this checkout (git-ignored). |
| `BENCH_RUNS_DIR` | optional | Run data, `batch.json` and the report. Default `~/model-bench-runs`. |
| `BENCH_CLAUDE_PROFILES` | optional | Colon-separated `CLAUDE_CONFIG_DIR` paths to try in order; `default` means the primary login. Default `default`. |
| `BENCH_CODEX_LAUNCHER` | optional | The absolute path of a wrapper to start Codex with, called as `<launcher> --model M --effort E -- codex exec ...`; it must print `codex-account: verified <model>/<effort>` on stderr. A wrapper that is not a numbered `~/bin/codexN` setup must run Codex with the `CODEX_HOME` that `bench` itself sees (export it before starting `bench`), since that is the home the sandbox lets it write. With it set, the sandbox lets the run write the state of each numbered `~/bin/codexN` launcher's home. Unset: `codex exec` directly, with `CODEX_HOME` or `~/.codex`. |
| `BENCH_CODEX_LAUNCHER_STATE` | optional | A directory the launcher writes its own state to; the sandbox lets the run write it. |
| `BENCH_GPU_APPS` | optional | Comma-separated `pgrep -f` patterns of other programs that use the GPU. A local run will not start while one runs. |
| `BENCH_NOTIFY_CMD` | optional | The absolute path of a command, called as `<cmd> "<subject>" <body.html>` when a run is void, a batch pauses or finishes, or a run seems stuck. Unset: the subject is printed. |
| `BENCH_REVIEW_CACHE` | optional | Where background review rounds write `<name>-reviews/` logs. Default `~/.cache`. |
| `BENCH_NO_LANGFUSE` | optional | Set to `1` to skip pushing traces to Langfuse. |

Langfuse is optional. To push each run as a trace, put `LANGFUSE_BASEURL`, `LANGFUSE_PUBLIC_KEY` and
`LANGFUSE_SECRET_KEY` in `~/.config/model-bench/langfuse.env`. Without that file, the failed push is noted in
`run.json` and the run is unaffected.

A file of `export` lines that you source before running `bench` is the simplest setup (`bench.env` in this checkout
is git-ignored):

```sh
export BENCH_SOURCE_REPO=~/src/my-app
export BENCH_SKILLS_REPO=~/src/my-skills
export BENCH_PRIVATE_DIR=~/bench-kits
export BENCH_NO_LANGFUSE=1
```

The coders are defined in [src/config.ts](src/config.ts) (`CODERS`), with their routes, model ids and effort. Prices for
the cost columns are in [src/price.ts](src/price.ts). Edit both to compare other models, and check the notes at the
foot of [src/report/template.html](src/report/template.html), which describe the reviewer and how agy's cost is
priced.

## Ticket kits

A ticket kit is one directory, `$BENCH_PRIVATE_DIR/tickets/<ID>/`, outside the repo under test:

```
tickets/T1/
  ticket.json        commits and metadata
  ticket.md          the ticket as the orchestrator sees it
  plan.md            the approved plan (written by `bench plan`, or by hand)
  hidden/            tests copied in after the run
    slugify-many.test.js
```

`ticket.json`:

```json
{
  "parentSha": "<the commit before the change: every run starts here>",
  "mergedSha": "<a reference commit with the change: used only by kit-check>",
  "size": "warm-up",
  "oneLine": "Add slugifyMany(): unique slugs for a list",
  "hiddenTotal": 4,
  "knownFlaky": ["test/some-flaky.test.js"]
}
```

`size` is `warm-up`, `medium` or `hard`. `knownFlaky` is optional: test files that fail at random on the parent; the
orchestrator is told to re-run them rather than send them to the coder.

Hidden files are copied flat into the worktree as `test/hidden-<name>`, so they import the code as `../<path>`. Only
`*.test.js` files run; other files are helpers.

Use ticket ids that do not occur in other text. The shared report replaces each id with T1, T2 ... and refuses to
build if an id is still in the page.

Check a kit before you use it:

```sh
bin/bench kit-check T1
```

It checks that the hidden tests fail on `parentSha`, pass on `mergedSha`, and that the full suite passes on
`mergedSha` with them in place, and writes the result into `ticket.json`. It prints the result and exits 0 either way,
so read the flags: a usable kit has `parentFailed`, `mergedPassed` and `fullSuiteMergedPassed` all true.
`fullSuiteMergedPassed` is also true when the only failing files are listed in `knownFlaky` (then
`fullSuiteFlakyOnly` names them).

[examples/](examples) has a made-up kit for a tiny slugify library, and a script that builds the matching source repo.
It is a smoke test of your setup, not a blind benchmark: its hidden tests and reference fix sit in this checkout and in
the example repo's `origin.git`, where a coder could read them. Keep real kits only under `BENCH_PRIVATE_DIR`, and
the source repo's answers (later commits) out of any path the sandbox leaves readable.

```sh
examples/make-example-repo.sh ~/bench-example
export BENCH_SOURCE_REPO=~/bench-example/repo
export BENCH_PRIVATE_DIR=~/bench-example/kits BENCH_RUNS_DIR=~/bench-example/runs
mkdir -p $BENCH_PRIVATE_DIR && cp -R examples/tickets $BENCH_PRIVATE_DIR/
bin/bench kit-check T1
```

The script refuses to touch an existing `~/bench-example/repo`.

## Run a batch

From this checkout (or put `bin/` on your `PATH` and drop the `bin/`):

```sh
bin/bench plan T1
bin/bench batch init --tickets T1 --coders opus,qwen --reps 2
bin/bench batch run
bin/bench report
```

- `plan` runs once per ticket and writes the shared plan.
- `batch run` runs every pending entry, one at a time.
- `report` writes `$BENCH_RUNS_DIR/report/index.html`.
- To watch a batch, run `bin/bench status` in another shell. It reads the same variables, so set them there too. For
  the example: `BENCH_RUNS_DIR=~/bench-example/runs bin/bench status`.
- A local coder needs its model in Ollama before the batch starts, or preflight pauses the batch:
  `ollama pull qwen3-coder-next:latest` for `qwen`, `ollama pull gemma4:31b` for `gemma`.

`batch init` again with more tickets or coders adds entries and keeps the runs already done. `batch run` resumes where
it stopped. An interrupted run is voided and retried. A paused batch prints why; fix the cause and run
`bench batch run` again.

Other commands:

- `bench run <ID> <coder> <rep> [--attempt n]`: one run outside a batch.
- `bench reaudit <runId> [--dry-run]`: re-run the audit of a finished run with the current code. A run that was void
  only for an outside read and passes now is scored on its hidden tests.
- `bench rescore <runId> [--dry-run]`: re-run only the hidden tests of a finished run.
- `bench rank prepare`, then `bench rank record <ID> "C>A>B"`: blind ranking of each ticket's repeat-1 diffs.
- `bench langfuse-push <runId>`: push one run's trace.

The report is meant to be shared: it carries no diffs, paths, test names or ticket text, and ticket ids become T1, T2
.... It does show each run's notes (with paths stripped) and the `rootCause` you may write into a failed run's
`run.json` by hand, so keep those free of anything private.

Each run lives in `$BENCH_RUNS_DIR/<ID>-<coder>-r<rep>-a<attempt>/`: the sandbox repo and worktree, the orchestrator
and coder logs, `final.diff`, the sandbox profile used, and `run.json`.

## Results

[results/runs.csv](results/runs.csv) has the 36 counted runs of the benchmark this harness was built for, one row per
run: coder, model, ticket (T1 to T3), repeat, outcome, hidden tests passed, review rounds, minutes, tokens and cost at
API list prices. [results/README.md](results/README.md) explains each column and what to keep in mind when reading the
numbers. [results/addendum-runs.csv](results/addendum-runs.csv) has 8 later re-runs of the two local coders, reported
next to the 36, not in place of them. The tickets, their hidden tests and the run logs are private and are not in this
repository.

## Tests

```sh
npm test
```

The tests use fake orchestrator and coder scripts, synthetic logs, and the event structure of logs captured from toy
runs (a `hello.txt` smoke session) with their ids, timestamps, timings, usage and costs replaced by made-up values. They need macOS for the sandbox tests, but no
model, login or network.

## Layout

- `src/run.ts`: one run: preflight, sandbox, the orchestrator under a watchdog, audit, hidden tests, scoring.
- `src/batch.ts`: the batch queue, retries and pauses.
- `src/worker.ts`: `bench-worker`, one coder pass for the run's coder.
- `src/jail.ts`: the macOS sandbox profile. `src/audit.ts`: the rule checks.
- `src/parse/`: log parsers for Claude Code, Codex and agy stream output.
- `src/report/`: the report page.
- `docs/sandbox.md`: the sandbox's threat model and its known gaps.
- `examples/`: a made-up ticket kit and the script that builds its source repo.
- `results/`: the 36 counted runs of the benchmark this harness was built for.

## Known limitations

- **The sandbox contains a coder that wanders. It does not stop a hostile one.** One deliberate escape stays open, and
  the audit catches only its plain forms. [docs/sandbox.md](docs/sandbox.md) lists the risks that were accepted.
- **The audit does not flag edits outside the worktree.** A coder that makes its edits in the sandbox repo's main
  checkout instead of its worktree is not caught, and the run then scores the unchanged worktree.
- **Three sandbox edge cases are open.** Each needs an unusual setup, and [docs/sandbox.md](docs/sandbox.md) describes
  them under "Known limitations":
  - A Codex home placed inside a folder that is writable through a numbered launcher's symlinks, or through a wildcard
    rule, is not refused and ends up writable beyond its state entries.
  - A numbered launcher's `CODEX_HOME` is read from the script's text, so a commented-out line or a value followed by
    `;` gives the sandbox the wrong folder.
  - A `BENCH_REVIEW_CACHE` inside a folder the sandbox denies writes to passes the checks before the run, and
    background review rounds then cannot write their logs.
- **Only the model is verified, not the effort.** The effort is passed to Claude Code and to Codex and is not checked
  in their logs. For Neon it is part of the model id.
- **The harness cannot see which copy of the skill a Claude profile loads.** It pins the copy in `BENCH_SKILLS_REPO`, so
  install the skill as a symlink into that repository.
- **macOS, Node.js projects and plain paths only.** See [Requirements](#requirements).
- **The shared report shows free text:** each run's notes (with paths stripped) and any `rootCause` you write into a
  `run.json`. Keep both free of anything private.
- **This is a cleaned-up copy of the harness behind [results/](results),** not line for line the code that made
  those runs.
- **Found in the last review and not fixed.** Each matters only when the situation it names occurs:
  - The verdict is the last `BENCH RESULT:` line anywhere in the orchestrator's log. A line quoted in tool output
    counts when the orchestrator exits without writing its own.
  - Hidden tests are scored from Node's test and pass counts. The review reported that a suite whose teardown throws
    after its tests passed still counts as passed. `kit-check` scores the same way.
  - The recorded diff is the committed changes followed by the uncommitted ones. A file changed in both is listed
    twice, and its line count is then patch churn, not a net change.
  - The end tree and the diff are captured just before the run's remaining processes are stopped. A background
    process that writes in between can leave the diff and the hidden-test score describing different code.
  - The orchestrator's model is checked by the watchdog only, which accepts the orchestrator's model or the coder's
    in either log. With a Claude coder, an orchestrator running on the coder's model is not caught.
  - For Antigravity coders, a login or quota failure after preflight is scored as a coder failure, and a quota
    failure can switch Claude profiles, which does not help.
  - `knownFlaky` matching reads failure locations written as `test at <file>:<line>`. The review reported that
    Node's TAP output on a pipe names them differently, so a flaky-only failure can leave `fullSuiteMergedPassed`
    false.
  - The shared report page embeds each run's end time, the batch's start time and the full commit id of your skills
    repository.

## License

MIT. See [LICENSE](LICENSE).
