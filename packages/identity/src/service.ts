/**
 * Merchant onboarding and dashboard service.
 *
 * These are the operations behind the six screens: sign up, confirm email, add
 * business details, upload documents, issue keys, connect gateways.
 *
 * Written as pure functions over a repository interface rather than as Express
 * handlers, for two reasons. First, every one of these either mints a credential
 * or changes what a merchant is allowed to do, so they need exhaustive tests and
 * an HTTP framework in the way makes that harder. Second, you will want the same
 * logic behind the dashboard, the internal admin console, and eventually a
 * partner API, and none of those share a request object.
 */

import {
  mintApiKey,
  mintMerchantPublicId,
  mintWebhookSecret,
  type ApiMode,
  type ApiKeyType,
} from './keys.js';
import { canTransition, testKeysAvailable, type MerchantStatus } from './onboarding.js';

/* ------------------------------------------------------------------ *
 * Repository port
 * ------------------------------------------------------------------ */

export interface MerchantRecord {
  id: string;
  publicId: string;
  legalName: string;
  status: MerchantStatus;
  businessRegNumber?: string;
  tin?: string;
}

export interface ApiKeyRecord {
  id: string;
  merchantId: string;
  mode: ApiMode;
  keyType: ApiKeyType;
  lookupPrefix: string;
  keyHash: string;
  lastFour: string;
  label?: string;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface GatewayConnectionRecord {
  id: string;
  merchantId: string;
  providerKey: string;
  mode: ApiMode;
  model: 'platform' | 'byo';
  enabled: boolean;
  pinned: boolean;
  excluded: boolean;
  verifiedAt: Date | null;
  lastError: string | null;
}

export interface IdentityRepo {
  createMerchant(input: { publicId: string; legalName: string; email: string; passwordHash: string }): Promise<MerchantRecord>;
  findMerchant(id: string): Promise<MerchantRecord | null>;
  updateMerchantStatus(id: string, status: MerchantStatus): Promise<void>;
  updateBusinessProfile(id: string, profile: { businessRegNumber: string; tin: string; sector: string; expectedMonthlyVolumeMinor: bigint }): Promise<void>;

  insertApiKey(rec: Omit<ApiKeyRecord, 'id' | 'createdAt'>): Promise<ApiKeyRecord>;
  listApiKeys(merchantId: string): Promise<ApiKeyRecord[]>;
  revokeApiKey(id: string, at: Date): Promise<void>;

  countKybDocuments(merchantId: string): Promise<{ uploaded: number; approved: number }>;

  upsertGatewayConnection(rec: Omit<GatewayConnectionRecord, 'id'> & { credentialsCiphertext?: Buffer; credentialsKmsKeyId?: string }): Promise<GatewayConnectionRecord>;
  listGatewayConnections(merchantId: string, mode: ApiMode): Promise<GatewayConnectionRecord[]>;
  markConnectionVerified(id: string, at: Date): Promise<void>;
  markConnectionError(id: string, error: string): Promise<void>;

  audit(entry: { merchantId?: string; actorUserId?: string; actorType: string; action: string; target?: string; metadata?: Record<string, unknown> }): Promise<void>;
}

/** Envelope encryption for BYO gateway credentials. Backed by KMS in production. */
export interface CredentialVault {
  encrypt(plaintext: Record<string, string>): Promise<{ ciphertext: Buffer; kmsKeyId: string }>;
  decrypt(ciphertext: Buffer, kmsKeyId: string): Promise<Record<string, string>>;
}

export class ServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'ServiceError';
  }
}

/* ------------------------------------------------------------------ *
 * Screen 1 — sign up
 * ------------------------------------------------------------------ */

export async function signUp(
  repo: IdentityRepo,
  input: { legalName: string; email: string; passwordHash: string },
): Promise<{ merchant: MerchantRecord }> {
  const merchant = await repo.createMerchant({
    publicId: mintMerchantPublicId(),
    legalName: input.legalName.trim(),
    email: input.email.trim().toLowerCase(),
    passwordHash: input.passwordHash,
  });

  await repo.audit({ merchantId: merchant.id, actorType: 'merchant_user', action: 'merchant.created' });

  // No keys yet. The email confirmation is the first real gate — issuing test
  // keys to an unconfirmed address means anyone can mint credentials against
  // someone else's email and it lands in your abuse queue on day one.
  return { merchant };
}

/* ------------------------------------------------------------------ *
 * Screen 2 — confirm email, then business details
 * ------------------------------------------------------------------ */

export async function confirmEmail(repo: IdentityRepo, merchantId: string): Promise<void> {
  const m = await mustFind(repo, merchantId);
  if (m.status !== 'pending_email') {
    // Idempotent: clicking the link twice is normal, not an error.
    if (m.status === 'pending_profile') return;
    throw new ServiceError(409, 'invalid_state', `Cannot confirm email from status ${m.status}`);
  }
  await transition(repo, m, 'pending_profile');
  await repo.audit({ merchantId, actorType: 'merchant_user', action: 'merchant.email_confirmed' });
}

export async function submitBusinessProfile(
  repo: IdentityRepo,
  merchantId: string,
  profile: { businessRegNumber: string; tin: string; sector: string; expectedMonthlyVolumeMinor: bigint },
): Promise<{ testKeys: Array<{ plaintext: string; keyType: ApiKeyType }> }> {
  const m = await mustFind(repo, merchantId);
  if (m.status !== 'pending_profile') {
    throw new ServiceError(409, 'invalid_state', `Business profile can only be submitted from pending_profile, not ${m.status}`);
  }

  await repo.updateBusinessProfile(merchantId, profile);
  await transition(repo, m, 'pending_kyb');

  // THE decision that shapes the funnel: test keys are issued HERE, the moment
  // the profile is complete, and not after compliance approves. A developer
  // evaluating you has about twenty minutes of patience. A compliance queue
  // that runs on business days will burn all of it.
  const testKeys = await issueKeyPair(repo, merchantId, 'test');

  await repo.audit({ merchantId, actorType: 'merchant_user', action: 'merchant.profile_submitted' });
  await repo.audit({ merchantId, actorType: 'system', action: 'api_keys.test_issued' });

  return { testKeys };
}

/* ------------------------------------------------------------------ *
 * Screen 3 — KYB review (internal admin action)
 * ------------------------------------------------------------------ */

export async function approveKyb(
  repo: IdentityRepo,
  merchantId: string,
  reviewer: { userId: string },
  riskTier: { dailyVolumeCapMinor: bigint; perTxnMaxMinor: bigint; rollingReserveBps: number },
): Promise<{ liveKeys: Array<{ plaintext: string; keyType: ApiKeyType }> }> {
  const m = await mustFind(repo, merchantId);
  if (m.status !== 'pending_kyb') {
    throw new ServiceError(409, 'invalid_state', `Cannot approve from ${m.status}`);
  }

  const docs = await repo.countKybDocuments(merchantId);
  if (docs.approved < docs.uploaded || docs.uploaded === 0) {
    throw new ServiceError(409, 'documents_incomplete', 'Every uploaded document must be individually approved before the merchant is activated.');
  }

  await transition(repo, m, 'active');
  const liveKeys = await issueKeyPair(repo, merchantId, 'live');

  await repo.audit({
    merchantId,
    actorUserId: reviewer.userId,
    actorType: 'internal_admin',
    action: 'merchant.activated',
    metadata: { riskTier: { ...riskTier, dailyVolumeCapMinor: riskTier.dailyVolumeCapMinor.toString(), perTxnMaxMinor: riskTier.perTxnMaxMinor.toString() } },
  });

  return { liveKeys };
}

export async function rejectKyb(repo: IdentityRepo, merchantId: string, reviewer: { userId: string }, reason: string): Promise<void> {
  const m = await mustFind(repo, merchantId);
  await transition(repo, m, 'kyb_rejected');
  // Test keys survive a rejection. The merchant keeps building while they
  // resubmit, and the alternative — revoking them — breaks a working sandbox
  // integration over a missing utility bill.
  await repo.audit({ merchantId, actorUserId: reviewer.userId, actorType: 'internal_admin', action: 'merchant.kyb_rejected', metadata: { reason } });
}

/* ------------------------------------------------------------------ *
 * Screen 4 — API keys
 * ------------------------------------------------------------------ */

/**
 * Returns plaintext keys. This is the ONLY place they exist, and the caller must
 * put them in the HTTP response and then drop them. Do not log the return value,
 * do not put it in a job payload, do not email it.
 */
async function issueKeyPair(repo: IdentityRepo, merchantId: string, mode: ApiMode) {
  const out: Array<{ plaintext: string; keyType: ApiKeyType }> = [];
  for (const keyType of ['publishable', 'secret'] as const) {
    const minted = mintApiKey(mode, keyType);
    await repo.insertApiKey({
      merchantId,
      mode,
      keyType,
      lookupPrefix: minted.lookupPrefix,
      keyHash: minted.keyHash,
      lastFour: minted.lastFour,
      label: 'Default',
      revokedAt: null,
    });
    out.push({ plaintext: minted.plaintext, keyType });
  }
  return out;
}

export async function createApiKey(
  repo: IdentityRepo,
  merchantId: string,
  input: { mode: ApiMode; keyType: ApiKeyType; label?: string; actorUserId: string },
): Promise<{ plaintext: string; lastFour: string }> {
  const m = await mustFind(repo, merchantId);

  if (input.mode === 'live' && m.status !== 'active') {
    throw new ServiceError(403, 'live_not_available', 'Live keys are issued once your business verification is approved. Your test keys work now.');
  }
  if (input.mode === 'test' && !testKeysAvailable(m.status)) {
    throw new ServiceError(403, 'test_not_available', 'Complete your business details to get test keys.');
  }

  const minted = mintApiKey(input.mode, input.keyType);
  await repo.insertApiKey({
    merchantId,
    mode: input.mode,
    keyType: input.keyType,
    lookupPrefix: minted.lookupPrefix,
    keyHash: minted.keyHash,
    lastFour: minted.lastFour,
    label: input.label,
    revokedAt: null,
  });

  await repo.audit({
    merchantId,
    actorUserId: input.actorUserId,
    actorType: 'merchant_user',
    action: 'api_key.created',
    metadata: { mode: input.mode, keyType: input.keyType, lastFour: minted.lastFour },
  });

  return { plaintext: minted.plaintext, lastFour: minted.lastFour };
}

/**
 * Rotate with a grace period.
 *
 * The old key keeps working until `graceHours` elapses, so a merchant can deploy
 * the new one without a window where every request 401s. Immediate revocation
 * (graceHours = 0) is the compromised-key path and should be a separate,
 * scarier button in the UI.
 */
export async function rotateApiKey(
  repo: IdentityRepo,
  merchantId: string,
  input: { oldKeyId: string; graceHours: number; actorUserId: string },
): Promise<{ plaintext: string; oldKeyValidUntil: Date }> {
  const keys = await repo.listApiKeys(merchantId);
  const old = keys.find((k) => k.id === input.oldKeyId);
  if (!old) throw new ServiceError(404, 'key_not_found', 'No such API key on this account.');
  if (old.revokedAt) throw new ServiceError(409, 'already_revoked', 'That key is already revoked.');

  const created = await createApiKey(repo, merchantId, {
    mode: old.mode,
    keyType: old.keyType,
    label: old.label,
    actorUserId: input.actorUserId,
  });

  const validUntil = new Date(Date.now() + input.graceHours * 3_600_000);
  await repo.revokeApiKey(old.id, validUntil);

  await repo.audit({
    merchantId,
    actorUserId: input.actorUserId,
    actorType: 'merchant_user',
    action: 'api_key.rotated',
    target: old.id,
    metadata: { graceHours: input.graceHours, oldLastFour: old.lastFour },
  });

  return { plaintext: created.plaintext, oldKeyValidUntil: validUntil };
}

/** What the dashboard lists. Note there is no field here that could leak a key. */
export async function listApiKeysForDisplay(repo: IdentityRepo, merchantId: string) {
  const keys = await repo.listApiKeys(merchantId);
  return keys.map((k) => ({
    id: k.id,
    mode: k.mode,
    keyType: k.keyType,
    masked: `${k.keyType === 'secret' ? 'sk' : 'pk'}_${k.mode}_${'•'.repeat(16)}${k.lastFour}`,
    label: k.label,
    createdAt: k.createdAt,
    revokedAt: k.revokedAt,
    active: !k.revokedAt || k.revokedAt > new Date(),
  }));
}

/* ------------------------------------------------------------------ *
 * Screen 5 — gateway connections
 * ------------------------------------------------------------------ */

// Paystack is the only gateway (2026-12-26).
const KNOWN_PROVIDERS = ['paystack'] as const;

/**
 * Connect a gateway, in one of two models.
 *
 *   'platform'  our gateway account carries the charge, funds settle through us
 *   'byo'       the merchant's own gateway account, funds settle directly to them
 *
 * A BYO connection is NOT routable until it has passed a live verification
 * charge. An unverified connection with a typo'd credential would otherwise be
 * discovered by the merchant's first real customer, which is the worst possible
 * moment and the hardest failure to explain.
 */
export async function connectGateway(
  repo: IdentityRepo,
  vault: CredentialVault,
  merchantId: string,
  input: {
    providerKey: string;
    mode: ApiMode;
    model: 'platform' | 'byo';
    credentials?: Record<string, string>;
    actorUserId: string;
  },
): Promise<GatewayConnectionRecord> {
  if (!KNOWN_PROVIDERS.includes(input.providerKey as (typeof KNOWN_PROVIDERS)[number])) {
    throw new ServiceError(400, 'unknown_provider', `Unknown gateway: ${input.providerKey}`);
  }

  const m = await mustFind(repo, merchantId);
  if (input.mode === 'live' && m.status !== 'active') {
    throw new ServiceError(403, 'live_not_available', 'Connect live gateways after your verification is approved.');
  }

  let encrypted: { ciphertext: Buffer; kmsKeyId: string } | undefined;
  if (input.model === 'byo') {
    if (!input.credentials || Object.keys(input.credentials).length === 0) {
      throw new ServiceError(400, 'credentials_required', 'Bring-your-own connections need the gateway credentials.');
    }
    encrypted = await vault.encrypt(input.credentials);
  }

  const conn = await repo.upsertGatewayConnection({
    merchantId,
    providerKey: input.providerKey,
    mode: input.mode,
    model: input.model,
    enabled: true,
    pinned: false,
    excluded: false,
    // Platform connections inherit our already-verified credentials, so they're
    // live immediately. BYO starts unverified and stays unroutable until proven.
    verifiedAt: input.model === 'platform' ? new Date() : null,
    lastError: null,
    credentialsCiphertext: encrypted?.ciphertext,
    credentialsKmsKeyId: encrypted?.kmsKeyId,
  });

  await repo.audit({
    merchantId,
    actorUserId: input.actorUserId,
    actorType: 'merchant_user',
    action: 'gateway.connected',
    target: input.providerKey,
    // Credentials never appear here. The audit log is widely read.
    metadata: { model: input.model, mode: input.mode },
  });

  return conn;
}

/**
 * Prove a BYO connection works before letting the router touch it.
 * `probe` runs a real minimal charge or an auth-only call against the gateway.
 */
export async function verifyGatewayConnection(
  repo: IdentityRepo,
  merchantId: string,
  connectionId: string,
  probe: () => Promise<{ ok: true } | { ok: false; error: string }>,
): Promise<{ verified: boolean; error?: string }> {
  const result = await probe();
  if (result.ok) {
    await repo.markConnectionVerified(connectionId, new Date());
    await repo.audit({ merchantId, actorType: 'system', action: 'gateway.verified', target: connectionId });
    return { verified: true };
  }
  await repo.markConnectionError(connectionId, result.error);
  await repo.audit({ merchantId, actorType: 'system', action: 'gateway.verification_failed', target: connectionId, metadata: { error: result.error } });
  return { verified: false, error: result.error };
}

/** Only verified, enabled, non-excluded connections reach the routing engine. */
export async function routableConnections(repo: IdentityRepo, merchantId: string, mode: ApiMode): Promise<GatewayConnectionRecord[]> {
  const all = await repo.listGatewayConnections(merchantId, mode);
  return all.filter((c) => c.enabled && !c.excluded && c.verifiedAt !== null);
}

/* ------------------------------------------------------------------ *
 * Webhook endpoint registration
 * ------------------------------------------------------------------ */

export async function registerWebhookEndpoint(
  repo: IdentityRepo,
  merchantId: string,
  input: { url: string; mode: ApiMode; actorUserId: string },
): Promise<{ secret: string }> {
  if (!input.url.startsWith('https://')) {
    throw new ServiceError(400, 'https_required', 'Webhook URLs must be HTTPS. Payment events are not safe over plaintext.');
  }
  const { plaintext } = mintWebhookSecret();
  await repo.audit({
    merchantId,
    actorUserId: input.actorUserId,
    actorType: 'merchant_user',
    action: 'webhook_endpoint.created',
    metadata: { url: input.url, mode: input.mode },
  });
  return { secret: plaintext };
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

async function mustFind(repo: IdentityRepo, id: string): Promise<MerchantRecord> {
  const m = await repo.findMerchant(id);
  if (!m) throw new ServiceError(404, 'merchant_not_found', 'No such merchant.');
  return m;
}

/** Every status change goes through the transition map. Illegal ones throw. */
async function transition(repo: IdentityRepo, m: MerchantRecord, to: MerchantStatus): Promise<void> {
  if (!canTransition(m.status, to)) {
    throw new ServiceError(409, 'illegal_transition', `Cannot move a merchant from ${m.status} to ${to}.`);
  }
  await repo.updateMerchantStatus(m.id, to);
}
