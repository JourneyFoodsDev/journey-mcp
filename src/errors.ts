import { LIMITS_INFO_URL } from './metadata.js';

export class JourneyError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status = 500,
  ) {
    super(message);
    this.name = 'JourneyError';
  }
}

export class CapExceededError extends JourneyError {
  constructor(
    public readonly cap: 'lifetime_records' | 'lifetime_ingredients' | string,
    detail: string,
  ) {
    super(
      `${detail} Your Journey account has reached its self-serve data access limit. Details are on ${LIMITS_INFO_URL}. Thank you.`,
      'cap_exceeded',
      429,
    );
  }
}

export class RateLimitError extends JourneyError {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Rate limit reached for this Journey account. Please retry in about ${retryAfterSeconds} seconds. Thank you.`,
      'rate_limited',
      429,
    );
  }
}

export class UpstreamError extends JourneyError {
  constructor(message: string, status: number, public readonly endpoint: string) {
    super(message, 'upstream_error', status);
  }
}

export class NotConnectedError extends JourneyError {
  constructor(feature: string, detail?: string) {
    super(
      detail ?? `${feature} is not connected on this Journey MCP server yet. No data was returned.`,
      'not_connected',
      501,
    );
  }
}

export class AuthError extends JourneyError {
  constructor(message: string, code = 'invalid_token') {
    super(message, code, 401);
  }
}

/** The account's plan does not include this write. Distinct from a lifetime cap. */
export class PlanRestrictedError extends JourneyError {
  constructor(detail: string) {
    super(`${detail} Details are on ${LIMITS_INFO_URL}.`, 'plan_restricted', 403);
  }
}
