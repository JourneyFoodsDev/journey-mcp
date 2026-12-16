import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { JourneyError } from '../errors.js';

/** Signed body of a pending write. The HMAC is the confirmation token. Nothing is executed until confirm. */
export interface PendingPayload {
  v: 1;
  jti: string;
  account_id: string;
  action: string;
  summary: string;
  args: Record<string, unknown>;
  exp: number;
}

export function signPending(payload: PendingPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `v1.${body}.${sig}`;
}

export function readPending(token: string, secret: string, now = Date.now()): PendingPayload {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
    throw new JourneyError('This confirmation token is not valid. Ask for the action again.', 'confirmation_invalid', 400);
  }
  const body = parts[1];
  const sig = parts[2];
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new JourneyError('This confirmation token is not valid. Ask for the action again.', 'confirmation_invalid', 400);
  }
  let payload: PendingPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PendingPayload;
  } catch {
    throw new JourneyError('This confirmation token is not valid. Ask for the action again.', 'confirmation_invalid', 400);
  }
  if (payload.v !== 1 || !payload.jti || !payload.account_id || !payload.action || !payload.exp) {
    throw new JourneyError('This confirmation token is not valid. Ask for the action again.', 'confirmation_invalid', 400);
  }
  if (payload.exp <= now) {
    throw new JourneyError('This confirmation expired. Ask for the action again to get a new summary.', 'confirmation_expired', 400);
  }
  return payload;
}

export function newJti(): string {
  return randomBytes(16).toString('hex');
}
