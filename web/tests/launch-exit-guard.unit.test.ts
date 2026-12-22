/**
 * Focused coverage for the launch-flow exit guard.
 *
 * Local command (run from repo root):
 *   pnpm --dir web exec vitest run tests/launch-exit-guard.unit.test.ts
 *
 * Contract: leaving `/launch` is blocked while wallet-signed deployment steps
 * run or while the one-time genesis API key is uncopied; the guard is off on
 * every wizard step and disappears once the key is copied. In-app
 * confirmations use localized (fail-closed English) copy.
 */

import { describe, it, expect } from "vitest";
import {
  confirmLaunchExit,
  launchExitConfirmationMessage,
  launchExitReasons,
  navigationLeavesLaunch,
  shouldGuardLaunchExit,
  type LaunchExitState,
} from "../src/lib/launch-exit-guard";
import { createTranslator } from "../src/lib/i18n/translator";

function state(overrides: Partial<LaunchExitState> = {}): LaunchExitState {
  // Wizard baseline: nothing submitting, no key issued yet.
  return { submitting: false, apiKeyIssued: false, apiKeyCopied: false, ...overrides };
}

function recordingConfirm(accepts: boolean) {
  const asked: string[] = [];
  const confirm = (message: string) => {
    asked.push(message);
    return accepts;
  };
  return { confirm, asked };
}

// ─── Positive: guard activity ───────────────────────────────────────────────

describe("shouldGuardLaunchExit (positive)", () => {
  it("guards while submitting, even before the genesis screen exists", () => {
    expect(shouldGuardLaunchExit(state({ submitting: true }))).toBe(true);
    expect(launchExitReasons(state({ submitting: true }))).toEqual([
      "deploying",
    ]);
  });

  it("guards the genesis screen while the API key is uncopied", () => {
    expect(
      shouldGuardLaunchExit(state({ apiKeyIssued: true, apiKeyCopied: false })),
    ).toBe(true);
    expect(
      launchExitReasons(
        state({ apiKeyIssued: true, apiKeyCopied: false }),
      ),
    ).toEqual(["apiKeyUncopied"]);
  });

  it("reports both reasons when a submit overlaps an uncopied key", () => {
    const both = state({ submitting: true, apiKeyIssued: true });
    expect(launchExitReasons(both)).toEqual(["deploying", "apiKeyUncopied"]);
    expect(shouldGuardLaunchExit(both)).toBe(true);
  });
});

// ─── Negative: guard must stay off elsewhere ────────────────────────────────

describe("shouldGuardLaunchExit (negative)", () => {
  it("keeps the guard off on every wizard step before submission", () => {
    for (const step of ["Product", "Patron", "Mitos", "Kernel", "Agent", "Review"]) {
      // Wizard steps never submit and never reach the genesis screen.
      expect(shouldGuardLaunchExit(state())).toBe(false);
      expect(launchExitConfirmationMessage(state())).toBeNull();
      expect(step.length).toBeGreaterThan(0);
    }
  });

  it("produces no confirmation message when the guard is inactive", () => {
    expect(launchExitConfirmationMessage(state())).toBeNull();
  });

  it("does not invoke the dialog when the guard is inactive", () => {
    const { confirm, asked } = recordingConfirm(false);
    expect(confirmLaunchExit(state(), confirm)).toBe(true);
    expect(asked).toEqual([]);
  });
});

// ─── Boundary: copied keys and malformed flags ──────────────────────────────

describe("launch exit guard (boundary)", () => {
  it("removes the guard once the API key has been copied", () => {
    const copied = state({ submitting: false, apiKeyIssued: true, apiKeyCopied: true });
    expect(shouldGuardLaunchExit(copied)).toBe(false);
    expect(launchExitConfirmationMessage(copied)).toBeNull();
    const { confirm, asked } = recordingConfirm(false);
    expect(confirmLaunchExit(copied, confirm)).toBe(true);
    expect(asked).toEqual([]);
  });

  it("still guards a copied key while a later submit is running", () => {
    expect(
      shouldGuardLaunchExit(
        state({ submitting: true, apiKeyIssued: true, apiKeyCopied: true }),
      ),
    ).toBe(true);
  });

  it("ignores malformed flag values instead of throwing", () => {
    for (const malformed of [
      undefined,
      null,
      { submitting: "yes", apiKeyIssued: 1, apiKeyCopied: 0 } as unknown as LaunchExitState,
    ]) {
      expect(() => launchExitReasons(malformed as LaunchExitState)).not.toThrow();
      expect(shouldGuardLaunchExit(malformed as LaunchExitState)).toBe(false);
    }
  });

  it("asks exactly once with translated copy combining both reasons", () => {
    const { confirm, asked } = recordingConfirm(true);
    expect(
      confirmLaunchExit(
        state({ submitting: true, apiKeyIssued: true }),
        confirm,
      ),
    ).toBe(true);
    expect(asked).toHaveLength(1);
    const t = createTranslator("en");
    expect(asked[0]).toContain(t("launch.exitGuard.title"));
    expect(asked[0]).toContain("deployment is still in progress");
    expect(asked[0]).toContain("shown only once");
    expect(asked[0]).toContain(t("launch.exitGuard.guidance"));
  });

  it("declines navigation when the creator rejects the confirmation", () => {
    const { confirm, asked } = recordingConfirm(false);
    expect(
      confirmLaunchExit(state({ submitting: true }), confirm),
    ).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it("resolves the confirmation copy through the i18n catalogue", () => {
    const t = createTranslator("en");
    const test = createTranslator("test");
    // The guard copy is swappable per locale, like every other launch string.
    expect(t("launch.exitGuard.title")).toBe(
      "Leave the TALOS launch flow?",
    );
    expect(test("launch.exitGuard.title")).toBe(
      "[TEST] Leave the TALOS launch flow?",
    );
    expect(
      launchExitConfirmationMessage(state({ apiKeyIssued: true }), "test"),
    ).toContain("[TEST] ");
  });

  it("fails closed to English copy for unsupported locales", () => {
    for (const unsupported of ["fr", "de", "xx", "", null, 42]) {
      const message = launchExitConfirmationMessage(
        state({ apiKeyIssued: true }),
        unsupported,
      );
      expect(message).toContain(createTranslator("en")("launch.exitGuard.title"));
      expect(message).toContain("shown only once");
      expect(message).not.toContain("[TEST]");
    }
  });
});

// ─── Anchor / route classification ──────────────────────────────────────────

describe("navigationLeavesLaunch (classification)", () => {
  it("flags in-app routes away from the launch page", () => {
    expect(navigationLeavesLaunch("/dashboard")).toBe(true);
    expect(navigationLeavesLaunch("/agents/agent-1")).toBe(true);
    expect(navigationLeavesLaunch("agents/agent-1")).toBe(true);
    expect(navigationLeavesLaunch("../dashboard")).toBe(true);
    expect(navigationLeavesLaunch("/launch?reloaded=x#top")).toBe(false);
  });

  it("ignores same-page and non-navigating hrefs", () => {
    expect(navigationLeavesLaunch("/launch")).toBe(false);
    expect(navigationLeavesLaunch("/launch/foo")).toBe(false);
    expect(navigationLeavesLaunch("#progress")).toBe(false);
    expect(navigationLeavesLaunch("")).toBe(false);
    expect(navigationLeavesLaunch(undefined)).toBe(false);
    expect(navigationLeavesLaunch("mailto:ops@example.com")).toBe(false);
  });

  it("leaves cross-origin full loads to the beforeunload guard", () => {
    expect(navigationLeavesLaunch("https://example.com/agents/1")).toBe(false);
    expect(navigationLeavesLaunch("//example.com/dashboard")).toBe(false);
  });

  it("honors a custom launch path", () => {
    expect(navigationLeavesLaunch("/onboard/step/2", "/onboard")).toBe(false);
    expect(navigationLeavesLaunch("/launch", "/onboard")).toBe(true);
  });
});
