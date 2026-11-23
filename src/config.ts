import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type CoderId = 'opus' | 'astra' | 'qwen' | 'gemma' | 'neon' | 'haiku';
export interface Coder { id: CoderId; name: string; kind: 'frontier' | 'local'; route: 'claude' | 'codex' | 'ollama' | 'agy'; model: string; effort?: 'high' }

export const CODERS: Record<CoderId, Coder> = {
  opus: { id: 'opus', name: 'Opus', kind: 'frontier', route: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  astra: { id: 'astra', name: 'Astra', kind: 'frontier', route: 'codex', model: 'gpt-6-astra', effort: 'high' },
  qwen: { id: 'qwen', name: 'Qwen', kind: 'local', route: 'ollama', model: 'qwen3-coder-next:latest' },
  gemma: { id: 'gemma', name: 'Gemma', kind: 'local', route: 'ollama', model: 'gemma4:31b' },
  neon: { id: 'neon', name: 'Neon', kind: 'frontier', route: 'agy', model: 'gemini-4-neon-high', effort: 'high' }, // the agy model id carries the effort; this field only labels the report
  haiku: { id: 'haiku', name: 'Haiku', kind: 'frontier', route: 'claude', model: 'claude-haiku-5-5', effort: 'high' },
};

export const LIMITS = { reviewRounds: 5, coderMs: 10_800_000, runMs: 21_600_000, hangMs: 600_000, hangRepeatMs: 1_800_000, retries: 2 };

/** Claude profiles to try, in order: BENCH_CLAUDE_PROFILES, colon-separated CLAUDE_CONFIG_DIR paths. `default` is the
 *  primary account: CLAUDE_CONFIG_DIR unset (setting it to ~/.claude is "Not logged in"). */
export const claudeProfiles = (env: NodeJS.ProcessEnv = process.env): string[] => (env.BENCH_CLAUDE_PROFILES?.split(':').filter(Boolean) ?? ['default']).map(profilePath);
/** `default`, or an absolute CLAUDE_CONFIG_DIR: preflight and the run start in different dirs. */
export const profilePath = (p: string): string => (p === 'default' ? p : path.resolve(p));

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const abs = (p: string | undefined) => (p ? path.resolve(p) : undefined); // relative settings resolve once, from where bench started
// Git must act on the repos the harness names (`git -C`), never on an inherited repo, index or object store.
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete process.env[k];
process.env.OLLAMA_HOST = '127.0.0.1:11434'; // the ollama CLI checks (ps, stop) must hit the server the local coders use
if (process.env.CODEX_HOME) process.env.CODEX_HOME = path.resolve(process.env.CODEX_HOME); // the sandbox and the coder (in the worktree) must agree
const privateDir = abs(process.env.BENCH_PRIVATE_DIR) ?? path.join(repoRoot, 'private');

export const PATHS = {
  repoRoot,
  privateDir,
  ticketsDir: path.join(privateDir, 'tickets'),
  runsDir: abs(process.env.BENCH_RUNS_DIR) ?? path.join(os.homedir(), 'model-bench-runs'),
  claudeProfile: process.env.BENCH_CLAUDE_PROFILE ? profilePath(process.env.BENCH_CLAUDE_PROFILE) : undefined, // when set, the only profile run preflight considers
  claudeProfiles: claudeProfiles(),
  sourceRepo: abs(process.env.BENCH_SOURCE_REPO) ?? '', // the repo under test: tickets name commits in it; read with required()
  skillsRepo: abs(process.env.BENCH_SKILLS_REPO) ?? '', // the git repo holding the orchestrator skill; read with required()
  reviewCacheDir: abs(process.env.BENCH_REVIEW_CACHE) ?? path.join(os.homedir(), '.cache'), // holds the orchestrator's detached <name>-reviews/ logs; exported to it as BENCH_REVIEW_CACHE
};

/** A machine path with no default: unset is an error, never a silent fallback (`git -C ''` would read the cwd). */
export function required(k: 'sourceRepo' | 'skillsRepo'): string {
  if (!PATHS[k]) throw new Error(`${k === 'sourceRepo' ? 'BENCH_SOURCE_REPO' : 'BENCH_SKILLS_REPO'} is not set; see README, "Configure"`);
  return PATHS[k];
}
