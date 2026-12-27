/**
 * Prometheus metrics, hand-rolled to avoid a new dependency for a handful of series.
 * Only low-cardinality labels are used: never phone numbers, chat ids, message content or secrets.
 */

type Labels = Readonly<Record<string, string>>;

interface CounterSeries {
  help: string;
  values: Map<string, { labels: Labels; value: number }>;
}

interface GaugeSeries {
  help: string;
  values: Map<string, { labels: Labels; value: number }>;
}

interface HistogramSeries {
  help: string;
  buckets: readonly number[];
  values: Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>;
}

const LATENCY_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60] as const;

const counters = new Map<string, CounterSeries>();
const gauges = new Map<string, GaugeSeries>();
const histograms = new Map<string, HistogramSeries>();
const startedAt = Date.now();

function keyOf(labels: Labels): string {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
}

function escapeLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

function formatLabels(labels: Labels): string {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return '';
  return `{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(',')}}`;
}

function counter(name: string, help: string): CounterSeries {
  let series = counters.get(name);
  if (!series) {
    series = { help, values: new Map() };
    counters.set(name, series);
  }
  return series;
}

function gauge(name: string, help: string): GaugeSeries {
  let series = gauges.get(name);
  if (!series) {
    series = { help, values: new Map() };
    gauges.set(name, series);
  }
  return series;
}

function histogram(name: string, help: string): HistogramSeries {
  let series = histograms.get(name);
  if (!series) {
    series = { help, buckets: LATENCY_BUCKETS, values: new Map() };
    histograms.set(name, series);
  }
  return series;
}

export function incrementCounter(name: string, help: string, labels: Labels = {}, by = 1): void {
  const series = counter(name, help);
  const key = keyOf(labels);
  const existing = series.values.get(key);
  if (existing) existing.value += by;
  else series.values.set(key, { labels, value: by });
}

export function setGauge(name: string, help: string, value: number, labels: Labels = {}): void {
  gauge(name, help).values.set(keyOf(labels), { labels, value });
}

export function observeHistogram(name: string, help: string, seconds: number, labels: Labels = {}): void {
  const series = histogram(name, help);
  const key = keyOf(labels);
  let entry = series.values.get(key);
  if (!entry) {
    entry = { labels, counts: series.buckets.map(() => 0), sum: 0, count: 0 };
    series.values.set(key, entry);
  }
  entry.sum += seconds;
  entry.count += 1;
  series.buckets.forEach((bucket, i) => {
    if (seconds <= bucket) entry.counts[i] = (entry.counts[i] ?? 0) + 1;
  });
}

/** Domain helpers, so call sites stay one line and label values stay consistent. */
export const metrics = {
  whatsappConnected(connected: boolean): void {
    setGauge('whatsapp_connected', '1 while the bot is connected to WhatsApp, 0 otherwise.', connected ? 1 : 0);
  },
  whatsappReconnect(): void {
    incrementCounter('whatsapp_reconnects_total', 'WhatsApp reconnect attempts after a disconnect.');
  },
  whatsappDisconnect(reason: 'logged_out' | 'replaced' | 'other'): void {
    incrementCounter('whatsapp_disconnects_total', 'WhatsApp disconnections by reason.', { reason });
    if (reason === 'logged_out')
      incrementCounter('whatsapp_logouts_total', 'Times WhatsApp logged the bot out (a person must re-link it).');
  },
  messageHandled(result: 'success' | 'error', seconds: number): void {
    incrementCounter('bot_messages_handled_total', 'Incoming WhatsApp messages processed, by result.', { result });
    if (result === 'error') incrementCounter('bot_message_errors_total', 'Incoming messages that failed handling.');
    observeHistogram('bot_message_handling_seconds', 'Time to handle an incoming WhatsApp message.', seconds, {
      result,
    });
  },
  messageError(): void {
    incrementCounter('bot_message_errors_total', 'Incoming messages that failed handling.');
  },
  jobsOpen(open: number, waiting: number): void {
    setGauge('bot_jobs_open', 'Questions being answered or waiting for a worker (drives the worker autoscaler).', open);
    setGauge('bot_jobs_waiting', 'Questions no worker has taken yet.', waiting);
  },
  jobFinished(kind: string, result: 'success' | 'error' | 'abandoned', seconds: number): void {
    incrementCounter('bot_jobs_total', 'Work done by the workers, by kind and result.', { kind, result });
    observeHistogram('bot_job_seconds', 'Time from queueing a job to its result.', seconds, { kind });
  },
  workersConnected(count: number): void {
    setGauge('bot_workers_connected', 'Workers the gateway heard from in the last minute.', count);
  },
  providerRequest(kind: 'ai' | 'http', provider: string, result: 'success' | 'error' | 'cache'): void {
    incrementCounter('bot_provider_requests_total', 'Requests to AI and HTTP data providers, by result.', {
      kind,
      provider,
      result,
    });
  },
};

/** Renders every series in Prometheus text exposition format, plus process defaults sampled at scrape time. */
export function renderMetrics(): string {
  const lines: string[] = [];
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  setGauge('bot_up', '1 while the bot process is running.', 1);
  setGauge('bot_uptime_seconds', 'Seconds since the bot process started.', (Date.now() - startedAt) / 1000);
  setGauge('bot_start_time_seconds', 'Unix time the bot process started.', startedAt / 1000);
  setGauge('process_resident_memory_bytes', 'Resident memory of the bot process in bytes.', memory.rss);
  setGauge('nodejs_heap_used_bytes', 'V8 heap used by the bot process in bytes.', memory.heapUsed);
  setGauge('nodejs_heap_total_bytes', 'V8 heap total of the bot process in bytes.', memory.heapTotal);
  setGauge(
    'process_cpu_seconds_total',
    'CPU time used by the bot process in seconds.',
    (cpu.user + cpu.system) / 1_000_000,
  );

  for (const [name, series] of [...counters].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`# HELP ${name} ${series.help}`, `# TYPE ${name} counter`);
    for (const { labels, value } of series.values.values()) lines.push(`${name}${formatLabels(labels)} ${value}`);
  }
  for (const [name, series] of [...gauges].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`# HELP ${name} ${series.help}`, `# TYPE ${name} gauge`);
    for (const { labels, value } of series.values.values()) lines.push(`${name}${formatLabels(labels)} ${value}`);
  }
  for (const [name, series] of [...histograms].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`# HELP ${name} ${series.help}`, `# TYPE ${name} histogram`);
    for (const entry of series.values.values()) {
      series.buckets.forEach((bucket, i) => {
        lines.push(`${name}_bucket${formatLabels({ ...entry.labels, le: String(bucket) })} ${entry.counts[i] ?? 0}`);
      });
      lines.push(`${name}_bucket${formatLabels({ ...entry.labels, le: '+Inf' })} ${entry.count}`);
      lines.push(`${name}_sum${formatLabels(entry.labels)} ${entry.sum}`);
      lines.push(`${name}_count${formatLabels(entry.labels)} ${entry.count}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Test hook: forget every recorded series. */
export function resetMetrics(): void {
  counters.clear();
  gauges.clear();
  histograms.clear();
}
