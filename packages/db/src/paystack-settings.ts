/**
 * Paystack gateway settings — the admin-set credentials store
 * (migration 043, owner order 2026-12-25: Paystack as a gateway
 * option, direct MoMo push, admin payout endpoint).
 *
 * Single row, admin-set,
 * secrets ENCRYPTED at rest with the Vault (AES-256-GCM), masked
 * reads (last four only), blank keeps existing, reads fail soft
 * pre-migration. The adapter is registered from these stored
 * credentials first, environment variables second (see
 * packages/api/src/providers.ts ensurePaystackProvider).
 *
 * Paystack has FOUR values: secret key (sk_test_/sk_live_ — the
 * prefix is the mode), public key (pk_…), an optional whsec_
 * webhook signing secret, and our own ingress callback token
 * (path secret in the webhook URL, generated on first save or
 * adopted from PAYSTACK_CALLBACK_TOKEN). Per-method toggles
 * (MoMo / card / bank / payouts) sit beside the keys: a method
 * whose toggle is off is disabled plainly, never rerouted to
 * another gateway.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { randomBytes } from 'node:crypto';
import type { Vault } from './vault.js';

type Sql = NeonQueryFunction<false, false>;

/**
 * Normalise a callback base URL: strip trailing slashes and any
 * already-appended /provider/<key>/callback[/<token>] suffix, so
 * the webhook URL builders can append the canonical path exactly
 * once whatever shape the operator pasted into CALLBACK_BASE_URL.
 */
export function normalizeCallbackBaseUrl(raw: string): string {
  const base = raw.replace(/\/+$/, '');
  return base
    .replace(/\/provider\/[^/]+\/callback(\/[^/]+)?$/, '')
    .replace(/\/+$/, '');
}

export const PAYSTACK_API_BASE_URL = 'https://api.paystack.co';

export interface PaystackCredentials {
  secretKey: string;
  publicKey: string | null;
  webhookSecret: string | null;
  callbackToken: string;
}

export interface PaystackMethodToggles {
  momoEnabled: boolean;
  cardEnabled: boolean;
  bankEnabled: boolean;
  payoutsEnabled: boolean;
}

export interface PaystackSettingsMasked extends PaystackMethodToggles {
  configured: boolean;
  secretKeyMasked: string | null;
  publicKeyMasked: string | null;
  webhookSecretMasked: string | null;
  callbackTokenMasked: string | null;
  /** 'test' | 'live' from the stored secret-key prefix, null when unset. */
  mode: 'test' | 'live' | null;
  /** Full webhook URL (token included) — shown only to a signed-in admin. */
  webhookUrl: string | null;
  updatedAt: string | null;
}

interface SettingsRow {
  secret_key_encrypted: Buffer | null;
  secret_key_last_four: string | null;
  secret_key_key_id: string | null;
  public_key_encrypted: Buffer | null;
  public_key_last_four: string | null;
  public_key_key_id: string | null;
  webhook_secret_encrypted: Buffer | null;
  webhook_secret_last_four: string | null;
  webhook_secret_key_id: string | null;
  callback_token_encrypted: Buffer | null;
  callback_token_last_four: string | null;
  callback_token_key_id: string | null;
  momo_enabled: boolean;
  card_enabled: boolean;
  bank_enabled: boolean;
  payouts_enabled: boolean;
  updated_at: string | null;
}

async function readRow(sql: Sql): Promise<SettingsRow | null> {
  try {
    const rows = (await sql`
      SELECT secret_key_encrypted, secret_key_last_four, secret_key_key_id,
             public_key_encrypted, public_key_last_four, public_key_key_id,
             webhook_secret_encrypted, webhook_secret_last_four, webhook_secret_key_id,
             callback_token_encrypted, callback_token_last_four, callback_token_key_id,
             momo_enabled, card_enabled, bank_enabled, payouts_enabled,
             updated_at
      FROM paystack_settings WHERE id = TRUE
    `) as unknown as Array<SettingsRow>;
    return rows[0] ?? null;
  } catch {
    // Pre-migration 043: no table, no settings — not configured.
    return null;
  }
}

function mask(lastFour: string | null): string | null {
  return lastFour ? `••••${lastFour}` : null;
}

function modeFromLastFourRow(row: SettingsRow | null): 'test' | 'live' | null {
  // The prefix is not stored in clear; mode is derived when the
  // secret is decrypted (getPaystackSettings) or supplied on save.
  // Masked reads report null and the admin API fills it from the
  // decrypted credential when a vault is available.
  void row;
  return null;
}

/** Stored credentials, decrypted. Null = not configured. Never logged. */
export async function getPaystackSettings(
  sql: Sql,
  vault?: Vault | null,
): Promise<PaystackCredentials | null> {
  const row = await readRow(sql);
  if (!row || !vault) return null;
  if (!row.secret_key_encrypted || !row.callback_token_encrypted) return null;
  try {
    return {
      secretKey: vault.open(row.secret_key_encrypted, row.secret_key_key_id ?? undefined),
      publicKey: row.public_key_encrypted
        ? vault.open(row.public_key_encrypted, row.public_key_key_id ?? undefined)
        : null,
      webhookSecret: row.webhook_secret_encrypted
        ? vault.open(row.webhook_secret_encrypted, row.webhook_secret_key_id ?? undefined)
        : null,
      callbackToken: vault.open(row.callback_token_encrypted, row.callback_token_key_id ?? undefined),
    };
  } catch {
    return null;
  }
}

/**
 * Method toggles. Fail soft: pre-migration / no row means every
 * method defaults ON at the toggle level — the keys gate is what
 * actually disables Paystack until an admin saves credentials.
 */
export async function getPaystackToggles(sql: Sql): Promise<PaystackMethodToggles> {
  const row = await readRow(sql);
  return {
    momoEnabled: row?.momo_enabled ?? true,
    cardEnabled: row?.card_enabled ?? true,
    bankEnabled: row?.bank_enabled ?? true,
    payoutsEnabled: row?.payouts_enabled ?? true,
  };
}

export async function getPaystackSettingsMasked(sql: Sql): Promise<PaystackSettingsMasked> {
  const row = await readRow(sql);
  return {
    configured: Boolean(row?.secret_key_encrypted && row?.callback_token_encrypted),
    secretKeyMasked: mask(row?.secret_key_last_four ?? null),
    publicKeyMasked: mask(row?.public_key_last_four ?? null),
    webhookSecretMasked: mask(row?.webhook_secret_last_four ?? null),
    callbackTokenMasked: mask(row?.callback_token_last_four ?? null),
    mode: modeFromLastFourRow(row),
    momoEnabled: row?.momo_enabled ?? true,
    cardEnabled: row?.card_enabled ?? true,
    bankEnabled: row?.bank_enabled ?? true,
    payoutsEnabled: row?.payouts_enabled ?? true,
    webhookUrl: null,
    updatedAt: row?.updated_at ?? null,
  };
}

/**
 * The webhook URL the admin registers in the Paystack dashboard
 * (Settings → API Keys & Webhooks). Stored callback token first,
 * PAYSTACK_CALLBACK_TOKEN env second — the ingress validates
 * against the same value, so the URL shown must carry it.
 */
export async function paystackWebhookUrl(
  sql: Sql,
  vault: Vault | null | undefined,
  callbackBaseUrl?: string,
): Promise<string | null> {
  const creds = await getPaystackSettings(sql, vault);
  const token = creds?.callbackToken ?? process.env.PAYSTACK_CALLBACK_TOKEN ?? null;
  if (!token) return null;
  const base = normalizeCallbackBaseUrl(callbackBaseUrl ?? process.env.CALLBACK_BASE_URL ?? 'https://primemarketgateway.onrender.com');
  return `${base}/provider/paystack/callback/${token}`;
}

export interface PaystackSettingsInput {
  /** Non-empty replaces; empty/omitted keeps existing. Never send a masked value. */
  secretKey?: string;
  publicKey?: string;
  webhookSecret?: string;
  momoEnabled?: boolean;
  cardEnabled?: boolean;
  bankEnabled?: boolean;
  payoutsEnabled?: boolean;
}

/**
 * Create or update the single settings row. Requires a vault —
 * refuses rather than storing plaintext. Callback token minted on
 * first save (or adopted from PAYSTACK_CALLBACK_TOKEN) and kept
 * across saves so the registered webhook URL never breaks.
 */
export async function upsertPaystackSettings(
  sql: Sql,
  vault: Vault,
  input: PaystackSettingsInput,
  adminId: string,
  callbackBaseUrl?: string,
): Promise<PaystackSettingsMasked> {
  const existing = await readRow(sql);

  const secretKey = input.secretKey ? vault.seal(input.secretKey) : null;
  const publicKey = input.publicKey ? vault.seal(input.publicKey) : null;
  const webhookSecret = input.webhookSecret ? vault.seal(input.webhookSecret) : null;
  const newCallbackTokenPlain = !existing?.callback_token_encrypted
    ? (process.env.PAYSTACK_CALLBACK_TOKEN || randomBytes(32).toString('base64url'))
    : null;
  const callbackToken = newCallbackTokenPlain ? vault.seal(newCallbackTokenPlain) : null;

  await sql`
    INSERT INTO paystack_settings
      (id,
       secret_key_encrypted, secret_key_last_four, secret_key_key_id,
       public_key_encrypted, public_key_last_four, public_key_key_id,
       webhook_secret_encrypted, webhook_secret_last_four, webhook_secret_key_id,
       callback_token_encrypted, callback_token_last_four, callback_token_key_id,
       momo_enabled, card_enabled, bank_enabled, payouts_enabled,
       updated_at, updated_by)
    VALUES
      (TRUE,
       ${secretKey ? secretKey.ciphertext : existing?.secret_key_encrypted ?? null},
       ${input.secretKey ? input.secretKey.slice(-4) : existing?.secret_key_last_four ?? null},
       ${secretKey ? secretKey.keyId : existing?.secret_key_key_id ?? null},
       ${publicKey ? publicKey.ciphertext : existing?.public_key_encrypted ?? null},
       ${input.publicKey ? input.publicKey.slice(-4) : existing?.public_key_last_four ?? null},
       ${publicKey ? publicKey.keyId : existing?.public_key_key_id ?? null},
       ${webhookSecret ? webhookSecret.ciphertext : existing?.webhook_secret_encrypted ?? null},
       ${input.webhookSecret ? input.webhookSecret.slice(-4) : existing?.webhook_secret_last_four ?? null},
       ${webhookSecret ? webhookSecret.keyId : existing?.webhook_secret_key_id ?? null},
       ${callbackToken ? callbackToken.ciphertext : existing?.callback_token_encrypted ?? null},
       ${newCallbackTokenPlain ? newCallbackTokenPlain.slice(-4) : existing?.callback_token_last_four ?? null},
       ${callbackToken ? callbackToken.keyId : existing?.callback_token_key_id ?? null},
       ${input.momoEnabled ?? existing?.momo_enabled ?? true},
       ${input.cardEnabled ?? existing?.card_enabled ?? true},
       ${input.bankEnabled ?? existing?.bank_enabled ?? true},
       ${input.payoutsEnabled ?? existing?.payouts_enabled ?? true},
       now(), ${adminId}::uuid)
    ON CONFLICT (id) DO UPDATE SET
      secret_key_encrypted = EXCLUDED.secret_key_encrypted,
      secret_key_last_four = EXCLUDED.secret_key_last_four,
      secret_key_key_id = EXCLUDED.secret_key_key_id,
      public_key_encrypted = EXCLUDED.public_key_encrypted,
      public_key_last_four = EXCLUDED.public_key_last_four,
      public_key_key_id = EXCLUDED.public_key_key_id,
      webhook_secret_encrypted = EXCLUDED.webhook_secret_encrypted,
      webhook_secret_last_four = EXCLUDED.webhook_secret_last_four,
      webhook_secret_key_id = EXCLUDED.webhook_secret_key_id,
      callback_token_encrypted = EXCLUDED.callback_token_encrypted,
      callback_token_last_four = EXCLUDED.callback_token_last_four,
      callback_token_key_id = EXCLUDED.callback_token_key_id,
      momo_enabled = EXCLUDED.momo_enabled,
      card_enabled = EXCLUDED.card_enabled,
      bank_enabled = EXCLUDED.bank_enabled,
      payouts_enabled = EXCLUDED.payouts_enabled,
      updated_at = now(),
      updated_by = EXCLUDED.updated_by
  `;

  const masked = await getPaystackSettingsMasked(sql);
  const url = await paystackWebhookUrl(sql, vault, callbackBaseUrl);
  const creds = await getPaystackSettings(sql, vault);
  const mode = creds?.secretKey.startsWith('sk_test_')
    ? 'test'
    : creds?.secretKey.startsWith('sk_live_')
      ? 'live'
      : null;
  return { ...masked, webhookUrl: url, mode };
}
