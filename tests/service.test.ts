/**
 * Onboarding service tests, against an in-memory repo.
 *
 * The cases that matter are the ordering ones: can a merchant get live keys
 * without approval, can an unverified BYO connection reach the router, does a
 * rotation leave a window where nothing works.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  signUp,
  confirmEmail,
  submitBusinessProfile,
  approveKyb,
  rejectKyb,
  createApiKey,
  rotateApiKey,
  listApiKeysForDisplay,
  connectGateway,
  verifyGatewayConnection,
  routableConnections,
  registerWebhookEndpoint,
  ServiceError,
  parseApiKey,
  type IdentityRepo,
  type CredentialVault,
  type MerchantRecord,
  type ApiKeyRecord,
  type GatewayConnectionRecord,
  type MerchantStatus,
} from '@primemarketpay/identity';

/* ------------------------------------------------------------------ *
 * In-memory fixtures
 * ------------------------------------------------------------------ */

function makeRepo() {
  const merchants = new Map<string, MerchantRecord>();
  const keys: ApiKeyRecord[] = [];
  const conns: GatewayConnectionRecord[] = [];
  const audits: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
  let docs = { uploaded: 2, approved: 2 };
  let seq = 0;

  const repo: IdentityRepo = {
    async createMerchant(input) {
      const m: MerchantRecord = { id: `mrc_${++seq}`, publicId: input.publicId, legalName: input.legalName, status: 'pending_email' };
      merchants.set(m.id, m);
      return m;
    },
    async findMerchant(id) {
      return merchants.get(id) ?? null;
    },
    async updateMerchantStatus(id, status) {
      const m = merchants.get(id)!;
      merchants.set(id, { ...m, status });
    },
    async updateBusinessProfile() {},
    async insertApiKey(rec) {
      const full: ApiKeyRecord = { ...rec, id: `key_${++seq}`, createdAt: new Date() };
      keys.push(full);
      return full;
    },
    async listApiKeys(merchantId) {
      return keys.filter((k) => k.merchantId === merchantId);
    },
    async revokeApiKey(id, at) {
      const k = keys.find((x) => x.id === id)!;
      k.revokedAt = at;
    },
    async countKybDocuments() {
      return docs;
    },
    async upsertGatewayConnection(rec) {
      const existing = conns.find((c) => c.merchantId === rec.merchantId && c.providerKey === rec.providerKey && c.mode === rec.mode);
      if (existing) {
        Object.assign(existing, rec);
        return existing;
      }
      const full: GatewayConnectionRecord = { ...rec, id: `con_${++seq}` };
      conns.push(full);
      return full;
    },
    async listGatewayConnections(merchantId, mode) {
      return conns.filter((c) => c.merchantId === merchantId && c.mode === mode);
    },
    async markConnectionVerified(id, at) {
      const c = conns.find((x) => x.id === id)!;
      c.verifiedAt = at;
      c.lastError = null;
    },
    async markConnectionError(id, error) {
      const c = conns.find((x) => x.id === id)!;
      c.lastError = error;
      c.verifiedAt = null;
    },
    async audit(entry) {
      audits.push({ action: entry.action, metadata: entry.metadata });
    },
  };

  return { repo, audits, keys, conns, setDocs: (d: { uploaded: number; approved: number }) => (docs = d) };
}

const vault: CredentialVault = {
  async encrypt(plaintext) {
    return { ciphertext: Buffer.from(JSON.stringify(plaintext)), kmsKeyId: 'kms_test' };
  },
  async decrypt(ciphertext) {
    return JSON.parse(ciphertext.toString());
  },
};

async function throughProfile(repo: IdentityRepo) {
  const { merchant } = await signUp(repo, { legalName: 'Kaya Foods Ltd', email: 'ama@kaya.com', passwordHash: 'argon2$x' });
  await confirmEmail(repo, merchant.id);
  const { testKeys } = await submitBusinessProfile(repo, merchant.id, {
    businessRegNumber: 'CS123',
    tin: 'C000',
    sector: 'food',
    expectedMonthlyVolumeMinor: 5_000_000n,
  });
  return { merchant, testKeys };
}

/* ------------------------------------------------------------------ *
 * Onboarding sequence
 * ------------------------------------------------------------------ */

test('signup issues no keys at all', async () => {
  const { repo, keys } = makeRepo();
  await signUp(repo, { legalName: 'Kaya', email: 'a@b.com', passwordHash: 'h' });
  assert.equal(keys.length, 0, 'an unconfirmed email must not get credentials');
});

test('confirming email twice is idempotent, not an error', async () => {
  const { repo } = makeRepo();
  const { merchant } = await signUp(repo, { legalName: 'Kaya', email: 'a@b.com', passwordHash: 'h' });
  await confirmEmail(repo, merchant.id);
  await confirmEmail(repo, merchant.id);
  assert.equal((await repo.findMerchant(merchant.id))!.status, 'pending_profile');
});

test('submitting the business profile issues a test key pair immediately', async () => {
  const { repo } = makeRepo();
  const { merchant, testKeys } = await throughProfile(repo);

  assert.equal(testKeys.length, 2);
  assert.equal((await repo.findMerchant(merchant.id))!.status, 'pending_kyb');
  for (const k of testKeys) {
    const parsed = parseApiKey(k.plaintext);
    assert.ok(parsed);
    assert.equal(parsed.mode, 'test', 'must be test mode before approval');
  }
});

test('live keys cannot be created before KYB approval', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);

  await assert.rejects(
    () => createApiKey(repo, merchant.id, { mode: 'live', keyType: 'secret', actorUserId: 'u1' }),
    (e: ServiceError) => e.status === 403 && e.code === 'live_not_available',
  );
});

test('approval issues live keys and activates the merchant', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);

  const { liveKeys } = await approveKyb(repo, merchant.id, { userId: 'admin1' }, {
    dailyVolumeCapMinor: 10_000_000n,
    perTxnMaxMinor: 500_000n,
    rollingReserveBps: 500,
  });

  assert.equal((await repo.findMerchant(merchant.id))!.status, 'active');
  assert.equal(liveKeys.length, 2);
  assert.equal(parseApiKey(liveKeys[0].plaintext)!.mode, 'live');
});

test('approval is blocked while any uploaded document is unreviewed', async () => {
  const { repo, setDocs } = makeRepo();
  const { merchant } = await throughProfile(repo);
  setDocs({ uploaded: 3, approved: 2 });

  await assert.rejects(
    () => approveKyb(repo, merchant.id, { userId: 'admin1' }, { dailyVolumeCapMinor: 1n, perTxnMaxMinor: 1n, rollingReserveBps: 0 }),
    (e: ServiceError) => e.code === 'documents_incomplete',
  );
});

test('rejection keeps the test keys alive so the merchant keeps building', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);
  await rejectKyb(repo, merchant.id, { userId: 'admin1' }, 'Proof of address illegible');

  const listed = await listApiKeysForDisplay(repo, merchant.id);
  assert.equal(listed.filter((k) => k.mode === 'test' && k.active).length, 2);
  assert.equal((await repo.findMerchant(merchant.id))!.status, 'kyb_rejected');
});

test('an illegal status jump is refused', async () => {
  const { repo } = makeRepo();
  const { merchant } = await signUp(repo, { legalName: 'Kaya', email: 'a@b.com', passwordHash: 'h' });
  // Skipping email confirmation entirely.
  await assert.rejects(
    () => submitBusinessProfile(repo, merchant.id, { businessRegNumber: 'x', tin: 'y', sector: 'z', expectedMonthlyVolumeMinor: 1n }),
    (e: ServiceError) => e.status === 409,
  );
});

/* ------------------------------------------------------------------ *
 * Key rotation
 * ------------------------------------------------------------------ */

test('rotation leaves both keys working during the grace period', async () => {
  const { repo, keys } = makeRepo();
  const { merchant } = await throughProfile(repo);
  const oldKey = keys.find((k) => k.keyType === 'secret')!;

  const { plaintext, oldKeyValidUntil } = await rotateApiKey(repo, merchant.id, {
    oldKeyId: oldKey.id,
    graceHours: 24,
    actorUserId: 'u1',
  });

  assert.ok(oldKeyValidUntil > new Date(), 'old key must not die instantly');
  assert.ok(parseApiKey(plaintext));

  const listed = await listApiKeysForDisplay(repo, merchant.id);
  const secrets = listed.filter((k) => k.keyType === 'secret');
  assert.equal(secrets.length, 2);
  assert.equal(secrets.every((k) => k.active), true, 'no window where nothing works');
});

test('immediate revocation is available for a compromised key', async () => {
  const { repo, keys } = makeRepo();
  const { merchant } = await throughProfile(repo);
  const oldKey = keys.find((k) => k.keyType === 'secret')!;

  await rotateApiKey(repo, merchant.id, { oldKeyId: oldKey.id, graceHours: 0, actorUserId: 'u1' });
  await new Promise((r) => setTimeout(r, 5));

  const listed = await listApiKeysForDisplay(repo, merchant.id);
  assert.equal(listed.find((k) => k.id === oldKey.id)!.active, false);
});

test('rotating an already-revoked key is refused', async () => {
  const { repo, keys } = makeRepo();
  const { merchant } = await throughProfile(repo);
  const k = keys.find((x) => x.keyType === 'secret')!;
  await rotateApiKey(repo, merchant.id, { oldKeyId: k.id, graceHours: 0, actorUserId: 'u1' });

  await assert.rejects(
    () => rotateApiKey(repo, merchant.id, { oldKeyId: k.id, graceHours: 0, actorUserId: 'u1' }),
    (e: ServiceError) => e.code === 'already_revoked',
  );
});

test('the dashboard listing never exposes a usable key', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);
  const listed = await listApiKeysForDisplay(repo, merchant.id);

  for (const k of listed) {
    assert.ok(k.masked.includes('•'));
    assert.equal(parseApiKey(k.masked), null, 'a masked key must not parse as a real one');
    assert.equal('keyHash' in k, false);
    assert.equal('lookupPrefix' in k, false);
  }
});

/* ------------------------------------------------------------------ *
 * Gateway connections
 * ------------------------------------------------------------------ */

test('a platform connection is routable immediately', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);

  await connectGateway(repo, vault, merchant.id, { providerKey: 'paystack', mode: 'test', model: 'platform', actorUserId: 'u1' });
  const routable = await routableConnections(repo, merchant.id, 'test');
  assert.equal(routable.length, 1);
});

test('a BYO connection is NOT routable until it is verified', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);

  const conn = await connectGateway(repo, vault, merchant.id, {
    providerKey: 'paystack',
    mode: 'test',
    model: 'byo',
    credentials: { clientId: 'x', clientSecret: 'y' },
    actorUserId: 'u1',
  });

  assert.equal(conn.verifiedAt, null);
  assert.equal((await routableConnections(repo, merchant.id, 'test')).length, 0, 'unverified credentials must never carry a real charge');

  await verifyGatewayConnection(repo, merchant.id, conn.id, async () => ({ ok: true }));
  assert.equal((await routableConnections(repo, merchant.id, 'test')).length, 1);
});

test('a failed verification records the error and stays unroutable', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);
  const conn = await connectGateway(repo, vault, merchant.id, {
    providerKey: 'paystack',
    mode: 'test',
    model: 'byo',
    credentials: { basicAuth: 'wrong' },
    actorUserId: 'u1',
  });

  const result = await verifyGatewayConnection(repo, merchant.id, conn.id, async () => ({ ok: false, error: 'AUTH_ERROR' }));
  assert.equal(result.verified, false);
  assert.equal((await routableConnections(repo, merchant.id, 'test')).length, 0);
});

test('BYO without credentials is refused', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);
  await assert.rejects(
    () => connectGateway(repo, vault, merchant.id, { providerKey: 'paystack', mode: 'test', model: 'byo', actorUserId: 'u1' }),
    (e: ServiceError) => e.code === 'credentials_required',
  );
});

test('an unknown gateway is refused', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);
  await assert.rejects(
    () => connectGateway(repo, vault, merchant.id, { providerKey: 'unknown-gateway', mode: 'test', model: 'platform', actorUserId: 'u1' }),
    (e: ServiceError) => e.code === 'unknown_provider',
  );
});

test('gateway credentials never reach the audit log', async () => {
  const { repo, audits } = makeRepo();
  const { merchant } = await throughProfile(repo);
  await connectGateway(repo, vault, merchant.id, {
    providerKey: 'paystack',
    mode: 'test',
    model: 'byo',
    credentials: { secretKey: 'SUPERSECRET123' },
    actorUserId: 'u1',
  });

  const dump = JSON.stringify(audits);
  assert.equal(dump.includes('SUPERSECRET123'), false, 'the audit log is widely read — no credentials in it');
});

test('webhook endpoints must be HTTPS', async () => {
  const { repo } = makeRepo();
  const { merchant } = await throughProfile(repo);
  await assert.rejects(
    () => registerWebhookEndpoint(repo, merchant.id, { url: 'http://shop.com/hook', mode: 'test', actorUserId: 'u1' }),
    (e: ServiceError) => e.code === 'https_required',
  );
  const { secret } = await registerWebhookEndpoint(repo, merchant.id, { url: 'https://shop.com/hook', mode: 'test', actorUserId: 'u1' });
  assert.match(secret, /^whsec_/);
});
