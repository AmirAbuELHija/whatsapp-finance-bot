import assert from 'node:assert/strict';
import { test } from 'node:test';
import { envFileProblems } from '../src/config/env-file.js';

const good = [
  '# settings',
  'MAIN_AI=gemini',
  'GEMINI_API_KEY=abc123',
  'ALLOWED_GROUPS="1@g.us,2@g.us"',
  'AUTH_DIR=/x',
].join('\n');

test('envFileProblems: a good .env (quotes and comments are fine) has no problems', () => {
  assert.deepEqual(envFileProblems(good), []);
});

test('envFileProblems: names the bad setting without printing secret values', () => {
  const problems = envFileProblems('MAIN_AI=gemini\nGEMINI_API_KEY=\n');
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /GEMINI_API_KEY is empty/);

  const invalid = envFileProblems('MAIN_AI=bogus\nGEMINI_API_KEY=secret-value\n');
  assert.match(invalid.join('\n'), /MAIN_AI/);
  assert.doesNotMatch(invalid.join('\n'), /secret-value/);
});
