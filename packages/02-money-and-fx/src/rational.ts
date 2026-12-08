export interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

/**
 * Exact rational number `num / den` normalized with `den > 0n` and reduced by GCD.
 * Rejects JS `number` at runtime so IEEE-754 floats can never sneak into intermediate math.
 */
export function rational(num: bigint, den: bigint = 1n): Rational {
  if (typeof num !== 'bigint' || typeof den !== 'bigint') {
    throw new TypeError('Rational numerator and denominator must be bigint (never JS number)');
  }
  if (den === 0n) {
    throw new RangeError('Rational denominator cannot be zero');
  }
  if (num === 0n) {
    return Object.freeze({ num: 0n, den: 1n });
  }
  const sign = den < 0n ? -1n : 1n;
  const sNum = num * sign;
  const sDen = den * sign;
  const d = gcd(sNum, sDen);
  return Object.freeze({ num: sNum / d, den: sDen / d });
}

const DECIMAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))$/;

/**
 * Parses a decimal string (e.g. "281.69", "0.00355", "-12.5") into an exact Rational.
 */
export function parseDecimalRational(input: string): Rational {
  if (typeof input !== 'string') {
    throw new TypeError('Decimal rational input must be a string (never JS number)');
  }
  const match = DECIMAL_RE.exec(input);
  if (!match) {
    throw new RangeError(`Invalid decimal rational string: ${JSON.stringify(input)}`);
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? match[4] ?? '';
  const digits = BigInt(intPart + fracPart);
  const den = 10n ** BigInt(fracPart.length);
  return rational(sign * digits, den);
}

export function addRational(a: Rational, b: Rational): Rational {
  return rational(a.num * b.den + b.num * a.den, a.den * b.den);
}

export function subRational(a: Rational, b: Rational): Rational {
  return rational(a.num * b.den - b.num * a.den, a.den * b.den);
}

export function mulRational(a: Rational, b: Rational): Rational {
  return rational(a.num * b.num, a.den * b.den);
}

export function divRational(a: Rational, b: Rational): Rational {
  if (b.num === 0n) {
    throw new RangeError('Division by zero rational');
  }
  return rational(a.num * b.den, a.den * b.num);
}

export function negRational(a: Rational): Rational {
  return rational(-a.num, a.den);
}

export function absRational(a: Rational): Rational {
  return a.num < 0n ? rational(-a.num, a.den) : a;
}

export function cmpRational(a: Rational, b: Rational): -1 | 0 | 1 {
  const diff = a.num * b.den - b.num * a.den;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}
