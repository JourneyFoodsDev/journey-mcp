#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fingerprint, type Account } from './auth/account.js';
import { AuthError } from './errors.js';
import type { Logger } from './logger.js';
import { buildRuntime } from './runtime.js';
import { createHttpApp } from './http.js';
import { createMcpServer, SERVER_INFO } from './server.js';

const HELP = `journey-mcp: Journey MCP server from Journey Foods (food and CPG supplier, ingredient, commodity and novel ingredient prices)

Usage:
  npx -y @journeyfoods/mcp            Run over stdio (for Claude Desktop, Cursor, VS Code and other MCP clients)
  npx -y @journeyfoods/mcp --http     Run a Streamable HTTP server on HOST:PORT (default 127.0.0.1:3000)
  npx -y @journeyfoods/mcp --help     Show this help
  npx -y @journeyfoods/mcp --version  Show the version

Environment:
  JOURNEY_PRICE_API_KEY   Price feed key (free trial: https://price.journeyfoods.io). Enables price tools.
  JOURNEY_API_KEY         Developer API key (https://dev.journeyfoods.io). Required for ingredient tools.
                          The price feed key is not accepted by the developer API.
  JOURNEY_PRICE_API_BASE_URL   Default https://price.journeyfoods.io (/api/v1/commodities)
  JOURNEY_API_BASE_URL         Default https://devapi.journeyfoods.io (x-api-key)
  JOURNEY_SUPPLIER_API_BASE_URL  No default. Internal backend; a user key is not sent.
                                 Local supplier tools use the hosted server unless this is set.

Hosted server (no install, includes suppliers): https://mcp.journeyfoods.io/mcp
  Authentication is required and is never optional: x-api-key (an active Journey API key) or Authorization: Bearer (OAuth). A request with neither is rejected.
Docs: https://docs.journeyfoods.io
`;

/** The pieces of the runtime stdio startup needs. Tests pass a stub; `main` passes `buildRuntime()`. */
export interface StdioHost {
  cfg: { priceApiKey?: string; apiKey?: string };
  keys: { resolveLocalOperator(key: string): Promise<Account> };
  log: Logger;
}

const MISSING_KEY = 'Set JOURNEY_PRICE_API_KEY (free trial: https://price.journeyfoods.io) or JOURNEY_API_KEY (developer key: https://dev.journeyfoods.io).';

/**
 * Local npx stdio identity. The key is the operator's own environment variable.
 * A timeout, network error, or 5xx from the account endpoint starts the server with that key and does not
 * cache it as a verified account. 401 and 403 still throw so a revoked key does not start.
 * The hosted Worker does not use this path; it calls `resolve()`, which fails closed.
 */
export async function openStdioAccount(rt: StdioHost): Promise<Account> {
  const identityKey = rt.cfg.priceApiKey ?? rt.cfg.apiKey;
  if (!identityKey) throw new AuthError(MISSING_KEY, 'missing_credentials', 401);
  try {
    const resolved = await rt.keys.resolveLocalOperator(identityKey);
    // upstreamApiKey is the developer API key only. The price feed key is a different credential and is not forwarded.
    return { ...resolved, authMethod: 'local', upstreamApiKey: rt.cfg.apiKey };
  } catch (e) {
    if (e instanceof AuthError && e.status < 500) throw e;
    const fp = fingerprint(identityKey.trim());
    rt.log.warn('local api key could not be confirmed at startup; continuing with the process key', { key_fp: fp });
    return {
      id: `key:${fp}`,
      tier: null,
      authMethod: 'local',
      scopes: ['journey:read'],
      upstreamApiKey: rt.cfg.apiKey,
    };
  }
}

function invokedAsCli(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  if (process.argv.includes('--version') || process.argv.includes('-v')) {
    process.stdout.write(`${SERVER_INFO.version}\n`);
    return;
  }
  const rt = buildRuntime();
  const http = process.argv.includes('--http') || process.env.MCP_TRANSPORT === 'http';
  if (http) {
    const app = createHttpApp(rt);
    app.listen(rt.cfg.port, rt.cfg.host, () => rt.log.info('journey mcp listening', { host: rt.cfg.host, port: rt.cfg.port, oauth: Boolean(rt.verifier) }));
    return;
  }
  // Local (npx) mode. Identity is the price-feed account when a price key is configured, so a new key for the
  // same account does not reset caps. Verification failures at boot must not kill the process.
  let account: Account;
  try {
    account = await openStdioAccount(rt);
  } catch (e) {
    if (e instanceof AuthError && e.code === 'missing_credentials') {
      rt.log.error(e.message);
      process.exit(1);
    }
    throw e;
  }
  if (!rt.cfg.apiKey) {
    rt.log.warn('JOURNEY_API_KEY is not set. Ingredient tools need a developer API key from https://dev.journeyfoods.io. Price tools use JOURNEY_PRICE_API_KEY.');
  }
  const server = createMcpServer({ account, data: rt.data, enforcer: rt.enforcer, log: rt.log, usage: rt.usage, transport: 'stdio', billing: rt.billing });
  await server.connect(new StdioServerTransport());
  rt.log.info('journey mcp running on stdio', { account: account.id });
}

if (invokedAsCli()) {
  main().catch((e) => {
    process.stderr.write(`journey-mcp failed to start: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
