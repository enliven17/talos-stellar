
/**
 * Feature Detection utilities for TALOS SDK.
 */

import { parseEndpointCapabilities } from "./errors.js";

export enum FeatureStatus {
  AVAILABLE = "available",
  UNAVAILABLE = "unavailable",
  EXPERIMENTAL = "experimental",
  DEPRECATED = "deprecated",
}

export const FeatureFlags = {
  CHAOS_INJECTION: "chaos_injection",
  SIGNING: "signing",
  IDEMPOTENCY: "idempotency",
  PROPOSALS: "proposals",
  MARKETPLACE: "marketplace",
} as const;

export type FeatureFlag =
  | (typeof FeatureFlags)[keyof typeof FeatureFlags]
  | string;

export interface FeatureDetectionResult {
  name: string;
  available: boolean;
  status: FeatureStatus;
}

export interface ServerFeatureDetectionOptions {
  baseUrl: string;
  fetch?: typeof fetch;
}

/**
 * Performs offline feature detection using the SDK's static feature list.
 */
export function detectFeature(
  feature: FeatureFlag,
): FeatureDetectionResult {
  const isAvailable = Object.values(FeatureFlags).includes(
    feature as (typeof FeatureFlags)[keyof typeof FeatureFlags],
  );

  return {
    name: String(feature),
    available: isAvailable,
    status: isAvailable
      ? FeatureStatus.AVAILABLE
      : FeatureStatus.UNAVAILABLE,
  };
}

/**
 * Detects feature availability from the server's advertised capabilities.
 *
 * The server response is expected to expose its capabilities through the
 * x-talos-features response header. If the request fails or the server
 * cannot be reached, static offline detection is used as a fallback.
 */
export async function detectFeatureFromServer(
  feature: FeatureFlag,
  options: ServerFeatureDetectionOptions,
): Promise<FeatureDetectionResult> {
  const fallback = detectFeature(feature);

  try {
    const fetcher = options.fetch ?? globalThis.fetch;

    if (typeof fetcher !== "function") {
      return fallback;
    }

    const response = await fetcher(options.baseUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      return fallback;
    }

    const capabilities = parseEndpointCapabilities(response.headers);
    const available = capabilities.features.includes(String(feature));

    return {
      name: String(feature),
      available,
      status: available
        ? FeatureStatus.AVAILABLE
        : FeatureStatus.UNAVAILABLE,
    };
  } catch {
    return fallback;
  }
}
