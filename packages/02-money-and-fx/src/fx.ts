import { getCurrency, type CurrencyCode } from './currency.ts';
import { InvalidMoneyError, Money } from './money.ts';
import {
  divRational,
  mulRational,
  rational,
  subRational,
  type Rational,
} from './rational.ts';
import { roundRational, type RoundingMode } from './rounding.ts';

export class InvalidFxQuoteError extends Error {
  readonly code = 'INVALID_FX_QUOTE';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidFxQuoteError';
  }
}

/**
 * Directional FX quote: `1 major unit of base` = `rate` major units of `quote`.
 * Directional quotes are never silently inverted (`A -> B` != `1 / (B -> A)`).
 */
export interface FxQuote {
  readonly base: CurrencyCode;
  readonly quote: CurrencyCode;
  readonly rate: Rational;
  readonly source: string;
  readonly quotedAt: Date;
}

export function createFxQuote(input: FxQuote): FxQuote {
  getCurrency(input.base);
  getCurrency(input.quote);
  if (input.base === input.quote) {
    throw new InvalidFxQuoteError(`FX quote requires two distinct currencies, got ${input.base}`);
  }
  if (input.rate.num <= 0n || input.rate.den <= 0n) {
    throw new InvalidFxQuoteError('FX quote rate must be strictly positive');
  }
  if (!input.source.trim()) {
    throw new InvalidFxQuoteError('FX quote source must be non-empty');
  }
  return Object.freeze({ ...input });
}

function assertQuoteDirection(quote: FxQuote, expectedBase: CurrencyCode, expectedQuote: CurrencyCode): void {
  if (quote.base !== expectedBase || quote.quote !== expectedQuote) {
    throw new InvalidFxQuoteError(
      `Expected directional quote ${expectedBase}->${expectedQuote}, got ${quote.base}->${quote.quote} (never auto-invert rates)`,
    );
  }
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/**
 * Computes exact minor-unit conversion `amount * quote.rate` in target currency minor units,
 * accounting for differing ISO 4217 exponents without rounding.
 */
export function convertExactMinor(amount: Money, quote: FxQuote): Rational {
  assertQuoteDirection(quote, amount.currency, quote.quote);
  const fromSpec = getCurrency(amount.currency);
  const toSpec = getCurrency(quote.quote);
  const exponentScale = rational(pow10(toSpec.exponent), pow10(fromSpec.exponent));
  return mulRational(mulRational(rational(amount.amount), quote.rate), exponentScale);
}

/**
 * Converts `amount` using a directional quote, computing at full precision and rounding once
 * at the boundary using `mode`.
 */
export function convertMoney(
  amount: Money,
  quote: FxQuote,
  mode: RoundingMode = 'half-even',
): Money {
  const exactMinor = convertExactMinor(amount, quote);
  return Money.fromMinor(roundRational(exactMinor, mode), quote.quote);
}

/**
 * Computes the realized transactional rate (`paid / received` in major units) that falls out
 * of the two settled amounts. Never stored as an independent authoritative field.
 */
export function transactionalRate(numerator: Money, denominator: Money): Rational {
  if (denominator.amount === 0n) {
    throw new InvalidMoneyError('Cannot compute transactional rate with zero denominator');
  }
  const numSpec = getCurrency(numerator.currency);
  const denSpec = getCurrency(denominator.currency);
  const majorNum = rational(numerator.amount, pow10(numSpec.exponent));
  const majorDen = rational(denominator.amount, pow10(denSpec.exponent));
  return divRational(majorNum, majorDen);
}

export interface FxPaymentBreakdown {
  readonly paid: Money;
  readonly itemPrice: Money;
  readonly baseClearing: Money;
  readonly spread: Money;
  readonly roundingResidual: Money;
  readonly roundingMode: RoundingMode;
  readonly customerQuote: FxQuote;
  readonly referenceQuote: FxQuote;
  readonly exactBaseClearingMinor: Rational;
  readonly exactSpreadMinor: Rational;
  readonly realizedRate: Rational;
}

/**
 * Plans a cross-currency purchase where a user pays `paid` (e.g. 10,000 PKR) for an item
 * priced at `itemPrice` (e.g. 35.50 USD):
 * - Validates directional `itemPrice.currency -> paid.currency` customer & reference quotes.
 * - Verifies `paid` matches the rounded customer quote for `itemPrice` (no invented data).
 * - Computes mid-market clearing cost and FX spread at full Rational precision, then rounds once.
 * - Captures any sub-minor-unit discrepancy in `roundingResidual` so:
 *   `baseClearing + spread + roundingResidual === paid` always holds in `paid.currency`.
 */
export function planFxPayment(input: {
  paid: Money;
  itemPrice: Money;
  customerQuote: FxQuote;
  referenceQuote: FxQuote;
  roundingMode?: RoundingMode;
}): FxPaymentBreakdown {
  const mode = input.roundingMode ?? 'half-even';
  const { paid, itemPrice, customerQuote, referenceQuote } = input;

  if (!paid.isPositive() || !itemPrice.isPositive()) {
    throw new InvalidMoneyError('FX payment amounts must be strictly positive');
  }
  if (paid.currency === itemPrice.currency) {
    throw new InvalidFxQuoteError('FX payment requires two distinct currencies');
  }

  assertQuoteDirection(customerQuote, itemPrice.currency, paid.currency);
  assertQuoteDirection(referenceQuote, itemPrice.currency, paid.currency);

  const expectedQuotedPaid = convertMoney(itemPrice, customerQuote, mode);
  if (!expectedQuotedPaid.equals(paid)) {
    throw new InvalidFxQuoteError(
      `Paid amount ${paid.toString()} does not match directional quote result ${expectedQuotedPaid.toString()} under ${mode}`,
    );
  }

  const itemSpec = getCurrency(itemPrice.currency);
  const paidSpec = getCurrency(paid.currency);
  const exponentScale = rational(pow10(paidSpec.exponent), pow10(itemSpec.exponent));
  const itemMinor = rational(itemPrice.amount);

  const exactBaseClearingMinor = mulRational(mulRational(itemMinor, referenceQuote.rate), exponentScale);
  const spreadRate = subRational(customerQuote.rate, referenceQuote.rate);
  if (spreadRate.num < 0n) {
    throw new InvalidFxQuoteError('Customer ask quote is below reference rate (negative spread)');
  }
  const exactSpreadMinor = mulRational(mulRational(itemMinor, spreadRate), exponentScale);

  const baseClearing = Money.fromMinor(roundRational(exactBaseClearingMinor, mode), paid.currency);
  const spread = Money.fromMinor(roundRational(exactSpreadMinor, mode), paid.currency);
  const roundingResidual = paid.subtract(baseClearing.add(spread));

  return Object.freeze({
    paid,
    itemPrice,
    baseClearing,
    spread,
    roundingResidual,
    roundingMode: mode,
    customerQuote,
    referenceQuote,
    exactBaseClearingMinor,
    exactSpreadMinor,
    realizedRate: transactionalRate(paid, itemPrice),
  });
}
