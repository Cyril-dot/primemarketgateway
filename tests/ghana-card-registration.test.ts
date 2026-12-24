/**
 * Strict Ghana Card registration (owner order, 2026-12-13).
 *
 * No application submits — and no merchant is approved live —
 * without the Ghana Card front, back and a valid-format number.
 * These run against fake `sql` clients, like the rest of the
 * suite: they verify the shape of what we send Neon and the
 * decisions made from what comes back, without a database.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import {
  AdminRepo, DocumentStore, PostgresStorage, Vault,
  isValidGhanaCardNumber, normalizeGhanaCardNumber, purgeExpiredDocuments,
} from '@primemarketpay/db';
import {
  handleApplyRoutes, missingRequirements, submissionBlockers, GHANA_CARD_STEP,
  type ApplyDeps,
} from '@primemarketpay/api';

const APP_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = '22222222-2222-2222-2222-222222222222';
const VALID_CARD = 'GHA-123456789-0';

interface DocRow { doc_type: string; approved: boolean | null; deleted_at: unknown }
const doc = (doc_type: string, extra: Partial<DocRow> = {}): DocRow =>
  ({ doc_type, approved: null, deleted_at: null, ...extra });

interface State {
  legalName: string | null;
  terms: number;
  docs: DocRow[];
  ownerNumbers: Array<string | null>;
  owners: number;
  appCard: string | null;
  hasCardColumn: boolean;
  blobs: Map<string, Buffer>;
  submitted: boolean;
  ownerInserts: unknown[][];
  documentInserts: unknown[][];
}

function makeState(over: Partial<State> = {}): State {
  return {
    legalName: 'Test Merchant Ltd',
    terms: 3,
    docs: [doc('ghana_card_front'), doc('ghana_card_back')],
    ownerNumbers: [],
    owners: 0,
    appCard: VALID_CARD,
    hasCardColumn: true,
    blobs: new Map(),
    submitted: false,
    ownerInserts: [],
    documentInserts: [],
    ...over,
  };
}

function fakeSql(state: State) {
  return async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');

    if (text.includes('information_schema.columns')) {
      if (text.includes("'ghana_card_number'")) {
        return state.hasCardColumn ? [{ ok: 1 }] : [];
      }
      return [{ ok: 1 }]; // requested_commission_bps probe
    }
    if (text.includes('INSERT INTO document_blobs')) {
      const [key, hex] = values as [string, string];
      state.blobs.set(key, Buffer.from(hex.replace(/^\\x/, ''), 'hex'));
      return [];
    }
    if (text.includes('encode(ciphertext')) {
      const blob = state.blobs.get(values[0] as string);
      return blob ? [{ ciphertext_hex: blob.toString('hex') }] : [];
    }
    if (text.includes('DELETE FROM document_blobs')) {
      state.blobs.delete(values[0] as string);
      return [];
    }
    if (text.includes('SELECT id, status FROM merchant_applications')) {
      return [{ id: APP_ID, status: 'draft' }];
    }
    if (text.includes('SELECT legal_name, business_type')) {
      return [{
        legal_name: state.legalName, business_type: 'retail', tin: 'C0001',
        sector: 'trade', address_line: '1 High St', city: 'Accra',
        expected_monthly_volume_minor: 1000,
      }];
    }
    if (text.includes('SELECT legal_name FROM merchant_applications')) {
      return [{ legal_name: state.legalName }];
    }
    if (text.includes('SELECT ghana_card_number FROM merchant_applications')) {
      return [{ ghana_card_number: state.appCard }];
    }
    if (text.includes('SET ghana_card_number')) {
      state.appCard = values[0] as string | null;
      return [];
    }
    if (text.includes("status = 'submitted'")) {
      state.submitted = true;
      return [];
    }
    if (text.includes('UPDATE merchant_applications')) return [];
    if (text.includes('FROM kyb_documents')) return state.docs;
    if (text.includes('INSERT INTO kyb_documents')) {
      state.documentInserts.push(values);
      return [];
    }
    if (text.includes('SELECT ghana_card_number FROM business_owners')) {
      return state.ownerNumbers.map((ghana_card_number) => ({ ghana_card_number }));
    }
    if (text.includes('INSERT INTO business_owners')) {
      state.ownerInserts.push(values);
      return [];
    }
    if (text.includes('count(*)::int AS n FROM business_owners')) {
      return [{ n: state.owners }];
    }
    if (text.includes('FROM identity_verifications')) return [{ n: 0 }];
    if (text.includes('FROM settlement_accounts')) return [{ n: 0 }];
    if (text.includes('FROM terms_acceptances')) return [{ n: state.terms }];
    return [];
  };
}

function makeDeps(state: State, over: Partial<ApplyDeps> = {}): ApplyDeps {
  return {
    sessions: { resolve: async () => ({ kind: 'merchant', userId: USER_ID }) } as never,
    sql: fakeSql(state),
    log: () => {},
    ...over,
  };
}

async function callRoute(
  deps: ApplyDeps, method: string, path: string, body: unknown = {},
): Promise<{ status: number; body: any }> {
  const req = {
    method,
    headers: { cookie: 'primemarketpay_session=test-token' },
    socket: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body));
    },
  };
  let status = 0;
  let payload = '';
  const res = {
    writeHead(code: number) { status = code; },
    end(chunk?: string) { payload = chunk ?? ''; },
  };
  await handleApplyRoutes(req as never, res as never, path, deps);
  return { status, body: payload ? JSON.parse(payload) : null };
}

/* ------------------------------------------------------------------ *
 * Card number format
 * ------------------------------------------------------------------ */

test('card number: printed format passes, everything else fails', () => {
  assert.equal(isValidGhanaCardNumber('GHA-123456789-0'), true);
  assert.equal(isValidGhanaCardNumber('gha-123456789-0'), true, 'case is normalised');
  assert.equal(isValidGhanaCardNumber(' GHA-123456789-0 '), true, 'spaces are normalised');

  assert.equal(isValidGhanaCardNumber('GHA-12345678-0'), false, 'eight digits');
  assert.equal(isValidGhanaCardNumber('GHA-1234567890-0'), false, 'ten digits');
  assert.equal(isValidGhanaCardNumber('GHA-123456789-01'), false, 'two check digits');
  assert.equal(isValidGhanaCardNumber('1234567890'), false, 'no prefix or dashes');
  assert.equal(isValidGhanaCardNumber('GHA1234567890'), false, 'no dashes');
  assert.equal(isValidGhanaCardNumber('GHA-12345678A-0'), false, 'letter among digits');
  assert.equal(isValidGhanaCardNumber(''), false);
  assert.equal(isValidGhanaCardNumber(null), false);
  assert.equal(isValidGhanaCardNumber(undefined), false);
  assert.equal(isValidGhanaCardNumber(1234567890), false);

  assert.equal(normalizeGhanaCardNumber(' gha-123456789-0 '), VALID_CARD);
  assert.equal(normalizeGhanaCardNumber(''), null);
});

/* ------------------------------------------------------------------ *
 * Submission blockers
 * ------------------------------------------------------------------ */

test('complete card + name + terms submits clean', async () => {
  const deps = makeDeps(makeState());
  assert.deepEqual(await submissionBlockers(deps, APP_ID), []);
});

test('missing front, back and number each block submission at the card step', async () => {
  const deps = makeDeps(makeState({ docs: [], appCard: null }));
  const missing = await submissionBlockers(deps, APP_ID);
  assert.deepEqual(
    missing.map((m) => m.field),
    ['ghana_card_front', 'ghana_card_back', 'ghana_card_number'],
  );
  for (const m of missing) {
    assert.equal(m.step, GHANA_CARD_STEP);
    assert.equal(m.blocking, true);
  }
});

test('missing only the back blocks on the back alone', async () => {
  const deps = makeDeps(makeState({ docs: [doc('ghana_card_front')] }));
  const missing = await submissionBlockers(deps, APP_ID);
  assert.deepEqual(missing.map((m) => m.field), ['ghana_card_back']);
});

test('a malformed stored number does not satisfy the gate', async () => {
  const deps = makeDeps(makeState({ appCard: 'GHA-123-4' }));
  const missing = await submissionBlockers(deps, APP_ID);
  assert.deepEqual(missing.map((m) => m.field), ['ghana_card_number']);
});

test('a valid number on a business owner satisfies the gate', async () => {
  const deps = makeDeps(makeState({ appCard: null, ownerNumbers: [null, VALID_CARD] }));
  assert.deepEqual(await submissionBlockers(deps, APP_ID), []);
});

test('purged or rejected card documents do not count', async () => {
  const deps = makeDeps(makeState({
    docs: [
      doc('ghana_card_front', { deleted_at: new Date() }),
      doc('ghana_card_back', { approved: false }),
    ],
  }));
  const missing = await submissionBlockers(deps, APP_ID);
  assert.deepEqual(missing.map((m) => m.field), ['ghana_card_front', 'ghana_card_back']);
});

test('pre-042 database (no card column) still blocks, never crashes open', async () => {
  const deps = makeDeps(makeState({ hasCardColumn: false, appCard: VALID_CARD }));
  const missing = await submissionBlockers(deps, APP_ID);
  assert.deepEqual(missing.map((m) => m.field), ['ghana_card_number']);
});

test('legal name and terms still gate alongside the card', async () => {
  const deps = makeDeps(makeState({ legalName: null, terms: 2 }));
  const missing = await submissionBlockers(deps, APP_ID);
  assert.deepEqual(missing.map((m) => m.field), ['legal_name', 'terms']);
});

test('missingRequirements agrees with the gate on the card', async () => {
  const state = makeState({ docs: [doc('ghana_card_front')], appCard: null });
  const deps = makeDeps(state);
  const checklist = await missingRequirements(deps, APP_ID);
  const cardItems = checklist.filter((m) => m.field.startsWith('ghana_card'));
  const blockers = await submissionBlockers(deps, APP_ID);
  assert.deepEqual(cardItems, blockers);
  assert.ok(cardItems.every((m) => m.blocking && m.step === GHANA_CARD_STEP));
  // Advisory items are still listed, marked non-blocking.
  const owners = checklist.find((m) => m.field === 'owners');
  assert.equal(owners?.blocking, false);
});

/* ------------------------------------------------------------------ *
 * Routes: card number acceptance
 * ------------------------------------------------------------------ */

test('PATCH /v1/apply stores a valid card number, normalised', async () => {
  const state = makeState({ appCard: null });
  const res = await callRoute(makeDeps(state), 'PATCH', '/v1/apply', {
    ghana_card_number: 'gha-123456789-0',
  });
  assert.equal(res.status, 200);
  assert.equal(state.appCard, VALID_CARD);
});

test('PATCH /v1/apply refuses a malformed card number', async () => {
  const state = makeState({ appCard: null });
  const res = await callRoute(makeDeps(state), 'PATCH', '/v1/apply', {
    ghana_card_number: '12345',
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'invalid_ghana_card_number');
  assert.equal(state.appCard, null, 'nothing stored');
});

test('PATCH /v1/apply pre-042 refuses rather than dropping the number', async () => {
  const state = makeState({ appCard: null, hasCardColumn: false });
  const res = await callRoute(makeDeps(state), 'PATCH', '/v1/apply', {
    ghana_card_number: VALID_CARD,
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'migration_required');
});

test('POST /v1/apply/owners refuses a malformed card number', async () => {
  const state = makeState();
  const res = await callRoute(makeDeps(state), 'POST', '/v1/apply/owners', {
    full_name: 'Ama Serwaa', ghana_card_number: 'GHA-123',
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'invalid_ghana_card_number');
  assert.equal(state.ownerInserts.length, 0);
});

test('POST /v1/apply/submit is incomplete without the card', async () => {
  const state = makeState({ docs: [], appCard: null });
  const res = await callRoute(makeDeps(state), 'POST', '/v1/apply/submit', {});
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'incomplete');
  assert.deepEqual(
    res.body.error.missing.map((m: any) => m.field),
    ['ghana_card_front', 'ghana_card_back', 'ghana_card_number'],
  );
  assert.equal(state.submitted, false);
});

test('POST /v1/apply/submit goes through with the full card', async () => {
  const state = makeState();
  const res = await callRoute(makeDeps(state), 'POST', '/v1/apply/submit', {});
  assert.equal(res.status, 200);
  assert.equal(state.submitted, true);
});

/* ------------------------------------------------------------------ *
 * Postgres storage backend
 * ------------------------------------------------------------------ */

function blobSql(blobs: Map<string, Buffer>) {
  return async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    if (text.includes('INSERT INTO document_blobs')) {
      const [key, hex] = values as [string, string];
      assert.match(hex, /^\\x[0-9a-f]+$/, 'bytes cross as hex with a ::bytea cast');
      blobs.set(key, Buffer.from(hex.slice(2), 'hex'));
      return [];
    }
    if (text.includes('encode(ciphertext')) {
      const blob = blobs.get(values[0] as string);
      return blob ? [{ ciphertext_hex: blob.toString('hex') }] : [];
    }
    if (text.includes('DELETE FROM document_blobs')) {
      blobs.delete(values[0] as string);
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
}

test('PostgresStorage put/get/delete round-trips', async () => {
  const blobs = new Map<string, Buffer>();
  const storage = new PostgresStorage(blobSql(blobs) as never);
  assert.equal(storage.name, 'postgres');

  const bytes = randomBytes(1024);
  await storage.put('ab/cd/key-1', bytes);
  assert.deepEqual(await storage.get('ab/cd/key-1'), bytes);

  await storage.put('ab/cd/key-1', Buffer.from('replaced'));
  assert.equal((await storage.get('ab/cd/key-1')).toString(), 'replaced');

  await storage.remove('ab/cd/key-1');
  await assert.rejects(() => storage.get('ab/cd/key-1'), /not found/i);
  await storage.remove('ab/cd/key-1'); // already gone is fine
});

test('DocumentStore on Postgres stores ciphertext, never plaintext', async () => {
  const blobs = new Map<string, Buffer>();
  const vault = new Vault(randomBytes(32).toString('base64'));
  const store = new DocumentStore(new PostgresStorage(blobSql(blobs) as never), vault);
  assert.equal(store.backendName, 'postgres');

  const photo = Buffer.from('fake-jpeg-bytes-of-a-ghana-card');
  const stored = await store.put(photo, 'image/jpeg');
  assert.equal(stored.backend, 'postgres');

  const atRest = blobs.get(stored.storageKey);
  assert.ok(atRest, 'blob row written');
  assert.equal(atRest.includes(photo), false, 'plaintext is not in the table');
  assert.equal(atRest.includes(Buffer.from(photo.toString('base64'))), false);

  assert.deepEqual(await store.get(stored.storageKey, stored.keyId, 'postgres'), photo);

  await store.remove(stored.storageKey, 'postgres');
  assert.equal(blobs.size, 0);
});

test('document upload records the postgres backend on the row', async () => {
  const state = makeState({ docs: [] });
  const vault = new Vault(randomBytes(32).toString('base64'));
  const documents = new DocumentStore(
    new PostgresStorage(fakeSql(state) as never), vault,
  );
  const data = `data:image/jpeg;base64,${Buffer.from('card-front').toString('base64')}`;
  const res = await callRoute(
    makeDeps(state, { documents }), 'POST', '/v1/apply/documents',
    { doc_type: 'ghana_card_front', data, filename: 'front.jpg' },
  );
  assert.equal(res.status, 201);
  assert.equal(res.body.doc_type, 'ghana_card_front');
  assert.equal(state.blobs.size, 1, 'ciphertext landed in document_blobs');
  const insert = state.documentInserts[0];
  assert.ok(insert.includes('ghana_card_front'));
  assert.ok(insert.includes('postgres'), 'storage_backend is postgres, not local');
});

test('upload without a configured store still refuses 503', async () => {
  const state = makeState();
  const res = await callRoute(makeDeps(state), 'POST', '/v1/apply/documents', {
    doc_type: 'ghana_card_front',
    data: `data:image/jpeg;base64,${Buffer.from('x').toString('base64')}`,
  });
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'storage_unavailable');
});

test('retention purge deletes bytes and stamps the row, keeps the row', async () => {
  const blobs = new Map<string, Buffer>([['k1', Buffer.from('ciphertext')]]);
  const vault = new Vault(randomBytes(32).toString('base64'));
  const store = new DocumentStore(new PostgresStorage(blobSql(blobs) as never), vault);

  const stamped: unknown[] = [];
  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    if (text.includes('FROM kyb_documents')) {
      return [{ id: APP_ID, storage_key: 'k1', storage_backend: 'postgres' }];
    }
    if (text.includes('UPDATE kyb_documents SET deleted_at')) {
      stamped.push(values[0]);
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };

  const purged = await purgeExpiredDocuments(sql as never, store);
  assert.equal(purged, 1);
  assert.equal(blobs.size, 0, 'blob row removed');
  assert.deepEqual(stamped, [APP_ID], 'kyb_documents row stamped, not deleted');
});

/* ------------------------------------------------------------------ *
 * Approval gate
 * ------------------------------------------------------------------ */

function adminSql(state: State) {
  return async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const text = strings.join('?');
    if (text.includes('FROM merchant_applications a')) {
      return [{
        id: APP_ID, user_id: USER_ID, legal_name: 'Test Merchant Ltd',
        trading_name: null, status: 'submitted',
      }];
    }
    if (text.includes('AS owners')) {
      return [{ owners: 0, ids: 0, accounts: 0, terms: state.terms }];
    }
    if (text.includes('FROM kyb_documents')) return state.docs;
    if (text.includes('SELECT ghana_card_number FROM business_owners')) {
      return state.ownerNumbers.map((ghana_card_number) => ({ ghana_card_number }));
    }
    if (text.includes('information_schema.columns')) return [{ ok: 1 }];
    if (text.includes('SELECT ghana_card_number FROM merchant_applications')) {
      return [{ ghana_card_number: state.appCard }];
    }
    return []; // merchant insert, updates, audit
  };
}

const RISK = {
  dailyCapMinor: 100_000n, perTxnMaxMinor: 10_000n, reserveBps: 0, settlementDays: 1,
};

test('approval refuses without the card front', async () => {
  const repo = new AdminRepo(adminSql(makeState({ docs: [doc('ghana_card_back')] })) as never);
  const result = await repo.approveApplication('app_x', USER_ID, RISK);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? '', /front/);
});

test('approval refuses without a valid card number', async () => {
  const repo = new AdminRepo(adminSql(makeState({ appCard: 'nope' })) as never);
  const result = await repo.approveApplication('app_x', USER_ID, RISK);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? '', /card number/i);
});

test('approval still refuses without terms, card or no card', async () => {
  const repo = new AdminRepo(adminSql(makeState({ terms: 0 })) as never);
  const result = await repo.approveApplication('app_x', USER_ID, RISK);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? '', /Terms/);
});

test('approval goes through with terms and the full card', async () => {
  const repo = new AdminRepo(adminSql(makeState()) as never);
  const result = await repo.approveApplication('app_x', USER_ID, RISK);
  assert.equal(result.ok, true);
  assert.ok(result.merchantPublicId?.startsWith('mch_'));
});
