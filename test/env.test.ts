import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODERS, claudeProfiles } from '../src/config.ts';
import { benchEnv } from '../src/env.ts';

const base = { PATH: '/bin', LINEAR_API_KEY: 'k', LINEAR_TEAM: 't', ANTHROPIC_DEFAULT_OPUS_MODEL: 'old' };
const pins = ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'];

test('claude coder: no issue-tracker vars, every slot pinned, profile set, no ollama endpoint', () => {
  const e = benchEnv({ coder: CODERS.opus, pinModel: 'claude-opus-5-5', claudeProfile: '/p', base });
  assert.equal(e.PATH, '/bin');
  assert.ok(!Object.keys(e).some((k) => k.startsWith('LINEAR_')));
  for (const k of pins) assert.equal(e[k], 'claude-opus-5-5');
  assert.equal(e.CLAUDE_CONFIG_DIR, '/p');
  assert.equal(e.ANTHROPIC_BASE_URL, undefined);
  assert.equal(base.LINEAR_API_KEY, 'k'); // base untouched
});

test('ollama coders get a 30 minute API timeout; frontier routes and Fable do not', () => {
  const want = { API_TIMEOUT_MS: '1800000', API_FORCE_IDLE_TIMEOUT: '0', CLAUDE_STREAM_IDLE_TIMEOUT_MS: '1800000', CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: '1800000' };
  const g = benchEnv({ coder: CODERS.gemma, pinModel: CODERS.gemma.model, base });
  const op = benchEnv({ coder: CODERS.opus, pinModel: 'claude-opus-5-5', base });
  for (const [k, v] of Object.entries(want)) { assert.equal(g[k], v); assert.equal(op[k], undefined); }
  assert.equal(benchEnv({ coder: null, pinModel: 'claude-fable-5-2', base }).API_TIMEOUT_MS, undefined);
});

test('ollama coder gets the local endpoint; null coder and no profile leave CLAUDE_CONFIG_DIR alone', () => {
  const o = benchEnv({ coder: CODERS.qwen, pinModel: CODERS.qwen.model, base });
  assert.equal(o.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434');
  assert.equal(o.ANTHROPIC_AUTH_TOKEN, 'ollama');
  assert.equal(o.CLAUDE_CONFIG_DIR, undefined);
  const f = benchEnv({ coder: null, pinModel: 'claude-fable-5-2', base: { ...base, CLAUDE_CONFIG_DIR: '/keep' } });
  for (const k of pins) assert.equal(f[k], 'claude-fable-5-2');
  assert.equal(f.CLAUDE_CONFIG_DIR, '/keep');
  assert.equal(f.ANTHROPIC_BASE_URL, undefined);
});

test('sockets and handles of unsandboxed daemons are stripped', () => {
  const strip = ['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'DOCKER_HOST', 'TMUX', 'TMUX_PANE', 'CLAUDE_PLUGIN_DATA', 'CODEX_COMPANION_APP_SERVER_ENDPOINT', 'CODEX_COMPANION_SESSION_ID'];
  const e = benchEnv({ coder: null, pinModel: 'claude-fable-5-2', base: { ...base, ...Object.fromEntries(strip.map((k) => [k, 'x'])) } });
  for (const k of strip) assert.equal(e[k], undefined, k);
  assert.equal(e.PATH, '/bin');
});

test('the default profile unsets CLAUDE_CONFIG_DIR, even when the base env has one', () => {
  for (const coder of [null, CODERS.opus, CODERS.qwen]) {
    const e = benchEnv({ coder, pinModel: 'claude-fable-5-2', claudeProfile: 'default', base: { ...base, CLAUDE_CONFIG_DIR: '/Users/x/.claude-work' } });
    assert.ok(!('CLAUDE_CONFIG_DIR' in e), coder?.id ?? 'fable');
  }
});

test('claudeProfiles: the default account alone; BENCH_CLAUDE_PROFILES overrides and accepts default', () => {
  assert.deepEqual(claudeProfiles({}), ['default']);
  assert.deepEqual(claudeProfiles({ BENCH_CLAUDE_PROFILES: '/h/.claude-b:default::/h/.claude-a' }), ['/h/.claude-b', 'default', '/h/.claude-a']);
});
