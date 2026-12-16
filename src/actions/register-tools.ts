import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { ElicitResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { JourneyError } from '../errors.js';
import type { Credential } from '../api/types.js';
import type { ToolContext } from '../tools.js';
import type { ActionService } from './service.js';
import {
  cancelledBody,
  disabledResult,
  executePrepared,
  listRegistry,
  pendingBody,
  prepareAdd,
  prepareQuotes,
  prepareRegistry,
  prepareSpec,
  prepareWatch,
  writesOn,
  type Prepared,
} from './perform.js';

const notice = z.string().optional().describe('Present when results were limited by the account data access policy.');

const actionOut = {
  status: z.enum(['pending_confirmation', 'executed', 'cancelled']),
  action: z.string(),
  summary: z.string(),
  confirmation_token: z.string().optional().describe('Present when status is pending_confirmation. Pass it to confirm_action.'),
  expires_at: z.string().optional(),
  confirm_with: z.string().optional().describe('The tool that executes a pending action. Always confirm_action.'),
  confirmation: z.enum(['token', 'elicitation']).optional().describe('How the user confirmed an executed action.'),
  preview: z.record(z.unknown()).optional().describe('What will be saved if the user confirms.'),
  result: z.record(z.unknown()).optional().describe('Saved record. Present only after confirmation.'),
  audit_id: z.string().optional().describe('Audit row id. Present only after the action is executed.'),
  notice,
};

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

type Kit = {
  run: <A>(ctx: ToolContext, tool: string, fn: (args: A, ctx: ToolContext) => Promise<CallToolResult>) => (args: A) => Promise<CallToolResult>;
  ok: (structured: Record<string, unknown>) => CallToolResult;
  fail: (e: unknown) => CallToolResult;
  need: (ctx: ToolContext, feature: 'ingredients' | 'labs' | 'products' | 'prices' | 'suppliers') => void;
  cred: (ctx: ToolContext) => Credential;
};

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

async function elicit(server: McpServer, extra: Extra, summary: string): Promise<'accept' | 'decline' | 'cancel' | 'unsupported'> {
  const caps = server.server.getClientCapabilities();
  if (!caps?.elicitation) return 'unsupported';
  try {
    const result = await extra.sendRequest(
      {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: `${summary} Confirm to save it. Nothing is sent to suppliers.`,
          requestedSchema: {
            type: 'object',
            properties: {
              confirm: {
                type: 'boolean',
                title: 'Confirm',
                description: 'Save this action in Journey. Nothing is sent to suppliers.',
              },
            },
            required: ['confirm'],
          },
        },
      } as ServerRequest,
      ElicitResultSchema,
    );
    if (result.action === 'accept' && result.content?.confirm === true) return 'accept';
    if (result.action === 'cancel') return 'cancel';
    return 'decline';
  } catch {
    return 'unsupported';
  }
}

function gate(ctx: ToolContext, actions: ActionService, server: McpServer, kit: Kit, tool: string, prepare: (ctx: ToolContext, cred: Credential) => Promise<Prepared>) {
  return async (args: Record<string, never>, extra: Extra): Promise<CallToolResult> =>
    kit.run(ctx, tool, async (_a, callCtx) => {
      if (!writesOn(callCtx)) return disabledResult();
      const prepared = await prepare(callCtx, kit.cred(callCtx));
      const decision = await elicit(server, extra, prepared.summary);
      if (decision === 'accept') return kit.ok(await executePrepared(callCtx, actions, prepared, 'elicitation', kit.cred(callCtx)) as unknown as Record<string, unknown>);
      if (decision === 'decline' || decision === 'cancel') return kit.ok(cancelledBody(prepared));
      return kit.ok(pendingBody(actions, callCtx.account.id, prepared));
    })(args);
}

export function registerWriteTools(server: McpServer, ctx: ToolContext, actions: ActionService, kit: Kit) {
  const bind = <A extends Record<string, unknown>>(tool: string, prepare: (a: A, ctx: ToolContext, cred: Credential) => Promise<Prepared>) =>
    async (args: A, extra: Extra) => gate(ctx, actions, server, kit, tool, (c, cred) => prepare(args, c, cred))({} as Record<string, never>, extra);

  server.registerTool(
    'request_quotes',
    {
      title: 'Draft quote requests',
      description:
        'Draft quote requests (RFQs) for one ingredient to specific suppliers or to the first N matching suppliers. Saves drafts only after you confirm. Nothing is sent to suppliers. Pass supplier_ids or supplier_count. If the client supports confirmation prompts, Journey asks in the same call. Otherwise call confirm_action with the returned confirmation_token.',
      inputSchema: {
        ingredient: z.string().min(2).max(200).describe('Ingredient to request, e.g. "pea protein"'),
        supplier_ids: z.array(z.string().min(1).max(200)).min(1).max(10).optional().describe('Supplier ids from search_suppliers. One to ten.'),
        supplier_count: z.number().int().min(1).max(10).optional().describe('How many matching suppliers to draft for, when supplier_ids is omitted'),
        quantity: z.string().min(1).max(80).optional().describe('Amount requested, e.g. "1000"'),
        unit: z.string().min(1).max(40).optional().describe('Unit, e.g. "kg"'),
        needed_by: z.string().min(1).max(40).optional().describe('Date wanted, e.g. "2026-06-01"'),
        notes: z.string().min(1).max(1000).optional().describe('Note stored on the draft'),
      },
      outputSchema: actionOut,
      annotations: { title: 'Draft quote requests', ...WRITE },
    },
    bind('request_quotes', async (a, c, cred) => {
      kit.need(c, 'suppliers');
      return prepareQuotes(c, a, cred);
    }),
  );

  server.registerTool(
    'create_watch',
    {
      title: 'Create ingredient watch',
      description:
        'Save a price index watch, a recall watch, or both, on one ingredient. Price data is the government and market price feeds Journey publishes as an index. Nothing is emailed. The watch is saved only after you confirm, either in the client confirmation prompt or by calling confirm_action with the confirmation_token.',
      inputSchema: {
        ingredient: z.string().min(2).max(200).describe('Ingredient name or keyword, e.g. "cocoa"'),
        watch: z.enum(['price', 'recall', 'both']).default('both').describe('What to watch'),
        threshold_pct: z.number().min(0).max(100).optional().describe('Price index move, in percent, that should raise the watch. Used when watch is price or both.'),
      },
      outputSchema: actionOut,
      annotations: { title: 'Create ingredient watch', ...WRITE },
    },
    bind('create_watch', async (a, c, cred) => {
      kit.need(c, 'ingredients');
      return prepareWatch(c, a, cred);
    }),
  );

  server.registerTool(
    'add_to_product',
    {
      title: 'Add ingredient to product',
      description:
        'Add an ingredient to one of your products. Needs a signed-in Journey app account. The product is updated only after you confirm, either in the client confirmation prompt or by calling confirm_action with the confirmation_token.',
      inputSchema: {
        product_id: z.string().regex(/^[a-f0-9]{24}$/i, 'Expected a 24-character Journey product id').describe('Product id from search_products'),
        ingredient_id: z.string().min(1).max(100).optional().describe('Journey ingredient id'),
        ingredient_name: z.string().min(2).max(200).optional().describe('Ingredient name, used when ingredient_id is omitted'),
        percentage: z.number().min(0).max(100).optional().describe('Percent of the formula, 0 to 100'),
      },
      outputSchema: actionOut,
      annotations: { title: 'Add ingredient to product', ...WRITE },
    },
    bind('add_to_product', async (a, c, cred) => {
      kit.need(c, 'products');
      kit.need(c, 'ingredients');
      return prepareAdd(c, a, cred);
    }),
  );

  server.registerTool(
    'draft_spec',
    {
      title: 'Draft ingredient spec',
      description:
        'Draft an ingredient spec from the Journey profile (identity, nutrition per 100 g, allergens, sourcing, quality). Missing facts stay marked not on file. The draft is saved only after you confirm, either in the client confirmation prompt or by calling confirm_action with the confirmation_token. It is not published.',
      inputSchema: {
        ingredient: z.string().min(2).max(200).describe('Ingredient name or keyword'),
        sections: z.array(z.enum(['identity', 'nutrition', 'allergens', 'sourcing', 'quality'])).min(1).max(5).optional().describe('Sections to include. Default is all five.'),
        notes: z.string().max(1000).optional().describe('Note added to the quality section'),
      },
      outputSchema: actionOut,
      annotations: { title: 'Draft ingredient spec', ...WRITE },
    },
    bind('draft_spec', async (a, c, cred) => {
      kit.need(c, 'ingredients');
      return prepareSpec(c, a, cred);
    }),
  );

  server.registerTool(
    'list_actions',
    {
      title: 'List Journey actions',
      description: 'List the 12 Journey catalog actions (ingredient, supplier, product, nutrition, sustainability, and scans). This does not run them. Use execute_action to run one after confirmation.',
      inputSchema: {},
      outputSchema: {
        actions: z.array(z.object({
          id: z.string(),
          name: z.string(),
          capability: z.string(),
          description: z.string(),
          inputs: z.array(z.object({ key: z.string(), label: z.string(), required: z.boolean() })),
        })),
        returned: z.number().int(),
      },
      annotations: { title: 'List Journey actions', ...READ_ONLY },
    },
    kit.run(ctx, 'list_actions', async () => kit.ok(listRegistry() as unknown as Record<string, unknown>)),
  );

  server.registerTool(
    'execute_action',
    {
      title: 'Run a catalog action',
      description:
        'Run one action from list_actions. The same confirmation and plan checks as the write tools apply: the first call returns a pending confirmation_token and summary, and confirm_action runs it. If the client supports confirmation prompts, Journey asks in the same call. Catalog actions read Journey data. They do not email suppliers.',
      inputSchema: {
        action_id: z.string().min(3).max(80).describe('Action id from list_actions, e.g. "ingredient.search"'),
        input: z.record(z.unknown()).optional().describe('Action inputs, such as { "name": "oat" } or { "id": "..." }'),
      },
      outputSchema: actionOut,
      annotations: { title: 'Run a catalog action', ...WRITE },
    },
    bind('execute_action', async (a, c) => {
      if (!writesOn(c)) throw new JourneyError('Write tools are switched off on this server (JOURNEY_WRITE_TOOLS=off). Nothing was saved.', 'writes_disabled', 403);
      await c.enforcer.assertAction(c.account, 'registry_execute');
      return prepareRegistry(c, { action_id: a.action_id, input: a.input });
    }),
  );

  server.registerTool(
    'confirm_action',
    {
      title: 'Confirm a pending action',
      description:
        'Execute a pending Journey action after the user has confirmed it. Pass the confirmation_token from request_quotes, create_watch, add_to_product, draft_spec, or execute_action. The token is single use, bound to this account, and expires. Plan limits are checked again. Every executed action is written to the audit log. This does not send email to suppliers. Quote requests stay drafts.',
      inputSchema: {
        confirmation_token: z.string().min(20).max(8000).describe('Token from a pending_confirmation result'),
      },
      outputSchema: actionOut,
      annotations: { title: 'Confirm a pending action', ...WRITE },
    },
    async (a: { confirmation_token: string }) =>
      kit.run(ctx, 'confirm_action', async (_a, callCtx) => {
        if (!writesOn(callCtx)) return disabledResult();
        const pending = actions.take(callCtx.account.id, a.confirmation_token);
        const prepared: Prepared = { action: pending.action, summary: pending.summary, args: pending.args ?? {} };
        try {
          const executed = await executePrepared(callCtx, actions, prepared, 'token', kit.cred(callCtx));
          actions.consume(pending.jti);
          return kit.ok(executed as unknown as Record<string, unknown>);
        } catch (e) {
          throw e;
        }
      })(a),
  );
}
