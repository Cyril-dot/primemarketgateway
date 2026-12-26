import type { PaymentProvider, ProviderConfigRow } from "@primemarketpay/providers-contract";
import { getPaystackSettings, type Vault } from "@primemarketpay/db";
import { PaystackProviderV1, modeFromSecretKey } from "@primemarketpay/provider-paystack";

/**
 * Provider registration — Paystack is the only gateway
 * (owner order, 2026-12-26).
 *
 * The map starts EMPTY: Paystack credentials live in the
 * database (admin-set paystack_settings, migration 043) or in
 * PAYSTACK_* env vars, and registration is asynchronous — see
 * ensurePaystackProvider below. Boot, the admin reload endpoint,
 * and the checkout paths all call it (lazily, so keys saved in
 * the admin panel take effect without a restart).
 *
 * There is no fallback gateway and no substitution: when
 * Paystack is not configured, 'paystack' is simply absent from
 * the map and every money path refuses plainly. The mock
 * provider is never registered here — it exists only for the
 * worker's internal end-to-end harness, which constructs it
 * directly, so it can never be selected or shown.
 */
export interface BuiltProviders {
  providers: Map<string, PaymentProvider>;
  defaultProviderKey: string;
  summary: Array<{ key: string; mode: string; priority: number; source: string }>;
}

function has(...vars: Array<string | undefined>): boolean {
  return vars.every((v) => typeof v === "string" && v.trim().length > 0);
}

export function buildProviders(_env: NodeJS.ProcessEnv = process.env): BuiltProviders {
  return {
    providers: new Map<string, PaymentProvider>(),
    defaultProviderKey: "paystack",
    summary: [],
  };
}

export function describeProviders(built: BuiltProviders): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push("gateways registered:");
  if (built.summary.length === 0) {
    lines.push("  none yet. Paystack registers from admin settings or PAYSTACK_* env — until then nothing can take a payment.");
    return lines;
  }
  for (const s of built.summary) {
    const isDefault = s.key === built.defaultProviderKey ? "  <- default" : "";
    lines.push(`  ${s.key.padEnd(12)} ${s.mode.padEnd(5)} priority ${String(s.priority).padStart(2)}  ${s.source}${isDefault}`);
  }
  return lines;
}

export interface PaystackRegistration {
  registered: boolean;
  source: string;
  mode: "test" | "live" | null;
  error?: string;
}

/**
 * Register (or re-register) the Paystack adapter on a live
 * provider map, so admin-saved keys take effect without a
 * restart.
 *
 * Credential resolution: admin-stored paystack_settings
 * (migration 043) first, PAYSTACK_* env second. Fail closed
 * without a secret key AND a callback token: a gateway whose
 * webhooks cannot reach us must not take money. Mode comes from
 * the secret-key prefix (sk_test_ / sk_live_).
 *
 * A forced reload that finds no usable credentials REMOVES any
 * stale registration — the map must never keep serving keys the
 * operator has taken away.
 */
export async function ensurePaystackProvider(
  built: BuiltProviders,
  opts: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sql?: any;
    vault?: Vault | null;
    env?: NodeJS.ProcessEnv;
    force?: boolean;
  } = {},
): Promise<PaystackRegistration> {
  const env = opts.env ?? process.env;
  if (built.providers.has("paystack") && !opts.force) {
    const existing = built.providers.get("paystack")!;
    return { registered: true, source: "already-registered", mode: existing.mode };
  }
  let secretKey = env.PAYSTACK_SECRET_KEY;
  let publicKey = env.PAYSTACK_PUBLIC_KEY;
  let webhookSecret = env.PAYSTACK_WEBHOOK_SECRET;
  let callbackToken = env.PAYSTACK_CALLBACK_TOKEN;
  let source = "PAYSTACK_* env";
  if (opts.sql) {
    try {
      const stored = await getPaystackSettings(opts.sql, opts.vault ?? null);
      if (stored) {
        secretKey = stored.secretKey;
        publicKey = stored.publicKey ?? publicKey;
        webhookSecret = stored.webhookSecret ?? webhookSecret;
        callbackToken = stored.callbackToken;
        source = "admin paystack_settings";
      }
    } catch {
      // A settings read must never block registration from env.
    }
  }
  const dropStale = (): void => {
    if (opts.force) {
      built.providers.delete("paystack");
      built.summary = built.summary.filter((s) => s.key !== "paystack");
    }
  };
  if (!has(secretKey)) {
    dropStale();
    return { registered: false, source: "none", mode: null, error: "Paystack secret key is not configured (admin settings or PAYSTACK_SECRET_KEY env)." };
  }
  if (!has(callbackToken)) {
    dropStale();
    console.warn(
      "[PM-PAYSTACK] secret key is set but no callback token is configured. Paystack is NOT registered — " +
        "save the keys in Admin Settings (a token is generated) or set PAYSTACK_CALLBACK_TOKEN.",
    );
    return { registered: false, source, mode: modeFromSecretKey(secretKey), error: "Paystack secret key is set but no callback token is configured." };
  }
  const mode = modeFromSecretKey(secretKey) ?? "test";
  const row: ProviderConfigRow = {
    providerKey: "paystack",
    adapterVersion: "v1",
    mode,
    enabled: true,
    priority: 0,
    weight: 1,
    baseUrl: env.PAYSTACK_BASE_URL ?? "https://api.paystack.co",
    credentials: {
      secretKey: secretKey!,
      publicKey: publicKey ?? "",
      webhookSecret: webhookSecret ?? "",
      callbackToken: callbackToken!,
      // Live sample-mail pool for email-less MoMo charges; owner
      // defaults live in the adapter, env overrides the pool.
      fallbackEmails: (env.PRIMEMARKETPAY_CHECKOUT_EMAILS ?? "")
        .split(",").map((e) => e.trim()).filter(Boolean),
    } as unknown as Record<string, string>,
  };
  built.providers.set("paystack", new PaystackProviderV1(row));
  built.summary = built.summary.filter((s) => s.key !== "paystack");
  built.summary.push({ key: "paystack", mode, priority: 0, source: `${source} (direct MoMo push + card/bank hosted + transfers)` });
  console.log(`[PM-PAYSTACK] registered from ${source}, mode=${mode}`);
  return { registered: true, source, mode };
}
