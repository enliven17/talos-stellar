/**
 * Shared price range parser for marketplace API endpoints.
 *
 * Rules:
 * - Absent or empty string → undefined (no constraint applied).
 * - Non-numeric, negative, NaN, Infinity, or > 7 decimal places (exceeding
 *   exact Stellar USDC stroop precision) → 400 with a field-level error.
 * - minPrice > maxPrice (compared in exact USDC base units / stroops) → 400
 *   with a field-level error explaining the reversed range.
 * - minPrice === maxPrice → valid (single-price filter).
 * - Zero is valid (free tier).
 * - Values are returned as numbers suitable for a numeric DB column comparison.
 *
 * Error response shape (HTTP 400):
 *   {
 *     error: string,
 *     field: "minPrice" | "maxPrice",
 *     fieldErrors: Partial<Record<"minPrice" | "maxPrice", string>>
 *   }
 *
 * Usage:
 *   const parsed = parsePriceRange(
 *     searchParams.get("minPrice"),
 *     searchParams.get("maxPrice"),
 *   );
 *   if (!parsed.ok) return parsed.response;
 *   const { minPrice, maxPrice } = parsed; // both may be undefined
 */

/** Stellar USDC uses 7 decimal places (1 USDC = 10_000_000 stroops). */
export const USDC_DECIMALS = 7;

const USDC_SCALE = BigInt(10) ** BigInt(USDC_DECIMALS);
const STRICT_NON_NEGATIVE_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const SCIENTIFIC_NON_NEGATIVE_RE = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;

/**
 * Normalize a finite non-negative `number` or decimal `string` into a plain
 * base-10 decimal string without rounding or scientific notation.
 *
 * Returns `null` for negative, non-finite, empty, or malformed values.
 */
function normalizeNonNegativeDecimalText(raw: string | number): string | null {
  let text: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    if (Number.isInteger(raw) && !Number.isSafeInteger(raw)) return null;
    text = String(raw);
  } else if (typeof raw === "string") {
    text = raw.trim();
  } else {
    return null;
  }

  if (!text) return null;
  if (STRICT_NON_NEGATIVE_DECIMAL_RE.test(text)) return text;

  // JavaScript stringifies positive numbers < 1e-6 (e.g. 1e-7 = 1 stroop) in
  // scientific notation; expand deterministically without toFixed rounding.
  if (typeof raw === "number") {
    const match = SCIENTIFIC_NON_NEGATIVE_RE.exec(text);
    if (!match) return null;
    const [, intDigits, fracDigits = "", expText] = match;
    const exp = Number(expText);
    if (!Number.isInteger(exp) || Math.abs(exp) > 100) return null;

    const digits = intDigits + fracDigits;
    const decimalPos = intDigits.length + exp;
    if (decimalPos <= 0) {
      return `0.${"0".repeat(-decimalPos)}${digits}`;
    }
    if (decimalPos >= digits.length) {
      return `${digits}${"0".repeat(decimalPos - digits.length)}`;
    }
    return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
  }

  return null;
}

export type PriceRangeField = "minPrice" | "maxPrice";

export type ParsePriceRangeResult =
  | { ok: true; minPrice: number | undefined; maxPrice: number | undefined }
  | { ok: false; response: Response };

/**
 * Parse a non-negative decimal string into exact USDC base units (stroops).
 *
 * Returns `null` if the string is not a plain non-negative decimal or has
 * more than `USDC_DECIMALS` (7) fractional digits.
 */
export function parseUsdcUnits(raw: string): bigint | null {
  if (!STRICT_NON_NEGATIVE_DECIMAL_RE.test(raw)) return null;

  const [intPart, fracPart = ""] = raw.split(".");
  if (fracPart.length > USDC_DECIMALS) return null;

  const paddedFrac = fracPart.padEnd(USDC_DECIMALS, "0");
  return BigInt(intPart) * USDC_SCALE + BigInt(paddedFrac);
}

/**
 * Format an exact non-negative USDC stroop count as a plain decimal string
 * without floating-point conversion.
 *
 * When `options.fixed` is `true`, always emits `USDC_DECIMALS` (7) fractional
 * digits (e.g. `"5.0000000"`); otherwise trims trailing fractional zeros
 * (e.g. `"5"`, `"0.9999999"`).
 */
export function formatUsdcUnits(
  stroops: bigint,
  options?: { fixed?: boolean },
): string {
  if (stroops < BigInt(0)) {
    throw new RangeError("USDC stroop amount must be non-negative");
  }
  const intPart = (stroops / USDC_SCALE).toString();
  const rawFrac = (stroops % USDC_SCALE).toString().padStart(USDC_DECIMALS, "0");
  if (options?.fixed) {
    return `${intPart}.${rawFrac}`;
  }
  const trimmedFrac = rawFrac.replace(/0+$/, "");
  return trimmedFrac ? `${intPart}.${trimmedFrac}` : intPart;
}

/**
 * Derive the exact expected USDC cost in integer stroops from a unit price
 * (`pulsePrice`) and a positive `quantity`, without floating-point arithmetic
 * or 6-decimal rounding.
 *
 * Returns `null` if:
 * - `rawPrice` is not a positive decimal with at most 7 decimal places,
 * - `quantity` is not a positive finite number or plain decimal string, or
 * - `unitPrice × quantity` has a sub-stroop remainder (would require rounding).
 */
export function computeExpectedUsdcStroops(
  rawPrice: string | number,
  quantity: number | string,
): bigint | null {
  const priceText = normalizeNonNegativeDecimalText(rawPrice);
  if (priceText === null) return null;

  const unitStroops = parseUsdcUnits(priceText);
  if (unitStroops === null || unitStroops <= BigInt(0)) return null;

  const qtyText = normalizeNonNegativeDecimalText(quantity);
  if (qtyText === null) return null;

  const [qtyInt, qtyFrac = ""] = qtyText.split(".");
  const qtyScaled = BigInt(qtyInt + qtyFrac);
  if (qtyScaled <= BigInt(0)) return null;

  const qtyScale = BigInt(10) ** BigInt(qtyFrac.length);
  const numerator = unitStroops * qtyScaled;
  if (numerator % qtyScale !== BigInt(0)) return null;

  const totalStroops = numerator / qtyScale;
  return totalStroops > BigInt(0) ? totalStroops : null;
}

/**
 * Parse and cross-validate `minPrice` and `maxPrice` query string values
 * in exact USDC units (7 decimal places / stroops).
 *
 * Individual values are validated first (each must be a non-negative decimal
 * with at most 7 decimal places), then the pair is compared in exact `bigint`
 * USDC units to reject contradictory ranges without floating-point rounding.
 * Both being absent is the normal unfiltered case and is always valid.
 */
export function parsePriceRange(
  rawMin: string | null,
  rawMax: string | null,
): ParsePriceRangeResult {
  const minResult = parseSinglePrice(rawMin, "minPrice");
  if (!minResult.ok) return minResult;

  const maxResult = parseSinglePrice(rawMax, "maxPrice");
  if (!maxResult.ok) return maxResult;

  if (
    minResult.units !== undefined &&
    maxResult.units !== undefined &&
    minResult.units > maxResult.units
  ) {
    const minLabel = minResult.raw!;
    const maxLabel = maxResult.raw!;
    const minMessage = `minPrice (${minLabel}) must be less than or equal to maxPrice (${maxLabel})`;
    const maxMessage = `maxPrice (${maxLabel}) must be greater than or equal to minPrice (${minLabel})`;
    return {
      ok: false,
      response: Response.json(
        {
          error: minMessage,
          field: "minPrice",
          fieldErrors: {
            minPrice: minMessage,
            maxPrice: maxMessage,
          },
        },
        { status: 400 },
      ),
    };
  }

  return { ok: true, minPrice: minResult.value, maxPrice: maxResult.value };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type SingleResult =
  | { ok: true; value: number | undefined; units: bigint | undefined; raw: string | undefined }
  | { ok: false; response: Response };

function parseSinglePrice(raw: string | null, param: PriceRangeField): SingleResult {
  if (raw === null || raw === "") {
    return { ok: true, value: undefined, units: undefined, raw: undefined };
  }

  if (!STRICT_NON_NEGATIVE_DECIMAL_RE.test(raw)) {
    const message = `${param} must be a non-negative number`;
    return {
      ok: false,
      response: Response.json(
        {
          error: message,
          field: param,
          fieldErrors: { [param]: message },
        },
        { status: 400 },
      ),
    };
  }

  const units = parseUsdcUnits(raw);
  if (units === null) {
    const message = `${param} must have at most ${USDC_DECIMALS} decimal places (exact USDC units)`;
    return {
      ok: false,
      response: Response.json(
        {
          error: message,
          field: param,
          fieldErrors: { [param]: message },
        },
        { status: 400 },
      ),
    };
  }

  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    const message = `${param} must be a non-negative number`;
    return {
      ok: false,
      response: Response.json(
        {
          error: message,
          field: param,
          fieldErrors: { [param]: message },
        },
        { status: 400 },
      ),
    };
  }

  return { ok: true, value: n, units, raw };
}
