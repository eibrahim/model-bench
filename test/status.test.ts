import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { statusText } from '../src/status.ts';
import type { Batch } from '../src/batch.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'status-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const b: Batch = { createdAt: '', skillsSha: '', paused: null, entries: [{ ticket: 'T1', coder: 'qwen', rep: 1, attempts: [], state: 'running' }] };

test('a running entry whose run files do not exist yet says setting up', async () => {
  const t = await statusText(b, { runDir: path.join(tmp, 'T1-qwen-r1-a1') });
  assert.match(t, /running T1 qwen r1: setting up/);
  fs.mkdirSync(path.join(tmp, 'empty'));
  assert.match(await statusText(b, { runDir: path.join(tmp, 'empty') }), /setting up/);
});
