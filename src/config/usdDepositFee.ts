export const USD_DEPOSIT_MINIMUM_CENTS = 2000;

export interface DepositQuote {
  principalCents: number;
  feeCents: number;
  totalCents: number;
}

export function quoteUsdDeposit(amount: unknown): DepositQuote | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
  const principalCents = Math.round(amount * 100);
  if (!Number.isSafeInteger(principalCents) || principalCents < USD_DEPOSIT_MINIMUM_CENTS || principalCents / 100 !== amount) return null;

  const enabled = process.env.USD_DEPOSIT_FEE_ENABLED === 'true';
  const basisPoints = Number(process.env.USD_DEPOSIT_FEE_BPS ?? '330');
  const fixedCents = Number(process.env.USD_DEPOSIT_FEE_FIXED_CENTS ?? '30');
  if (enabled && (!Number.isSafeInteger(basisPoints) || basisPoints < 0 ||
    !Number.isSafeInteger(fixedCents) || fixedCents < 0)) {
    throw new Error('Invalid USD deposit fee configuration.');
  }
  // Round half up using integer arithmetic, including exact half-cent results.
  const feeCents = enabled
    ? Number((BigInt(principalCents) * BigInt(basisPoints) + 5000n) / 10000n + BigInt(fixedCents))
    : 0;
  const totalCents = principalCents + feeCents;
  if (!Number.isSafeInteger(totalCents)) return null;
  return { principalCents, feeCents, totalCents };
}
