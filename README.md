# Journey AI MCP Server: food and CPG supplier, ingredient, commodity and novel ingredient price data for AI agents

**Journey AI** is the official [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server from [Journey Foods](https://journeyfoods.io). It gives AI agents and assistants such as Claude, ChatGPT, Cursor, VS Code and Perplexity access to Journey's food and CPG data: supplier search and comparison, ingredient nutrition and sustainability profiles, commodity and novel ingredient prices with history and forecasts, Journey Labs verified test results, and (for signed-in customers) your own product formulations. Confirmed write tools can draft quote requests, save a price or recall watch, add an ingredient to a product, and draft an ingredient spec. Nothing is sent to suppliers.

- Hosted server: `https://mcp.journeyfoods.io/mcp` (Streamable HTTP)
- Local package: `npx -y @journeyfoods/mcp` (stdio)
- Docs: [docs.journeyfoods.io](https://docs.journeyfoods.io) · Website: [journeyfoods.io](https://journeyfoods.io)

Read tools never change data. Write tools save a record only after explicit confirmation. Quote requests stay drafts and are not emailed.

## Get an API key

Get a free trial key at [price.journeyfoods.io](https://price.journeyfoods.io). Developer API keys for ingredient data are at [dev.journeyfoods.io](https://dev.journeyfoods.io).

## Setup

You can use the hosted server (nothing to install) or run the package locally with `npx`. Ready-made configs are in [`examples/`](examples).

### Claude (claude.ai and Claude Desktop)
- **Hosted:** Settings → Connectors → Add custom connector. Use the URL `https://mcp.journeyfoods.io/mcp` and send your key in the `x-api-key` header.
- **Local (Claude Desktop):** add [`examples/claude-desktop.json`](examples/claude-desktop.json) to `claude_desktop_config.json`, then restart Claude. That block sets `JOURNEY_PRICE_API_KEY` (price tools; base `https://price.journeyfoods.io`). Add `JOURNEY_API_KEY` from [dev.journeyfoods.io](https://dev.journeyfoods.io) in the same `env` object for ingredient tools (base `https://devapi.journeyfoods.io`). Supplier tools use the hosted server unless you set `JOURNEY_SUPPLIER_API_BASE_URL`.

### Claude Code
```bash
claude mcp add --transport http journey https://mcp.journeyfoods.io/mcp --header "x-api-key: YOUR_JOURNEY_API_KEY"
```

### ChatGPT
ChatGPT connectors use OAuth on the hosted server (`https://mcp.journeyfoods.io/mcp`). Dynamic client registration and PKCE S256 are enabled. The consent page asks for your Journey API key. Developer clients can keep sending that key in the `x-api-key` header.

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
| `request_quotes` | Draft quote requests for one ingredient to specific suppliers or the first N matches. Drafts are saved only after confirmation. Nothing is sent to suppliers |
| `create_watch` | Save a price index watch, a recall watch, or both, on one ingredient. Saved only after confirmation. Nothing is emailed |
| `add_to_product` | Add an ingredient to one of your products (signed-in Journey account). Saved only after confirmation |
| `draft_spec` | Draft an ingredient spec from the Journey profile. Saved only after confirmation. It is not published |
| `list_actions` | List the 12 catalog actions. Does not run them |
| `execute_action` | Run one catalog action after the same confirmation and plan checks |
| `confirm_action` | Execute a pending action with its confirmation token. Single use. Writes an audit row |

Write tools return `pending_confirmation` with a `confirmation_token` and a summary unless the MCP client accepts a confirmation prompt in the same call. Then call `confirm_action`. Set `JOURNEY_WRITE_TOOLS=off` to refuse writes. Fresh plans cannot draft quote requests (no supplier network). Every executed action is audit logged.

Example: draft two quote requests, then confirm.

```json
{ "name": "request_quotes", "arguments": { "ingredient": "pea protein", "supplier_ids": ["acme", "beta"], "quantity": "1000", "unit": "kg" } }
```

```json
{ "status": "pending_confirmation", "action": "request_quotes", "summary": "Draft 2 quote requests for pea protein to Acme, Beta. This saves drafts in Journey. It does not send anything to suppliers.", "confirmation_token": "v1....", "confirm_with": "confirm_action" }
```

```json
{ "name": "confirm_action", "arguments": { "confirmation_token": "v1...." } }
```

If a data source needs something this process does not have, the tool says what to set. Ingredient tools without `JOURNEY_API_KEY` link to [dev.journeyfoods.io](https://dev.journeyfoods.io). Price tools without `JOURNEY_PRICE_API_KEY` link to [price.journeyfoods.io](https://price.journeyfoods.io). Supplier tools without a supplier API base point at `https://mcp.journeyfoods.io/mcp`. Product tools need a signed-in Journey app account.

## Limits

| Plan | What you can see | Requests |
|---|---|---|
| Free (Explore) | 200 products, 200 ingredients, 10 suppliers and 25 lab results per company or account (distinct records, lifetime), each under 2% | 10 per minute |
| Fresh | 2% of each data type. The supplier network is not included | 60 per minute |
| Supplier, Growth, Group, Startup | 2% of each data type (suppliers, ingredients, products, lab results) | 60 per minute |
| Enterprise | Uncapped while the subscription is active or trialing | 300 per minute |

When you reach a limit, the tool states the limit and points to the Journey AI docs at [journeyfoods.io/mcp](https://www.journeyfoods.io/mcp).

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

Push a `v*` tag, such as `v0.2.1`, to publish that commit. [`.github/workflows/publish.yml`](.github/workflows/publish.yml) runs on GitHub Actions with Node 22:

```bash
npm ci && npm test && npm publish --provenance --access public
```

The workflow uses npm Trusted Publishing (`permissions: id-token: write`). It does not use an `NPM_TOKEN`. Before the first tag, add this repository and `publish.yml` as a trusted publisher for `@journeyfoods/mcp` on npmjs.com. Tag the commit whose `package.json` version you want to ship (`v0.2.1` publishes `0.2.1`). `prepublishOnly` builds the package and runs the tests again before upload.

## License

[MIT](LICENSE) © Journey Foods

mcp-name: io.journeyfoods/journey-ai
