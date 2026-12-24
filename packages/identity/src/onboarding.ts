/**
 * Merchant onboarding state machine, and the auth path a request takes.
 *
 * The design decision that matters most here is WHEN test keys get issued:
 * at `pending_kyb`, not at `active`. A developer evaluates you in the first
 * twenty minutes. If they hit a wall waiting on a compliance queue that runs
 * on business days, they close the tab and integrate Paystack instead.
 *
 * Live keys wait for approval. Test keys do not.
 */

export type MerchantStatus =
  | 'pending_email'
  | 'pending_profile'
  | 'pending_kyb'
  | 'kyb_rejected'
  | 'active'
  | 'suspended'
  | 'closed';

const ALLOWED: Record<MerchantStatus, readonly MerchantStatus[]> = {
  pending_email: ['pending_profile', 'closed'],
  pending_profile: ['pending_kyb', 'closed'],
  pending_kyb: ['active', 'kyb_rejected', 'closed'],
  kyb_rejected: ['pending_kyb', 'closed'], // resubmission is expected, not exceptional
  active: ['suspended', 'closed'],
  suspended: ['active', 'closed'],
  closed: [],
};

export function canTransition(from: MerchantStatus, to: MerchantStatus): boolean {
  return ALLOWED[from].includes(to);
}

/** Test keys become available here. */
export function testKeysAvailable(s: MerchantStatus): boolean {
  return s === 'pending_kyb' || s === 'kyb_rejected' || s === 'active';
}

/** Live keys only ever work in exactly one state. */
export function liveKeysAvailable(s: MerchantStatus): boolean {
  return s === 'active';
}

/**
 * What the dashboard shows as the next thing to do. Onboarding funnels leak at
 * every step where the merchant has to guess what's blocking them.
 */
export function nextStep(s: MerchantStatus): string {
  switch (s) {
    case 'pending_email':
      return 'Confirm your email address';
    case 'pending_profile':
      return 'Add your business details';
    case 'pending_kyb':
      return 'Upload your verification documents — your test keys are ready now';
    case 'kyb_rejected':
      return 'Review the rejection notes and resubmit';
    case 'active':
      return 'You are live';
    case 'suspended':
      return 'Your account is suspended — contact support';
    case 'closed':
      return 'This account is closed';
  }
}

/* ------------------------------------------------------------------ *
 * Request authentication
 * ------------------------------------------------------------------ */

export type AuthFailure =
  | { readonly kind: 'missing'; readonly message: string }
  | { readonly kind: 'malformed'; readonly message: string }
  | { readonly kind: 'unknown_key'; readonly message: string }
  | { readonly kind: 'revoked'; readonly message: string }
  | { readonly kind: 'wrong_key_type'; readonly message: string }
  | { readonly kind: 'mode_not_available'; readonly message: string }
  | { readonly kind: 'merchant_suspended'; readonly message: string };

export interface AuthContext {
  readonly merchantId: string;
  readonly merchantPublicId: string;
  readonly mode: 'test' | 'live';
  readonly apiKeyId: string;
  readonly status: MerchantStatus;
}

export type AuthResult = { readonly ok: true; readonly ctx: AuthContext } | { readonly ok: false; readonly failure: AuthFailure };

export interface ApiKeyRow {
  readonly id: string;
  readonly merchantId: string;
  readonly mode: 'test' | 'live';
  readonly keyType: 'publishable' | 'secret';
  readonly keyHash: string;
  readonly revokedAt: Date | null;
}

export interface MerchantRow {
  readonly id: string;
  readonly publicId: string;
  readonly status: MerchantStatus;
}

/**
 * Pure authentication logic, separated from the HTTP layer and the database so
 * it can be tested exhaustively without either.
 *
 * Error messages are deliberately specific — "this is a test key, but you called
 * a live endpoint" saves a support ticket, and it leaks nothing an attacker
 * holding the key doesn't already know. The one case we stay vague on is
 * `unknown_key`, where confirming that a key merely *exists* would be a probe
 * oracle.
 */
export function authenticate(input: {
  presentedKey: string | undefined;
  parse: (k: string) => { keyType: 'publishable' | 'secret'; mode: 'test' | 'live'; lookupPrefix: string } | null;
  verify: (presented: string, storedHash: string) => boolean;
  lookup: (lookupPrefix: string) => { key: ApiKeyRow; merchant: MerchantRow } | null;
  requireSecretKey: boolean;
  now?: Date;
}): AuthResult {
  const now = input.now ?? new Date();

  if (!input.presentedKey) {
    return { ok: false, failure: { kind: 'missing', message: 'No Authorization header. Send `Authorization: Bearer sk_live_...`' } };
  }

  const parsed = input.parse(input.presentedKey);
  if (!parsed) {
    return { ok: false, failure: { kind: 'malformed', message: 'Malformed API key. Expected sk_live_, sk_test_, pk_live_ or pk_test_ followed by 40 characters.' } };
  }

  const found = input.lookup(parsed.lookupPrefix);
  // Verify even when the row is missing? No — there is nothing to compare
  // against, and the lookup itself is an indexed point read whose timing does
  // not vary with key content. The timing-sensitive comparison is the hash one.
  if (!found || !input.verify(input.presentedKey, found.key.keyHash)) {
    return { ok: false, failure: { kind: 'unknown_key', message: 'Invalid API key.' } };
  }

  const { key, merchant } = found;

  if (key.revokedAt && key.revokedAt <= now) {
    return { ok: false, failure: { kind: 'revoked', message: 'This API key has been revoked. Generate a new one in your dashboard.' } };
  }

  if (input.requireSecretKey && key.keyType !== 'secret') {
    return {
      ok: false,
      failure: {
        kind: 'wrong_key_type',
        message: 'This endpoint needs your secret key. Publishable keys are browser-safe and cannot create charges.',
      },
    };
  }

  if (merchant.status === 'suspended' || merchant.status === 'closed') {
    return { ok: false, failure: { kind: 'merchant_suspended', message: 'This account cannot process payments. Contact support.' } };
  }

  const available = key.mode === 'live' ? liveKeysAvailable(merchant.status) : testKeysAvailable(merchant.status);
  if (!available) {
    return {
      ok: false,
      failure: {
        kind: 'mode_not_available',
        message:
          key.mode === 'live'
            ? 'Live mode is not enabled yet — your business verification is still in review. Your test keys work now.'
            : 'Test mode is not available for this account.',
      },
    };
  }

  return {
    ok: true,
    ctx: {
      merchantId: merchant.id,
      merchantPublicId: merchant.publicId,
      mode: key.mode,
      apiKeyId: key.id,
      status: merchant.status,
    },
  };
}

/** HTTP status for each failure. All 401 except suspension, which is 403. */
export function httpStatusFor(f: AuthFailure): 401 | 403 {
  return f.kind === 'merchant_suspended' ? 403 : 401;
}
