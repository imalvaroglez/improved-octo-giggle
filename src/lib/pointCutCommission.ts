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

/** #599 — a commission as the point and the cortes store it: the historic
 * number and, when it has one, the exact decimal text it was captured with. */
export type StoredCommission = { commissionRate?: number; commissionRateDecimal?: string };

// The decimal text the callable accepts next to a corte's number
// (requireCutCommission in functions/src/pointCut.mjs).
const CALLABLE_DECIMAL = /^(?:0(?:\.\d{1,26})?|1(?:\.0{1,26})?)$/;

/**
 * #599 (PO, 30 Nov) — the rate a STORED commission reads as, exactly as the
 * callable reads a corte's rate when the request omits it (requireCutCommission):
 * its exact decimal text when it has one, else its number — read by its
 * shortest round-trip decimal, the same reading commissionCentsOf applies.
 * So a stored 19.9/100 (shown as 19.9%) stays 0.19899999999999998, which is
 * NOT the 0.199 the operator would type. Null when the commission is absent or
 * the callable would refuse it; nothing is then invented in its place.
 */
export function storedCommissionRate(stored: StoredCommission | null | undefined): CommissionRate | null {
  if (!stored) return null;
  const { commissionRate: rate, commissionRateDecimal: decimal } = stored;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) return null;
  if (decimal !== undefined && (typeof decimal !== "string" || !CALLABLE_DECIMAL.test(decimal) || Number(decimal) !== rate)) {
    return null;
  }
  return decimal ?? rate;
}

/** Plain, normalised decimal of a readable rate — no exponent, no leading or
 * trailing zeros ("0.580" → "0.58", 1e-7 → "0.0000001") — or null when it
 * cannot be read as an exact fraction. */
function commissionDecimalText(rate: CommissionRate | null | undefined): string | null {
  let text: string;
  if (typeof rate === "number") {
    if (!Number.isFinite(rate) || rate < 0) return null;
    text = rate.toString();
  } else if (typeof rate === "string") {
    text = rate.trim();
    if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  } else {
    return null;
  }
  const [coefficient, exponentText] = text.toLowerCase().split("e");
  const [whole, fraction = ""] = coefficient.split(".");
  const digits = BigInt(whole + fraction);
  const scale = fraction.length - Number(exponentText ?? 0);
  const plain = scale <= 0
    ? String(digits * 10n ** BigInt(-scale))
    : (() => {
        const padded = digits.toString().padStart(scale + 1, "0");
        return `${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
      })();
  const [head, tail = ""] = plain.split(".");
  const keptTail = tail.replace(/0+$/, "");
  const keptHead = head.replace(/^0+(?=\d)/, "");
  return keptTail ? `${keptHead}.${keptTail}` : keptHead;
}

/**
 * #599 (review finding «Moderado») — whether two rates are the SAME exact
 * value: their normalised decimals compared as text, never as binary numbers.
 * "0.580" and 58% (→ "0.58") are the same value; 57.999999999999999999% is not
 * 58% although both parse to the float 0.58 (over 25¢ they commission 14 and
 * 15). When either side cannot be read as a rate they are "the same" only if
 * they are both absent/unreadable (a point that never had a suggestion).
 * Every client comparison of rates goes through here: «Guardar» and the
 * adapter's optimistic check of the point's suggestion.
 */
export function sameCommissionRate(a: CommissionRate | null | undefined, b: CommissionRate | null | undefined): boolean {
  const left = commissionDecimalText(a);
  const right = commissionDecimalText(b);
  return left !== null && right !== null ? left === right : (a ?? null) === (b ?? null);
}

export type CorrectionRate =
  /** #599 (PO, 30 Nov): the operator left the percent alone — the corte's
   * stored rate is kept and the request omits it, so the callable keeps it. */
  | { applies: "stored"; rate: CommissionRate }
  /** The operator typed a percent: that exact decimal applies and travels. */
  | { applies: "edited"; rate: string; commissionRate: number; commissionRateDecimal: string }
  /** Nothing usable: an unreadable percent, or a stored rate the callable
   * would refuse. No plan can be confirmed until the operator types one. */
  | { applies: "none"; rate: null };

/**
 * #599 (PO, 30 Nov) — the ONE rate a correction applies, for the preview and
 * for the write alike. "Untouched" means the operator never typed in the
 * percent field of THIS correction — not that the text equals the stored
 * display: a stored 19.899999…% shows as 19.9%, and re-parsing the shown
 * percent made the preview compute $1.00 where the callable saved $0.99.
 * Untouched → the stored representation exactly as the callable reads it
 * (storedCommissionRate). Typed → the typed exact decimal, even when it
 * spells the same percent. One rounding over the gross (commissionCentsOf).
 */
export function correctionRate(touched: boolean, percentText: string, corte: StoredCommission | null): CorrectionRate {
  if (!touched) {
    const stored = storedCommissionRate(corte);
    return stored === null ? { applies: "none", rate: null } : { applies: "stored", rate: stored };
  }
  const fraction = commissionFromPercent(percentText);
  return fraction
    ? { applies: "edited", rate: fraction.decimal, commissionRate: fraction.rate, commissionRateDecimal: fraction.decimal }
    : { applies: "none", rate: null };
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
