import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveWaVersion } from '../src/adapters/whatsapp/baileys-connection.js';

const logs: string[] = [];
const logger = {
  info: (_o: object, m: string) => logs.push(m),
  warn: (o: object | string, m?: string) => logs.push(m ?? (typeof o === 'string' ? o : '')),
};
type V = [number, number, number];
const live: V = [2, 3000, 1047506285];
const stale: V = [2, 3000, 1043857760];

test("WhatsApp version: the live web.whatsapp.com build wins over Baileys' (stale) constant", async () => {
  const v = await resolveWaVersion(logger, undefined, [
    { name: 'web', fetch: () => Promise.resolve({ version: live, isLatest: true }) },
    { name: 'repo', fetch: () => Promise.resolve({ version: stale, isLatest: true }) },
  ]);
  assert.deepEqual(v, live);
});

test('WhatsApp version: a failed lookup (isLatest=false or an error) falls through; then the last good one', async () => {
  assert.deepEqual(
    await resolveWaVersion(logger, undefined, [
      { name: 'web', fetch: () => Promise.reject(new Error('timeout')) },
      { name: 'repo', fetch: () => Promise.resolve({ version: stale, isLatest: true }) },
    ]),
    stale,
  );
  assert.deepEqual(
    await resolveWaVersion(logger, live, [
      { name: 'web', fetch: () => Promise.resolve({ version: stale, isLatest: false }) },
      { name: 'repo', fetch: () => Promise.reject(new Error('down')) },
    ]),
    live,
  );
  assert.equal(await resolveWaVersion(logger, undefined, []), undefined);
});
