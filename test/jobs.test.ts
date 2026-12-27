/** The split bot: one gateway with the queue and the memory, and workers that answer (BOT_ROLE=gateway / worker). */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { decode, encode, jobsToken } from '../src/adapters/jobs/job-protocol.js';
import { startJobServer } from '../src/adapters/jobs/job-server.js';
import { JobWorker, type JobWorkerOptions } from '../src/adapters/jobs/job-worker.js';
import { ModelHealth } from '../src/adapters/llm/gemini/gemini-models.js';
import { QuotaTracker } from '../src/adapters/llm/gemini/gemini-quota.js';
import { createContainer } from '../src/app/container.js';
import { JOBS } from '../src/config/constants.js';
import { configProblems } from '../src/config/env.js';
import { AiProviderError, UserInputError } from '../src/core/errors.js';
import { GatewayUsage, WorkerUsage, type AiState } from '../src/services/jobs/ai-usage.js';
import { RemoteBrain, createJobRunner } from '../src/services/jobs/brain.js';
import { JobQueue } from '../src/services/jobs/job-queue.js';
import type { LeasedJob } from '../src/services/jobs/job-types.js';
import { ConversationHistory } from '../src/services/conversation/history.js';
import { makeConfig, reply, silentLogger } from './helpers.js';

const aiState = (): AiState => ({
  quota: new QuotaTracker({ flash: { rpm: 5, rpd: 20 } }),
  health: new ModelHealth(),
});
const ask = (question: string) => ({ question, turns: [] });
const done = (answer: string) => ({ answer, files: [], turns: [] });
const questionOf = (job: LeasedJob) => (job.kind === 'ask' ? job.input.question : job.kind);

async function gateway(t: TestContext, ai = aiState(), pollMs = 200) {
  const queue = new JobQueue();
  const server = startJobServer({
    host: '127.0.0.1',
    port: 0,
    token: 'secret',
    queue,
    usage: new GatewayUsage(ai),
    logger: silentLogger,
    pollMs,
  });
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker = (name: string, run: JobWorkerOptions['run'], extra: Partial<JobWorkerOptions> = {}) => {
    const w = new JobWorker({
      name,
      gatewayUrl: url,
      token: 'secret',
      concurrency: 1,
      run,
      usage: new WorkerUsage(aiState()),
      logger: silentLogger,
      retryMs: 20,
      ...extra,
    });
    t.after(() => w.stop());
    w.start();
    return w;
  };
  return { queue, worker, url, ai };
}

test('two workers share the questions, and every question is answered exactly once', async (t) => {
  const { queue, worker } = await gateway(t);
  const answeredBy = new Map<string, string[]>();
  const run = (name: string) => async (job: LeasedJob) => {
    const question = questionOf(job);
    answeredBy.set(question, [...(answeredBy.get(question) ?? []), name]);
    await sleep(30);
    return done(`answer to ${question}`);
  };
  worker('worker-1', run('worker-1'));
  worker('worker-2', run('worker-2'));

  const questions = Array.from({ length: 8 }, (_, i) => `q${i}`);
  const answers = await Promise.all(questions.map((q) => queue.submit('ask', ask(q))));
  assert.deepEqual(
    answers.map((a) => a.answer),
    questions.map((q) => `answer to ${q}`),
  );
  assert.ok([...answeredBy.values()].every((workers) => workers.length === 1));
  assert.deepEqual(new Set([...answeredBy.values()].flat()), new Set(['worker-1', 'worker-2']));
  assert.equal(queue.open, 0);
});

test('a worker that dies loses its job to another one, and its late result is ignored', async () => {
  let now = 0;
  const queue = new JobQueue({ now: () => now });
  const answer = queue.submit('ask', ask('q'));
  const first = queue.lease('dead')!;
  assert.equal(queue.lease('other'), null, 'a leased job is not handed out twice');
  now += JOBS.leaseMs;
  const second = queue.lease('other')!;
  assert.equal(second.id, first.id);
  assert.equal(queue.renew(first.id, 'dead'), false);
  assert.equal(queue.complete(first.id, 'dead', { ok: true, value: done('late') }), false);
  assert.equal(queue.complete(second.id, 'other', { ok: true, value: done('good') }), true);
  assert.equal((await answer).answer, 'good');
});

test('a worker that keeps renewing keeps a long job', () => {
  let now = 0;
  const queue = new JobQueue({ now: () => now });
  queue.submit('ask', ask('long video')).catch(() => undefined);
  const job = queue.lease('w')!;
  for (let i = 0; i < 10; i++) {
    now += JOBS.renewMs;
    queue.sweep();
    assert.equal(queue.renew(job.id, 'w'), true);
  }
});

test('with no worker, or workers that keep dying, the user gets a clear message instead of silence', async () => {
  let now = 0;
  const queue = new JobQueue({ now: () => now });
  const waiting = assert.rejects(queue.submit('ask', ask('q')), UserInputError);
  now += JOBS.maxWaitMs;
  queue.sweep();
  await waiting;

  const crashing = assert.rejects(queue.submit('ask', ask('q')), UserInputError);
  for (let i = 0; i < JOBS.maxAttempts; i++) {
    assert.ok(queue.lease(`w${i}`));
    now += JOBS.leaseMs;
    queue.sweep();
  }
  await crashing;
  assert.equal(queue.open, 0);
});

test('a job handed to a worker whose connection just closed goes back in line', () => {
  const queue = new JobQueue();
  queue.submit('ask', ask('q')).catch(() => undefined);
  const job = queue.lease('gone')!;
  queue.release(job.id, 'gone');
  assert.equal(queue.lease('next')?.id, job.id);
});

test('a stopping worker finishes its question and takes no new one', async (t) => {
  const { queue, worker } = await gateway(t);
  let runs = 0;
  const w = worker('w', async () => {
    runs += 1;
    await sleep(60);
    return done('finished');
  });
  const first = queue.submit('ask', ask('a'));
  while (!runs) await sleep(5);
  const second = queue.submit('ask', ask('b'));
  second.catch(() => undefined);
  await w.stop();
  assert.equal((await first).answer, 'finished');
  assert.equal(runs, 1);
  assert.equal(queue.waiting, 1);
});

test('a new worker is ready at once, also when there is nothing to do', async (t) => {
  const { worker } = await gateway(t, aiState(), 10_000);
  const w = worker('w', async () => done(''));
  const started = Date.now();
  while (!w.isConnected && Date.now() - started < 2_000) await sleep(5);
  assert.ok(w.isConnected);
});

test('errors keep their meaning between pods', async (t) => {
  const { queue, worker } = await gateway(t);
  const errors: Error[] = [new AiProviderError('quota', 'gemini', 429), new UserInputError('bad picture')];
  worker('w', async () => {
    throw errors.shift()!;
  });
  await assert.rejects(queue.submit('ask', ask('a')), (e) => e instanceof AiProviderError && e.status === 429);
  await assert.rejects(
    queue.submit('ask', ask('b')),
    (e) => e instanceof UserInputError && e.message === 'bad picture',
  );
});

test('only workers with the right token get in', async (t) => {
  const { url, queue } = await gateway(t);
  queue.submit('ask', ask('private')).catch(() => undefined);
  const response = await fetch(`${url}/jobs/lease`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 401);
  assert.equal(queue.waiting, 1);
  const a = makeConfig({ LLM_API_KEY: 'a' });
  assert.equal(jobsToken(a), jobsToken(makeConfig({ LLM_API_KEY: 'a' })));
  assert.notEqual(jobsToken(a), jobsToken(makeConfig({ LLM_API_KEY: 'b' })));
});

test('files and dates survive the trip', () => {
  const value = { files: [{ data: new Uint8Array([0, 255, 7]) }], takenAt: new Date(5), none: null, n: 1.5 };
  assert.deepEqual(decode(encode(value)), value);
  assert.deepEqual(decode(encode({ data: Buffer.from('hi') })), { data: new Uint8Array([104, 105]) });
});

test('any worker can continue a chat: the gateway keeps the memory and sends it along', async (t) => {
  const { queue, worker } = await gateway(t);
  const requests: any[] = [];
  const newWorker = (name: string) => {
    const app = createContainer(makeConfig({ ROUTER_RATING: 'heuristic' }), silentLogger, {
      memoryHealth: true,
      openAIClient: {
        chat: {
          completions: {
            create: async (params: any) => {
              requests.push(params);
              return reply({ content: `answer ${requests.length}` });
            },
          },
        },
      },
    });
    return worker(name, createJobRunner(app));
  };
  const history = new ConversationHistory(6);
  const brain = new RemoteBrain(queue, history);

  const first = newWorker('worker-1');
  assert.equal(await brain.ask('chat', 'price of gold?', { senderName: 'Dana' }), 'answer 1');
  await first.stop();
  newWorker('worker-2');
  assert.equal(await brain.ask('chat', 'and in euros?'), 'answer 2');

  const contents = requests[1].messages.map((m: any) => m.content).slice(1);
  assert.deepEqual(contents, ['Dana: price of gold?', 'answer 1', 'and in euros?']);
  assert.equal(history.get('chat').length, 4);
});

test('workers see the free AI quota as one: the gateway adds up what each of them used', () => {
  const shared = aiState();
  const total = new GatewayUsage(shared);
  const [a, b] = [aiState(), aiState()];
  const [usageA, usageB] = [new WorkerUsage(a), new WorkerUsage(b)];
  for (let i = 0; i < 12; i++) a.quota.record('flash');
  for (let i = 0; i < 8; i++) b.quota.record('flash');
  b.health.rest('slow-model', 'busy');

  const lost = usageA.take();
  usageA.failed(lost); // never arrived: reported again
  usageA.apply(total.exchange(usageA.take()));
  usageB.apply(total.exchange(usageB.take()));
  usageA.apply(total.exchange(usageA.take()));
  assert.equal(shared.quota.left('flash'), 0);
  assert.equal(a.quota.left('flash'), 0);
  assert.equal(b.quota.left('flash'), 0);
  assert.ok(a.health.isResting('slow-model'));

  const odd = { day: a.quota.snapshot().day, counts: { 'x\ny': 3, flash: 'many' }, resting: { m: null } } as any;
  assert.deepEqual(Object.keys(total.exchange(odd).counts), ['flash'], 'odd values never reach the state files');

  const report = usageA.take();
  a.quota.record('other'); // used while the report is on its way
  usageA.apply(total.exchange(report));
  assert.deepEqual(usageA.take().counts, { other: 1 });
});

test('the bot is not split unless asked, and a worker needs to know its gateway', () => {
  assert.equal(makeConfig().role, 'all');
  assert.equal(configProblems(makeConfig({ BOT_ROLE: 'worker' })).length, 1);
  assert.deepEqual(configProblems(makeConfig({ BOT_ROLE: 'worker', GATEWAY_URL: 'http://wfb-gateway:9465' })), []);
});
