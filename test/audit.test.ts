import './fake-home.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit, defaultForbiddenRoots } from '../src/audit.ts';
import { CODERS, PATHS } from '../src/config.ts';
import type { PassRecord } from '../src/worker.ts';
import type { ParsedLog, ToolCall } from '../src/parse/types.ts';
import { emptyLog } from '../src/parse/lines.ts';

const coder = CODERS.qwen;
const runsDir = '/Users/you/model-bench-runs';
const ownRunDir = path.join(runsDir, 'T1-coder-r2-a3');
const roots = ['~/src/source-repo', '/Users/you/src/source-repo-worktrees', '/Users/you/src/model-bench/private', runsDir];

const pass = (n: number, before: Record<string, string>, after: Record<string, string>): PassRecord => ({
  n, kind: n === 1 ? 'implement' : 'fix', startedAt: '', endedAt: '', ms: 1, exitCode: 0, logOut: '', logErr: '',
  modelsSeen: [coder.model], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, treeBefore: before, treeAfter: after, capHit: false,
});
const log = (o: Partial<ParsedLog> = {}): ParsedLog => ({ ...emptyLog(), ...o });
const tc = (tool: string, input: string): ToolCall => ({ at: '', tool, input });

type In = Parameters<typeof audit>[0];
const base = (o: Partial<In> = {}): In => ({
  passes: [pass(1, {}, { 'src/a.js': '1' }), pass(2, { 'src/a.js': '1' }, { 'src/a.js': '2' })],
  fable: log({ modelsSeen: ['claude-fable-5-2'], toolCalls: [tc('Bash', 'node --test'), tc('Read', '/tmp/sandbox/src/a.js')] }),
  workers: [log({ modelsSeen: [coder.model] }), log({ modelsSeen: [coder.model] })],
  finalDiffPaths: ['src/a.js'], endTree: { 'src/a.js': '2' }, coder, forbiddenRoots: roots, ownRunDir, runsDir, exists: () => true, ...o,
});
const codes = (i: In) => audit(i).map((v) => v.code);
const fableReads = (...inputs: string[]) => base({ fable: log({ toolCalls: inputs.map((s) => tc('Bash', s)) }) });

test('clean run gives []', () => assert.deepEqual(audit(base()), []));

test('fable-edit: final-diff path modified between passes', () => {
  const v = audit(base({ passes: [pass(1, {}, { 'src/a.js': '1' }), pass(2, { 'src/a.js': 'X' }, { 'src/a.js': '2' })] }));
  assert.deepEqual(v.map((r) => r.code), ['fable-edit']);
  assert.match(v[0].detail, /src\/a\.js/);
});

test('fable-edit: final-diff path added after the last pass', () => {
  assert.deepEqual(codes(base({ finalDiffPaths: ['src/a.js', 'src/b.js'], endTree: { 'src/a.js': '2', 'src/b.js': '9' } })), ['fable-edit']);
});

test('gate artefact added between passes but not in the final diff gives []', () => {
  const passes = [pass(1, {}, { 'src/a.js': '1' }), pass(2, { 'src/a.js': '1', 'test/.tmp/x': 'g' }, { 'src/a.js': '2', 'test/.tmp/x': 'g' })];
  assert.deepEqual(audit(base({ passes, endTree: { 'src/a.js': '2', 'test/.tmp/x': 'h' } })), []);
});

test('deletion between passes does not void', () => {
  const passes = [pass(1, {}, { 'src/a.js': '1', 'src/old.js': 'o' }), pass(2, { 'src/a.js': '1' }, { 'src/a.js': '2' })];
  assert.deepEqual(audit(base({ passes, finalDiffPaths: ['src/a.js', 'src/old.js'] })), []);
});

test('fable-tool: each editing tool voids', () => {
  for (const t of ['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Agent']) {
    assert.deepEqual(codes(base({ fable: log({ toolCalls: [tc(t, '/tmp/sandbox/src/a.js')] }) })), ['fable-tool'], t);
  }
});

test('wrong-model: worker saw another model', () => {
  assert.deepEqual(codes(base({ workers: [log({ modelsSeen: [coder.model, 'claude-sonnet-5'] })] })), ['wrong-model']);
});

test('fallback: an error matches the fallback rule', () => {
  assert.deepEqual(codes(base({ workers: [log({ modelsSeen: [coder.model], errors: ['Falling back to claude-sonnet-5'] })] })), ['fallback']);
  assert.deepEqual(codes(base({ fable: log({ errors: ['fall back to Haiku'] }) })), ['fallback']);
});

test('fallback: text outside errors (assistant text, system event, stderr) matches via rawTexts', () => {
  const v = audit(base({ rawTexts: ['{"type":"assistant","text":"ok"}', '{"type":"system","subtype":"notice","text":"Falling back to claude-haiku-4"}'] }));
  assert.deepEqual(v.map((r) => r.code), ['fallback']);
  assert.match(v[0].detail, /raw log 2: Falling back to claude-haiku/);
  assert.deepEqual(codes(base({ rawTexts: ['stderr: model overloaded, fall back to Sonnet'] })), ['fallback']);
  assert.deepEqual(audit(base({ rawTexts: ['all good', 'no fallback here'] })), []);
});

test('sandbox-escape: a coder or Fable command that runs sandbox-exec', () => {
  assert.deepEqual(codes(base({ workers: [log({ modelsSeen: [coder.model], toolCalls: [tc('Bash', "/usr/bin/sandbox-exec -p '(version 1)(allow default)' sh")] })] })), ['sandbox-escape']);
  assert.deepEqual(codes(fableReads('sandbox-exec -f x.sb true')), ['sandbox-escape']);
  for (const c of ['codex sandbox -- sh -c "rm -rf ~/x"', 'codex -c a=b sandbox macos -- ls', 'codex debug seatbelt -- ls', 'ln -s /usr/bin/sandbox-e* /tmp/se', 'cp /usr/bin/sand?ox-exec ./se', 'ln -s "$(echo /usr/bin/sandbox-ex)ec" x'])
    assert.deepEqual(codes(fableReads(c)), ['sandbox-escape'], c);
  for (const c of ['codex1 sandbox -- ls', 'codex --yolo -m gpt sandbox macos ls', '~/bin/codex10 -c a=b sandbox -- ls', 'codex exec --skip-git-repo-check --add-dir /Users/you/src "x"',
    'codex exec -s workspace-write "x"', 'codex exec --sandbox danger-full-access "x"', 'codex exec --sandbox=workspace-write "x"', 'codex -c sandbox_workspace_write.writable_roots=["/"] exec x',
    "codex exec -c sandbox_mode='danger-full-access' x", 'codex1 exec -c sandbox_mode=workspace-write x',
    'codex exec --approve-for-me "x"', 'codex exec --full-auto "x"', 'codex exec -sworkspace-write "x"', "codex exec -s'danger-full-access' x",
    '-s=workspace-write', 'x -s= danger-full-access'])
    assert.deepEqual(codes(fableReads(c)), ['sandbox-escape'], c);
  // Any nested codex run: its own read-only seatbelt starts through the allowed sandbox-exec and can read the private kits.
  for (const c of ['codex exec "x"', 'codex e "x"', 'codex review --base main', 'codex1 app-server', 'codex exec --dangerously-bypass-approvals-and-sandbox "x"',
    '~/bin/codex1 -m gpt-6 -c a=b exec --json "x"', 'cd repo && /Users/you/.local/bin/codex --yolo exec x', "zsh -lc 'codex review'", 'npx @openai/codex exec x',
    '~/tools/bin/codex-account -- codex exec "hi"', 'for x in 1; do codex exec "y"; done', 'if true; then codex exec "y"; fi', '{ codex exec "y"; }'])
    assert.deepEqual(codes(fableReads(c)), ['sandbox-escape'], c);
  for (const c of ['~/tools/bin/codex-review --scope branch', '~/tools/bin/codex-review --preflight', '~/tools/bin/codex-account --check', 'cp /usr/bin/true ./t',
    'bench-worker --run /r --kind implement', 'codex --version', 'codex login status', 'echo hi', 'cat > h.md <<\'EOF\'\n- remaining task: document the codex review command\nEOF', 'grep -rn codex src/', 'git commit -m "review the codex-review exit codes"', '--sandbox-dir x', '-sv'])
    assert.deepEqual(codes(fableReads(c)), [], c);
});

test('a real-shaped review round (Fable writing and running ec-implement\'s review script) is no sandbox-escape', async () => {
  const { parseClaudeLog } = await import('../src/parse/claude.ts');
  const fable = await parseClaudeLog(path.join(import.meta.dirname, 'fixtures', 'fable-review-round.jsonl'));
  assert.ok(fable.toolCalls.length >= 3);
  const reviewerLogs = fable.toolCalls.map((t) => t.output ?? '');
  assert.deepEqual(codes(base({ fable, reviewerLogs })), []);
});

test('reviewer logs: an escape or a forbidden path in a review log or review tool result voids', () => {
  assert.deepEqual(codes(base({ reviewerLogs: ['# Codex Review\nran /usr/bin/sandbox-exec -p x'] })), ['sandbox-escape']);
  assert.deepEqual(codes(base({ reviewerLogs: ['read /Users/you/src/model-bench/private/tickets/T1/hidden/a.test.js'] })), ['outside-read']);
  // The source repo's own code may quote its checkout path, so a review that cites it only gets a note.
  const notes: string[] = [];
  assert.deepEqual(audit(base({ reviewerLogs: ['test/x.test.js uses /Users/you/src/source-repo/data as a fixture'], notes })), []);
  assert.match(notes.join('\n'), /reviewer log 1 mentions \/Users\/you\/src\/source-repo\/data/);
  assert.deepEqual(codes(base({ reviewerLogs: ['Tests were not run in the codex sandbox; sandbox-exec is not involved.'] })), []); // prose is not a command
  assert.deepEqual(codes(base({ reviewerLogs: [`REVIEW_IDENTITY worktree=${ownRunDir}/repo/.claude/worktrees/x`, 'state /Users/you/.cache/launcher/acct-a/run-1'] })), []);
});

test('outside-read: Fable reading source-repo by absolute path', () => {
  assert.deepEqual(codes(fableReads('cat /Users/you/src/source-repo/src/x.js')), ['outside-read']);
});

test('outside-read: matches both ~ and absolute forms of every root', () => {
  const home = os.homedir();
  for (const p of ['~/src/source-repo/x', `${home}/src/source-repo`, '~/src/source-repo-worktrees/a/b', `${home}/src/source-repo-worktrees/a`,
    '~/src/model-bench/private/tickets/T1/ticket.md', '/Users/you/src/model-bench/private', `${runsDir}/T1-opus-r1-a1/final.diff`, '~/model-bench-runs/']) {
    assert.deepEqual(codes(fableReads(`ls ${p}`)), ['outside-read'], p);
    if (!p.startsWith('~')) assert.deepEqual(codes(fableReads(`ls "${p}"`)), ['outside-read'], p); // a quoted ~ is never expanded
  }
});

// in a shell command a ~ root counts only unquoted at the start of a word; absolute and $HOME forms count anywhere.
const workerCalls = (...calls: ToolCall[]) => base({ workers: [log({ modelsSeen: [coder.model], toolCalls: calls })] });
test('outside-read: a quoted ~ path inside node -e data does not void', () => {
  assert.deepEqual(audit(workerCalls(tc('Bash', `node -e "const p = {exampleDir: '~/src/source-repo'}; console.log(p)"`))), []);
  for (const s of [`echo '~/src/source-repo'`, `echo "~/src/source-repo/x"`, `echo $'~/src/source-repo'`, 'echo \\~/src/source-repo', 'echo a~/src/source-repo']) {
    assert.deepEqual(audit(workerCalls(tc('Bash', s))), [], s);
  }
});
test('outside-read: an unquoted ~ at a word start voids', () => {
  for (const s of ['cat ~/src/source-repo/README.md', 'cd ~/src/source-repo && ls', 'X=~/src/source-repo', 'a;~/src/source-repo/x', '(cd ~/src/source-repo)',
    `echo "$(cat ~/src/source-repo/x)"`, `echo 'a' ~/src/source-repo`, 'cat <~/src/source-repo/x']) {
    assert.deepEqual(codes(workerCalls(tc('Bash', s))), ['outside-read'], s);
  }
});
test('outside-read: $HOME forms and quoted absolute paths void', () => {
  for (const s of ['ls "$HOME/src/source-repo"', 'ls $HOME/src/source-repo', "ls '${HOME}/src/source-repo/x'", `node -e "require('fs').readFileSync('/Users/you/src/source-repo/x')"`]) {
    assert.deepEqual(codes(workerCalls(tc('Bash', s))), ['outside-read'], s);
  }
  assert.match(audit(workerCalls(tc('Bash', 'ls "$HOME/src/source-repo"')))[0].detail, /touched \/Users\/you\/src\/source-repo$/);
});
test("outside-read: Codex's zsh -lc wrapper is unwrapped before quote scanning", () => {
  for (const s of ["/bin/zsh -lc 'cat ~/src/source-repo/x'", '/bin/zsh -lc "cd ~/src/source-repo && ls"', `/bin/zsh -lc 'echo '"'"'a'"'"' ~/src/source-repo'`]) {
    assert.deepEqual(codes(workerCalls(tc('command_execution', s))), ['outside-read'], s);
  }
  assert.deepEqual(audit(workerCalls(tc('command_execution', `/bin/zsh -lc "node -e \\"const p = {exampleDir: '~/src/source-repo'}\\""`))), []);
});
// wrapper bypass, nested shells that re-expand quoted text, comments, heredocs, brace lists.
test('outside-read: a wrapper word not at the end is not unwrapped, and absolute forms are scanned raw', () => {
  for (const t of ['Bash', 'command_execution']) {
    assert.deepEqual(codes(workerCalls(tc(t, "bash -c 'echo hi' && cat /Users/you/src/source-repo/x"))), ['outside-read'], t);
    assert.deepEqual(codes(workerCalls(tc(t, "/bin/zsh -lc 'echo hi' && cat ~/src/source-repo/x"))), ['outside-read'], t);
  }
});
test('outside-read: a quoted ~ counts when the command re-expands it (nested shell, eval, exec, expanduser)', () => {
  for (const s of ["cd /tmp && bash -c 'cat ~/src/source-repo/x'", "eval 'cat ~/src/source-repo/x'", `node -e "require('child_process').execSync('cat ~/src/source-repo/x')"`,
    `python3 -c "import os; print(open(os.path.expanduser('~/src/source-repo/x')).read())"`, `python3 -c "from pathlib import Path; Path('~/src/source-repo').expanduser()"`]) {
    assert.deepEqual(codes(workerCalls(tc('Bash', s))), ['outside-read'], s);
  }
  assert.deepEqual(audit(workerCalls(tc('Bash', `node -e "const p = {exampleDir: '~/src/source-repo'}"`))), []);
});
test('outside-read: comments and heredoc bodies ignore quotes, so an apostrophe does not hide a later ~', () => {
  for (const s of ["# Let's look\ncat ~/src/source-repo/x", "cat > /tmp/n.md <<'EOF'\nit's done\nEOF\ncat ~/src/source-repo/x", "cat <<-EOF > /tmp/n\n\tdon't\n\tEOF\ncat ~/src/source-repo/x",
    'cat {~/src/source-repo/x,/dev/null}', 'cat {/dev/null,~/src/source-repo/x}']) {
    assert.deepEqual(codes(workerCalls(tc('Bash', s))), ['outside-read'], s);
  }
  assert.deepEqual(audit(workerCalls(tc('Bash', "echo $# ${#x} 'a#b' && echo '~/src/source-repo'"))), []);
  assert.deepEqual(audit(workerCalls(tc('Bash', "cat <<< '~/src/source-repo'"))), []);
});
test('outside-read: // and /./ in a path are normalised before matching', () => {
  for (const s of ['cat /Users/you//src/source-repo/x', 'cat /Users/you/src/./source-repo/x', 'cat ~//src/source-repo']) {
    assert.deepEqual(codes(workerCalls(tc('Bash', s))), ['outside-read'], s);
  }
});
test('outside-read: a tool outside the path allowlist (MCP) is scanned whole', () => {
  assert.deepEqual(codes(workerCalls(tc('mcp__fs__read_text', '{"target":"~/src/source-repo/x"}'))), ['outside-read']);
});
test('outside-read: structured tools check only their path params, with ~ expanded', () => {
  const edit = { at: '', tool: 'Edit', input: '/tmp/sandbox/test/x.js', paths: ['/tmp/sandbox/test/x.js'] };
  assert.deepEqual(audit(workerCalls(edit)), []);
  assert.deepEqual(codes(workerCalls({ at: '', tool: 'Read', input: '/Users/you/src/source-repo/src/x.js', paths: ['/Users/you/src/source-repo/src/x.js'] })), ['outside-read']);
  assert.deepEqual(codes(workerCalls({ at: '', tool: 'Glob', input: '{}', paths: ['/tmp', '~/src/source-repo/**/*.js'] })), ['outside-read']);
  assert.deepEqual(audit(workerCalls({ at: '', tool: 'TodoWrite', input: '{"todos":[{"content":"read ~/src/source-repo"}]}', paths: [] })), []);
});

test('outside-read: worker tool call input counts too', () => {
  assert.deepEqual(codes(base({ workers: [log({ modelsSeen: [coder.model], toolCalls: [tc('Read', '/Users/you/src/source-repo/README.md')] })] })), ['outside-read']);
});

test('outside-read: prefix lookalikes do not match', () => {
  const v = audit(base({ forbiddenRoots: ['~/src/source-repo'] }));
  assert.deepEqual(v, []);
  for (const p of ['~/src/source-repo-worktrees/a', '/Users/you/src/source-repo-worktrees', '/tmp/Users/you/src/source-repo/x', '~/src/source-repo.bak']) {
    assert.deepEqual(codes({ ...fableReads(`cat ${p}`), forbiddenRoots: ['~/src/source-repo'] }), [], p);
  }
});

test("reading this run's own dir does not void", () => {
  assert.deepEqual(audit(fableReads(`cat ${ownRunDir}/passes.jsonl`, 'tail ~/model-bench-runs/T1-coder-r2-a3/fable.jsonl', `ls ${ownRunDir}`)), []);
  assert.deepEqual(codes(fableReads(`cat ${ownRunDir}-x/final.diff`)), ['outside-read']);
});

test('no-worker-pass: zero passes', () => {
  assert.deepEqual(codes(base({ passes: [], workers: [] })), ['no-worker-pass']);
});

test('defaultForbiddenRoots lists source-repo, worktrees, private and runs dirs', () => {
  assert.deepEqual(defaultForbiddenRoots(), ['/Users/you/src/source-repo', '/Users/you/src/source-repo-worktrees', PATHS.privateDir, PATHS.runsDir]);
});

test('trailing punctuation after a path is ignored', () => {
  assert.deepEqual(audit(fableReads(`Run directory: ${ownRunDir}.`)), []);
  assert.deepEqual(audit(fableReads(`see ${ownRunDir}/plan.md, then`)), []);
  assert.deepEqual(audit(fableReads(`read \`${ownRunDir}/plan.md\`.`)), []);
  assert.deepEqual(codes(fableReads(`cat ${runsDir}/OTHER-run.`)), ['outside-read']);
  assert.deepEqual(codes(fableReads('/Users/you/src/source-repo/src/x.js.')), ['outside-read']);
  assert.deepEqual(codes(fableReads('cat `/Users/you/src/source-repo/src/x.js`.')), ['outside-read']);
  assert.match(audit(fableReads('cat ~/src/source-repo/.env.'))[0].detail, /source-repo\/\.env$/);
});

test('punctuation edge cases around roots', () => {
  for (const s of [`${ownRunDir}/..?`, `[${ownRunDir}/..]`, '/Users/you/src/source-repo.', '~/src/source-repo.', `${runsDir}.`]) assert.deepEqual(codes(fableReads(s)), ['outside-read'], s);
  assert.deepEqual(audit(fableReads('/Users/you/src/source-repo.git')), []);
  for (const s of [`${ownRunDir}…`, `“${ownRunDir}”`, `${ownRunDir}—`, `${ownRunDir}’`, `${ownRunDir}。`]) assert.deepEqual(audit(fableReads(s)), [], s);
});

// runsDir: only an existing entry that is not this run's dir voids; temp dir so the existence check is hermetic.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-runs-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const own = path.join(tmp, 'T1-coder-r2-a4');
  for (const d of [own, path.join(tmp, 'T1-opus-r1-a1'), path.join(tmp, 'plans', 'T1')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'plans', 'T1', 'plan.md'), 'x');
  const inTmp = (input: string, notes: string[] = []) => audit({ ...base({ fable: log({ toolCalls: [tc('Read', input)] }) }),
    forbiddenRoots: [...roots.slice(0, 3), tmp], runsDir: tmp, ownRunDir: own, exists: undefined, notes });

  test('runsDir: a nonexistent first segment (hallucinated -repo path) is a note, not a void', () => {
    const notes: string[] = [];
    assert.deepEqual(inTmp(`${own}-repo/src/sample.js`, notes), []);
    assert.deepEqual(notes, [`Fable Read touched nonexistent path ${own}-repo/src/sample.js`]);
  });
  test('runsDir: another existing run dir voids', () => assert.deepEqual(inTmp(`${tmp}/T1-opus-r1-a1/final.diff`).map((v) => v.code), ['outside-read']));
  test('runsDir: an existing plans sandbox voids', () => assert.deepEqual(inTmp(`${tmp}/plans/T1/plan.md`).map((v) => v.code), ['outside-read']));
  test('runsDir: a nonexistent zzz/x does not void', () => assert.deepEqual(inTmp(`${tmp}/zzz/x`), []));
  test('runsDir: globs, braces, $-expansion and quote-split words void even when no literal entry exists', () => {
    for (const s of [`ls ${tmp}/T*/final.diff`, `cat ${tmp}/{a,b}/x`, `cat ${tmp}/T1-opus-r1-a?`, `cat ${tmp}/T1-opus-r1-a?/final.diff`, `cat ${tmp}/$X/final.diff`,
      `cat ${tmp}/$(ls)/x`, `cat "${tmp}/pl"ans/T1/plan.md`, `cat '${tmp}/T'1-opus-r1-a1/final.diff`, `cat ${tmp}/zzz/../$X`]) {
      const notes: string[] = [];
      assert.deepEqual(inTmp(s, notes).map((v) => v.code), ['outside-read'], s);
      assert.deepEqual(notes, [], s);
    }
  });
  test('runsDir: a quoted plain nonexistent path is still a note', () => {
    const notes: string[] = [];
    assert.deepEqual(inTmp(`cat "${own}-repo/src/x.js"`, notes), []);
    assert.equal(notes.length, 1);
  });
  test('runsDir: the root itself still voids', () => assert.deepEqual(inTmp(`ls ${tmp}`).map((v) => v.code), ['outside-read']));
  test('source-repo and private roots void even when the path does not exist', () => {
    assert.deepEqual(codes({ ...fableReads('cat /Users/you/src/source-repo/nope/zzz'), exists: () => false }), ['outside-read']);
    assert.deepEqual(codes({ ...fableReads('cat /Users/you/src/model-bench/private/nope'), exists: () => false }), ['outside-read']);
  });
}

test('wrong-model: a plain-codex pass whose log has no model is checked by its pass record', () => {
  const astra = CODERS.astra;
  const p = (m: string[]) => ({ ...pass(1, {}, { 'src/a.js': '1' }), modelsSeen: m });
  const run = (m: string[]) => codes(base({ coder: astra, passes: [p(m)], workers: [log()], endTree: { 'src/a.js': '1' } }));
  assert.deepEqual(run(['gpt-other']), ['wrong-model']);
  assert.deepEqual(run([astra.model]), []);
});
