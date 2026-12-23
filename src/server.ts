import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { hasWriteAccess } from './auth/scopes.js';
import { registerTools, type ToolContext } from './tools.js';
import { SERVER_DESCRIPTION, SERVER_ICON, SERVER_VERSION, WEBSITE_URL } from './metadata.js';

export const SERVER_INFO = {
  name: 'journey-ai',
  title: 'Journey',
  version: SERVER_VERSION,
  websiteUrl: WEBSITE_URL,
  description: SERVER_DESCRIPTION,
  icons: [SERVER_ICON],
};

export const INSTRUCTIONS =
  'Journey is read-only food and CPG supply chain data: suppliers, ingredients, commodity and novel ingredient prices, your own Journey products and Journey Labs verification. ' +
  'Start with search_suppliers, search_ingredients or list_price_series. Usage counts toward the account lifetime data limits. When a limit is reached, the tool states that limit.';

const WRITE_INSTRUCTIONS =
  'This company key can propose Journey Foods writes: request_quotes, create_watch, and add_to_product. ' +
  'Each write returns a pending confirmation. Nothing changes until a person confirms it in the Journey app. ' +
  'A quote request stays a draft and is not sent. Read tools still count toward the account data limits.';

/** One MCP server per authenticated account context (stateless HTTP creates one per request). */
export function createMcpServer(ctx: ToolContext): McpServer {
  const writes = Boolean(!ctx.publicReadOnly && ctx.account.companyId && hasWriteAccess(ctx.account.scopes));
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: {}, logging: {} }, instructions: writes ? WRITE_INSTRUCTIONS : INSTRUCTIONS });
  const outer = ctx.client;
  registerTools(server, Object.create(ctx, {
    // MCP clientInfo from initialize when this server saw it (stdio, stateful), else the HTTP user agent.
    client: {
      value: () => {
        const info = server.server.getClientVersion();
        const o = outer?.() ?? {};
        return { name: info?.name ?? o.name, version: info?.version ?? o.version, userAgent: o.userAgent };
      },
    },
  }) as ToolContext);
  return server;
}
