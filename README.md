# Journey MCP server: food and CPG supplier, ingredient, commodity and novel ingredient price data for AI agents

[![Journey MCP server](https://mcprush.com/badge/journey-ai-mcp/card.svg)](https://mcprush.com/to/journey-ai-mcp?ref=badge)

**Journey** is the official [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server from [Journey Foods](https://journeyfoods.io). It gives AI agents and assistants such as Claude, ChatGPT, Cursor, VS Code and Perplexity read-only access to Journey's food and CPG data: supplier search and comparison, ingredient nutrition and sustainability profiles, commodity and novel ingredient prices with history and forecasts, Journey Labs verified test results, and (for signed-in customers) your own product formulations.

- Hosted server: `https://mcp.journeyfoods.io/mcp` (Streamable HTTP)
- Hosted OAuth: `https://mcp.journeyfoods.io/.well-known/oauth-authorization-server` (Dynamic Client Registration at `/register`, sign-in at `/authorize`)
- mcprush Protected Gateway: `https://mcp.journeyfoods.io/mcprush/mcp` (Streamable HTTP, `x-mcprush-token`)
- Local package: `npx -y @journeyfoods/mcp` (stdio)
- Docs: [docs.journeyfoods.io](https://docs.journeyfoods.io) · Website: [journeyfoods.io](https://journeyfoods.io)

Read tools stay available with a read key. Write tools (`request_quotes`, `create_watch`, `add_to_product`, `draft_spec`) appear only for a company-scoped key with `journey:write`. Each write returns a pending confirmation and does not change data until a person confirms it in the Journey app. A quote request is a draft and is not sent. The anonymous public preview at `https://journeylabs.tech/mcp` does not offer write tools. Authentication is required and is never optional. Every `POST /mcp` JSON-RPC method, including `initialize`, `tools/list`, and `tools/call`, requires an active Journey API key in the `x-api-key` header, or an OAuth Bearer token (`Authorization: Bearer`) from `/oauth/sign-in` issued only after Journey has confirmed that key. A request with missing or invalid credentials is rejected with HTTP 401. `/.well-known/*` and `/healthz` stay public and return no supplier, price, ingredient, product, or lab records.

### mcprush Protected Gateway

`POST /mcprush/mcp` is a separate Streamable HTTP endpoint for mcprush hourly listing scans. It skips OAuth. The Worker compares `x-mcprush-token` with the Worker secret `MCPRUSH_TOKEN` using a timing-safe check and fails closed with HTTP 401 and a JSON-RPC error when the secret or header is missing or invalid. `/mcp` does not accept `x-mcprush-token`. Existing `x-api-key` and OAuth on `https://mcp.journeyfoods.io/mcp` are unchanged.

The gateway never forwards buyer identity or `Authorization`. Upstream Journey calls use the Worker secret `MCPRUSH_JOURNEY_API_KEY`. If that secret is unset, the gateway returns HTTP 503 and no data. Only Journey master/public read tools are listed and callable. Write tools and company product tools (`search_products`, `get_product`, `request_quotes`, `create_watch`, `add_to_product`, `draft_spec`) are excluded. Each request is aborted at 42 seconds, and the response body is capped at 256 KiB (262,144 bytes).

Set the secrets on the Worker; do not put them in `worker/wrangler.jsonc`. Existing Secrets Store bindings in that file stay as they are.

```bash
npx wrangler secret put MCPRUSH_TOKEN --config worker/wrangler.jsonc
npx wrangler secret put MCPRUSH_JOURNEY_API_KEY --config worker/wrangler.jsonc
```

Local Wrangler placeholders are in [`.dev.vars.example`](.dev.vars.example).

## Get an API key

Get a free trial key at [price.journeyfoods.io](https://price.journeyfoods.io). Developer API keys for ingredient data are at [dev.journeyfoods.io](https://dev.journeyfoods.io).

## Setup

You can use the hosted server (nothing to install) or run the package locally with `npx`. Ready-made configs are in [`examples/`](examples).

### Claude (claude.ai and Claude Desktop)
- **Hosted:** Settings → Connectors → Add custom connector. Use the URL `https://mcp.journeyfoods.io/mcp`. Claude can sign in with OAuth, or you can send your key in the `x-api-key` header.
- **Local (Claude Desktop):** add [`examples/claude-desktop.json`](examples/claude-desktop.json) to `claude_desktop_config.json`, then restart Claude. That block sets `JOURNEY_PRICE_API_KEY` (price tools; base `https://price.journeyfoods.io`). Add `JOURNEY_API_KEY` from [dev.journeyfoods.io](https://dev.journeyfoods.io) in the same `env` object for ingredient tools (base `https://devapi.journeyfoods.io`). Supplier tools use the hosted server unless you set `JOURNEY_SUPPLIER_API_BASE_URL`.

### Claude Code
```bash
claude mcp add --transport http journey https://mcp.journeyfoods.io/mcp --header "x-api-key: YOUR_JOURNEY_API_KEY"
```

### ChatGPT
Open `https://mcp.journeyfoods.io/oauth/sign-in` and submit a Journey API key. The server checks that key with Journey before it issues a bearer token. An unknown or inactive key is rejected and no session is created. The session does not store the key. Developer clients can send the same key in the `x-api-key` header on `https://mcp.journeyfoods.io/mcp`; ingredient tools need that header because the developer API only accepts it. A made-up key is rejected before any supplier or price call.

### Cursor
Add [`examples/cursor-mcp.json`](examples/cursor-mcp.json) to `.cursor/mcp.json` (hosted). For local use, use the `npx` block from the Claude Desktop example.

### VS Code
Add [`examples/vscode-mcp.json`](examples/vscode-mcp.json) to `.vscode/mcp.json`. VS Code asks for your key and keeps it out of the file.

### Perplexity
Plugins → Add custom → Connector → Add MCP connector → Remote. Use the URL `https://mcp.journeyfoods.io/mcp`, choose API key authentication, and paste your key.

### Windsurf, Cline, Zed and other MCP clients
Point any client that supports Streamable HTTP at `https://mcp.journeyfoods.io/mcp` with the `x-api-key` header (see [`examples/remote-generic.json`](examples/remote-generic.json)). For stdio clients, run `npx -y @journeyfoods/mcp` with `JOURNEY_PRICE_API_KEY` set. Add `JOURNEY_API_KEY` for ingredient tools. Those are different keys.

### Local HTTP server
```bash
# Price tools. Base defaults to https://price.journeyfoods.io
JOURNEY_PRICE_API_KEY=... npx -y @journeyfoods/mcp --http   # serves http://127.0.0.1:3000/mcp

# Ingredient tools also need a developer API key. Base defaults to https://devapi.journeyfoods.io
# The price feed key is not sent to the developer API.
JOURNEY_PRICE_API_KEY=... JOURNEY_API_KEY=... npx -y @journeyfoods/mcp

npx -y @journeyfoods/mcp --help
```

`JOURNEY_API_BASE_URL` overrides `https://devapi.journeyfoods.io` (ingredients, `x-api-key`). `JOURNEY_PRICE_API_BASE_URL` overrides `https://price.journeyfoods.io` (`/api/v1/commodities`). Supplier profiles are only on an internal backend that needs a service key. Local npx does not default a supplier URL and does not send your API key there. Unless you set `JOURNEY_SUPPLIER_API_BASE_URL`, supplier tools point you at the hosted server `https://mcp.journeyfoods.io/mcp`.

The hosted Worker (`worker/wrangler.jsonc`) uses the live binding names and points them at the Cloudflare fallback for the Nov 2 2026 Atlas outage: `JOURNEY_DEV_API_BASE` is `https://journey-fallback.journeyfoods.workers.dev/x/devapi` and `JOURNEY_API_BASE` is `https://journey-fallback.journeyfoods.workers.dev/x/mcp`. The file keeps the live Durable Object, KV, Analytics Engine, and secrets-store bindings. Price results from this server are indexes (base 100) and forecast ranges only.

## Tools

| Tool | What it does |
|---|---|
| `search_suppliers` | Find food and CPG suppliers by name, ingredient, category, region or certification |
| `get_supplier` | Full supplier profile: website, country, locations, categories, certifications, verification status |
| `compare_suppliers` | Compare two to five suppliers side by side, including what they share |
| `search_ingredients` | Search the Journey ingredient database, with nutrition and sustainability scores |
| `get_ingredient` | Ingredient profile: nutrition per 100 g, scores, nutrients, allergens and attributes |
| `get_ingredient_price` | Price index (base 100) and recent index history, plus an optional P10/P50/P90 forecast range. Raw prices are not returned |
| `list_price_series` | Commodities and novel ingredients Journey publishes an index for (names and units only; no levels) |
| `search_products` | Search your own products and formulations (signed-in Journey accounts) |
| `get_product` | One of your products: summary, ingredients and nutrition panel |
| `verify_lab_result` | Check whether an ingredient, product or supplier has a Journey Labs verified result |
| `request_quotes` | Propose a quote draft for an ingredient. Nothing is sent. Company write key only |
| `create_watch` | Propose a price, recall, or supplier watch. Company write key only |
| `add_to_product` | Propose adding an ingredient to one of your product formulas. Company write key only |
| `draft_spec` | Propose an ingredient spec draft. Not published until a person confirms. Company write key only |
| `list_actions` | List the 12 catalog actions. Does not run them |
| `execute_action` | Run one catalog read action. Writes are not in this catalog |

### Write example

A company key is created in the Journey API (`POST /api/v1/agent/keys`) by a signed-in user. The agent sends it as `x-api-key`. `JOURNEY_AGENT_API_BASE_URL` is the Journey API origin.

```json
{
  "ingredient": "Oat flour",
  "quantity": "1000 kg",
  "notes": "Organic if available",
  "idempotency_key": "quote-oat-flour-1"
}
```

`request_quotes` returns `status: "pending_confirmation"`, `emailed: false`, and `sent: false`. The `pendingAction` object (`id`, `tool`, `summary`, `args`) is the confirmation card the Journey app already shows. Confirming in the app saves the draft. Sending still requires a person in Journey. The same `idempotency_key` and input return the original proposal.

If a data source needs something this process does not have, the tool says what to set. Ingredient tools without `JOURNEY_API_KEY` link to [dev.journeyfoods.io](https://dev.journeyfoods.io). Price tools without `JOURNEY_PRICE_API_KEY` link to [price.journeyfoods.io](https://price.journeyfoods.io). Supplier tools without a supplier API base point at `https://mcp.journeyfoods.io/mcp`. Product tools need a signed-in Journey app account.

## Limits

| Plan | What you can see | Requests |
|---|---|---|
| Free (Explore) | 200 products, 200 ingredients, 10 suppliers and 25 lab results per company or account (distinct records, lifetime), each under 2% | 10 per minute |
| Fresh | 2% of each data type. The supplier network is not included | 60 per minute |
| Supplier, Growth, Group, Startup | 2% of each data type (suppliers, ingredients, products, lab results) | 60 per minute |
| Enterprise | Uncapped while the subscription is active or trialing | 300 per minute |

When you reach a limit, the tool states the limit and points to the Journey docs at [journeyfoods.io/mcp](https://www.journeyfoods.io/mcp). On the hosted server those caps are stored in the AccountLedger Durable Object, so a later page cannot return more distinct suppliers than the plan allows.

## Billing

The hosted server meters every authenticated tool call on Journey's own backend, including OAuth, API key, and mcprush gateway traffic. MCPRush gateway metering is independent of any MCPRush invoice. Prices live in [`pricing.json`](pricing.json) and can be overridden with `JOURNEY_PRICING_FILE`. `GET /billing/pricing` returns the public manifest.

| Tier | Price | Examples |
|---|---|---|
| Discovery | $0 | `list_actions`, `list_price_series` |
| Ingredient lookup | $0.01 | `search_ingredients`, `get_ingredient` |
| Nutrition and sustainability | $0.02 | `verify_lab_result`, `nutrition.forProduct`, `sustainability.forProduct` |
| Supplier intelligence | $0.05 | `search_suppliers`, `get_supplier`, `compare_suppliers`, `request_quotes` |
| Commodity pricing and forecasts | $0.10 | `get_ingredient_price`, `create_watch` |
| Advanced formulation analysis | $0.25 | `search_products`, `get_product`, `add_to_product`, `draft_spec` |

Journey charges only after a successful tool call. Validation errors, missing records, and upstream failures are not charged.

| Plan | Monthly price | Included calls |
|---|---|---|
| Explore | $0 | 50 per month, hard cap |
| Prepaid pay per call | $0 subscription | Weighted deduction from prepaid balance. Minimum top-up $5.00 |
| Developer | $5 | 50 |
| Supplier | $69 | 500 |
| Fresh | $229 | 2,500 |
| Growth | $575 | 10,000 |
| Group | $999 | 25,000 |
| Enterprise | Custom | Custom monthly limits for high-volume Journey MCP access. Operational data licensing is available for Enterprise |

When included calls or prepaid balance are exhausted, the tool returns `entitlement_exhausted` and explains how to add a prepaid balance of at least $5.00 or upgrade. There is no silent overage. Prepaid credits are stored per company or account on AccountLedger. `POST /billing/top-up` credits a balance when `BILLING_CREDIT_SECRET` matches. `POST /billing/stripe/webhook` accepts `checkout.session.completed`, `payment_intent.succeeded`, and `invoice.paid` when `STRIPE_WEBHOOK_SECRET` is set. Duplicate credit ids are ignored.

## Configuration

See [`.env.example`](.env.example). Keys come from the environment, and no keys are stored in code. Each key is only sent to the service that issued it. The developer API defaults to `https://devapi.journeyfoods.io` (`x-api-key`). The price feed defaults to `https://price.journeyfoods.io` (`/api/v1/commodities`). Supplier data has no default URL. The policy file format is shown in [`policy.example.json`](policy.example.json).

## Development

```bash
npm install
npm test        # tests use mock data only, no network
npm run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Release

Push a `v*` tag, such as `v0.2.2`, to publish that commit. [`.github/workflows/publish.yml`](.github/workflows/publish.yml) runs on GitHub Actions with Node 22:

```bash
npm ci && npm test && npm publish --provenance --access public
```

The workflow uses npm Trusted Publishing (`permissions: id-token: write`). It does not use an `NPM_TOKEN`. Before the first tag, add this repository and `publish.yml` as a trusted publisher for `@journeyfoods/mcp` on npmjs.com. Tag the commit whose `package.json` version you want to ship (`v0.2.2` publishes `0.2.2`). `prepublishOnly` builds the package and runs the tests again before upload.

## License

[MIT](LICENSE) © Journey Foods

mcp-name: io.journeyfoods/journey-ai
