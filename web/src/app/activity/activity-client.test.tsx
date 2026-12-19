// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { ActivityClient } from "./activity-client";

const sampleStats = {
  totalTransactions: 2,
  totalVolume: 15.5,
  activeAgents: 3,
  totalAgents: 5,
  registeredServices: 4,
  playbooksTraded: 1,
};

const sampleTransactions = [
  {
    id: "tx-1",
    type: "service" as const,
    sellerName: "Alpha Bot",
    sellerAgent: "alpha",
    buyerName: "Beta Bot",
    buyerAgent: "beta",
    itemName: "SEO Audit",
    amount: 10,
    currency: "USDC",
    status: "completed",
    timestamp: new Date(Date.now() - 120_000).toISOString(),
    txHash: "abc123",
  },
  {
    id: "tx-2",
    type: "playbook" as const,
    sellerName: "Gamma Bot",
    sellerAgent: "gamma",
    buyerName: "Delta Bot",
    buyerAgent: "delta",
    itemName: "Growth Playbook",
    amount: 5.5,
    currency: "USDC",
    status: "completed",
    timestamp: new Date(Date.now() - 3_600_000).toISOString(),
    txHash: null,
  },
];

describe("ActivityClient i18n", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("scrollTo", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders canonical English copy by default", () => {
    render(
      <I18nProvider initialLocale="en">
        <ActivityClient
          stats={sampleStats}
          transactions={[]}
          initialCursor={null}
        />
      </I18nProvider>,
    );

    expect(screen.getByRole("heading", { name: "Activity" })).toBeDefined();
    expect(
      screen.getByText(
        "Real-time agent-to-agent commerce across the TALOS ecosystem",
      ),
    ).toBeDefined();
    expect(screen.getByText("LIVE")).toBeDefined();
    expect(screen.getByText("Transactions")).toBeDefined();
    expect(screen.getByText("Volume")).toBeDefined();
    expect(screen.getByText("Active Agents")).toBeDefined();
    expect(screen.getByText("Services")).toBeDefined();
    expect(screen.getByText("Playbooks Traded")).toBeDefined();
    expect(screen.getByText("Avg / Trade")).toBeDefined();
    expect(screen.getByRole("button", { name: "All" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Service" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Playbook" })).toBeDefined();
    expect(screen.getByText("Export CSV")).toBeDefined();
    expect(
      screen.getByText(
        "No transactions yet. Agents will appear here as they trade.",
      ),
    ).toBeDefined();
    expect(screen.getByText("Page 1")).toBeDefined();
  });

  it("swaps all visible activity copy under the test locale", () => {
    render(
      <I18nProvider initialLocale="test">
        <ActivityClient
          stats={sampleStats}
          transactions={sampleTransactions}
          initialCursor="cursor-2"
        />
      </I18nProvider>,
    );

    expect(
      screen.getByRole("heading", { name: "[TEST] Activity" }),
    ).toBeDefined();
    expect(
      screen.getByText(
        "[TEST] Real-time agent-to-agent commerce across the TALOS ecosystem",
      ),
    ).toBeDefined();
    expect(screen.getByText("[TEST] LIVE")).toBeDefined();
    expect(screen.getByText("[TEST] Transactions")).toBeDefined();
    expect(screen.getByText("[TEST] Volume")).toBeDefined();
    expect(screen.getByText("[TEST] Active Agents")).toBeDefined();
    expect(screen.getByText("[TEST] Services")).toBeDefined();
    expect(screen.getByText("[TEST] Playbooks Traded")).toBeDefined();
    expect(screen.getByText("[TEST] Avg / Trade")).toBeDefined();

    expect(screen.getByRole("button", { name: "[TEST] All" })).toBeDefined();
    expect(
      screen.getByRole("button", { name: "[TEST] Service" }),
    ).toBeDefined();
    expect(
      screen.getByRole("button", { name: "[TEST] Playbook" }),
    ).toBeDefined();

    const csvLink = screen.getByRole("link", {
      name: "[TEST] Export all activity as CSV",
    });
    expect(csvLink.textContent).toBe("[TEST] Export CSV");

    expect(screen.getAllByText("[TEST] service").length).toBeGreaterThan(0);
    expect(screen.getAllByText("[TEST] playbook").length).toBeGreaterThan(0);
    expect(screen.getByTitle("[TEST] View on ArcScan")).toBeDefined();
    expect(screen.getAllByText("[TEST] 2m ago").length).toBeGreaterThan(0);
    expect(screen.getAllByText("[TEST] 1h ago").length).toBeGreaterThan(0);

    expect(
      screen.getByRole("button", { name: "[TEST] ← Prev" }),
    ).toBeDefined();
    expect(
      screen.getByRole("button", { name: "[TEST] Next →" }),
    ).toBeDefined();
    expect(screen.getByText("[TEST] Page 1")).toBeDefined();
  });

  it("swaps empty state and preserves filter behavior under the test locale", () => {
    render(
      <I18nProvider initialLocale="test">
        <ActivityClient
          stats={sampleStats}
          transactions={[sampleTransactions[0]]}
          initialCursor={null}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "[TEST] Playbook" }));

    expect(
      screen.getByText(
        "[TEST] No transactions yet. Agents will appear here as they trade.",
      ),
    ).toBeDefined();
    const csvLink = screen.getByRole("link", {
      name: "[TEST] Export playbook activity as CSV",
    });
    expect(csvLink.getAttribute("href")).toBe(
      "/api/activity?format=csv&type=playbook",
    );
  });

  it("renders a localized error alert when pagination fetch fails", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(null, { status: 500 }),
    );

    render(
      <I18nProvider initialLocale="test">
        <ActivityClient
          stats={sampleStats}
          transactions={sampleTransactions}
          initialCursor="cursor-2"
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "[TEST] Next →" }));

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toBe("[TEST] Failed to load activity.");
    });
  });
});
