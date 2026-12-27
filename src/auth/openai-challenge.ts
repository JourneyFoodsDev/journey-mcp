/**
 * OpenAI Apps domain verification. The portal issues a public token; it is not an API credential.
 * When the token is unset or blank, the route stays unavailable.
 */
export function openaiAppsChallengeResponse(token: unknown): Response {
  const value = typeof token === 'string' ? token.trim() : '';
  if (!value) {
    return new Response('Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  return new Response(value, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}
