export const REVIEWER = 'gpt-6.1-sol'; // pinned, so a change of the review wrapper's default model mid-batch does not change the reviewer
export const REVIEWER_EFFORT = 'medium';
export const ORCHESTRATOR = { model: 'claude-fable-5-2', effort: 'high' };

export function fableArgs(mode: 'run' | 'plan'): string[] {
  const denied = mode === 'run' ? ['Edit', 'Write', 'NotebookEdit', 'Agent'] : ['Edit', 'NotebookEdit', 'Agent']; // plan mode may Write to save the plan
  return ['-p', '--model', ORCHESTRATOR.model, '--effort', ORCHESTRATOR.effort, '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--disallowedTools', ...denied];
}

export function planPrompt(ticketMd: string, planOut: string): string {
  return `You are running unattended: no human is available, so never ask a question or wait for approval.

Run /ec-implement on this repository (the parent sandbox) only through Stage 3. The ticket is the file ${ticketMd}; Linear is not available and that file is the whole ticket. Treat the spec and plan as pre-approved: do not wait for sign-off.

Write the plan at the level of approach: what to change and why, which existing modules are involved, the risks and edge cases to cover. Give no exact new function names, no signatures and no test code (no exact new function names, signatures or test code). Do not change any code.

Save the plan to ${planOut} and stop. Do not go past Stage 3.
`;
}

export function runPrompt(o: { ticketMd: string; planPath: string; workerCmd: string; runDir: string; knownFlaky?: string[] }): string {
  const flaky = o.knownFlaky?.length
    ? `\nKnown-flaky tests unrelated to this ticket: ${o.knownFlaky.join(', ')}. If only these fail in Stage 5, re-run them once; never send them to the worker as a defect, never ask the worker to change them.\n`
    : '';
  return `You are running unattended: no human is available, so never ask a question or wait for approval.

Use /ec-implement on the approved-plan route. The approved plan is at ${o.planPath} and the ticket is ${o.ticketMd}. Linear is not available; the ticket file is the whole ticket. Run directory: ${o.runDir}.

Coder dispatch: for Stage 4, Stage 4.5 closeout edits, Stage 5 gate fixes, Stage 6 cuts and every review fix, dispatch exactly this command: ${o.workerCmd}
Add --kind implement for the first pass and --kind fix for every pass after that. Run it in the worktree, with the guard. You must never edit, write or fix code in your own session (never edit), and never use subagents. If something needs changing, send it to the worker.
${flaky}
Review model: pass --model ${REVIEWER} --effort ${REVIEWER_EFFORT} to every codex-review call on the codex driver, whatever the skill's default.
Review limits: whatever round limit the skill sets, stop after completed review round 5 without a CLEAN verdict and report ROUND CAP 5.
Stop after a CLEAN review or round cap 5. Do not do Stage 8 or later: no push, no PR, no deploy, no run-report email and no follow-up tickets.
If bench-worker exits with 70 or 71, stop at once and report CODER CAP.

Finish with exactly one last line: BENCH RESULT: <CLEAN|ROUND CAP 5|CODER CAP|HALTED> rounds=<n> worktree=<abs path>
`;
}
