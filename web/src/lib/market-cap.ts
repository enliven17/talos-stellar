// Exact market-cap arithmetic for leaderboard responses.
//
// `tlsTalos.pulsePrice` is a PostgreSQL `numeric(18, 6)`, which the pg driver
// delivers as a decimal string, while `totalSupply` is an integer column.
// Multiplying them through IEEE-754 doubles loses precision
// (`0.1 * 3 === 0.30000000000000004`) and drifts once products approach
// `Number.MAX_SAFE_INTEGER`. The product is therefore computed in exact
// BigInt units and serialised as a plain decimal string, matching how
// `pulsePrice` itself is serialised. Unusable inputs yield null, exactly as
// before, so clients keep a documented "no market cap" signal.

/** Decimal places kept for monetary values; mirrors numeric(18, 6). */
export const MARKET_CAP_DECIMAL_SCALE = 6;

interface DecimalValue {
  /** Significand digits; the value is `mag * 10^exp`. */
  mag: bigint;
  exp: number;
}

/** Largest value a numeric(18, 6) column can hold: 999999999.999999. */
const MAX_PRICE_MAGNITUDE_EXPONENT = 12; // 10^12 < 999999999.999999 * 10
/** Largest value the integer totalSupply column can hold. */
const MAX_SUPPLY = 2_147_483_647;

/**
 * Parse a decimal literal (or a number coerced to one) into exact
 * significand/exponent form. Returns null for anything that is not a usable
 * non-negative decimal value within the numeric(18, 6) price domain.
 */
function parseDecimal(value: string | number | null | undefined): DecimalValue | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;

  const raw = typeof value === "number" ? String(value) : String(value).trim();
  if (raw === "") return null;

  // Signs, NaN, Infinity and garbage all fail this pattern.
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match) return null;
  const [, intPart = "", fracPart = "", exponent = "0"] = match;
  const digits = `${intPart}${fracPart}`;
  if (digits === "") return null;

  const exp = Number(exponent) - fracPart.length;
  // Floor(log10(value)); values past the numeric(18, 6) domain cannot come
  // from the database, and unbounded ones would serialise enormous strings.
  const magnitude = exp + digits.replace(/^0+/, "").length - 1;
  if (magnitude > MAX_PRICE_MAGNITUDE_EXPONENT) return null;

  return { mag: BigInt(digits), exp };
}

/**
 * Parse an integer supply into BigInt units; null when it is not a count
 * within the integer column range.
 */
function parseSupply(value: string | number | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > MAX_SUPPLY) return null;
    return BigInt(value);
  }
  const raw = value.trim();
  if (!/^\d+$/.test(raw)) return null;
  const supply = BigInt(raw);
  if (supply > BigInt(MAX_SUPPLY)) return null;
  return supply;
}

/**
 * Scale `mag * 10^exp` to integer units of `10^-scale`, rounding half-up the
 * way a fixed-precision numeric column would.
 */
function toScaledUnits(mag: bigint, exp: number, scale: number): bigint {
  const shift = exp + scale;
  const ten = BigInt(10);
  if (shift >= 0) return mag * ten ** BigInt(shift);

  const divisor = ten ** BigInt(-shift);
  return (mag + divisor / BigInt(2)) / divisor;
}

/** Render non-negative scaled integer units as a minimal decimal string. */
function formatScaledUnits(units: bigint, scale: number): string {
  const scaleFactor = BigInt(10) ** BigInt(scale);
  const intPart = units / scaleFactor;
  const fracPart = (units % scaleFactor)
    .toString()
    .padStart(scale, "0")
    .replace(/0+$/, "");
  return fracPart === "" ? `${intPart}` : `${intPart}.${fracPart}`;
}

/**
 * Multiply a decimal `pulsePrice` by an integer `totalSupply` exactly.
 *
 * Returns the product as a decimal string (e.g. `"1000.5"`), never a float,
 * or null when either input is missing or unusable.
 */
export function calculateMarketCap(
  pulsePrice: string | number | null | undefined,
  totalSupply: string | number | null | undefined,
): string | null {
  const price = parseDecimal(pulsePrice);
  const supply = parseSupply(totalSupply);
  if (price === null || supply === null) return null;

  const productUnits = toScaledUnits(
    price.mag * supply,
    price.exp,
    MARKET_CAP_DECIMAL_SCALE,
  );
  return formatScaledUnits(productUnits, MARKET_CAP_DECIMAL_SCALE);
}
