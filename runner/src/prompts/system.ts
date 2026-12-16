/**
 * Loads the runner's system prompts from `src/prompts/system/*.md`. Every
 * file there is a complete, standalone system prompt for one phase's
 * subagent (or the main session, `base.md`) — each one restates the
 * untrusted-input framing, the no-repository-mutation rule, and the ban on
 * loading the customer repository's own `.claude/`/`CLAUDE.md`, so the rule
 * holds even if a single file is read in isolation (docs/CONVENTIONS.md
 * hard invariants 3–4, PRD FR-7.6, §8.4 "Prompt injection").
 *
 * This module only ever reads from this package's own `src/prompts/system/`
 * directory — never the customer repository, never `~/.claude`.
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Directory the runner's own system prompts live in — never the customer repo, never ~/.claude. */
export const SYSTEM_PROMPT_DIR = fileURLToPath(new URL('./system', import.meta.url));

/** Reads one system prompt file by name (e.g. `"qa-agent.md"`) as UTF-8 text. */
export async function loadSystemPrompt(fileName: string, dir: string = SYSTEM_PROMPT_DIR): Promise<string> {
  return await readFile(join(dir, fileName), 'utf8');
}

/** Lists every `*.md` system prompt file present, sorted for deterministic output. */
export async function listSystemPromptFiles(dir: string = SYSTEM_PROMPT_DIR): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();
}

/** Reads every system prompt file, keyed by file name, sorted for deterministic iteration. */
export async function loadAllSystemPrompts(dir: string = SYSTEM_PROMPT_DIR): Promise<ReadonlyMap<string, string>> {
  const files = await listSystemPromptFiles(dir);
  const entries = await Promise.all(files.map(async (file): Promise<[string, string]> => [file, await loadSystemPrompt(file, dir)]));
  return new Map(entries);
}
