import { logger } from "./logger";

/**
 * Strictly parse an environment variable as a positive integer.
 *
 * Rules:
 * - If the variable is absent, return `fallback` with no warning.
 * - If the variable is present but not a string of only digits
 *   (e.g. "10abc", "1e3", "-5", "3.14", ""), log a warning
 *   that the env var is malformed and return `fallback`.
 * - Zero is not a positive integer; treated as malformed.
 * - Never log the raw environment value.
 *
 * @param name - environment variable name (used in warning, not logged raw)
 * @param fallback - default value when variable is absent or malformed
 * @returns the parsed positive integer, or `fallback`
 */
export function parsePositiveInt(
  name: string,
  fallback: number,
): number {
  const raw = process.env[name];
  if (raw === undefined) {
    return fallback;
  }

  // Must be a non-empty string of only digits (0-9)
  if (!/^\d+$/.test(raw)) {
    logger.warn(
      `config: "${name}" is not a valid positive integer, using default ${fallback}`,
    );
    return fallback;
  }

  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    logger.warn(
      `config: "${name}" is not a valid positive integer, using default ${fallback}`,
    );
    return fallback;
  }
  return n;
}
