# Changelog

## Unreleased
- Hybrid prepaid pay-per-call metering and monthly call entitlements on the Journey backend. Weighted tool prices live in `pricing.json`. Explore includes 50 calls per month. Prepaid pay per call needs a $5.00 minimum top-up and deducts only after a successful tool call. Failed calls are not charged. Monthly plans hard-cap included calls with no silent overage. Hosted OAuth, API key, and mcprush traffic are metered per company or account on AccountLedger. `GET /billing/pricing`, `GET /billing/account`, `POST /billing/top-up`, `POST /billing/auto-replenish`, and `POST /billing/stripe/webhook` are ready for the developer portal and Stripe.
- Remote OAuth 2.0 for hosted MCP clients: `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` with `authorization_servers` pointing at the issuer, Dynamic Client Registration at `/register`, `/authorize`, and `/token`. Unauthenticated `POST /mcp` still returns HTTP 401, now with `WWW-Authenticate` `resource_metadata`. A valid OAuth Bearer token maps to the pasted Journey API key and then follows the same verified `/mcp` path. `/oauth/sign-in` session tokens still work.
- `GET /.well-known/openai-apps-challenge` returns the optional `OPENAI_APPS_CHALLENGE_TOKEN` as `text/plain` when set, and 404 when unset.
- `POST /mcp` requires a verified Journey API key or OAuth Bearer token for every JSON-RPC method, including `initialize` and `tools/list`. Missing, empty, or invalid credentials return HTTP 401. `/mcprush/mcp` still authenticates with `x-mcprush-token`.
- Dedicated mcprush Protected Gateway at `POST /mcprush/mcp`. It skips OAuth, checks `x-mcprush-token` against Worker secret `MCPRUSH_TOKEN` with a timing-safe compare, and fails closed with 401. Upstream calls use Worker secret `MCPRUSH_JOURNEY_API_KEY` (503 if unset). The gateway lists and runs Journey master/public read tools only, times out at 42 seconds, and caps responses at 256 KiB. `/mcp` still requires `x-api-key` or OAuth and does not accept `x-mcprush-token`. Existing Secrets Store bindings are unchanged.
- Company write tools `request_quotes`, `create_watch`, `add_to_product`, and `draft_spec`. They are registered only for a company-scoped key with `journey:write` (or the matching finer write scope). A read key and the anonymous public preview do not see them. Each call returns a pending confirmation. A person confirms in the Journey app. This server has no confirm tool. `request_quotes` saves a draft and does not send it. Set `JOURNEY_AGENT_API_BASE_URL` to the Journey API. It does not default to the supplier host.
- `list_actions` and `execute_action` cover the 12 catalog actions. Read actions run directly. A write stays pending until a person confirms it.

- `search_ingredients` fetches a larger developer-API candidate set, including a singular/plural variant when that helps recall, then re-ranks by exact name, prefix, word-boundary, and substring matches before trimming to the requested limit. `get_ingredient` by name uses that ranking and prefers a top match with populated nutrients. Blank nutrient strings are returned as null.
- The user-facing server name is Journey. The company name stays Journey Foods, and the registry id stays `io.journeyfoods/journey-ai`. Version 0.2.2. API-key clients must send an active key in `x-api-key`; OAuth clients authenticate with a Bearer token. That header is not described as optional.
- Hosted MCP tool calls, and auth or quota rejections, write one data point to the `USAGE_EVENTS` Analytics Engine dataset `journey_mcp_usage`. The account index is an account id or a key hash. The API key is not stored. A missing binding or a failed write does not fail the call.
- Local stdio startup keeps running when account verification times out or returns 5xx. A missing, invalid, or revoked key still exits. The hosted Worker still fails closed on every request.
- Data tools on the hosted Worker require a Journey API key or sign-in session that Journey has confirmed. Unknown keys and verification failures fail closed and return no data. Usage caps are stored in the AccountLedger Durable Object, including across paginated supplier calls.
- Registry `server.json` for `io.journeyfoods/journey-ai` (streamable HTTP at https://mcp.journeyfoods.io/mcp, npm package `@journeyfoods/mcp`).
- Server instructions, price tool descriptions, and the README say commodity and novel ingredient prices. Price tools still return a base-100 index.
- Cap and rate-limit tool text states the limit and points at https://www.journeyfoods.io/mcp. It no longer names a plan or a checkout link.
- Initialize metadata includes the website and the published wordmark. A 512px square icon is not on journeyfoods.io yet.
- Atlas outage (Nov 2 2026): the hosted Worker reads ingredients from `https://journey-fallback.journeyfoods.workers.dev/x/devapi` and supplier/app data from `https://journey-fallback.journeyfoods.workers.dev/x/mcp`. Revert those vars to Cloud Run / `https://devapi.journeyfoods.io` when Atlas is back (`mcp_rollback_vars.json`). The price feed stays `https://price.journeyfoods.io`. Price tools return a base-100 index and P10–P90 ranges only.
- `worker/wrangler.jsonc` declares the live bindings (`MCP_OBJECT`, `ACCOUNT_LEDGER`, `OAUTH_KV`, `USAGE_EVENTS`, and the secrets-store secrets) so a deploy does not drop them.
- The hosted Worker reads `JOURNEY_PRICE_API_KEY` from the Secrets Store for price tools. Ingredient calls send the caller's developer key in `x-api-key`. A price-feed key is not sent to the fallback dev API.
- Self-serve data access is exactly 2% of each dataset per company or account. The Startup 4,000 ingredient cap is removed. Fresh has no supplier-network allowance. Supplier is a paid plan. Enterprise is uncapped only while status is active or trialing.
- Supplier, ingredient, product and lab calls forward a signed `x-journey-end-user` when `JOURNEY_END_USER_SIGNING_SECRET` is set. API-key identity prefers the price feed account's company or account id so a new key does not reset the cap.

## 0.2.1 (2026-10-26)
- Ingredient calls use the developer API at `https://devapi.journeyfoods.io` with the `x-api-key` header. `JOURNEY_API_BASE_URL` overrides that default. The key is `JOURNEY_API_KEY` from `https://dev.journeyfoods.io`. A price-feed key is not sent there.
- Price calls use `https://price.journeyfoods.io` (`/api/v1/commodities`, plus quote, history, and forecast). `JOURNEY_PRICE_API_BASE_URL` overrides that default. The key is `JOURNEY_PRICE_API_KEY`.
- Supplier data lives only on an internal backend that needs a service key (`x-journey-service-key`). There is no default supplier URL, and a user's API key is never sent there. In local npx mode, supplier tools point at `https://mcp.journeyfoods.io/mcp` unless `JOURNEY_SUPPLIER_API_BASE_URL` is set.
- npm publishes on a `v*` tag via GitHub Actions Trusted Publishing (`id-token: write`, no `NPM_TOKEN`).

## 0.2.0 (2026-10-19)
- First public release.
- 10 read-only tools: search_suppliers, get_supplier, compare_suppliers, search_ingredients, get_ingredient, get_ingredient_price, list_price_series, search_products, get_product, verify_lab_result.
- Hosted Streamable HTTP server at https://mcp.journeyfoods.io/mcp and local stdio/HTTP via `npx -y @journeyfoods/mcp`.
- Per-account free-tier caps and rate limits, and structured usage events with no arguments or data.
- `--help` and `--version` flags.
