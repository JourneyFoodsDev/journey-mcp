import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import worker from '../worker/index.js';
import { createHttpApp } from '../src/http.js';
import { loadConfig } from '../src/config.js';
import { silentLogger } from '../src/logger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import { MemoryUsageStore } from '../src/policy/usage-store.js';
import { ApiKeyResolver } from '../src/auth/api-key.js';
import { MockData } from './helpers.js';

afterEach(() => {
  delete process.env.OPENAI_APPS_CHALLENGE_TOKEN;
});

describe('OpenAI Apps domain verification', () => {
  it('returns 404 on the Worker when OPENAI_APPS_CHALLENGE_TOKEN is unset', async () => {
    const res = await worker.fetch(new Request('https://mcp.journeyfoods.io/.well-known/openai-apps-challenge'), {});
    expect(res.status).toBe(404);
  });

  it('returns the trimmed Worker token as text/plain when the env var is set', async () => {
    const res = await worker.fetch(new Request('https://mcp.journeyfoods.io/.well-known/openai-apps-challenge'), {
      OPENAI_APPS_CHALLENGE_TOKEN: '  challenge-token-from-portal  ',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('challenge-token-from-portal');
  });

  it('returns 404 on the HTTP server when the token is unset, and the token when set', async () => {
    const app = createHttpApp({
      cfg: loadConfig({ MCP_RESOURCE_URL: 'https://mcp.example.test/mcp' }),
      log: silentLogger,
      data: new MockData(),
      enforcer: new PolicyEnforcer(DEFAULT_POLICY, new MemoryUsageStore()),
      keys: new ApiKeyResolver(undefined, silentLogger),
    });
    const missing = await request(app).get('/.well-known/openai-apps-challenge');
    expect(missing.status).toBe(404);

    process.env.OPENAI_APPS_CHALLENGE_TOKEN = ' http-challenge-token ';
    const present = await request(app).get('/.well-known/openai-apps-challenge');
    expect(present.status).toBe(200);
    expect(present.headers['content-type']).toMatch(/text\/plain/);
    expect(present.text).toBe('http-challenge-token');
  });
});
