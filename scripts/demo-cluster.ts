/**
 * `npm run demo:cluster`: shows how the split bot shares work, on this computer in about 20 seconds.
 * Real: the gateway's queue, the workers' loop and the HTTP between them. Simulated: WhatsApp, the AI's answers
 * (a short wait) and Kubernetes (starting the second worker). No keys, no login, nothing leaves this computer.
 */
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { startJobServer } from '../src/adapters/jobs/job-server.js';
import { JobWorker } from '../src/adapters/jobs/job-worker.js';
import { ModelHealth } from '../src/adapters/llm/gemini/gemini-models.js';
import { QuotaTracker } from '../src/adapters/llm/gemini/gemini-quota.js';
import type { Logger } from '../src/core/types.js';
import { GatewayUsage, WorkerUsage } from '../src/services/jobs/ai-usage.js';
import { JobQueue } from '../src/services/jobs/job-queue.js';

const PER_WORKER = 3; // the same as workers.concurrency in the Helm chart
const quiet = () => undefined;
const logger: Logger = { debug: quiet, info: quiet, warn: quiet, error: quiet };
const ai = () => ({ quota: new QuotaTracker(), health: new ModelHealth() });
const started = Date.now();
const say = (who: string, text: string) => {
  console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${who.padEnd(9)} ${text}`);
};

const queue = new JobQueue();
const server = startJobServer({
  host: '127.0.0.1',
  port: 0,
  token: 'demo',
  queue,
  usage: new GatewayUsage(ai()),
  logger,
});
await new Promise((resolve) => server.once('listening', resolve));
const gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

function startWorker(name: string): JobWorker {
  const worker = new JobWorker({
    name,
    gatewayUrl,
    token: 'demo',
    concurrency: PER_WORKER,
    usage: new WorkerUsage(ai()),
    logger,
    run: async (job) => {
      const question = job.kind === 'ask' ? job.input.question : job.kind;
      say(name, `takes   "${question}"`);
      await sleep(2_500);
      return { answer: `answered by ${name}`, files: [], turns: [] };
    },
  });
  worker.start();
  say(name, 'started');
  return worker;
}

async function message(question: string): Promise<void> {
  say('gateway', `WhatsApp message "${question}" goes in the queue (${queue.open + 1} open)`);
  const { answer } = await queue.submit('ask', { question, turns: [] });
  say('gateway', `sends the reply to "${question}" (${answer})`);
}

say('gateway', 'started: holds the one WhatsApp connection, the queue and the chat memory');
const workers = [startWorker('worker-1')];

console.log('\n--- Normal traffic: one worker is enough ---');
await Promise.all([message('price of gold?'), message('what moved Nvidia today?')]);

console.log(`\n--- High traffic: more than ${PER_WORKER} open questions, so a second worker starts ---`);
const rush = Array.from({ length: 8 }, (_, i) => message(`question ${i + 1}`));
await sleep(1_000); // in the cluster: Prometheus, then KEDA, then a new pod (longer than this)
if (Math.ceil(queue.open / PER_WORKER) > workers.length) workers.push(startWorker('worker-2'));
await Promise.all(rush);

console.log('\n--- Quiet again: the second worker stops, WhatsApp stays connected ---');
await workers.pop()?.stop();
say('worker-2', 'stopped');
await message('thanks, and in euros?');

await Promise.all(workers.map((worker) => worker.stop()));
server.closeAllConnections();
server.close();
