export interface MerchantPaymentMethods { momo: boolean; card: boolean; bank: boolean }
export interface PlatformPaymentMethods { mobile_money: boolean; card: boolean; bank: boolean }
export const DEFAULT_MERCHANT_METHODS: MerchantPaymentMethods = { momo: true, card: true, bank: true };

export function combinePaymentMethods(platform: PlatformPaymentMethods, merchant: MerchantPaymentMethods): PlatformPaymentMethods {
  return {
    mobile_money: platform.mobile_money && merchant.momo,
    card: platform.card && merchant.card,
    bank: platform.bank && merchant.bank,
  };
}

export function merchantMethodEnabled(methods: MerchantPaymentMethods, method: string): boolean {
  if (method === 'mobile_money' || method === 'momo') return methods.momo;
  if (method === 'card') return methods.card;
  if (method === 'bank' || method === 'bank_transfer') return methods.bank;
  return true;
}

export function merchantMethodLabel(method: string): string {
  if (method === 'mobile_money' || method === 'momo') return 'Mobile Money';
  if (method === 'card') return 'Card';
  return 'Bank';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getMerchantPaymentMethods(sql: any, merchantId: string): Promise<MerchantPaymentMethods> {
  if (!sql || !merchantId) return { ...DEFAULT_MERCHANT_METHODS };
  try {
    const rows = await sql`
      SELECT momo_enabled, card_enabled, bank_enabled
      FROM merchants WHERE id = ${merchantId}::uuid LIMIT 1
    ` as Array<{ momo_enabled: boolean | null; card_enabled: boolean | null; bank_enabled: boolean | null }>;
    if (!rows.length) return { ...DEFAULT_MERCHANT_METHODS };
    return {
      momo: rows[0].momo_enabled !== false,
      card: rows[0].card_enabled !== false,
      bank: rows[0].bank_enabled !== false,
    };
  } catch {
    // Pre-migration deployment: defaults enabled, never silently off.
    return { ...DEFAULT_MERCHANT_METHODS };
  }
}
