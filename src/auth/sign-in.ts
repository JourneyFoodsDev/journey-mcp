import { AuthError } from '../errors.js';
import type { Account } from './account.js';
import type { SessionStore } from './sessions.js';

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Journey Foods</title>
<style>
  body { font-family: Georgia, serif; background: #f6f3ee; color: #1c1915; margin: 0; }
  main { max-width: 28rem; margin: 4rem auto; padding: 2rem; background: #fff; border: 1px solid #e4ddd2; }
  h1 { font-size: 1.4rem; font-weight: 500; margin: 0 0 0.5rem; }
  p { line-height: 1.45; }
  label { display: block; margin: 1.25rem 0 0.35rem; }
  input { width: 100%; box-sizing: border-box; padding: 0.6rem 0.7rem; font: inherit; }
  button { margin-top: 1rem; background: #1c1915; color: #fff; border: 0; padding: 0.65rem 1rem; font: inherit; cursor: pointer; }
</style>
<main>
  <h1>Sign in to Journey Foods</h1>
  <p>Enter a Journey API key. Journey checks the key before a session is created. An unknown, inactive, or made-up key is rejected and no data is returned.</p>
  <form method="post" action="/oauth/sign-in">
    <label for="api_key">Journey API key</label>
    <input id="api_key" name="api_key" type="password" autocomplete="off" required minlength="8">
    <button type="submit">Continue</button>
  </form>
</main>
</html>`;

export function signInPage(): Response {
  return new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/**
 * Issue a bearer token only after Journey has confirmed the API key.
 * The key is not copied into the session or the response.
 */
export async function completeSignIn(apiKey: string | undefined, deps: { resolve: (key: string) => Promise<Account>; sessions?: SessionStore }): Promise<Response> {
  const key = apiKey?.trim();
  if (!key) return json(401, { error: 'invalid_api_key', message: 'A Journey API key is required. No session was created.' });
  let account: Account;
  try {
    account = await deps.resolve(key);
  } catch (e) {
    if (e instanceof AuthError) {
      const status = e.status === 403 ? 403 : e.status >= 500 ? 503 : 401;
      return json(status, { error: e.code, message: e.message });
    }
    return json(503, { error: 'account_lookup_failed', message: 'Journey could not verify this API key. No session was created.' });
  }
  if (!deps.sessions) return json(503, { error: 'auth_unavailable', message: 'Sign-in is temporarily unavailable. No session was created.' });
  const accessToken = await deps.sessions.issue(account);
  return json(200, {
    token_type: 'Bearer',
    access_token: accessToken,
    account_id: account.id,
    expires_in: 12 * 60 * 60,
  });
}
