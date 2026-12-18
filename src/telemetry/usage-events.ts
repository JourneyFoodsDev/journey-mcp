import { appendFileSync } from 'node:fs';
import type { Logger } from '../logger.js';

/**
 * One structured event per tool call. No arguments, no returned data, no credentials: only who (account id and
 * tier), what (tool, outcome, record counts), how much of the cap is used, which client, and how long it took.
 */
export interface UsageEvent {
  v: 1;
  ts: string;
  account: string;
  tier: string;
  auth: 'oauth' | 'api_key' | 'local' | 'agent';
  /** Workload issuer and agent id when the caller is one agent. Empty for API keys. */
  agent?: string;
  tool: string;
  outcome: 'ok' | 'error' | 'cap_exceeded' | 'rate_limited' | 'not_connected';
  error_code?: string;
  /** New plus repeat records returned, per entity. */
  records: Record<string, number>;
  /** Records held back by the cap on this call. */
  withheld: number;
  /** Highest lifetime cap use across entities after the call, 0-1. */
  cap_used_max: number;
  cap_entity_max?: string;
  client: string;
  client_version?: string;
  user_agent?: string;
  transport: 'stdio' | 'http' | 'worker';
  latency_ms: number;
  /**
   * Worker HTTP status for an auth or quota rejection.
   * Tool results leave this unset: the MCP HTTP response is 200 and `outcome` is the result.
   */
  http_status?: number;
}

export interface UsageSink {
  emit(e: UsageEvent): void | Promise<void>;
}

/** Writes events as structured log lines (stderr in stdio mode); the default everywhere. */
export class LogUsageSink implements UsageSink {
  constructor(private readonly log: Logger) {}
  emit(e: UsageEvent) {
    this.log.info('usage_event', e as unknown as Record<string, unknown>);
  }
}

/** Appends NDJSON to a local file (JOURNEY_USAGE_EVENTS_FILE). For self-hosted Node deployments. */
export class FileUsageSink implements UsageSink {
  constructor(private readonly file: string) {}
  emit(e: UsageEvent) {
    appendFileSync(this.file, JSON.stringify(e) + '\n', { mode: 0o600 });
  }
}

/** Minimal shape of a Cloudflare Analytics Engine dataset binding. */
export interface AnalyticsEngineDataset {
  writeDataPoint(p: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }): void | Promise<void>;
}

/**
 * Positional columns for dataset `journey_mcp_usage` (Worker binding `USAGE_EVENTS`).
 * Admin SQL on dev.journeyfoods.io must use these positions:
 *
 * SELECT
 *   index1 AS account,
 *   blob1 AS tool, blob2 AS tier, blob3 AS outcome, blob4 AS client, blob5 AS auth,
 *   blob6 AS error_code, blob7 AS cap_entity_max, blob8 AS client_version, blob9 AS transport,
 *   blob10 AS agent,
 *   double1 AS latency_ms, double2 AS records_total, double3 AS withheld, double4 AS cap_used_max,
 *   double5 AS product, double6 AS supplier, double7 AS ingredient, double8 AS price_series,
 *   double9 AS lab_result, double10 AS http_status
 * FROM journey_mcp_usage
 *
 * index1 is `acct:…` or `key:` plus a 16-hex hash. It is never an API key, bearer token, or other secret.
 * blob10 names the agent workload when the caller is a per-agent token, and is empty otherwise.
 * double10 is the Worker HTTP status for auth and quota rejections, and 0 for a tool result.
 */
export const USAGE_ANALYTICS_SCHEMA = {
  dataset: 'journey_mcp_usage',
  binding: 'USAGE_EVENTS',
  index1: 'account',
  blobs: ['tool', 'tier', 'outcome', 'client', 'auth', 'error_code', 'cap_entity_max', 'client_version', 'transport', 'agent'],
  doubles: ['latency_ms', 'records_total', 'withheld', 'cap_used_max', 'product', 'supplier', 'ingredient', 'price_series', 'lab_result', 'http_status'],
} as const;

function blob(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').slice(0, 256);
}

function num(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** True when `value` is a credential or a long enough slice of one, including a slice taken before the check. */
export function leaksCredential(value: string, secrets: string[]): boolean {
  const text = value.trim();
  if (!text) return false;
  return secrets.some((secret) => {
    if (!secret) return false;
    return text.includes(secret) || (secret.includes(text) && text.length >= 8);
  });
}

/** A data point for one usage event. Values are the schema above; credentials are not accepted fields. */
export function usageDataPoint(e: UsageEvent): { indexes: string[]; blobs: string[]; doubles: number[] } {
  const r = e.records;
  return {
    indexes: [blob(e.account).slice(0, 96)],
    blobs: [
      blob(e.tool),
      blob(e.tier),
      blob(e.outcome),
      blob(e.client),
      blob(e.auth),
      blob(e.error_code),
      blob(e.cap_entity_max),
      blob(e.client_version),
      blob(e.transport),
      blob(e.agent),
    ],
    doubles: [
      num(e.latency_ms),
      num(Object.values(r).reduce((a, b) => a + b, 0)),
      num(e.withheld),
      num(e.cap_used_max),
      num(r.product ?? 0),
      num(r.supplier ?? 0),
      num(r.ingredient ?? 0),
      num(r.price_series ?? 0),
      num(r.lab_result ?? 0),
      num(e.http_status ?? 0),
    ],
  };
}

export function asAnalyticsDataset(value: unknown): AnalyticsEngineDataset | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (typeof (value as AnalyticsEngineDataset).writeDataPoint !== 'function') return undefined;
  return value as AnalyticsEngineDataset;
}

/** Log (and file) sinks stay. The Analytics Engine binding is added only when it can accept a point. */
export function usageWithAnalytics(base: UsageSink | undefined, dataset: unknown, log?: Logger): UsageSink | undefined {
  const ds = asAnalyticsDataset(dataset);
  if (!ds) return base;
  const analytics = new AnalyticsEngineUsageSink(ds, log);
  return base ? new MultiUsageSink([base, analytics]) : analytics;
}

/** Fire-and-forget. A missing sink or a rejected write never throws. */
export function safeEmit(sink: UsageSink | undefined, event: UsageEvent): void {
  if (!sink) return;
  try {
    const pending = sink.emit(event);
    if (pending && typeof (pending as Promise<void>).then === 'function') {
      void (pending as Promise<void>).catch(() => undefined);
    }
  } catch {
    /* usage recording is best effort */
  }
}

/**
 * Cloudflare Workers Analytics Engine. `writeDataPoint` is synchronous in production and must not
 * reject the tool call when the binding is missing or Analytics Engine fails.
 */
export class AnalyticsEngineUsageSink implements UsageSink {
  constructor(private readonly ds: AnalyticsEngineDataset, private readonly log?: Logger) {}
  emit(e: UsageEvent) {
    let pending: void | Promise<void>;
    try {
      pending = this.ds.writeDataPoint(usageDataPoint(e));
    } catch {
      // Do not log the exception text. Analytics Engine errors can echo the point, and the point must stay out of logs.
      this.log?.warn('usage analytics write failed', { tool: e.tool });
      return;
    }
    if (pending && typeof (pending as Promise<void>).then === 'function') {
      void (pending as Promise<void>).catch(() => {
        this.log?.warn('usage analytics write failed', { tool: e.tool });
      });
    }
  }
}

export class MultiUsageSink implements UsageSink {
  constructor(private readonly sinks: UsageSink[]) {}
  async emit(e: UsageEvent) {
    await Promise.all(this.sinks.map(async (s) => {
      try {
        await s.emit(e);
      } catch {
        /* one sink must not drop the tool call or the other sinks */
      }
    }));
  }
}

const CLIENTS: [RegExp, string][] = [
  [/claude[- ]?code/i, 'Claude Code'],
  [/claude|anthropic/i, 'Claude'],
  [/chatgpt|openai/i, 'ChatGPT'],
  [/cursor/i, 'Cursor'],
  [/windsurf|codeium/i, 'Windsurf'],
  [/vs ?code|visual studio code|copilot/i, 'VS Code'],
  [/perplexity/i, 'Perplexity'],
  [/gemini|google/i, 'Gemini'],
  [/goose/i, 'Goose'],
  [/cline/i, 'Cline'],
  [/zed/i, 'Zed'],
  [/mcp-inspector|inspector/i, 'MCP Inspector'],
  [/n8n/i, 'n8n'],
  [/zapier/i, 'Zapier'],
];

/** Normalizes MCP clientInfo.name and the HTTP user agent into a short client label for reporting. */
export function classifyClient(clientName?: string, userAgent?: string): string {
  for (const src of [clientName, userAgent]) {
    if (!src) continue;
    for (const [re, label] of CLIENTS) if (re.test(src)) return label;
  }
  if (clientName) return clientName.slice(0, 40);
  return userAgent ? 'other' : 'unknown';
}
