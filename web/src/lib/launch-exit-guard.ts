/**
 * Pure exit-guard logic for the TALOS launch flow (`/launch`).
 *
 * The launch flow runs several wallet-signed steps (Soroban registry
 * registration, agent identity registration, database save) and then shows the
 * agent API key exactly once on the genesis screen. Closing the tab or
 * navigating away mid-deployment — or before the key is copied — silently
 * loses that state. This module decides *when* leaving must be blocked and
 * builds the *translated* confirmation copy from the i18n catalogue
 * (`launch.exitGuard.*`); the DOM plumbing lives in
 * `app/launch/use-launch-exit-guard.ts`.
 *
 * Design guarantees:
 *   - Pure functions only: no I/O, no network, no React, safe to retry.
 *   - Locale input resolves fail-closed through the i18n config ("en").
 *   - Guard state is derived, never stored, so it cannot drift from the
 *     submitting / genesis flags owned by the launch page.
 */

import { createTranslator } from "./i18n/translator";
import { resolveLocale } from "./i18n/config";

/** Snapshot of the launch-page flags that make leaving unsafe. */
export interface LaunchExitState {
  /** True while wallet-signed deployment steps are running. */
  submitting: boolean;
  /** True once the genesis screen is showing (API key was issued). */
  apiKeyIssued: boolean;
  /** True after the creator copied the one-time API key. */
  apiKeyCopied: boolean;
}

export type LaunchExitReason = "deploying" | "apiKeyUncopied";

/**
 * Reasons leaving the launch page is currently unsafe.
 * Returns an empty array on every wizard step before submission and after
 * the API key has been copied.
 */
export function launchExitReasons(state: LaunchExitState): LaunchExitReason[] {
  const reasons: LaunchExitReason[] = [];
  if (state?.submitting === true) reasons.push("deploying");
  if (state?.apiKeyIssued === true && state?.apiKeyCopied !== true) {
    reasons.push("apiKeyUncopied");
  }
  return reasons;
}

/** True when leaving `/launch` would lose in-flight or unrecoverable state. */
export function shouldGuardLaunchExit(state: LaunchExitState): boolean {
  return launchExitReasons(state).length > 0;
}

/**
 * Translated confirmation copy for the current guard state, or `null` when
 * leaving is safe (no dialog should be shown). The copy resolves through the
 * i18n catalogue so every locale sees its own message.
 */
export function launchExitConfirmationMessage(
  state: LaunchExitState,
  locale?: unknown,
): string | null {
  const reasons = launchExitReasons(state);
  if (reasons.length === 0) return null;

  const t = createTranslator(resolveLocale(locale ?? "en"));
  const detail = reasons
    .map((reason) =>
      reason === "deploying"
        ? t("launch.exitGuard.deploying")
        : t("launch.exitGuard.apiKey"),
    )
    .join(" ");
  return `${t("launch.exitGuard.title")}\n\n${detail}\n\n${t("launch.exitGuard.guidance")}`;
}

/** Signature of `window.confirm`, injectable for tests. */
export type ConfirmDialog = (message: string) => boolean;

function defaultConfirm(message: string): boolean {
  // Fail open outside a browser (SSR / unit tests without a DOM): never trap
  // the user in a dialog that cannot be rendered.
  if (typeof window === "undefined") return true;
  if (typeof window.confirm !== "function") return true;
  return window.confirm(message);
}

/**
 * Decide an in-app navigation attempt against the guard.
 * Returns `true` when the navigation may proceed. When the guard is inactive
 * no dialog is shown at all; otherwise the translated message is confirmed.
 */
export function confirmLaunchExit(
  state: LaunchExitState,
  confirmDialog: ConfirmDialog = defaultConfirm,
  locale?: unknown,
): boolean {
  const message = launchExitConfirmationMessage(state, locale);
  if (message === null) return true;
  return confirmDialog(message) === true;
}

const NON_NAVIGATING_SCHEME = /^(mailto:|tel:|javascript:|data:)/i;

/**
 * True when an anchor `href` (or router target) navigates away from the
 * launch page. Same-page fragments, downloads, cross-origin full loads
 * (covered by the `beforeunload` guard), and non-string input never require
 * the in-app confirmation.
 */
export function navigationLeavesLaunch(
  href: string | null | undefined,
  launchPath = "/launch",
): boolean {
  if (typeof href !== "string") return false;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return false;
  if (NON_NAVIGATING_SCHEME.test(trimmed)) return false;

  let pathname: string;
  if (trimmed.startsWith("//") || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      // Any absolute URL that survives parsing with a synthetic base and keeps
      // a different origin performs a full document load; the beforeunload
      // guard (not this confirmation) covers it.
      const origin = "http://launch.invalid";
      const url = new URL(trimmed, `${origin}${launchPath}`);
      if (url.origin !== origin) return false;
      pathname = url.pathname;
    } catch {
      return false;
    }
  } else {
    pathname = trimmed.split(/[?#]/)[0] ?? "";
  }

  const normalized = pathname.replace(/^\.\//, "");
  if (!normalized || normalized === ".") return false;
  const path = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return path !== launchPath && !path.startsWith(`${launchPath}/`);
}
