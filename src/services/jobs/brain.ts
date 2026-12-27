/** The heavy part of the bot (AI and pictures): done in this process, or handed to the workers. */
import type { ChatAgent } from '../agent/chat-agent.js';
import type { DashboardBuilder, Summarizer } from '../commands/command-router.js';
import type { ConversationHistory } from '../conversation/history.js';
import type { Assistant } from '../messaging/message-handler.js';
import type { MarketSummaryResult, MarketSummaryService } from '../summary/market-summary.js';
import type { JobQueue } from './job-queue.js';
import type { JobRequest, LeasedJob } from './job-types.js';

export interface Brain extends Assistant, Summarizer, DashboardBuilder {
  build(language: string): Promise<MarketSummaryResult>;
}

/** The gateway's side: puts the work in the queue, and keeps the chat memory here so workers can come and go. */
export class RemoteBrain implements Brain {
  constructor(
    private readonly queue: JobQueue,
    private readonly history: ConversationHistory,
  ) {}

  async ask(...[chatId, question, options = {}]: Parameters<Assistant['ask']>): Promise<string> {
    const { senderName, forceTool, images, files } = options;
    const result = await this.queue.submit('ask', {
      question,
      turns: this.history.get(chatId),
      senderName,
      forceTool,
      images,
    });
    files?.push(...result.files);
    const [user, assistant] = result.turns;
    if (user && assistant) this.history.add(chatId, user.content, assistant.content);
    return result.answer;
  }

  summarize(input: Parameters<Summarizer['summarize']>[0]): Promise<string> {
    return this.queue.submit('briefing', input);
  }

  build(language: string): Promise<MarketSummaryResult> {
    return this.queue.submit('dashboard', { language });
  }
}

export interface JobRunnerDeps {
  agent: Pick<ChatAgent, 'ask' | 'summarize'>;
  dashboard: Pick<MarketSummaryService, 'build'>;
  /** The history `agent` reads. The runner fills it for the length of one job. */
  history: ConversationHistory;
}

/** The worker's side: does one job. */
export function createJobRunner({ agent, dashboard, history }: JobRunnerDeps): (job: LeasedJob) => Promise<unknown> {
  const run = async (id: string, job: JobRequest): Promise<unknown> => {
    switch (job.kind) {
      case 'ask': {
        const { question, turns, senderName, forceTool, images } = job.input;
        const files: NonNullable<Parameters<Assistant['ask']>[2]>['files'] = [];
        // The job id stands in for the chat, so two questions from one chat can't mix up their memory.
        history.set(id, turns);
        try {
          const answer = await agent.ask(id, question, { senderName, forceTool, images, files });
          const after = history.get(id);
          return { answer, files, turns: after === turns ? [] : after.slice(-2) };
        } finally {
          history.clear(id);
        }
      }
      case 'dashboard':
        return dashboard.build(job.input.language);
      case 'briefing':
        return agent.summarize(job.input);
      default:
        // A newer gateway may send a kind this worker doesn't know yet (during a deploy).
        throw new Error('Unknown kind of job');
    }
  };
  return (job) => run(job.id, job);
}
