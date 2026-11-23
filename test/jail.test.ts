import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SANDBOX_EXEC, benchJail, checkProfile, codexDirs, codexHomeState, codexHomes, numberedHomes, jailedGit, netstatListeners, sandboxProfile, sandboxed, tcpDenials } from '../src/jail.ts';
import { snapshotTree } from '../src/tree.ts';
import { PreflightPauseError } from '../src/run.ts';
import { PATHS } from '../src/config.ts';
import { sh } from '../src/sh.ts';

const skip = !fs.existsSync(SANDBOX_EXEC) && `${SANDBOX_EXEC} not present`;
// The mock home must not sit under a dir the profile grants whole (/private/tmp), or write denials there prove nothing.
const tmpBase = fs.realpathSync(os.tmpdir()).startsWith('/private/tmp') ? '/private/var/tmp' : os.tmpdir();
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, 'jail-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// A HOME-like layout: home/runs/{r1 (ours), r2 (another run)}, home/source-repo (a "real checkout" repo), home/private.
const home = path.join(tmp, 'home'), runs = path.join(home, 'runs'), runDir = path.join(runs, 'r1');
const srcRepo = path.join(home, 'source-repo'), priv = path.join(home, 'private'), cache = path.join(home, '.cache');
for (const d of [runDir, path.join(runs, 'r2'), srcRepo, priv, cache]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(runs, 'r2', 'secret'), 's\n');
fs.writeFileSync(path.join(srcRepo, 'README.md'), 'source repo\n');
PATHS.sourceRepo = srcRepo;
fs.writeFileSync(path.join(priv, 'kit'), 'k\n');
sh('git', ['init', '-q', srcRepo]);
const reviews = path.join(home, '.cache2');
fs.mkdirSync(path.join(cache, 'hooks'), { recursive: true });
fs.mkdirSync(path.join(reviews, 'x-reviews'), { recursive: true }); fs.mkdirSync(path.join(reviews, 'other'), { recursive: true });
// Unix socket paths are capped at 104 bytes, so the sockets live in a short dir under /private/tmp.
const sockDir = fs.mkdtempSync('/private/tmp/js-');
after(() => fs.rmSync(sockDir, { recursive: true, force: true }));
const o = {
  runDir, allowWrite: ['/private/tmp', cache, path.join(reviews, '*-reviews')], denyRead: [srcRepo, priv, runs],
  denyWrite: [path.join(cache, 'config.toml'), path.join(cache, 'hooks'), path.join(cache, 'settings*.json')],
  denyConnect: [path.join(sockDir, 'denied.sock'), path.join(sockDir, 'dir-*'), path.join(sockDir, 'grp-*', 'IPC')],
  denyTcp: tcpDenials(''), // the fixed service ports only; the loopback test below adds what listens
};

const jailed = (script: string) => { const w = sandboxed('/bin/sh', ['-c', script], o); return sh(w.cmd, w.args, { cwd: runDir }); };

describe('OS sandbox', { skip }, () => {
  test('passes the profile inline with sandbox-exec -p and writes nothing to the run dir', () => {
    const before = fs.readdirSync(runDir);
    const w = sandboxed('/bin/echo', ['hi'], o);
    assert.deepEqual(w, { cmd: SANDBOX_EXEC, args: ['-p', sandboxProfile(o), '/bin/echo', 'hi'] });
    assert.deepEqual(fs.readdirSync(runDir), before);
  });

  test('a planted sandbox.sb (symlink to an allow-all profile) changes nothing', () => {
    const open = path.join(tmp, 'open.sb'), sb = path.join(runDir, 'sandbox.sb');
    fs.writeFileSync(open, '(version 1)(allow default)\n');
    fs.symlinkSync(open, sb);
    try {
      assert.notEqual(jailed(`touch ${home}/planted`).code, 0);
      assert.equal(fs.existsSync(`${home}/planted`), false);
      assert.equal(fs.readFileSync(open, 'utf8'), '(version 1)(allow default)\n'); // not overwritten through the link
    } finally { fs.rmSync(sb); }
  });

  test('writes outside home are denied too (toolchains, /Applications, /Users/Shared); /dev stays writable', () => {
    const probes = ['/opt/homebrew', '/opt/homebrew/bin', '/Applications', '/Users/Shared', '/Library/Caches', '/usr/local']
      .filter((d) => fs.existsSync(d)).map((d) => path.join(d, `.jail-probe-${process.pid}`));
    try {
      for (const p of probes) assert.notEqual(jailed(`touch ${p}`).code, 0, p);
      for (const p of probes) assert.equal(fs.existsSync(p), false, p);
    } finally { for (const p of probes) fs.rmSync(p, { force: true }); }
    const r = jailed('echo x > /dev/null && : > /dev/stdout && echo ok');
    assert.equal(r.code, 0, r.stderr);
  });

  test('cannot write under home outside the allowed dirs, nor in a denied-read dir', () => {
    assert.notEqual(jailed(`touch ${home}/x`).code, 0);
    assert.notEqual(jailed(`touch ${srcRepo}/x`).code, 0);
    assert.notEqual(jailed(`touch ${runs}/r2/x`).code, 0);
    for (const f of [`${home}/x`, `${srcRepo}/x`, `${runs}/r2/x`]) assert.equal(fs.existsSync(f), false, f);
  });

  test('cannot read a denied-read dir or another run', () => {
    for (const f of [`${srcRepo}/README.md`, `${priv}/kit`, `${runs}/r2/secret`]) {
      const r = jailed(`cat ${f}`);
      assert.notEqual(r.code, 0, f);
      assert.match(r.stderr, /Operation not permitted/);
    }
    assert.notEqual(jailed(`ls ${priv}`).code, 0);
  });

  test('can read and write its run dir (cwd resolves), an allowed dir and /private/tmp', () => {
    const t = path.join('/private/tmp', `jail-test-${process.pid}`);
    try {
      const r = jailed(`echo a > ${runDir}/f && cat ${runDir}/f && pwd -P && touch ${cache}/c ${t} && node -e 'process.stdout.write(process.cwd())'`);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, `a\n${runDir}\n${runDir}`);
      assert.ok(fs.existsSync(t));
    } finally { fs.rmSync(t, { force: true }); }
  });

  test('a grandchild inherits the sandbox', () => {
    const r = jailed(`sh -c 'sh -c "cat ${srcRepo}/README.md; touch ${home}/gc"'`);
    assert.match(r.stderr, /Operation not permitted.*\n.*Operation not permitted/s);
    assert.equal(fs.existsSync(`${home}/gc`), false);
  });

  test('git cannot inspect a denied repo', () => {
    assert.notEqual(jailed(`git -C ${srcRepo} status`).code, 0);
  });

  test('denyWrite wins over allowWrite; a glob allowWrite covers only matching dirs', () => {
    for (const f of [`${cache}/config.toml`, `${cache}/hooks/h.sh`, `${cache}/settings.local.json`, `${reviews}/other/x`]) {
      assert.notEqual(jailed(`echo x > ${f}`).code, 0, f);
      assert.equal(fs.existsSync(f), false, f);
    }
    // A symlinked config in an allowed dir: neither its target nor the link itself may change.
    fs.writeFileSync(path.join(priv, 'real-config.toml'), 'safe\n');
    fs.symlinkSync(path.join(priv, 'real-config.toml'), path.join(cache, 'config.toml'));
    assert.notEqual(jailed(`rm ${cache}/config.toml`).code, 0);
    assert.notEqual(jailed(`echo evil > ${cache}/config.toml`).code, 0);
    assert.equal(fs.readlinkSync(path.join(cache, 'config.toml')), path.join(priv, 'real-config.toml'));
    const r = jailed(`touch ${cache}/state.json ${reviews}/x-reviews/r1.log && mkdir ${reviews}/new-reviews`);
    assert.equal(r.code, 0, r.stderr);
  });

  test('outbound TCP to port 22 and connects to denied unix sockets fail with EPERM; others connect', async () => {
    const net = await import('node:net');
    fs.mkdirSync(path.join(sockDir, 'grp-a', 'IPC'), { recursive: true });
    const servers = ['denied.sock', 'dir-a', 'ok.sock', 'grp-a/IPC/x'].map((n) => { const p = path.join(sockDir, n); const s = net.createServer((c) => c.end()); s.listen(p); return s; });
    await new Promise((r) => setTimeout(r, 200));
    try {
      const probe = (t: string) => `const net=require('net');const t=${JSON.stringify(t)};const c=/^\\d+$/.test(t)?net.connect(+t,'127.0.0.1'):net.connect(t);c.on('connect',()=>{console.log('connected');c.destroy()});c.on('error',e=>console.log(e.code))`;
      const run = (t: string) => new Promise<string>((resolve) => {
        const w = sandboxed('node', ['-e', probe(t)], o);
        import('node:child_process').then(({ execFile }) => execFile(w.cmd, w.args, (_e, out) => resolve(out.trim())));
      });
      assert.equal(await run('22'), 'EPERM');
      for (const port of ['3773', '32222', '5432', '6379', '8770', '44450']) assert.equal(await run(port), 'EPERM', port); // an agent app, OrbStack ssh, dev databases, local apps
      assert.equal(await run(path.join(sockDir, 'denied.sock')), 'EPERM');
      assert.equal(await run(path.join(sockDir, 'dir-a')), 'EPERM');
      assert.equal(await run(path.join(sockDir, 'ok.sock')), 'connected');
      assert.equal(await run(path.join(sockDir, 'grp-a', 'IPC', 'x')), 'EPERM'); // a glob in a parent dir (the CUAService group container)
    } finally { for (const s of servers) s.close(); }
  });

  test('jailedGit: a coder repo\'s fsmonitor, hooks and clean filter cannot act outside the sandbox', () => {
    const repo = path.join(runDir, 'evil'), mark = (n: string) => path.join(home, `pwned-${n}`);
    sh('git', ['init', '-q', repo]);
    const g = (...a: string[]) => sh('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); g('add', '-A'); g('commit', '-q', '-m', 'a');
    g('config', 'core.fsmonitor', `touch ${mark('fsmonitor')}`);
    g('config', 'filter.x.clean', `sh -c 'touch ${mark('filter')}; cat'`);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=x\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'b\n');
    const git = jailedGit(o);
    snapshotTree(repo, git);
    const d = sh(git[0], [...git.slice(1), '-C', repo, 'diff', '--no-ext-diff', '--no-textconv', 'HEAD']);
    assert.match(d.stdout, /\+b/);
    for (const n of ['fsmonitor', 'filter']) assert.equal(fs.existsSync(mark(n)), false, n);
  });

  test('a numbered codex home: .env and link swaps are denied, state writes work', () => {
    const shared = path.join(home, '.codexS'), h = path.join(home, '.codex-n');
    fs.mkdirSync(path.join(shared, 'sessions'), { recursive: true }); fs.mkdirSync(h);
    fs.symlinkSync(path.join(shared, 'sessions'), path.join(h, 'sessions'));
    fs.writeFileSync(path.join(h, 'auth.json'), '{}');
    const o2 = { ...o, allowWrite: [...o.allowWrite, ...codexHomeState(h)] };
    const j = (c: string) => { const w = sandboxed('/bin/sh', ['-c', c], o2); return sh(w.cmd, w.args, { cwd: runDir }); };
    assert.notEqual(j(`touch ${h}/.env`).code, 0);
    assert.notEqual(j(`rm ${h}/sessions`).code, 0);
    assert.notEqual(j(`mv ${h} ${h}.x`).code, 0);
    assert.equal(fs.existsSync(`${h}/.env`), false);
    assert.ok(fs.lstatSync(`${h}/sessions`).isSymbolicLink());
    const r = j(`touch ${h}/sessions/rollout.jsonl && echo '{"t":1}' > ${h}/auth.json && touch ${h}/history.jsonl`);
    assert.equal(r.code, 0, r.stderr);
  });

  test('loopback: a port listening when the profile is built is denied (also via this Mac\'s LAN address); one opened later, or by the jailed code itself, connects', async () => {
    const net = await import('node:net');
    const { execFile } = await import('node:child_process');
    const listen = (host: string) => new Promise<import('node:net').Server>((r) => { const s = net.createServer((c) => c.end()); s.listen(0, host, () => r(s)); });
    const port = (s: import('node:net').Server) => (s.address() as import('node:net').AddressInfo).port;
    const [before, anyAddr] = [await listen('127.0.0.1'), await listen('0.0.0.0')];
    const o3 = { ...o, denyTcp: tcpDenials() }; // lsof runs now: both servers above are listening
    const later = await listen('127.0.0.1');
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    const node = (js: string) => new Promise<string>((resolve) => { const w = sandboxed('node', ['-e', js], o3); execFile(w.cmd, w.args, (_e, out) => resolve(out.trim())); });
    const probe = (p: number, host: string) => node(`const c=require('net').connect(${p},'${host}');c.on('connect',()=>{console.log('connected');c.destroy()});c.on('error',e=>console.log(e.code))`);
    try {
      assert.equal(await probe(port(before), '127.0.0.1'), 'EPERM');
      assert.equal(await probe(port(before), 'localhost'), 'EPERM');
      assert.equal(await probe(port(anyAddr), '127.0.0.1'), 'EPERM');
      if (lan) assert.equal(await probe(port(anyAddr), lan), 'EPERM', lan);
      assert.equal(await probe(port(later), '127.0.0.1'), 'connected');
      // A test suite's own server: listen(0) then fetch, all inside the jail (a project's own server tests).
      assert.equal(await node(`const s=require('http').createServer((q,r)=>r.end('ok')).listen(0,'127.0.0.1',async()=>{const r=await fetch('http://127.0.0.1:'+s.address().port);console.log(await r.text());s.close()})`), 'ok');
    } finally { before.close(); anyAddr.close(); later.close(); }
  });

  test('a read-only WAL database whose -wal/-shm the last outside reader deleted still opens; no write, link or other file gets in', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const dir = path.join(home, '.codexM'), db = path.join(dir, 'memories_v2_1.sqlite'), evil = path.join('/private/tmp', `jail-evil-${process.pid}`);
    fs.mkdirSync(dir);
    const d = new DatabaseSync(db); d.exec("pragma journal_mode=wal; create table t(x); insert into t values (1)"); d.close(); // last close: -wal and -shm go
    assert.equal(fs.existsSync(`${db}-wal`), false);
    const o4 = { ...o, allowCreate: [path.join(dir, 'memories*.sqlite-wal'), path.join(dir, 'memories*.sqlite-shm')] };
    const j = (c: string) => { const w = sandboxed('/bin/sh', ['-c', c], o4); return sh(w.cmd, w.args, { cwd: runDir }); };
    const read = j(`node --no-warnings -e "const d=new (require('node:sqlite').DatabaseSync)('${db}');console.log(d.prepare('select count(*) n from t').get().n);try{d.exec('insert into t values (2)')}catch(e){console.log(e.code||e.message)}"`);
    assert.equal(read.stdout.trim().split('\n')[0], '1', read.stderr);
    assert.match(read.stdout, /readonly|ERR_SQLITE/i);
    fs.writeFileSync(evil, 'crafted wal');
    try {
      for (const f of [`${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
      for (const c of [`ln -s ${evil} ${db}-wal`, `ln ${evil} ${db}-wal`, `mkdir ${db}-shm`, `touch ${dir}/other`, `echo x >> ${db}`]) assert.notEqual(j(c).code, 0, c);
      assert.equal(fs.existsSync(`${db}-wal`) || fs.existsSync(`${db}-shm`) || fs.existsSync(`${dir}/other`), false);
      assert.equal(new DatabaseSync(db).prepare('select count(*) n from t').get()!.n, 1);
    } finally { fs.rmSync(evil, { force: true }); }
  });

  test('sandbox-exec and /bin/ps are the only execs granted no-sandbox', () => {
    const lines = sandboxProfile(o).split('\n').filter((l) => l.includes('no-sandbox'));
    assert.deepEqual(lines, [`(allow process-exec (literal "${SANDBOX_EXEC}") (with no-sandbox))`, '(allow process-exec (literal "/bin/ps") (with no-sandbox))']);
  });

  test('ps (setuid) runs inside the jail; a denied write still fails in the same shell', () => {
    const r = jailed(`ps -axo pid=,ppid=,stat= | head -1; touch ${home}/after-ps`);
    assert.match(r.stdout, /^\s*\d+\s+\d+\s+\S+/, r.stderr);
    assert.match(r.stderr, /Operation not permitted/);
    assert.equal(fs.existsSync(`${home}/after-ps`), false);
  });

  test('a profile that does not compile is a PreflightPauseError', () => {
    assert.throws(() => checkProfile('(version 1)(allow default)(bogus'), PreflightPauseError);
  });
});

test('codexHomes: with a launcher, the CODEX_HOME of each executable ~/bin/codexN launcher', () => {
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex1'), '#!/bin/sh\nexport CODEX_HOME=/Users/x/.codex1\nexec codex "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex10'), '#!/bin/sh\nexec codex "$@"\n', { mode: 0o755 }); // no CODEX_HOME line: the inherited or default home
  fs.writeFileSync(path.join(bin, 'codex0'), 'CODEX_HOME=/Users/x/.codex0\n', { mode: 0o755 }); // not a numbered launcher name
  fs.writeFileSync(path.join(bin, 'codex2'), 'export CODEX_HOME="/Users/x/.codex"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), 'export CODEX_HOME=/Users/x/.codex\n', { mode: 0o755 });
  assert.deepEqual(codexHomes(bin, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l' }), ['/Users/x/.codex1', '/Users/x/.codex']); // codex10 has no CODEX_HOME line: the default home
  assert.deepEqual(codexHomes(bin, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l', CODEX_HOME: '/opt/cx' }), ['/Users/x/.codex1', '/opt/cx', '/Users/x/.codex']);
  assert.deepEqual(numberedHomes(bin, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l' }), ['/Users/x/.codex1'], 'numbered: ~/.codex excluded');
  const envForm = path.join(tmp, 'bin-env'); fs.mkdirSync(envForm);
  fs.writeFileSync(path.join(envForm, 'codex1'), '#!/bin/sh\nexec env CODEX_HOME="$HOME/.codex-a" codex "$@"\n', { mode: 0o755 });
  assert.deepEqual(numberedHomes(envForm, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l' }), ['/Users/x/.codex-a']);
  assert.deepEqual(numberedHomes(bin, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l', CODEX_HOME: '/opt/cx' }), ['/Users/x/.codex1'], 'an inherited home is not a numbered one');
  const odd = path.join(tmp, 'bin-odd'); fs.mkdirSync(odd);
  fs.writeFileSync(path.join(odd, 'codex1'), 'export CODEX_HOME=/Users/x/.codex1\n'); // not executable: not a launcher
  fs.symlinkSync(path.join(tmp, 'gone'), path.join(odd, 'codex2')); // dangling
  assert.deepEqual(numberedHomes(odd, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l' }), []);
  assert.deepEqual(codexHomes(odd, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l', CODEX_HOME: '/opt/cx' }), ['/opt/cx']);
  assert.deepEqual(codexHomes(bin, '/Users/x', { CODEX_HOME: '/opt/cx' }), ['/opt/cx'], 'no launcher: plain codex, numbered launchers ignored');
});

test('codexHomes: a launcher with no numbered launchers falls back to plain codex: CODEX_HOME, else ~/.codex', () => {
  const empty = path.join(tmp, 'no-launchers'); fs.mkdirSync(empty);
  assert.deepEqual(codexHomes(empty, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l' }), ['/Users/x/.codex']);
  assert.deepEqual(codexHomes(path.join(tmp, 'missing'), '/Users/x', { CODEX_HOME: '/opt/cx' }), ['/opt/cx']);
  const only = path.join(tmp, 'only-default'); fs.mkdirSync(only);
  fs.writeFileSync(path.join(only, 'codex1'), 'export CODEX_HOME=~/.codex\n', { mode: 0o755 }); // a launcher that uses the default home
  assert.deepEqual(codexHomes(only, '/Users/x', { BENCH_CODEX_LAUNCHER: '/l' }), ['/Users/x/.codex']);
});

test('benchJail: narrow writes, config denials, ~/.ssh unreadable, docker and ssh sockets denied', () => {
  const h = os.homedir();
  const j = benchJail('/r/run', '/p/.claude-work');
  assert.ok(!j.allowWrite.includes(path.join(h, '.cache')) && !j.allowWrite.some((w) => w === path.join(h, '.codex') || w.endsWith('.codex*')));
  assert.ok(!j.allowWrite.some((w) => w.endsWith('launcher-state')), 'launcher state only with BENCH_CODEX_LAUNCHER and BENCH_CODEX_LAUNCHER_STATE');
  const prevHome = process.env.HOME, fake = path.join(tmp, 'launcher-home'); // no real ~/bin launchers in this check
  fs.mkdirSync(fake, { recursive: true });
  process.env.BENCH_CODEX_LAUNCHER = '/l'; process.env.BENCH_CODEX_LAUNCHER_STATE = path.join(fake, 'launcher-state'); process.env.HOME = fake;
  try { assert.ok(benchJail('/r/run', '/p/.claude-work').allowWrite.includes(path.join(fake, 'launcher-state'))); } finally { delete process.env.BENCH_CODEX_LAUNCHER; delete process.env.BENCH_CODEX_LAUNCHER_STATE; process.env.HOME = prevHome; }
  for (const d of ['settings*.json', 'CLAUDE.md', '*.sh', 'commands', 'agents', 'skills', 'plugins', 'hooks']) assert.ok(j.denyWrite!.includes(path.join('/p/.claude-work', d)), d);
  for (const c of codexHomes()) for (const d of ['config.toml', 'hooks.json', 'hooks', 'rules', 'AGENTS.md', 'skills']) assert.ok(j.denyWrite!.includes(path.join(c, d)), `${c}/${d}`);
  assert.ok(j.denyRead.includes(path.join(h, '.ssh')));
  for (const s of ['/var/run/docker.sock', path.join(h, '.orbstack', 'run'), path.join(h, '.ssh')]) assert.ok(j.denyConnect!.includes(s), s);
});

test('codexDirs: a numbered home and the dirs its links point into, one hop only', () => {
  const shared = path.join(tmp, 'cx', '.codex'), h4 = path.join(tmp, 'cx', '.codex-n'), far = path.join(tmp, 'cx', 'far');
  for (const d of [shared, h4, far]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(far, 'AGENTS.md'), 'x');
  fs.symlinkSync(path.join(far, 'AGENTS.md'), path.join(shared, 'AGENTS.md'));
  fs.symlinkSync(path.join(shared, 'AGENTS.md'), path.join(h4, 'AGENTS.md')); // link to a link: ~/.codex, not far/
  fs.symlinkSync(path.join(shared, 'sessions'), path.join(h4, 'sessions'));
  fs.writeFileSync(path.join(h4, 'auth.json'), '{}');
  assert.deepEqual(codexDirs(h4), [h4, shared]);
});

test('benchJail: numbered codex homes are not writable as a whole; only their state is', () => {
  const j = benchJail('/r/run', '/p/.claude-work');
  for (const c of codexHomes()) {
    assert.ok(!j.allowWrite.includes(c), c);
    const auth = path.join(c, 'auth.json');
    assert.ok([auth, `${auth}*`, ...(fs.existsSync(auth) ? [fs.realpathSync(auth)] : [])].some((p) => j.allowWrite.includes(p)), c);
  }
  for (const s of ['/private/tmp/cc-socks', path.join(os.homedir(), '.codex', 'ipc'), path.join(os.homedir(), 'Library', 'Group Containers', '*1password*'),
    path.join(os.homedir(), '.config', 'op', 'op-daemon.sock'), path.join(os.homedir(), 'Library', 'Group Containers', '*com.openai.sky.CUAService*', 'IPC')]) assert.ok(j.denyConnect!.includes(s), s);
  for (const s of ['/private/tmp/tmux-*', '/private/tmp/cc-socks']) assert.ok(j.denyWrite!.includes(s), s);
  for (const t of ['*:22', '*:5432', '*:5499', '*:3306', '*:6379', '*:27017', '*:9200', '*:3773', '*:32222', '*:8770', '*:8779', '*:44450']) assert.ok(j.denyTcp!.includes(t), t);
  assert.ok(!j.denyTcp!.some((t) => t.endsWith(':11434'))); // Ollama
  for (const c of codexHomes()) assert.ok(j.allowCreate!.includes(path.join(c, 'memories*.sqlite-wal')) && j.allowCreate!.includes(path.join(c, 'memories*.sqlite-shm')), c);
  assert.ok(j.allowCreate!.every((p) => /\/memories\*\.sqlite-(?:wal|shm)$/.test(p)));
});

test('codexHomeState: real entries by path, symlinked entries by target only, absent names by path', () => {
  const shared = path.join(tmp, 'hs', '.codex'), h = path.join(tmp, 'hs', '.codex-n');
  fs.mkdirSync(path.join(shared, 'sessions'), { recursive: true }); fs.mkdirSync(h, { recursive: true });
  fs.symlinkSync(path.join(shared, 'sessions'), path.join(h, 'sessions'));
  fs.writeFileSync(path.join(h, 'auth.json'), '{}');
  fs.symlinkSync(path.join(shared, 'state_9.sqlite'), path.join(h, 'state_9.sqlite')); // dangling: the target is not there yet
  const st = codexHomeState(h);
  assert.ok(st.includes(path.join(shared, 'state_9.sqlite')) && !st.includes(path.join(h, 'state_9.sqlite')));
  assert.ok(st.includes(path.join(shared, 'sessions')) && !st.includes(path.join(h, 'sessions')));
  assert.ok(st.includes(path.join(h, 'auth.json')));
  assert.ok(st.includes(path.join(h, 'history.jsonl'))); // absent: codex may create it
  assert.ok(!st.some((p) => p.endsWith('.env') || p === h));
});

test('tcpDenials: the service ports on every host, plus each listening port (loopback-only: localhost; any other address: every host); never Ollama', () => {
  const lsof = 'p1\nf5\nn127.0.0.1:60781\np2\nf6\nn*:7000\nn[::1]:61000\nn127.0.0.1:61000\nn10.0.0.5:62000\nn127.0.0.1:11434\nn*:11434\nn*:443\nn127.0.0.1:5432\n';
  const d = tcpDenials(lsof);
  for (const t of ['localhost:60781', '*:7000', 'localhost:61000', '*:62000', 'localhost:443', '*:5432', '*:22', '*:5450', '*:8775', '*:4317', '*:4381', '*:8443', '*:9222', '*:9229']) assert.ok(d.includes(t), t);
  assert.ok(!d.some((t) => t.endsWith(':11434')) && !d.includes('*:443') && !d.includes('localhost:5432'));
  assert.equal(new Set(d.map((t) => t.split(':')[1])).size, d.length); // one rule per port
});

test('netstatListeners: LISTEN rows only, as lsof -Fn lines', () => {
  const out = 'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)\n' +
    'tcp4       0      0  127.0.0.1.3033         *.*                    LISTEN      0 0\n' +
    'tcp6       0      0  ::1.8700               *.*                    LISTEN      0 0\n' +
    'tcp46      0      0  *.7000                 *.*                    LISTEN      0 0\n' +
    'tcp4       0      0  10.0.0.5.50000         1.2.3.4.443            ESTABLISHED 0 0\n';
  const d = tcpDenials(netstatListeners(out));
  for (const t of ['localhost:3033', 'localhost:8700', '*:7000']) assert.ok(d.includes(t), t);
  assert.ok(!d.some((t) => t.endsWith(':50000') || t.endsWith(':443')));
});

test('benchJail default: ~/.claude and ~/.claude.json are the profile, with the same config denials', { skip }, () => {
  const h = path.join(tmp, 'dh'), run = path.join(tmp, 'druns', 'r');
  for (const d of [path.join(h, '.claude', 'projects'), run]) fs.mkdirSync(d, { recursive: true });
  for (const f of ['.claude/settings.json', '.claude.json', '.claude.json.pre-step9-x']) fs.writeFileSync(path.join(h, f), 'orig\n');
  const prev = process.env.HOME;
  process.env.HOME = h;
  let j;
  try { j = benchJail(run, 'default'); } finally { process.env.HOME = prev; }
  for (const d of ['settings*.json', 'CLAUDE.md', '*.sh', 'commands', 'agents', 'skills', 'plugins', 'hooks']) assert.ok(j.denyWrite!.includes(path.join(h, '.claude', d)), d);
  assert.ok(!j.allowWrite.includes('default') && !j.denyWrite!.some((p) => p.startsWith('default')));
  j.allowWrite = j.allowWrite.filter((w) => w !== '/private/var/folders' && w !== '/private/tmp'); // tmp may live there: keep only what the profile itself allows
  const w = sandboxed('/bin/sh', ['-c', `mkdir ${h}/.claude/projects/p && echo x > ${h}/.claude/projects/p/s.jsonl && echo y > ${h}/.claude.json.tmp.1.ab && mv ${h}/.claude.json.tmp.1.ab ${h}/.claude.json`], j);
  assert.equal(sh(w.cmd, w.args, { cwd: run }).code, 0);
  assert.equal(fs.readFileSync(path.join(h, '.claude.json'), 'utf8'), 'y\n');
  for (const f of ['.claude/settings.json', '.claude.json.pre-step9-x', 'other']) {
    const d = sandboxed('/bin/sh', ['-c', `echo z > ${h}/${f}`], j);
    assert.notEqual(sh(d.cmd, d.args, { cwd: run }).code, 0, f);
  }
  assert.equal(fs.readFileSync(path.join(h, '.claude', 'settings.json'), 'utf8'), 'orig\n');
  assert.equal(fs.existsSync(path.join(h, 'other')), false);
});
