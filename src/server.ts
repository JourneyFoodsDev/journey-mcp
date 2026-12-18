import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools, type ToolContext } from './tools.js';
import { SERVER_DESCRIPTION, SERVER_ICON, SERVER_VERSION, WEBSITE_URL } from './metadata.js';

export const SERVER_INFO = {
  name: 'journey-ai',
  title: 'Journey Foods',
  version: SERVER_VERSION,
  websiteUrl: WEBSITE_URL,
  description: SERVER_DESCRIPTION,
  icons: [SERVER_ICON],
};

export const INSTRUCTIONS =
  'Journey Foods is read-only food and CPG supply chain data: suppliers, ingredients, commodity and novel ingredient prices, your own Journey products and Journey Labs verification. ' +
  'Start with search_suppliers, search_ingredients or list_price_series. Usage counts toward the account lifetime data limits. When a limit is reached, the tool states that limit.';

/** One MCP server per authenticated account context (stateless HTTP creates one per request). */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: {}, logging: {} }, instructions: INSTRUCTIONS });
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
