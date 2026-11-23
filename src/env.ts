import type { Coder } from './config.ts';

// Env for Fable (coder null) and coder children: no issue-tracker credentials, every Claude model slot pinned.
export function benchEnv(o: { coder: Coder | null; pinModel: string; claudeProfile?: string; base?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  const env = { ...(o.base ?? process.env) };
  for (const k of Object.keys(env)) if (k.startsWith('LINEAR_') || k.startsWith('CODEX_COMPANION_')) delete env[k];
  // Handles to daemons outside the OS sandbox (ssh-agent, docker, tmux, the parent session's codex broker).
  for (const k of ['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'DOCKER_HOST', 'TMUX', 'TMUX_PANE', 'CLAUDE_PLUGIN_DATA']) delete env[k];
  if (o.claudeProfile === 'default') delete env.CLAUDE_CONFIG_DIR; // the primary account; never the controller's profile
  else if (o.claudeProfile) env.CLAUDE_CONFIG_DIR = o.claudeProfile;
  for (const k of ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) env[k] = o.pinModel;
  if (o.coder?.route === 'ollama') { env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:11434'; env.ANTHROPIC_AUTH_TOKEN = 'ollama'; env.API_TIMEOUT_MS = '1800000';
    // Claude Code docs, network-config "Streaming idle watchdogs": custom base URLs abort after 5 min with no bytes unless these are set.
    env.API_FORCE_IDLE_TIMEOUT = '0'; env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '1800000'; env.CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS = '1800000';
  } // a 31B model's prompt processing can pass Claude Code's 5 min default
  return env;
}
