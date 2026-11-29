// #599 — commission rate of a corte: how the operator's percent is read,
// how a stored rate is shown again, and the EXACT commission over the gross.
// Client side of the lockstep pair with functions/src/pointCutMath.mjs
// (commissionCentsOf); src/lib/pointCutMathPort.test.ts keeps both in step.

/** #599 — commission rate representation: the historic stored fraction
 * (number) or its exact decimal text. A stored number is read as its
 * shortest round-trip decimal (String(0.58) = "0.58" — the exact fraction
 * the operator chose, never the 0.579999…96003 the binary float actually
 * holds), so float noise never enters the multiplication; decimal text
 * supplied by the caller is used verbatim. */
export type CommissionRate = number | string;

export type CommissionFraction = { rate: number; decimal: string };

/** Convert the operator's decimal percent into the fraction sent to Firebase. */
export function commissionFromPercent(value: string): CommissionFraction | null {
  const match = /^(\d{1,3})(?:[.,](\d{1,24}))?$/.exec(value.trim());
  if (!match) return null;
  const whole = Number(match[1]);
  const fractional = match[2] ?? "";
  if (whole > 100 || (whole === 100 && /[1-9]/.test(fractional))) return null;
  const decimal = `${whole === 100 ? "1" : "0"}.${String(whole % 100).padStart(2, "0")}${fractional}`;
  return { rate: Number(decimal), decimal };
}

export function commissionPercentText(rate: number, decimal?: string): string {
  const match = /^([01])(?:\.(\d+))?$/.exec(decimal ?? "");
  if (!match) return Number((rate * 100).toPrecision(15)).toString();
  const digits = (match[2] ?? "").padEnd(2, "0");
  const fraction = digits.slice(2).replace(/0+$/, "");
  const whole = Number(match[1]) * 100 + Number(digits.slice(0, 2));
  return fraction ? `${whole}.${fraction}` : String(whole);
}

/** Normalized decimal text of a rate, or null when it is not a readable
 * exact fraction (#599). Only a number may carry exponent notation. */
function rateDecimalText(rate: CommissionRate): string | null {
  if (typeof rate === "number") {
    if (!Number.isFinite(rate) || rate < 0) return null;
    return rate.toString();
  }
  const trimmed = rate.trim();
  return /^\d+(?:\.\d+)?$/.test(trimmed) ? trimmed : null;
}

/**
 * Exact commission over integer cents (#599): the rate's EXACT decimal
 * representation multiplied against the gross cents as integers, rounded
 * ONCE half up — 25¢ × 58% = 14.5¢ → 15¢, where the binary multiply read
 * 14.499…8 → 14. Corrupt inputs throw instead of inventing cents.
 */
export function commissionCentsOf(grossSaleCents: number, rate: CommissionRate): number {
  if (!Number.isSafeInteger(grossSaleCents) || grossSaleCents < 0) throw new RangeError("Invalid gross sale cents");
  const text = rateDecimalText(rate);
  if (text === null) throw new RangeError("Invalid commission rate");
  const [coefficient, exponentText] = text.toLowerCase().split("e");
  const [whole, fraction = ""] = coefficient.split(".");
  const scale = fraction.length - Number(exponentText ?? 0);
  const scaled = BigInt(grossSaleCents) * BigInt(whole + fraction) * (scale <= 0 ? 10n ** BigInt(-scale) : 1n);
  const divisor = 10n ** BigInt(Math.max(scale, 0));
  const remainder = scaled % divisor;
  const cents = scaled / divisor + (remainder * 2n >= divisor ? 1n : 0n);
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Commission exceeds safe precision");
  return Number(cents);
}
