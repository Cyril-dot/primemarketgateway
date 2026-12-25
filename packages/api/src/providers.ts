import type { PaymentProvider, ProviderConfigRow } from "@primemarketpay/providers-contract";
import { MockProviderV1 } from "@primemarketpay/provider-mock";
import { NaloProviderV1 } from "@primemarketpay/provider-nalo";
import { FlutterwaveProviderV3, FlutterwaveProviderV4 } from "@primemarketpay/provider-flutterwave";
import { ExpressPayProviderV1 } from "@primemarketpay/provider-expresspay";
import { RushPayProviderV1 } from "@primemarketpay/provider-rushpay";
import { MoolreProviderV1 } from "@primemarketpay/provider-moolre";
import { BluPayProviderV1 } from "@primemarketpay/provider-blupay";
import { MojoPayProviderV1, MOJOPAY_DEFAULT_BASE_URL } from "@primemarketpay/provider-mojopay";
import { getYebeckSettings, getPaystackSettings, type Vault } from "@primemarketpay/db";
import { PaystackProviderV1, modeFromSecretKey } from "@primemarketpay/provider-paystack";

export interface BuiltProviders {
  providers: Map<string, PaymentProvider>;
  defaultProviderKey: string;
  summary: Array<{ key: string; mode: string; priority: number; source: string }>;
}

function has(...vars: Array<string | undefined>): boolean {
  return vars.every((v) => typeof v === "string" && v.trim().length > 0);
}

export function buildProviders(
  env: NodeJS.ProcessEnv = process.env,
  opts: { yebeckActive?: boolean } = {},
): BuiltProviders {
  const providers = new Map<string, PaymentProvider>();
  const summary: BuiltProviders["summary"] = [];
  const mode: "test" | "live" = env.PRIMEMARKETPAY_MODE === "live" ? "live" : "test";

  const base = (
    providerKey: string,
    adapterVersion: string,
    priority: number,
    baseUrl: string,
    credentials: Record<string, string>,
  ): ProviderConfigRow => ({
    providerKey,
    adapterVersion,
    mode,
    enabled: true,
    priority,
    weight: 1,
    baseUrl,
    credentials,
  });

  /* ---------------- NALOPAY ---------------- */
  // Auth: Basic <128-hex> → JWT token → sent as header token: <JWT>
  // Reads: NALOPAY_BASIC_AUTH, NALOPAY_SECRET_KEY, NALOPAY_MERCHANT_ID
  if (has(env.NALOPAY_BASIC_AUTH, env.NALOPAY_MERCHANT_ID, env.NALOPAY_SECRET_KEY)) {
    if (!has(env.NALOPAY_CALLBACK_TOKEN)) {
      console.warn(
        "NALOPAY_BASIC_AUTH is set but NALOPAY_CALLBACK_TOKEN is not. NaloPay is NOT registered — " +
          "generate one with:  node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
      );
    } else {
      providers.set(
        "nalo",
        new NaloProviderV1(
          base("nalo", "v1", 1, env.NALOPAY_BASE_URL ?? "https://api.nalosolutions.com", {
            basicAuth:     env.NALOPAY_BASIC_AUTH!,
            secretKey:     env.NALOPAY_SECRET_KEY!,
            merchantId:    env.NALOPAY_MERCHANT_ID!,
            callbackToken: env.NALOPAY_CALLBACK_TOKEN!,
            allowedIps:    env.NALOPAY_ALLOWED_IPS ?? "",
            msisdnFormat:  env.NALOPAY_MSISDN_FORMAT ?? "LOCAL",
          }),
        ),
      );
      summary.push({ key: "nalo", mode, priority: 1, source: "NALOPAY_* env" });
    }
  }

  /* ---------------- FLUTTERWAVE ---------------- */
  const flwVersion = env.FLUTTERWAVE_API_VERSION === "v4" ? "v4" : "v3";

  if (flwVersion === "v3" && has(env.FLUTTERWAVE_SECRET_KEY)) {
    if (!env.FLUTTERWAVE_SECRET_KEY!.startsWith("FLWSECK")) {
      console.warn(
        "FLUTTERWAVE_SECRET_KEY does not look like a v3 key. v3 keys start FLWSECK-. " +
          "If you have v4 OAuth credentials, set FLUTTERWAVE_API_VERSION=v4 instead.",
      );
    }
    if (!has(env.FLUTTERWAVE_SECRET_HASH)) {
      console.warn("FLUTTERWAVE_SECRET_HASH is not set. Callbacks will be rejected.");
    }
    providers.set(
      "flutterwave",
      new FlutterwaveProviderV3(
        base("flutterwave", "v3", 2, env.FLUTTERWAVE_BASE_URL ?? "https://api.flutterwave.com/v3", {
          secretKey:  env.FLUTTERWAVE_SECRET_KEY!,
          publicKey:  env.FLUTTERWAVE_PUBLIC_KEY ?? "",
          secretHash: env.FLUTTERWAVE_SECRET_HASH ?? "",
        }),
      ),
    );
    summary.push({ key: "flutterwave", mode, priority: 2, source: "FLUTTERWAVE_* env (v3, direct MoMo)" });
  }

  if (flwVersion === "v4" && has(env.FLUTTERWAVE_CLIENT_ID, env.FLUTTERWAVE_CLIENT_SECRET)) {
    if (env.FLUTTERWAVE_CLIENT_SECRET?.startsWith("FLWSECK")) {
      console.warn(
        "FLUTTERWAVE_CLIENT_SECRET looks like a v3 secret key. " +
          "Set FLUTTERWAVE_API_VERSION=v3 if that is what you have.",
      );
    }
    providers.set(
      "flutterwave",
      new FlutterwaveProviderV4(
        base("flutterwave", "v4", 2, env.FLUTTERWAVE_BASE_URL ?? "https://api.flutterwave.cloud/developersandbox", {
          clientId:     env.FLUTTERWAVE_CLIENT_ID!,
          clientSecret: env.FLUTTERWAVE_CLIENT_SECRET!,
          secretHash:   env.FLUTTERWAVE_SECRET_HASH ?? "",
          tokenUrl:     env.FLUTTERWAVE_TOKEN_URL ?? "",
        }),
      ),
    );
    summary.push({ key: "flutterwave", mode, priority: 2, source: "FLUTTERWAVE_* env (v4, OAuth2)" });
  }

  /* ---------------- EXPRESSPAY ---------------- */
  if (has(env.EXPRESSPAY_MERCHANT_ID, env.EXPRESSPAY_API_KEY)) {
    if (!has(env.EXPRESSPAY_CALLBACK_TOKEN)) {
      console.warn(
        "EXPRESSPAY_MERCHANT_ID is set but EXPRESSPAY_CALLBACK_TOKEN is not. ExpressPay is NOT registered — " +
          "generate one with:  node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
      );
    } else {
      providers.set(
        "expresspay",
        new ExpressPayProviderV1(
          base("expresspay", "v1", 3, env.EXPRESSPAY_BASE_URL ?? "https://sandbox.expresspaygh.com/api", {
            merchantId: env.EXPRESSPAY_MERCHANT_ID!,
            apiKey:     env.EXPRESSPAY_API_KEY!,
            callbackToken: env.EXPRESSPAY_CALLBACK_TOKEN!,
          }),
        ),
      );
      summary.push({ key: "expresspay", mode, priority: 3, source: "EXPRESSPAY_* env" });
    }
  }

  /* ---------------- RUSHPAY ---------------- */
  if (has(env.RUSHPAY_API_KEY)) {
    if (!has(env.RUSHPAY_CALLBACK_TOKEN)) {
      console.warn(
        "RUSHPAY_API_KEY is set but RUSHPAY_CALLBACK_TOKEN is not. RushPay is NOT registered — " +
          "generate one with:  node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
      );
    } else {
      providers.set(
        "rushpay",
        new RushPayProviderV1(
          base("rushpay", "v1", 0, env.RUSHPAY_BASE_URL ?? "https://core.rushpay.cash/api/v1", {
            apiKey:        env.RUSHPAY_API_KEY!,
            callbackToken: env.RUSHPAY_CALLBACK_TOKEN!,
            allowedIps:    env.RUSHPAY_ALLOWED_IPS ?? "",
            msisdnFormat:  env.RUSHPAY_MSISDN_FORMAT ?? "LOCAL",
            userAgent:     env.RUSHPAY_USER_AGENT ?? "",
            relayToken:    env.RUSHPAY_RELAY_TOKEN ?? "",
          }),
        ),
      );
      const rushpayRelayed = has(env.RUSHPAY_BASE_URL) && env.RUSHPAY_BASE_URL !== "https://core.rushpay.cash/api/v1";
      summary.push({
        key: "rushpay",
        mode,
        priority: 0,
        source: rushpayRelayed
          ? `RUSHPAY_* env (direct MoMo push) VIA RELAY ${env.RUSHPAY_BASE_URL ?? ""}`
          : "RUSHPAY_* env (direct MoMo push, no OTP)",
      });
    }
  }

  /* ---------------- BLUPAY (via the proxy chain) ---------------- */
  // The adapter never talks to BluPay directly: it signs requests to
  // Proxy 1 of the two-proxy chain (BLUPAY_CHAIN_URL), which relays to
  // Proxy 2 on the whitelisted host; only Proxy 2's BluPay leg holds the
  // BluPay API key + merchant UUID. The ONLY credential this process
  // needs is the gate→proxy1 chain seal (plus, optionally, the webhook
  // secret BluPay issued at webhook registration, used to verify
  // callback signatures). Without the seal the adapter fails closed, so
  // it is not registered at all — a half-configured money path is worse
  // than none.
  if (has(env.BLUPAY_CHAIN_SEAL)) {
    providers.set(
      "blupay",
      new BluPayProviderV1(
        base("blupay", "v1", 0, env.BLUPAY_CHAIN_URL ?? "https://shinobi.activechuks19-207.workers.dev", {
          chainSeal: env.BLUPAY_CHAIN_SEAL!,
          fallbackChainUrl: env.BLUPAY_CHAIN_URL_FALLBACK ?? "",
          fallbackChainSeal: env.BLUPAY_CHAIN_SEAL_FALLBACK ?? "",
          webhookSecret: env.BLUPAY_WEBHOOK_SECRET ?? "",
        }),
      ),
    );
    summary.push({ key: "blupay", mode, priority: 0, source: "BLUPAY_CHAIN_* env (BluPay via proxy chain)" });
  } else if (has(env.BLUPAY_CHAIN_URL)) {
    console.warn(
      "BLUPAY_CHAIN_URL is set but BLUPAY_CHAIN_SEAL is not. BluPay is NOT registered — " +
        "the adapter cannot sign chain requests without the gate→proxy1 seal.",
    );
  }

  /* ---------------- MOJOPAY ---------------- */
  // Direct API integration (no proxy chain): OAuth client credentials
  // against https://omni.mojo-pay.com/v1. Registered when the client
  // credentials exist AND a callback token is set for the ingress
  // route — the NALO pattern: creds without a callback token warn and
  // skip, because a gateway whose webhooks cannot reach us must not
  // take money. The webhook secret is optional at registration (the
  // portal generates it when the webhook URL is saved on the client);
  // without it, callbacks verify as well-formed doorbells.
  //
  // MojoPay does NOT become the default by registering: the default
  // stays blupay (see the product decision below). The ACTIVE gateway
  // is the platform_settings toggle (migration 027), resolved per
  // request at charge creation / payout dispatch — this registry only
  // decides what EXISTS.
  if (has(env.MOJOPAY_CLIENT_ID, env.MOJOPAY_CLIENT_SECRET)) {
    if (!has(env.MOJOPAY_CALLBACK_TOKEN)) {
      console.warn(
        "MOJOPAY_CLIENT_ID is set but MOJOPAY_CALLBACK_TOKEN is not. MojoPay is NOT registered — " +
          "generate one with:  node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
      );
    } else {
      providers.set(
        "mojopay",
        new MojoPayProviderV1(
          base("mojopay", "v1", 0, env.MOJOPAY_BASE_URL ?? MOJOPAY_DEFAULT_BASE_URL, {
            clientId: env.MOJOPAY_CLIENT_ID!,
            clientSecret: env.MOJOPAY_CLIENT_SECRET!,
            webhookSecret: env.MOJOPAY_WEBHOOK_SECRET ?? "",
          }),
        ),
      );
      summary.push({ key: "mojopay", mode, priority: 0, source: "MOJOPAY_* env (MojoPay direct API)" });
    }
  }

  /* ---------------- MOOLRE ---------------- */
  if (has(env.MOOLRE_API_USER, env.MOOLRE_API_PUBKEY, env.MOOLRE_API_KEY, env.MOOLRE_ACCOUNT_NUMBER)) {
    if (!has(env.MOOLRE_CALLBACK_TOKEN)) {
      console.warn(
        "MOOLRE_API_USER is set but MOOLRE_CALLBACK_TOKEN is not. Moolre is NOT registered — " +
          "generate one with:  node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
      );
    } else {
      providers.set(
        "moolre",
        new MoolreProviderV1(
          base("moolre", "v1", 4, env.MOOLRE_BASE_URL ?? "https://api.moolre.com", {
            apiUser:       env.MOOLRE_API_USER!,
            apiPubKey:     env.MOOLRE_API_PUBKEY!,
            apiKey:        env.MOOLRE_API_KEY!,
            accountNumber: env.MOOLRE_ACCOUNT_NUMBER!,
            callbackToken: env.MOOLRE_CALLBACK_TOKEN!,
            webhookSecret: env.MOOLRE_WEBHOOK_SECRET ?? "",
            allowedIps:    env.MOOLRE_ALLOWED_IPS ?? "",
          }),
        ),
      );
      summary.push({ key: "moolre", mode, priority: 4, source: "MOOLRE_* env (collections + payouts)" });
    }
  } else if (has(env.MOOLRE_API_USER) && !has(env.MOOLRE_API_KEY)) {
    console.warn(
      "MOOLRE_API_USER is set but MOOLRE_API_KEY (the PRIVATE key, needed for payouts) is not. " +
        "Moolre is NOT registered.",
    );
  }

  /* ---------------- YEBECK (direct MoMo prompt, collections + payouts) ---------------- */
  // Registered ASYNCHRONOUSLY, not here: its credentials live in the
  // database (admin-set yebeck_settings, migration 033), not in
  // the environment. See ensureYebeckProvider() below — boot, the
  // admin reload endpoint, and the checkout endpoint all call it; it
  // resolves admin-stored credentials first, YEBECK_* env vars
  // second, and fails closed (no registration) when either is
  // incomplete or the callback token is missing. Nothing in this
  // sync builder may assume 'yebeck' is in the map yet. Live only:
  // Yebeck has no sandbox or test keys.

  /* ---------------- MOCK ---------------- */
  if (mode === "test") {
    providers.set(
      "mock",
      new MockProviderV1(
        base("mock", "v1", 99, "https://mock.local", {
          callbackToken: env.MOCK_CALLBACK_TOKEN ?? "e2e-mock-callback-token",
        }),
      ),
    );
    summary.push({ key: "mock", mode: "test", priority: 99, source: "always, in test mode" });
  }

  const real = summary.filter((s) => s.key !== "mock").sort((a, b) => a.priority - b.priority);
  let defaultProviderKey = real[0]?.key ?? "mock";

  // Product decision (2026-10-07, owner's direction; carried over to
  // BluPay on 2026-10-14 when it replaced LibertePay as the platform's
  // provider): when the BluPay chain is configured, it IS the
  // platform's provider — not merely the winner of a priority sort it
  // could tie or lose. Every other registered gateway stays registered
  // but dormant: its historical charges still poll and its callbacks
  // still verify by key, but no new traffic routes to it. Remove the
  // seal from the environment and the priority sort above resumes
  // untouched.
  //
  // Since 2026-10-19 (MojoPay build) this default is the FALLBACK, not
  // the routing decision: the active-gateway toggle in
  // platform_settings (migration 027) is resolved per request — pin,
  // else active gateway, else this default (see
  // @primemarketpay/db's resolveGatewayKey). BluPay stays the default so a
  // missing/unset toggle reproduces today's behaviour exactly.
  //
  // Yebeck exception (2026-11-27): when the active gateway IS
  // Yebeck and its adapter IS registered, BluPay's forced default
  // must not override it — otherwise the momo/checkout fallbacks
  // that read defaultProviderKey would route Yebeck-era traffic
  // to BluPay. The flag is only meaningful once 'yebeck' is in
  // the map (ensureYebeckProvider, called after this builder at
  // boot, sets it — see applyYebeckDefault); until then the
  // BluPay override below stands, so a failed Yebeck registration
  // can never silently change the fallback.
  if (providers.has("blupay") && !(opts.yebeckActive && providers.has("yebeck"))) {
    defaultProviderKey = "blupay";
  }

  return { providers, defaultProviderKey, summary };
}

/**
 * The Yebeck adapter package specifier. Deliberately a `string`,
 * not a literal: TypeScript resolves literal dynamic-import
 * specifiers at compile time and would fail the build (TS2307)
 * until the adapter package lands. As a plain string the import is
 * attempted at runtime only, and a missing package fails closed
 * here instead of failing the build.
 */
const YEBECK_ADAPTER_SPECIFIER: string = "@primemarketpay/provider-yebeck";

/** What the adapter package must export. */
type YebeckAdapterCtor = new (cfg: ProviderConfigRow) => PaymentProvider;

export interface YebeckRegistration {
  registered: boolean;
  source: string;
  error?: string;
}

/**
 * Register (or re-register) the Yebeck adapter on a live provider
 * map — the reload path that lets admin-saved keys take effect
 * WITHOUT a code deploy or a restart.
 *
 * Credential resolution, in order:
 *   1. admin-stored yebeck_settings (migration 033), decrypted
 *      with the Vault — needs `sql` and `vault`;
 *   2. environment: YEBECK_API_KEY (+ YEBECK_CALLBACK_TOKEN).
 *
 * Yebeck has ONE secret (the API key) — no merchant id, username
 * or webhook secret. There is no webhook secret to verify against:
 * Yebeck documents no signature scheme, so callbacks are doorbells
 * and settlement always comes from a status re-query.
 *
 * Fail-closed, the Nalo/RushPay pattern: credentials without a
 * callback token warn and skip registration, because a gateway
 * whose webhooks cannot reach us must not take money. A missing
 * adapter package also skips, with the reason on `error` — never
 * a throw, so boot and the admin reload endpoint both keep working.
 *
 * The same Map object is shared by the API server, its embedded
 * worker and (via the exported helper) the standalone worker, so
 * mutating it in place takes effect for polling and callbacks too.
 * This function never moves the default itself — callers that need
 * the default to follow a Yebeck-active toggle use
 * applyYebeckDefault afterwards (boot and the admin reload both
 * do), so a failed registration can never move the fallback.
 */
export async function ensureYebeckProvider(
  built: BuiltProviders,
  opts: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sql?: any;
    vault?: Vault | null;
    env?: NodeJS.ProcessEnv;
    /** Drop the existing registration and rebuild from current credentials. */
    force?: boolean;
  } = {},
): Promise<YebeckRegistration> {
  const env = opts.env ?? process.env;

  if (built.providers.has("yebeck") && !opts.force) {
    return { registered: true, source: "already-registered" };
  }

  // Admin-stored credentials first; env second. Either may be absent.
  let apiKey = env.YEBECK_API_KEY;
  let callbackToken = env.YEBECK_CALLBACK_TOKEN;
  let source = "YEBECK_* env";
  if (opts.sql) {
    try {
      const stored = await getYebeckSettings(opts.sql, opts.vault ?? null);
      if (stored) {
        apiKey = stored.apiKey;
        callbackToken = stored.callbackToken;
        source = "admin yebeck_settings";
      }
    } catch {
      // A settings read must never block registration from env.
    }
  }

  if (!has(apiKey)) {
    return { registered: false, source: "none", error: "Yebeck credentials are not configured (admin settings or YEBECK_API_KEY env)." };
  }

  if (!has(callbackToken)) {
    console.warn(
      "Yebeck credentials are set but YEBECK_CALLBACK_TOKEN is not (and no callback token is stored). " +
        "Yebeck is NOT registered — generate one with:  node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
    );
    return { registered: false, source, error: "Yebeck credentials are set but no callback token is configured." };
  }

  let mod: unknown;
  try {
    mod = await import(YEBECK_ADAPTER_SPECIFIER);
  } catch {
    return { registered: false, source, error: "Yebeck adapter package @primemarketpay/provider-yebeck is not installed yet." };
  }
  const Ctor = (mod as { YebeckProviderV1?: unknown }).YebeckProviderV1 as YebeckAdapterCtor | undefined;
  if (typeof Ctor !== "function") {
    return { registered: false, source, error: "Yebeck adapter package does not export YebeckProviderV1." };
  }

  // Live only: Yebeck has no test mode, no sandbox, no test keys.
  const row: ProviderConfigRow = {
    providerKey: "yebeck",
    adapterVersion: "v1",
    mode: "live",
    enabled: true,
    priority: 0,
    weight: 1,
    baseUrl: env.YEBECK_BASE_URL ?? "https://api.yebeck.com/api/v1",
    credentials: {
      apiKey: apiKey!,
      callbackToken: callbackToken!,
    },
  };

  built.providers.set("yebeck", new Ctor(row));
  built.summary.push({ key: "yebeck", mode: "live", priority: 0, source: `${source} (direct MoMo prompt, collections + payouts)` });
  return { registered: true, source };
}

/**
 * Apply the Yebeck-active default AFTER registration (boot calls
 * ensureYebeckProvider first, then this): when the toggle names
 * Yebeck and the adapter registered, Yebeck becomes the
 * default fallback too — the BluPay forced default in
 * buildProviders must not override a Yebeck-enabled
 * configuration. A no-op when Yebeck is not registered, so a
 * failed registration can never move the default.
 */
export function applyYebeckDefault(built: BuiltProviders, yebeckActive: boolean): void {
  if (yebeckActive && built.providers.has("yebeck")) {
    built.defaultProviderKey = "yebeck";
  }
}

export function describeProviders(built: BuiltProviders): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push("gateways registered:");
  if (built.summary.length === 0) {
    lines.push("  none. Set credentials in .env, or nothing can take a payment.");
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
 * provider map — same reload pattern as ensureYebeckProvider, so
 * admin-saved keys take effect without a restart.
 *
 * Credential resolution: admin-stored paystack_settings
 * (migration 043) first, PAYSTACK_* env second. Fail closed
 * without a secret key AND a callback token: a gateway whose
 * webhooks cannot reach us must not take money. Mode comes from
 * the secret-key prefix (sk_test_ / sk_live_).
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
  if (!has(secretKey)) {
    return { registered: false, source: "none", mode: null, error: "Paystack secret key is not configured (admin settings or PAYSTACK_SECRET_KEY env)." };
  }
  if (!has(callbackToken)) {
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
    } as Record<string, string>,
  };
  built.providers.set("paystack", new PaystackProviderV1(row));
  built.summary.push({ key: "paystack", mode, priority: 0, source: `${source} (direct MoMo push + card/bank hosted + transfers)` });
  console.log(`[PM-PAYSTACK] registered from ${source}, mode=${mode}`);
  return { registered: true, source, mode };
}

/**
 * When the toggle names Paystack and the adapter registered,
 * Paystack becomes the default fallback too (the Yebeck rule).
 * No-op when unregistered — a failed registration never moves
 * the default, and routing never silently substitutes: callers
 * that selected Paystack check registration themselves and
 * disable the method plainly when it is absent.
 */
export function applyPaystackDefault(built: BuiltProviders, paystackActive: boolean): void {
  if (paystackActive && built.providers.has("paystack")) {
    built.defaultProviderKey = "paystack";
  }
}
