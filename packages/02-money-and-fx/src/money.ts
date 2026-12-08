import { assertCurrency, getCurrency, type CurrencyCode } from './currency.ts';
import { rational, type Rational } from './rational.ts';
import { roundRational, type RoundingMode } from './rounding.ts';

export class CurrencyMismatchError extends Error {
  readonly code = 'CURRENCY_MISMATCH';
  constructor(operation: string, left: CurrencyCode, right: CurrencyCode) {
    super(`Cannot ${operation} ${left} and ${right}: cross-currency arithmetic is forbidden`);
    this.name = 'CurrencyMismatchError';
  }
}

export class InvalidMoneyError extends Error {
  readonly code = 'INVALID_MONEY';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMoneyError';
  }
}

export class PrecisionOverflowError extends Error {
  readonly code = 'PRECISION_OVERFLOW';
  constructor(input: string, currency: CurrencyCode, maxExponent: number) {
    super(
      `Amount ${JSON.stringify(input)} exceeds ${currency} ISO 4217 precision of ${maxExponent} decimal places`,
    );
    this.name = 'PrecisionOverflowError';
  }
}

export interface MoneyJSON {
  readonly amount: string;
  readonly currency: CurrencyCode;
}

const MONEY_DECIMAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))$/;

/**
 * Immutable monetary value packing integer minor units (`bigint`) with a validated
 * ISO 4217 currency code. Rejects JS `number` inputs and cross-currency arithmetic.
 */
export class Money {
  readonly amount: bigint;
  readonly currency: CurrencyCode;

  private constructor(amount: bigint, currency: CurrencyCode) {
    this.amount = amount;
    this.currency = currency;
    Object.freeze(this);
  }

  static fromMinor(amount: bigint, currency: CurrencyCode): Money {
    if (typeof amount !== 'bigint') {
      throw new InvalidMoneyError(
        `Money minor-unit amount must be bigint, got ${typeof amount} (JS numbers break financial arithmetic)`,
      );
    }
    const validCurrency = assertCurrency(currency);
    return new Money(amount, validCurrency);
  }

  static zero(currency: CurrencyCode): Money {
    return Money.fromMinor(0n, currency);
  }

  /**
   * Parses a decimal string into `Money` without passing through IEEE-754 floats.
   * Rejects JS numbers, whitespace, scientific notation, and excess fractional digits.
   */
  static parse(input: string, currency: CurrencyCode): Money {
    if (typeof input !== 'string') {
      throw new InvalidMoneyError(
        `Money.parse expects a decimal string, got ${typeof input} (never pass a JS/JSON number)`,
      );
    }
    const spec = getCurrency(currency);
    const match = MONEY_DECIMAL_RE.exec(input);
    if (!match) {
      throw new InvalidMoneyError(`Invalid money string ${JSON.stringify(input)} for ${spec.code}`);
    }

    const sign = match[1] === '-' ? -1n : 1n;
    const intPart = match[2] ?? '0';
    const fracPart = match[3] ?? match[4] ?? '';

    if (fracPart.length > spec.exponent) {
      throw new PrecisionOverflowError(input, spec.code, spec.exponent);
    }

    const paddedFrac = fracPart.padEnd(spec.exponent, '0');
    const minorMagnitude = BigInt(intPart + paddedFrac);
    const minor = minorMagnitude === 0n ? 0n : sign * minorMagnitude;
    return new Money(minor, spec.code);
  }

  /**
   * Edge deserialization: rejects raw JSON numbers (`typeof amount === 'number'`)
   * because JSON numbers parse into IEEE-754 doubles before application code runs.
   */
  static fromJSON(raw: unknown): Money {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new InvalidMoneyError('Money JSON payload must be a non-null object { amount, currency }');
    }
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.amount === 'number') {
      throw new InvalidMoneyError(
        'JSON number is forbidden for money amounts at the API edge; serialize as a decimal string',
      );
    }
    if (typeof candidate.amount !== 'string') {
      throw new InvalidMoneyError(`Money JSON "amount" must be a decimal string, got ${typeof candidate.amount}`);
    }
    const currency = assertCurrency(candidate.currency);
    return Money.parse(candidate.amount, currency);
  }

  /**
   * Canonical lossless decimal string representation matching the currency's ISO 4217 exponent.
   * Round-trips identically through `Money.parse(m.format(), m.currency)`.
   */
  format(): string {
    const spec = getCurrency(this.currency);
    const neg = this.amount < 0n;
    const abs = neg ? -this.amount : this.amount;
    const prefix = neg ? '-' : '';

    if (spec.exponent === 0) {
      return `${prefix}${abs.toString()}`;
    }

    const digits = abs.toString().padStart(spec.exponent + 1, '0');
    const splitAt = digits.length - spec.exponent;
    return `${prefix}${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
  }

  toJSON(): MoneyJSON {
    return { amount: this.format(), currency: this.currency };
  }

  toString(): string {
    return `${this.format()} ${this.currency}`;
  }

  private assertSameCurrency(other: Money, operation: string): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(operation, this.currency, other.currency);
    }
  }

  add(other: Money): Money {
    this.assertSameCurrency(other, 'add');
    return new Money(this.amount + other.amount, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other, 'subtract');
    return new Money(this.amount - other.amount, this.currency);
  }

  negate(): Money {
    return new Money(this.amount === 0n ? 0n : -this.amount, this.currency);
  }

  abs(): Money {
    return this.amount < 0n ? this.negate() : this;
  }

  isZero(): boolean {
    return this.amount === 0n;
  }

  isPositive(): boolean {
    return this.amount > 0n;
  }

  isNegative(): boolean {
    return this.amount < 0n;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.amount === other.amount;
  }

  compare(other: Money): -1 | 0 | 1 {
    this.assertSameCurrency(other, 'compare');
    return this.amount < other.amount ? -1 : this.amount > other.amount ? 1 : 0;
  }

  /**
   * Scales by an exact Rational factor and rounds once at the boundary.
   */
  scale(factor: Rational, mode: RoundingMode = 'half-even'): Money {
    const scaled = rational(this.amount * factor.num, factor.den);
    return new Money(roundRational(scaled, mode), this.currency);
  }

  /**
   * Exact integer allocation across positive weights (Fowler-style remainder distribution).
   * Guarantees `sum(parts) === this` with 0 residual; remainder units go one-by-one to
   * the earliest shares (or evenly by weight order).
   */
  allocateExact(weights: readonly bigint[]): Money[] {
    const totalWeight = validateWeights(weights);
    const total = this.amount;
    const sign = total < 0n ? -1n : 1n;
    const absTotal = total < 0n ? -total : total;

    const parts: bigint[] = [];
    let distributed = 0n;
    for (const w of weights) {
      const share = (absTotal * w) / totalWeight;
      parts.push(share);
      distributed += share;
    }

    let remainder = absTotal - distributed;
    for (let i = 0; remainder > 0n; i = (i + 1) % parts.length) {
      parts[i] += 1n;
      remainder -= 1n;
    }

    return parts.map((mag) => new Money(mag === 0n ? 0n : sign * mag, this.currency));
  }

  /**
   * Rounded split: rounds each share independently using `mode` and captures the exact
   * discrepancy as `residual = whole - sum(parts)` so it can be booked to a rounding account.
   * Guarantees `sum(parts) + residual === this` for every input and rounding mode.
   */
  split(
    weights: readonly bigint[],
    mode: RoundingMode = 'half-even',
  ): { parts: Money[]; residual: Money } {
    const totalWeight = validateWeights(weights);
    const parts = weights.map((w) =>
      new Money(roundRational(rational(this.amount * w, totalWeight), mode), this.currency),
    );
    const sum = parts.reduce((acc, p) => acc.add(p), Money.zero(this.currency));
    const residual = this.subtract(sum);
    return { parts, residual };
  }
}

function validateWeights(weights: readonly bigint[]): bigint {
  if (weights.length === 0) {
    throw new InvalidMoneyError('Cannot split money across an empty weight list');
  }
  let total = 0n;
  for (const w of weights) {
    if (typeof w !== 'bigint') {
      throw new InvalidMoneyError('Split weights must be bigint');
    }
    if (w <= 0n) {
      throw new InvalidMoneyError(`Split weights must be positive, got ${w.toString()}`);
    }
    total += w;
  }
  return total;
}
