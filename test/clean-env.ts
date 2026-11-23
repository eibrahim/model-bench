import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Preloaded for every test file (package.json: --import): the suite must not see the user's bench settings or git config.
for (const k of Object.keys(process.env)) if (k.startsWith('BENCH_')) delete process.env[k];
process.env.CODEX_HOME = '/var/empty/codex-home'; // a fixed plain-codex home outside every dir the sandbox grants whole
// Fixture repos must commit without the user's signing, hooks or templates; tests pass their own user.name/email.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';
const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-xdg-'));
process.env.XDG_CONFIG_HOME = xdg; // no default git ignore or attributes file
process.on('exit', () => fs.rmSync(xdg, { recursive: true, force: true }));
for (const k of Object.keys(process.env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|CEILING_DIRECTORIES|TEMPLATE_DIR|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(k)) delete process.env[k];
