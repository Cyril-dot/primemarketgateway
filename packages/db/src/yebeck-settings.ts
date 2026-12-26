/**
 * Yebeck gateway settings — the admin-set credentials store
 * (migration 033, owner order 2026-11-27: Yebeck replaces Payteller
 * as the Ghana gateway).
 *
 * SINGLE ROW, ADMIN-SET. The Yebeck adapter is registered from
 * these stored credentials first, environment variables second
 * (see packages/api/src/providers.ts ensureYebeckProvider).
 *
 * SECRETS. The API key and the callback token are ENCRYPTED at
 * rest with the Vault (AES-256-GCM, same pattern as the old
 * payteller_settings in migration 031), because both must be
 * recoverable: the key authenticates every Yebeck call, the token
 * is the ingress path secret. Yebeck has ONE secret (the API key)
 * — no merchant id, username or webhook signing secret. The live
 * key is saved by the super-admin in the panel after deploy;
 * never paste, quote or store a personal key here.
 *
 * Yebeck documents NO webhook signature scheme, so there is no
 * webhook secret to store or verify against: callbacks are
 * doorbells only, and settlement always comes from a status
 * re-query (see the adapter's verifyCallback/parseCallback).
 *
 * MASKING. Reads for display never return a full secret: last four
 * characters only, exactly like the webhook-endpoint rule. The one
 * exception is the webhook URL itself, which the admin must copy
 * into Yebeck Settings — it carries the callback token in full,
 * and is only ever shown to a signed-in admin.
 *
 * READS FAIL SOFT. Before migration 033 runs (or when no admin has
 * saved credentials yet) every getter returns null and callers treat
 * that as "Yebeck not configured" — never as an error that blocks
 * other gateways.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { randomBytes } from 'node:crypto';
import type { Vault } from './vault.js';

type Sql = NeonQueryFunction<false, false>;

/** Yebeck's API base. Live only — Yebeck has no sandbox/test keys. */
export const YEBECK_API_BASE_URL = 'https://api.yebeck.com/api/v1';

export interface YebeckCredentials {
  apiKey: string;
  /** Path token in the ingress webhook URL. */
  callbackToken: string;
}

export interface YebeckSettingsMasked {
  configured: boolean;
  /** `••••` + last four, or null when unset. Never the full value. */
  apiKeyMasked: string | null;
  callbackTokenMasked: string | null;
  /** Full webhook URL (token included) — shown only to a signed-in admin. */
  webhookUrl: string | null;
  updatedAt: string | null;
}

interface SettingsRow {
  api_key_encrypted: Buffer | null;
  api_key_last_four: string | null;
  api_key_key_id: string | null;
  callback_token_encrypted: Buffer | null;
  callback_token_last_four: string | null;
  callback_token_key_id: string | null;
  updated_at: string | null;
}

async function readRow(sql: Sql): Promise<SettingsRow | null> {
  try {
    const rows = (await sql`
      SELECT api_key_encrypted, api_key_last_four, api_key_key_id,
             callback_token_encrypted, callback_token_last_four, callback_token_key_id,
             updated_at
      FROM yebeck_settings WHERE id = TRUE
    `) as unknown as Array<SettingsRow>;
    return rows[0] ?? null;
  } catch {
    // Pre-migration 033: no table, no settings — not configured.
    return null;
  }
}

function mask(lastFour: string | null): string | null {
  return lastFour ? `••••${lastFour}` : null;
}

/**
 * The stored credentials, decrypted. Null when the row is missing,
 * the table is missing (pre-migration 033), the vault is absent, or
 * any required field is unset — callers treat null as "not
 * configured" and fall back to environment variables. Secrets are
 * never logged by this function or its callers.
 */
export async function getYebeckSettings(
  sql: Sql,
  vault?: Vault | null,
): Promise<YebeckCredentials | null> {
  const row = await readRow(sql);
  if (!row || !vault) return null;
  if (!row.api_key_encrypted || !row.callback_token_encrypted) {
    return null;
  }
  try {
    return {
      apiKey: vault.open(row.api_key_encrypted, row.api_key_key_id ?? undefined),
      callbackToken: vault.open(row.callback_token_encrypted, row.callback_token_key_id ?? undefined),
    };
  } catch {
    // Wrong vault key / tampered ciphertext: fail closed to
    // "not configured" rather than surfacing a half-decrypted secret.
    return null;
  }
}

/** Display view: masked secrets. The webhook URL is NOT filled in
 * here — this getter has no vault on purpose (a read path must
 * never hold the key), so it cannot decrypt the callback token.
 * The admin GET composes the masked view with yebeckWebhookUrl()
 * below; upsertYebeckSettings() returns both together. */
export async function getYebeckSettingsMasked(
  sql: Sql,
  callbackBaseUrl?: string,
): Promise<YebeckSettingsMasked> {
  const row = await readRow(sql);
  void callbackBaseUrl;
  return {
    configured: Boolean(row?.api_key_encrypted && row?.callback_token_encrypted),
    apiKeyMasked: mask(row?.api_key_last_four ?? null),
    callbackTokenMasked: mask(row?.callback_token_last_four ?? null),
    webhookUrl: null,
    updatedAt: row?.updated_at ?? null,
  };
}

/**
 * Normalise the ingress base URL the webhook URL is built from.
 * The base is the ingress HOST (e.g. https://primemarketpay-production
 * .up.railway.app). Operators sometimes paste the FULL webhook URL
 * here instead (host + /provider/yebeck/callback/<token>); every
 * builder appends that path itself, so an un-normalised base
 * doubles it — …/callback/<token>/provider/yebeck/callback/<token>
 * — and Yebeck posts webhooks to a path the ingress 404s. Strip
 * a trailing /provider/<key>/callback(/<token>)? segment, if any,
 * plus trailing slashes. Idempotent: a clean base comes back unchanged.
 */
export function normalizeCallbackBaseUrl(raw: string): string {
  const base = raw.replace(/\/+$/, '');
  return base
    .replace(/\/provider\/[^/]+\/callback(\/[^/]+)?$/, '')
    .replace(/\/+$/, '');
}

/**
 * The webhook URL the admin must register in Yebeck Settings.
 * Uses the STORED callback token when credentials have been saved;
 * before any save, falls back to YEBECK_CALLBACK_TOKEN from the
 * environment — the ingress validates callbacks against that same
 * value, so the URL the page shows must carry it. Without the
 * fallback the page shows "no webhook URL yet" until the first
 * save, which is exactly backwards: the operator needs the URL
 * first, to register it in Yebeck Settings. Returns null only
 * when no token exists anywhere.
 */
export async function yebeckWebhookUrl(
  sql: Sql,
  vault: Vault | null | undefined,
  callbackBaseUrl?: string,
): Promise<string | null> {
  const creds = await getYebeckSettings(sql, vault);
  const token = creds?.callbackToken ?? process.env.YEBECK_CALLBACK_TOKEN ?? null;
  if (!token) return null;
  const base = normalizeCallbackBaseUrl(callbackBaseUrl ?? process.env.CALLBACK_BASE_URL ?? 'https://primemarketgateway.onrender.com');
  return `${base}/provider/yebeck/callback/${token}`;
}

/** The ingress route pattern, for docs and for the admin page. */
export function yebeckWebhookUrlPattern(callbackBaseUrl: string): string {
  return `${normalizeCallbackBaseUrl(callbackBaseUrl)}/provider/yebeck/callback/{YEBECK_CALLBACK_TOKEN}`;
}

export interface YebeckSettingsInput {
  /**
   * Secrets: a non-empty value replaces the stored one; an empty
   * string or omission means "keep existing". Callers must never
   * send a masked value (••••1234) back as the secret.
   */
  apiKey?: string;
}

/**
 * Create or update the single settings row. Requires a vault —
 * without one there is nowhere safe to seal the secrets, so the
 * write refuses rather than storing plaintext. Generates the
 * callback token on first save (32 random bytes, base64url) and
 * keeps it across later saves. Returns the masked view plus the
 * full webhook URL.
 */
export async function upsertYebeckSettings(
  sql: Sql,
  vault: Vault,
  input: YebeckSettingsInput,
  adminId: string,
  callbackBaseUrl?: string,
): Promise<YebeckSettingsMasked> {
  const existing = await readRow(sql);

  const apiKey = input.apiKey ? vault.seal(input.apiKey) : null;
  // First save mints the ingress path token; later saves keep it —
  // rotating it would silently break the webhook URL registered in
  // Yebeck Settings until the operator pasted the new one.
  // Keep the plaintext in scope only long enough to take its last
  // four for display; the sealed form is what gets stored.
  // If the operator already set YEBECK_CALLBACK_TOKEN in the
  // environment (the ingress validates against it), adopt that value
  // instead of minting a new one — otherwise the URL shown before
  // the first save would stop working the moment credentials are saved.
  const newCallbackTokenPlain = !existing?.callback_token_encrypted
    ? (process.env.YEBECK_CALLBACK_TOKEN || randomBytes(32).toString('base64url'))
    : null;
  const callbackToken = newCallbackTokenPlain ? vault.seal(newCallbackTokenPlain) : null;

  await sql`
    INSERT INTO yebeck_settings
      (id,
       api_key_encrypted, api_key_last_four, api_key_key_id,
       callback_token_encrypted, callback_token_last_four, callback_token_key_id,
       updated_at, updated_by)
    VALUES
      (TRUE,
       ${apiKey ? apiKey.ciphertext : existing?.api_key_encrypted ?? null},
       ${input.apiKey ? input.apiKey.slice(-4) : existing?.api_key_last_four ?? null},
       ${apiKey ? apiKey.keyId : existing?.api_key_key_id ?? null},
       ${callbackToken ? callbackToken.ciphertext : existing?.callback_token_encrypted ?? null},
       ${newCallbackTokenPlain ? newCallbackTokenPlain.slice(-4) : existing?.callback_token_last_four ?? null},
       ${callbackToken ? callbackToken.keyId : existing?.callback_token_key_id ?? null},
       now(), ${adminId}::uuid)
    ON CONFLICT (id) DO UPDATE SET
      api_key_encrypted = EXCLUDED.api_key_encrypted,
      api_key_last_four = EXCLUDED.api_key_last_four,
      api_key_key_id = EXCLUDED.api_key_key_id,
      callback_token_encrypted = EXCLUDED.callback_token_encrypted,
      callback_token_last_four = EXCLUDED.callback_token_last_four,
      callback_token_key_id = EXCLUDED.callback_token_key_id,
      updated_at = now(),
      updated_by = EXCLUDED.updated_by
  `;

  const masked = await getYebeckSettingsMasked(sql, callbackBaseUrl);
  const url = await yebeckWebhookUrl(sql, vault, callbackBaseUrl);
  return { ...masked, webhookUrl: url ?? masked.webhookUrl };
}
