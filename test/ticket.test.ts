import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.BENCH_PRIVATE_DIR = tmp;

test('loadTicket reads ticket.json and lists hidden files', async () => {
  const d = path.join(tmp, 'tickets', 'T1');
  fs.mkdirSync(path.join(d, 'hidden', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'hidden', 'a.test.ts'), '');
  fs.writeFileSync(path.join(d, 'hidden', 'sub', 'b.test.ts'), '');
  fs.writeFileSync(path.join(d, 'ticket.json'), JSON.stringify({ parentSha: 'p', mergedSha: 'm', size: 'medium', oneLine: 'x', hiddenTotal: 2 }));
  const { loadTicket } = await import('../src/ticket.ts');
  const t = loadTicket('T1');
  assert.deepEqual(t.hiddenFiles, ['a.test.ts', 'sub/b.test.ts']);
  assert.equal(t.id, 'T1');
  assert.equal(t.dir, d);
  assert.equal(t.parentSha, 'p');
});
