# Contributing

Thank you for your interest in Journey AI.

- Open an issue to discuss a bug or an idea before you send a large pull request.
- `npm install && npm test`: tests run against mock data only and need no keys or network.
- Run `npm run typecheck` before you open a pull request.
- Read tools stay read-only, with a title, a description, and `readOnlyHint`. Write tools must return a pending confirmation and run only after `confirm_action` or an MCP elicitation accept. They go through the policy enforcer and write an audit row.
- Never commit keys, `.env` files or real customer data.
- Security issues: see [SECURITY.md](SECURITY.md).
