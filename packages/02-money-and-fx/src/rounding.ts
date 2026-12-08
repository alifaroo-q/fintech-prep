import type { Rational } from './rational.ts';

/**
 * Explicit rounding strategies. Choosing one is a per-flow business decision:
 * - `half-even`: unbiased banker's rounding (ties .5 to even integer) — default.
 * - `half-up`: commercial rounding (ties .5 away from zero).
 * - `floor`: towards -infinity (conservative when crediting/paying out).
 * - `ceil`: towards +infinity (conservative when charging fees/collecting).
 * - `trunc`: towards zero (drops fractional part regardless of sign).
 */
export type RoundingMode = 'half-even' | 'half-up' | 'floor' | 'ceil' | 'trunc';

export const ROUNDING_MODES: readonly RoundingMode[] = Object.freeze([
  'half-even',
  'half-up',
  'floor',
  'ceil',
  'trunc',
]);

/**
 * Rounds an exact Rational to an integer `bigint` in one explicit step using pure
 * integer division and remainder comparisons (no IEEE-754 float intermediate).
 */
export function roundRational(r: Rational, mode: RoundingMode = 'half-even'): bigint {
  const q = r.num / r.den; // bigint division truncates toward zero
  const rem = r.num % r.den; // same sign as r.num
  if (rem === 0n) {
    return q;
  }

  switch (mode) {
    case 'trunc':
      return q;
    case 'floor':
      return rem < 0n ? q - 1n : q;
    case 'ceil':
      return rem > 0n ? q + 1n : q;
    case 'half-up':
    case 'half-even': {
      const absRem = rem < 0n ? -rem : rem;
      const twiceAbsRem = absRem * 2n;
      const step = rem < 0n ? -1n : 1n;

      if (twiceAbsRem < r.den) {
        return q;
      }
      if (twiceAbsRem > r.den) {
        return q + step;
      }
      // Exact .5 tie
      if (mode === 'half-up') {
        return q + step;
      }
      // half-even: move only if q is odd
      return q % 2n === 0n ? q : q + step;
    }
  }
}
