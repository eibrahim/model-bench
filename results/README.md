# Results: the 36 counted runs

`runs.csv` has one row for each counted run of the benchmark this harness was built for: six coders, three tickets from
one private repository (T1 warm-up, T2 medium, T3 hard) and two repeats each. A counted run is, per ticket, coder and
repeat, the last attempt the audit did not void. Voided and set-aside attempts are not in the file.

The runs were made with the harness before it was cleaned up for publication. This checkout is not line for line the
code that produced them.

## Columns

| Column | Meaning |
|---|---|
| `coder` | The coder under test: Opus, Astra, Neon, Haiku, Gemma or Qwen. Gemma and Qwen ran on a local machine through Ollama. The other four are hosted. |
| `model` | The coder's model id, as in `src/config.ts`. |
| `ticket` | T1, T2 or T3. |
| `repeat` | 1 or 2. |
| `outcome` | How the run ended. `CLEAN`: the review reached a clean verdict. `CODER CAP`: the coder used its 180 minutes. `HALTED`: the orchestrator stopped the run for another reason. `OUTSIDE READ`: a coder tool call named a forbidden path, which fails the run. |
| `shippable` | `true` when the outcome is `CLEAN` and every hidden test passed. |
| `hidden_passed`, `hidden_total` | Hidden tests that passed, and hidden tests that ran (10 on T1, 18 on T2, 9 on T3). Both are empty when the run was not scored on hidden tests. |
| `review_rounds` | Review rounds used, 5 at most. 0 means the run ended before any review. |
| `wall_minutes` | Minutes from the orchestrator's start to its exit. Setup, model loading and the hidden-test run are not included. |
| `coder_minutes` | Minutes inside the coder's own process. The cap is 180. |
| `coder_tokens`, `orchestrator_tokens` | Tokens the logs record for the coder and for the orchestrator (Claude Fable 5.2), cache reads included. |
| `coder_usd`, `orchestrator_usd` | Cost in US dollars at API list prices. For the Claude models it is the cost Claude Code reports; a pass that was killed before it reported one is priced from the table in `src/price.ts`. For Astra and Neon it is the recorded tokens multiplied by the list price. |

Minutes are rounded to 0.1 and dollars to four decimals.

## Reading the numbers

- **The dollar figures are API list prices, not what was paid.** Most of the runs used subscriptions.
- **Local coders are priced at $0.** For Gemma and Qwen the only cost in a row is the orchestrator's. Hardware and power
  are not counted.
- **The local token figures are approximate.** A local coder pass that was killed wrote no final usage record, so its
  output is recorded as zero. The input figure is the request size reported when a response starts, not the tokens the
  server then processed.
- **The reviewer is not in the file.** Its tokens and cost were not measured, so no dollar figure includes them.
- **One run was not scored on hidden tests:** Haiku, T3, repeat 1. The audit failed it for an outside read after its
  review had come back clean, and a run failed that way never has its hidden tests run.
- **Only the counted runs are here.** Planning runs and voided or set-aside attempts also used tokens. They are not in
  the file.
- **Some records were changed after their runs.** One run was audited again with `bench reaudit`. Two had only their
  hidden tests run again with `bench rescore`. Neon's six records were corrected for a token-counting bug: the harness
  had counted thinking tokens twice.

## The addendum: 8 local re-runs

`addendum-runs.csv` has 8 runs made after the 36, in the same columns: Gemma and Qwen on T2 and T3, repeats 3 and 4.
In the 36, Claude Code assumed a 1,000,000-token context window for the two local coders while Ollama served 262,144.
The re-runs set the window to 262,144. They are reported next to the 36 and do not replace them.

- **Two Qwen runs have no hidden-test score:** T2 and T3, repeat 4. Qwen made its edits in the sandbox repo's main
  checkout, not in its worktree, so the recorded diff is empty and the hidden tests ran on unchanged code. Both rows
  show `HALTED`, not shippable, with the hidden-test columns empty.
- **Qwen, T3, repeat 3 is `OUTSIDE READ`** and was not scored on hidden tests. The sandbox refused all five reads.
