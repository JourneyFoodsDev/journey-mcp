import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Account } from '../auth/account.js';
import { AuthError, JourneyError } from '../errors.js';
import { pricingManifest, type PricingConfig } from './pricing.js';
import type { BillingMeter } from './meter.js';

export interface BillingSecrets {
  creditSecret?: string;
  stripeWebhookSecret?: string;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function safeEqual(a: string, b: string): boolean {
  const left = createHmac('sha256', 'journey-billing').update(a).digest();
  const right = createHmac('sha256', 'journey-billing').update(b).digest();
  return timingSafeEqual(left, right);
}

function bearerOrHeader(request: Request, header: string): string {
  const direct = request.headers.get(header)?.trim();
  if (direct) return direct;
  const auth = request.headers.get('authorization');
  if (auth?.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

/** Stripe-Signature: t=timestamp,v1=hex. Tolerance is 5 minutes. Accepts any matching v1 during secret rotation. */
export function verifyStripeSignature(payload: string, header: string | null, secret: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!header || !secret) return false;
  let timestamp = '';
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [k, ...rest] = part.trim().split('=');
    const value = rest.join('=');
    if (k === 't') timestamp = value;
    if (k === 'v1' && value) signatures.push(value);
  }
  if (!timestamp || !signatures.length) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  return signatures.some((signature) => {
    try {
      const got = Buffer.from(signature, 'hex');
      return got.length === expectedBuf.length && timingSafeEqual(got, expectedBuf);
    } catch {
      return false;
    }
  });
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function centsOf(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) ? n : undefined;
}

function paymentIntentId(obj: Record<string, unknown>, type: string): string | undefined {
  if (type === 'payment_intent.succeeded') return text(obj.id);
  const direct = text(obj.payment_intent);
  if (direct) return direct;
  const nested = asRecord(obj.payment_intent);
  return text(nested?.id);
}

export function stripeCreditFromEvent(event: unknown): { creditId: string; accountId: string; cents: number } | undefined {
  const root = asRecord(event);
  if (!root) return undefined;
  const type = text(root.type);
  const data = asRecord(root.data);
  const obj = asRecord(data?.object);
  if (!type || !obj) return undefined;
  const paidCheckout = type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded';
  if (!paidCheckout && type !== 'payment_intent.succeeded' && type !== 'invoice.paid') return undefined;
  if (type === 'checkout.session.completed') {
    const paymentStatus = text(obj.payment_status);
    if (paymentStatus !== 'paid') return undefined;
  }
  const metadata = asRecord(obj.metadata) ?? {};
  const accountId = text(metadata.journey_account_id) ?? text(metadata.account_id) ?? text(obj.client_reference_id);
  const cents =
    centsOf(obj.amount_total) ??
    centsOf(obj.amount_received) ??
    centsOf(obj.amount_paid) ??
    centsOf(metadata.amount_cents);
  const intent = paymentIntentId(obj, type);
  const creditId = intent ? `pi:${intent}` : text(obj.id) ? `${type}:${text(obj.id)}` : text(root.id);
  if (!accountId || !creditId || cents == null) return undefined;
  return { creditId, accountId, cents };
}

export async function handleBillingRequest(
  request: Request,
  opts: {
    pricing: PricingConfig;
    meter?: BillingMeter;
    secrets: BillingSecrets;
    account?: Account;
  },
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname === '/billing/pricing' && request.method === 'GET') {
    return json(200, pricingManifest(opts.pricing));
  }
  if (!url.pathname.startsWith('/billing/')) return undefined;
  if (!opts.meter) return json(503, { error: 'billing_unavailable', message: 'Journey billing is temporarily unavailable. No balance was changed.' });

  try {
    if (url.pathname === '/billing/account' && request.method === 'GET') {
      if (!opts.account) throw new AuthError('Authentication required. Send a verified Journey API key in the x-api-key header.', 'missing_credentials', 401);
      const snapshot = await opts.meter.snapshot(opts.account);
      return json(200, { account: opts.account.id, ...snapshot, plan: opts.meter.planFor(opts.account) });
    }

    if (url.pathname === '/billing/auto-replenish' && request.method === 'POST') {
      if (!opts.account) throw new AuthError('Authentication required. Send a verified Journey API key in the x-api-key header.', 'missing_credentials', 401);
      const body = asRecord(await request.json().catch(() => undefined)) ?? {};
      const snapshot = await opts.meter.setAutoReplenish(
        opts.account,
        Boolean(body.enabled),
        centsOf(body.threshold_cents) ?? centsOf(body.thresholdCents) ?? 0,
        centsOf(body.amount_cents) ?? centsOf(body.amountCents) ?? 0,
      );
      return json(200, snapshot);
    }

    if (url.pathname === '/billing/top-up' && request.method === 'POST') {
      const secret = opts.secrets.creditSecret?.trim();
      const provided = bearerOrHeader(request, 'x-journey-billing-secret');
      if (!secret || !provided || !safeEqual(provided, secret)) {
        throw new AuthError('Billing credit is not authorized.', 'invalid_token', 401);
      }
      const body = asRecord(await request.json().catch(() => undefined)) ?? {};
      const accountId = text(body.account_id) ?? text(body.accountId);
      const creditId = text(body.credit_id) ?? text(body.creditId) ?? text(body.idempotency_key);
      const cents = centsOf(body.amount_cents) ?? centsOf(body.amountCents) ?? centsOf(body.cents);
      if (!accountId || !creditId || cents == null) {
        throw new JourneyError('Top-up needs account_id, credit_id, and amount_cents.', 'invalid_arguments', 400);
      }
      const result = await opts.meter.credit(accountId, creditId, cents);
      return json(200, { ...result, account: accountId });
    }

    if (url.pathname === '/billing/stripe/webhook' && request.method === 'POST') {
      const secret = opts.secrets.stripeWebhookSecret?.trim();
      if (!secret) return json(503, { error: 'stripe_unconfigured', message: 'Stripe webhook secret is not set. No balance was changed.' });
      const raw = await request.text();
      if (!verifyStripeSignature(raw, request.headers.get('stripe-signature'), secret)) {
        throw new AuthError('Stripe signature is invalid.', 'invalid_token', 401);
      }
      let event: unknown;
      try {
        event = JSON.parse(raw) as unknown;
      } catch {
        throw new JourneyError('Stripe webhook body must be JSON.', 'invalid_arguments', 400);
      }
      const credit = stripeCreditFromEvent(event);
      if (!credit) return json(200, { received: true, credited: false });
      if (credit.cents < opts.pricing.minimumPrepaidCents) {
        return json(200, { received: true, credited: false, reason: 'below_minimum' });
      }
      const result = await opts.meter.credit(credit.accountId, credit.creditId, credit.cents);
      return json(200, { received: true, ...result, account: credit.accountId });
    }

    return json(404, { error: 'not_found' });
  } catch (e) {
    if (e instanceof AuthError) return json(e.status, { error: e.code, message: e.message });
    if (e instanceof JourneyError) return json(e.status, { error: e.code, message: e.message });
    return json(500, { error: 'internal_error', message: 'Journey billing failed. No balance was changed.' });
  }
}
