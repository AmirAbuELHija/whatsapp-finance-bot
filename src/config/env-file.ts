/**
 * Checks a .env file the way the bot reads it on the server (Node's .env parser, then the settings schema) and
 * lists what would stop it from starting. Used before a .env is uploaded, so a typo never reaches the VM.
 * Problems name the setting, never its value.
 */
import { parseEnv } from 'node:util';
import { ConfigError } from '../core/errors.js';
import { configProblems, loadConfig } from './env.js';

/** Everything wrong with a .env file's text. Empty = safe to upload. */
export function envFileProblems(text: string): string[] {
  // AUTH_DIR is set by the server itself (the upload drops it).
  const { AUTH_DIR: _authDir, ...env } = parseEnv(text);
  try {
    return configProblems(loadConfig(env));
  } catch (error) {
    if (error instanceof ConfigError && error.problems.length) return [...error.problems];
    return [error instanceof Error ? error.message : String(error)];
  }
}
