import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  CurrencyMismatchError,
  InvalidFxQuoteError,
  InvalidMoneyError,
  Money,
  PrecisionOverflowError,
  ROUNDING_MODES,
  SUPPORTED_CURRENCIES,
  UnknownCurrencyError,
  assertCurrency,
  convertMoney,
  createFxQuote,
  getCurrency,
  parseDecimalRational,
  planFxPayment,
  rational,
  roundRational,
  transactionalRate,
  type CurrencyCode,
} from '../src/index.ts';

describe('why JS number and JSON number break financial arithmetic', () => {
  test('IEEE-754 floats lose precision on base-10 fractions and large integers', () => {
    // Classic base-2 representation error: 0.1 + 0.2 !== 0.3 in JS number
    expect(0.1 + 0.2).not.toBe(0.3);
    // Above 2^53 - 1, distinct minor-unit amounts collapse into one float
    expect(9007199254740992 + 1).toBe(9007199254740992);
    // JSON.parse turns bare JSON numbers into IEEE-754 doubles at the API edge
    const parsedFromJsonNumber = JSON.parse('{"amount":9007199254740993}');
    expect(parsedFromJsonNumber.amount).toBe(9007199254740992);

    // Money over bigint minor units handles both without any precision loss
    const a = Money.parse('0.10', 'USD');
    const b = Money.parse('0.20', 'USD');
    expect(a.add(b).equals(Money.parse('0.30', 'USD'))).toBe(true);

    const huge = Money.fromMinor(9007199254740993n, 'USD');
    expect(huge.add(Money.fromMinor(1n, 'USD')).amount).toBe(9007199254740994n);
  });

  test('Money rejects JS numbers and JSON numbers at runtime boundaries', () => {
    expect(() => Money.fromMinor(100 as unknown as bigint, 'USD')).toThrow(InvalidMoneyError);
    expect(() => Money.parse(12.34 as unknown as string, 'USD')).toThrow(InvalidMoneyError);
    expect(() => Money.fromJSON({ amount: 35.5, currency: 'USD' })).toThrow(InvalidMoneyError);
    expect(() => Money.fromJSON({ amount: 3550, currency: 'USD' })).toThrow(InvalidMoneyError);
  });
});

describe('controlled ISO 4217 currency registry', () => {
  test('supports per-currency exponents including JPY (0) and KWD (3)', () => {
    expect(getCurrency('JPY').exponent).toBe(0);
    expect(getCurrency('USD').exponent).toBe(2);
    expect(getCurrency('PKR').exponent).toBe(2);
    expect(getCurrency('KWD').exponent).toBe(3);

    const yen = Money.parse('1500', 'JPY');
    expect(yen.amount).toBe(1500n);
    expect(yen.format()).toBe('1500');

    const dinar = Money.parse('1.250', 'KWD');
    expect(dinar.amount).toBe(1250n);
    expect(dinar.format()).toBe('1.250');

    // Shorter decimal strings pad cleanly; excess decimal places are rejected (no silent truncation)
    expect(Money.parse('1.2', 'KWD').amount).toBe(1200n);
    expect(() => Money.parse('1500.5', 'JPY')).toThrow(PrecisionOverflowError);
    expect(() => Money.parse('35.505', 'USD')).toThrow(PrecisionOverflowError);
    expect(() => Money.parse('1.2505', 'KWD')).toThrow(PrecisionOverflowError);
  });

  test('rejects arbitrary or unregistered currency codes', () => {
    for (const bad of ['usd', 'XYZ', 'BTC', '', ' USD ', 123, null]) {
      expect(() => assertCurrency(bad)).toThrow(UnknownCurrencyError);
    }
  });

  test('rejects cross-currency addition, subtraction, and comparison', () => {
    const usd = Money.parse('35.50', 'USD');
    const pkr = Money.parse('10000.00', 'PKR');
    const kwd = Money.parse('10.000', 'KWD');

    expect(() => usd.add(pkr)).toThrow(CurrencyMismatchError);
    expect(() => usd.subtract(kwd)).toThrow(CurrencyMismatchError);
    expect(() => pkr.compare(usd)).toThrow(CurrencyMismatchError);
    expect(usd.equals(pkr)).toBe(false);
  });
});

describe('rounding is a business decision', () => {
  test('strategies diverge on exact .5 ties and signed fractions', () => {
    const twoHalf = rational(5n, 2n); // 2.5
    const threeHalf = rational(7n, 2n); // 3.5
    const negTwoHalf = rational(-5n, 2n); // -2.5

    // half-even rounds .5 ties to nearest even integer (statistically unbiased)
    expect(roundRational(twoHalf, 'half-even')).toBe(2n);
    expect(roundRational(threeHalf, 'half-even')).toBe(4n);
    expect(roundRational(negTwoHalf, 'half-even')).toBe(-2n);

    // half-up (commercial) rounds .5 ties away from zero
    expect(roundRational(twoHalf, 'half-up')).toBe(3n);
    expect(roundRational(threeHalf, 'half-up')).toBe(4n);
    expect(roundRational(negTwoHalf, 'half-up')).toBe(-3n);

    // floor / ceil / trunc diverge on positive and negative fractions
    expect(roundRational(twoHalf, 'floor')).toBe(2n);
    expect(roundRational(twoHalf, 'ceil')).toBe(3n);
    expect(roundRational(negTwoHalf, 'floor')).toBe(-3n);
    expect(roundRational(negTwoHalf, 'ceil')).toBe(-2n);
    expect(roundRational(negTwoHalf, 'trunc')).toBe(-2n);
  });

  test('rounding choice shifts who absorbs the sub-minor-unit fraction in FX', () => {
    // 35.50 USD at 278.35 PKR/USD = 9,881.425 PKR (exact .5 paisa tie)
    const usd = Money.parse('35.50', 'USD');
    const refQuote = createFxQuote({
      base: 'USD',
      quote: 'PKR',
      rate: parseDecimalRational('278.35'),
      source: 'SBP-mid-market',
      quotedAt: new Date('2026-12-06T12:00:00Z'),
    });

    const halfEven = convertMoney(usd, refQuote, 'half-even');
    const halfUp = convertMoney(usd, refQuote, 'half-up');
    const ceil = convertMoney(usd, refQuote, 'ceil');

    expect(halfEven.format()).toBe('9881.42'); // tie .5 to even 2
    expect(halfUp.format()).toBe('9881.43'); // tie .5 up to 3
    expect(ceil.format()).toBe('9881.43');
  });
});

describe('directional FX quotes and 10,000 PKR -> 35.50 USD planning', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const customerAskQuote = createFxQuote({
    base: 'USD',
    quote: 'PKR',
    rate: parseDecimalRational('281.69'),
    source: 'fx-desk-ask',
    quotedAt: now,
  });
  const referenceMidQuote = createFxQuote({
    base: 'USD',
    quote: 'PKR',
    rate: parseDecimalRational('278.35'),
    source: 'SBP-mid-market',
    quotedAt: now,
  });

  test('rejects using a directional quote in the reverse direction', () => {
    const pkr = Money.parse('10000.00', 'PKR');
    expect(() => convertMoney(pkr, customerAskQuote)).toThrow(InvalidFxQuoteError);
  });

  test('converts across differing ISO 4217 exponents (USD exp 2 -> JPY exp 0 and KWD exp 3)', () => {
    const usdToJpy = createFxQuote({
      base: 'USD',
      quote: 'JPY',
      rate: parseDecimalRational('151.25'),
      source: 'desk',
      quotedAt: now,
    });
    const usdToKwd = createFxQuote({
      base: 'USD',
      quote: 'KWD',
      rate: parseDecimalRational('0.3075'),
      source: 'desk',
      quotedAt: now,
    });

    // 10.00 USD * 151.25 = 1512.5 JPY -> half-even rounds to 1512 JPY
    expect(convertMoney(Money.parse('10.00', 'USD'), usdToJpy, 'half-even').format()).toBe('1512');
    // 10.00 USD * 0.3075 = 3.075 KWD -> exact 3075 fils
    expect(convertMoney(Money.parse('10.00', 'USD'), usdToKwd, 'half-even').format()).toBe('3.075');
  });

  test('plans 10,000 PKR for 35.50 USD at full precision, rounding once with spread & residual', () => {
    const paid = Money.parse('10000.00', 'PKR');
    const itemPrice = Money.parse('35.50', 'USD');

    const plan = planFxPayment({
      paid,
      itemPrice,
      customerQuote: customerAskQuote,
      referenceQuote: referenceMidQuote,
      roundingMode: 'half-even',
    });

    // 35.50 * 278.35 = 988,142.5 paisa -> half-even -> 988,142 paisa (9,881.42 PKR)
    expect(plan.exactBaseClearingMinor).toEqual(rational(1976285n, 2n));
    expect(plan.baseClearing.format()).toBe('9881.42');

    // 35.50 * (281.69 - 278.35) = 35.50 * 3.34 = 11,857 paisa (118.57 PKR)
    expect(plan.spread.format()).toBe('118.57');

    // 10,000.00 - (9,881.42 + 118.57) = +0.01 PKR residual
    expect(plan.roundingResidual.format()).toBe('0.01');
    expect(plan.baseClearing.add(plan.spread).add(plan.roundingResidual).equals(paid)).toBe(true);

    // Transactional rate falls out of booked amounts: 10000 / 35.50 = 20000 / 71
    expect(transactionalRate(paid, itemPrice)).toEqual(rational(20000n, 71n));
  });
});

describe('round-trip and split invariants (property-based)', () => {
  const currencyArb = fc.constantFrom<CurrencyCode>(...SUPPORTED_CURRENCIES);
  const amountArb = fc.bigInt({ min: -10_000_000_000_000_000n, max: 10_000_000_000_000_000n });

  test('parse -> format -> parse round-trips identically for all currencies and amounts', () => {
    fc.assert(
      fc.property(currencyArb, amountArb, (currency, minor) => {
        const original = Money.fromMinor(minor, currency);
        const formatted = original.format();
        const reparsed = Money.parse(formatted, currency);
        expect(reparsed.equals(original)).toBe(true);
        expect(reparsed.format()).toBe(formatted);

        // Edge JSON wire round-trip
        const wire = JSON.parse(JSON.stringify(original));
        expect(typeof wire.amount).toBe('string');
        expect(Money.fromJSON(wire).equals(original)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  test('allocateExact parts always sum to the whole without losing or inventing minor units', () => {
    const weightsArb = fc.array(fc.bigInt({ min: 1n, max: 10_000n }), { minLength: 1, maxLength: 12 });

    fc.assert(
      fc.property(currencyArb, amountArb, weightsArb, (currency, minor, weights) => {
        const whole = Money.fromMinor(minor, currency);
        const parts = whole.allocateExact(weights);
        expect(parts).toHaveLength(weights.length);

        const sum = parts.reduce((acc, p) => acc.add(p), Money.zero(currency));
        expect(sum.equals(whole)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  test('rounded split parts plus explicit rounding residual always sum to the whole', () => {
    const weightsArb = fc.array(fc.bigInt({ min: 1n, max: 10_000n }), { minLength: 1, maxLength: 10 });
    const modeArb = fc.constantFrom(...ROUNDING_MODES);

    fc.assert(
      fc.property(currencyArb, amountArb, weightsArb, modeArb, (currency, minor, weights, mode) => {
        const whole = Money.fromMinor(minor, currency);
        const { parts, residual } = whole.split(weights, mode);

        const sumParts = parts.reduce((acc, p) => acc.add(p), Money.zero(currency));
        expect(sumParts.add(residual).equals(whole)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});
