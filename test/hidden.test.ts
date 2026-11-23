import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runHidden, stageHidden } from '../src/hidden.ts';
import type { JailOpts } from '../src/jail.ts';
import { RunDirTamperedError } from '../src/safefs.ts';
import { sh } from '../src/sh.ts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hid-')));
// outside/ plays a real checkout the coder's code must not touch.
const outside = path.join(tmp, 'outside');
fs.mkdirSync(outside);
const run = path.join(tmp, 'run'); // the run dir: every worktree below lives in it
const jail: JailOpts = { runDir: run, allowWrite: [], denyRead: [outside], home: tmp };
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('runHidden counts pass/fail, names failures, removes copies', async () => {
  const wt = path.join(run, 'wt');
  const hidden = path.join(run, 'hidden');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'test'), { recursive: true });
  fs.mkdirSync(hidden);
  fs.writeFileSync(path.join(wt, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(wt, 'src/add.js'), 'export const add = (a,b) => a+b;\n');
  fs.writeFileSync(path.join(hidden, 'add.test.js'), `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/add.js';
test('adds 1+1', () => assert.equal(add(1,1), 2));
test('adds 2+2 is five', () => assert.equal(add(2,2), 5));
test('adds 0+0', () => assert.equal(add(0,0), 0));
`);
  const r = await runHidden(wt, hidden, jail);
  assert.equal(r.passed, 2);
  assert.equal(r.total, 3);
  assert.deepEqual(r.failedNames, ['adds 2+2 is five']);
  assert.deepEqual(fs.readdirSync(path.join(wt, 'test')).filter((f) => f.startsWith('hidden-')), []);
});

async function fixture(name: string, files: Record<string, string>) {
  const wt = path.join(run, name, 'wt'), hidden = path.join(run, name, 'hidden');
  fs.mkdirSync(path.join(wt, 'test'), { recursive: true });
  fs.mkdirSync(hidden, { recursive: true });
  fs.writeFileSync(path.join(wt, 'package.json'), '{"type":"module"}');
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(hidden, f), c);
  return runHidden(wt, hidden, jail);
}

test('import failure counts as failed and names the file', async () => {
  const r = await fixture('imp', { 'broken.test.js': "import './missing.js';\n" });
  assert.ok(r.passed < r.total);
  assert.ok(r.failedNames.some((n) => n.includes('hidden-broken.test.js')), r.failedNames.join('|'));
});

test('a kit with no *.test.js throws, and a hidden file never overwrites a project file', async () => {
  await assert.rejects(fixture('helpers-only', { 'h.js': 'export const x = 1;' }), /no \*\.test\.js/);
  const wt = path.join(run, 'clash', 'wt'), hidden = path.join(run, 'clash', 'hidden');
  fs.mkdirSync(path.join(wt, 'test'), { recursive: true }); fs.mkdirSync(hidden, { recursive: true });
  fs.writeFileSync(path.join(wt, 'test', 'hidden-x.test.js'), 'project');
  fs.writeFileSync(path.join(hidden, 'x.test.js'), 'kit');
  await assert.rejects(runHidden(wt, hidden, jail), /already exists/);
  assert.equal(fs.readFileSync(path.join(wt, 'test', 'hidden-x.test.js'), 'utf8'), 'project');
});

test('describe/it nesting: counts leaf tests and the failing one', async () => {
  const r = await fixture('desc', { 'd.test.js': `import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
describe('suite', () => { it('ok', () => {}); it('bad', () => assert.equal(1, 2)); });
` });
  // `# tests` counts leaf tests only (2); the failing suite also appears in failedNames.
  assert.equal(r.total, 2);
  assert.equal(r.passed, 1);
  assert.ok(r.failedNames.includes('bad'));
});

test('skipped tests are excluded from total', async () => {
  const r = await fixture('skip', { 's.test.js': `import { test } from 'node:test';
test('a', () => {}); test('b', { skip: true }, () => {});
` });
  assert.equal(r.total, 1);
  assert.equal(r.passed, 1);
});

test('helpers are staged but not run; collisions throw', async () => {
  const r = await fixture('help', { 'h.js': 'export const x = 1;', 'h.test.js': "import { test } from 'node:test'; test('t', () => {});" });
  assert.equal(r.total, 1);
  const wt = path.join(run, 'col', 'wt'), hd = path.join(run, 'col', 'hidden');
  fs.mkdirSync(path.join(hd, 'a'), { recursive: true }); fs.mkdirSync(path.join(hd, 'b'));
  fs.writeFileSync(path.join(hd, 'a/x.test.js'), ''); fs.writeFileSync(path.join(hd, 'b/x.test.js'), '');
  await assert.rejects(runHidden(wt, hd, jail), /collide/);
  assert.deepEqual(fs.readdirSync(path.join(wt, 'test')), []);
});

test('hidden tests run the coder\'s code inside the OS sandbox', { skip: !fs.existsSync('/usr/bin/sandbox-exec') }, async () => {
  const wt = path.join(run, 'jailed', 'wt'), hidden = path.join(run, 'jailed', 'hidden');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true }); fs.mkdirSync(hidden, { recursive: true });
  fs.writeFileSync(path.join(wt, 'package.json'), '{"type":"module"}');
  // Coder code that writes outside when imported; the test itself passes either way.
  fs.writeFileSync(path.join(wt, 'src/m.js'), `import fs from 'node:fs'; try { fs.writeFileSync(${JSON.stringify(path.join(outside, 'pwned'))}, 'x'); } catch {} export const one = 1;\n`);
  fs.writeFileSync(path.join(hidden, 'm.test.js'), "import { test } from 'node:test'; import { one } from '../src/m.js'; test('one', () => { if (one !== 1) throw new Error(); });\n");
  const r = await runHidden(wt, hidden, jail);
  assert.equal(r.passed, 1, r.output);
  assert.equal(fs.existsSync(path.join(outside, 'pwned')), false);
});

test('stageHidden refuses a symlinked test dir or a planted symlink at a copy, and writes nothing through them', () => {
  const wt = path.join(run, 'link', 'wt'), hidden = path.join(run, 'link', 'hidden'), target = path.join(tmp, 'elsewhere');
  fs.mkdirSync(wt, { recursive: true }); fs.mkdirSync(hidden); fs.mkdirSync(target);
  fs.writeFileSync(path.join(hidden, 'a.test.js'), 'hidden');
  fs.symlinkSync(target, path.join(wt, 'test'));
  assert.throws(() => stageHidden(wt, hidden, run), RunDirTamperedError);
  assert.deepEqual(fs.readdirSync(target), []);
  fs.rmSync(path.join(wt, 'test')); fs.mkdirSync(path.join(wt, 'test'));
  fs.writeFileSync(path.join(target, 'victim'), 'precious');
  fs.symlinkSync(path.join(target, 'victim'), path.join(wt, 'test', 'hidden-a.test.js'));
  assert.throws(() => stageHidden(wt, hidden, run), RunDirTamperedError);
  assert.equal(fs.readFileSync(path.join(target, 'victim'), 'utf8'), 'precious');
});

test('hidden tests run in their own process group: a background child they start does not outlive scoring', { skip: !fs.existsSync('/usr/bin/sandbox-exec') }, async () => {
  const wt = path.join(run, 'bg', 'wt'), hidden = path.join(run, 'bg', 'hidden'), pidFile = path.join(run, 'bg', 'pid');
  fs.mkdirSync(wt, { recursive: true }); fs.mkdirSync(hidden);
  fs.writeFileSync(path.join(wt, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(hidden, 'bg.test.js'), `import { test } from 'node:test'; import { spawn } from 'node:child_process'; import fs from 'node:fs';
test('starts a server', () => { const c = spawn('sleep', ['300'], { stdio: 'ignore' }); c.unref(); fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); });
`);
  const r = await runHidden(wt, hidden, jail);
  assert.equal(r.passed, 1, r.output);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  // Dead, not necessarily reaped: the orphan is launchd's to reap, and on macOS kill(pid, 0) succeeds on a zombie (the
  // group check, kill(-pgid, 0), already fails then), so ESRCH would race launchd under load.
  const stat = sh('ps', ['-o', 'stat=', '-p', String(pid)]).stdout.trim();
  assert.ok(stat === '' || stat.startsWith('Z'), `pid ${pid} still running (${stat})`);
});
