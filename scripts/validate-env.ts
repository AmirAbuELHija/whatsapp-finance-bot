/**
 * Checks a .env file the way the server will read it, without printing any values.
 *   npx tsx scripts/validate-env.ts [path/to/.env]     exit 0 = OK, 1 = problems (listed), 2 = no file
 */
import { existsSync, readFileSync } from 'node:fs';
import { envFileProblems } from '../src/config/env-file.js';

const path = process.argv[2] ?? '.env';
if (!existsSync(path)) {
  console.error(`No such file: ${path}`);
  process.exit(2);
}
const problems = envFileProblems(readFileSync(path, 'utf8'));
if (problems.length) {
  console.error(`❌ ${path} has ${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}
console.log(`✅ ${path} looks good`);
