export interface CurrencySpec {
  readonly code: CurrencyCode;
  readonly name: string;
  readonly symbol: string;
  /** ISO 4217 minor-unit decimal places (e.g. JPY=0, USD=2, KWD=3). */
  readonly exponent: number;
  readonly minorUnitFactor: bigint;
}

const RAW_CURRENCIES = {
  USD: { code: 'USD', name: 'US Dollar', symbol: '$', exponent: 2 },
  EUR: { code: 'EUR', name: 'Euro', symbol: '€', exponent: 2 },
  GBP: { code: 'GBP', name: 'Pound Sterling', symbol: '£', exponent: 2 },
  PKR: { code: 'PKR', name: 'Pakistani Rupee', symbol: 'Rs', exponent: 2 },
  JPY: { code: 'JPY', name: 'Japanese Yen', symbol: '¥', exponent: 0 },
  KWD: { code: 'KWD', name: 'Kuwaiti Dinar', symbol: 'KD', exponent: 3 },
  CHF: { code: 'CHF', name: 'Swiss Franc', symbol: 'CHF', exponent: 2 },
  AED: { code: 'AED', name: 'UAE Dirham', symbol: 'AED', exponent: 2 },
} as const;

export type CurrencyCode = keyof typeof RAW_CURRENCIES;

export const CURRENCIES: Readonly<Record<CurrencyCode, CurrencySpec>> = Object.freeze(
  Object.fromEntries(
    Object.entries(RAW_CURRENCIES).map(([code, spec]) => [
      code,
      Object.freeze({
        ...spec,
        minorUnitFactor: 10n ** BigInt(spec.exponent),
      }),
    ]),
  ) as Record<CurrencyCode, CurrencySpec>,
);

export const SUPPORTED_CURRENCIES = Object.freeze(Object.keys(CURRENCIES) as CurrencyCode[]);

export class UnknownCurrencyError extends Error {
  readonly code = 'UNKNOWN_CURRENCY';
  constructor(input: unknown) {
    super(`Unsupported or invalid ISO 4217 currency code: ${String(input)}`);
    this.name = 'UnknownCurrencyError';
  }
}

/**
 * Validates that `code` belongs to the controlled currency registry.
 * Arbitrary or lowercase codes are rejected at the system boundary.
 */
export function assertCurrency(code: unknown): CurrencyCode {
  if (typeof code !== 'string' || !Object.hasOwn(CURRENCIES, code)) {
    throw new UnknownCurrencyError(code);
  }
  return code as CurrencyCode;
}

export function getCurrency(code: unknown): CurrencySpec {
  return CURRENCIES[assertCurrency(code)];
}
