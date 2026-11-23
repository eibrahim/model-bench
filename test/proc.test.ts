import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnGroup, killGroup } from '../src/proc.ts';
import { sh } from '../src/sh.ts';

test('killGroup leaves no process in the group', async () => {
  const c = spawnGroup('sh', ['-c', 'sleep 300 & sleep 300'], { stdio: 'ignore' });
  const pgid = c.pid!;
  await new Promise(r => setTimeout(r, 300));
  assert.equal(sh('pgrep', ['-g', String(pgid)]).code, 0, 'group is alive before kill');
  await killGroup(pgid);
  assert.notEqual(sh('pgrep', ['-g', String(pgid)]).code, 0);
});
test('killGroup on a dead group resolves', async () => { await killGroup(2 ** 22 - 3); });

test('runGroup returns the output and leaves no process of its group behind', async () => {
  const { runGroup } = await import('../src/proc.ts');
  const r = await runGroup('sh', ['-c', 'sleep 300 & echo $$; echo err >&2'], {});
  assert.equal(r.code, 0);
  assert.equal(r.stderr, 'err\n');
  const pgid = Number(r.stdout.trim());
  assert.notEqual(sh('pgrep', ['-g', String(pgid)]).code, 0, 'the background sleep was killed with the group');
});
