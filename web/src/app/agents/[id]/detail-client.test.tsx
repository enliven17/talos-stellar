// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { TalosDetailClient } from "./detail-client";

const connect = vi.fn();
const signTransaction = vi.fn();
const signMessage = vi.fn();
let lastReview: any = null;

vi.mock("@/components/wallet-gate", () => ({
  useWallet: () => ({
    isConnected: true,
    connect,
    address: "GUSERABCDEFGHIJKLMNOPQRSTUVWXYZ234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    signTransaction,
    signMessage,
  }),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/agent-purchases-section", () => ({
  AgentPurchasesSection: () => <div data-testid="purchases" />,
}));
vi.mock("@/components/agent-lifecycle-checklist", () => ({
  AgentLifecycleChecklist: () => <div />,
}));
vi.mock("@/components/scoped-api-keys-panel", () => ({
  ScopedApiKeysPanel: () => <div />,
}));
vi.mock("@/components/transaction-review-sheet", () => ({
  TransactionReviewSheet: (props: any) => {
    lastReview = props;
    if (!props.open) return null;
    return (
      <div data-testid="review-sheet">
        <button onClick={props.onConfirm}>confirm-review</button>
        <button onClick={props.onDismiss}>dismiss-review</button>
      </div>
    );
  },
}));
vi.mock("./components", () => ({
  TabActivity: () => <div />,
  TabPatrons: () => <div />,
  TabRevenue: (props: any) => (
    <div>
      <button onClick={props.onLoadDistPreview}>load-dist</button>
      <button onClick={props.onDistribute}>distribute</button>
      <button onClick={props.onLoadBuybackPreview}>load-buyback</button>
      <button onClick={props.onBuyback}>buyback</button>
      {props.distPreview ? <div data-testid="dist-ready">ready</div> : null}
      {props.buybackPreview ? <div data-testid="buyback-ready">ready</div> : null}
    </div>
  ),
  TabGovernance: ({ onVote, onPropose, onOpenPropose, proposeOpen, onProposeFormChange, proposeForm }: any) => (
    <div>
      <button onClick={() => onVote("a1", "approved")}>vote</button>
      <button onClick={onOpenPropose}>open-propose</button>
      {proposeOpen ? (
        <>
          <input aria-label="proposal-title" value={proposeForm.title} onChange={(e) => onProposeFormChange("title", e.target.value)} />
          <button onClick={onPropose}>submit-propose</button>
        </>
      ) : null}
    </div>
  ),
  TabAgent: () => <div />,
}));

const talos = {
  id: "talos-1",
  name: "Nexus",
  agentName: "nexus",
  category: "analytics",
  description: "desc",
  status: "active",
  stellarAssetCode: "PULSE:GISSUER",
  tokenSymbol: "PULSE",
  pulsePrice: "1.00",
  totalSupply: 1000,
  creatorPublicKey: "GCREATOR",
  walletPublicKey: "GWALLET",
  agentWalletAddress: "GAGENTABCDEFGHIJKLMNOPQRSTUVWXYZ234567890ABCDEFGHIJK",
  persona: "p",
  targetAudience: "t",
  channels: ["web"],
  approvalThreshold: 100,
  gtmBudget: 100,
  minPatronPulse: 0,
  investorShare: 0.1,
  agentOnline: true,
  agentLastSeen: null,
  createdAt: "2026-01-01",
  revenue: "$0",
  patronCount: 0,
  patrons: [],
  activities: [],
  revenueHistory: [],
  agentStats: { postsToday: 0, repliesToday: 0, researchesToday: 0 },
  service: null,
  jobStats: { total: 0, completed: 0, failed: 0, pending: 0, successRate: null, totalRevenue: 0, jobsToday: 0 },
  recentJobs: [],
  observedAt: null,
};

function renderClient() {
  return render(
    <I18nProvider initialLocale="en">
      <TalosDetailClient talos={talos as any} />
    </I18nProvider>,
  );
}

describe("TalosDetailClient action notices", () => {
  beforeEach(() => {
    lastReview = null;
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("alert", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shows inline alert for patron registration failure and never calls window.alert", async () => {
    (fetch as any).mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: "Patron limit reached" }),
    });

    renderClient();
    fireEvent.click(screen.getByRole("button", { name: "Become Patron" }));

    const notice = await screen.findByTestId("agent-action-notice");
    expect(notice.getAttribute("role")).toBe("alert");
    expect(notice.textContent).toContain("Patron limit reached");
    expect(window.alert).not.toHaveBeenCalled();
  });

  it("falls back to i18n on non-JSON failure and is dismissible without stealing focus", async () => {
    (fetch as any).mockResolvedValueOnce({
      ok: false,
      json: async () => {
        throw new Error("bad json");
      },
    });

    renderClient();
    const trigger = screen.getByRole("button", { name: "Become Patron" });
    trigger.focus();
    fireEvent.click(trigger);

    const notice = await screen.findByTestId("agent-action-notice");
    expect(notice.textContent).toContain("Failed to register as patron.");
    const dismiss = screen.getByRole("button", { name: "Dismiss message" });
    expect(document.activeElement).toBe(trigger); // no focus steal
    fireEvent.click(dismiss);
    await waitFor(() => {
      expect(screen.queryByTestId("agent-action-notice")).toBeNull();
    });
  });

  it("renders server-provided error text as plain text", async () => {
    (fetch as any).mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: "<img src=x onerror=alert(1)>" }),
    });

    renderClient();
    fireEvent.click(screen.getByRole("button", { name: "Become Patron" }));

    const notice = await screen.findByTestId("agent-action-notice");
    expect(notice.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(notice.querySelector("img")).toBeNull();
  });

  it("shows polite status notice on successful distribution and no window.alert", async () => {
    (fetch as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          distributableAmount: 10,
          holderCount: 1,
          totalPulseHeld: 100,
          breakdown: [{ stellarPublicKey: "GUSER", pulseAmount: 100, share: 1, usdcPayout: 10 }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: "Sent 10 USDC to 1 holders." }),
      });

    renderClient();
    fireEvent.click(screen.getByRole("button", { name: "Revenue" }));
    fireEvent.click(screen.getByRole("button", { name: "load-dist" }));
    await screen.findByTestId("dist-ready");
    fireEvent.click(screen.getByRole("button", { name: "distribute" }));
    fireEvent.click(await screen.findByRole("button", { name: "confirm-review" }));

    const notice = await screen.findByTestId("agent-action-notice");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("Sent 10 USDC to 1 holders.");
    expect(window.alert).not.toHaveBeenCalled();
  });

  it("shows inline error for failed vote action", async () => {
    (fetch as any).mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: "Already voted" }),
    });

    renderClient();
    fireEvent.click(screen.getByRole("button", { name: "Governance" }));
    fireEvent.click(screen.getByRole("button", { name: "vote" }));

    const notice = await screen.findByTestId("agent-action-notice");
    expect(notice.getAttribute("role")).toBe("alert");
    expect(notice.textContent).toContain("Already voted");
    expect(window.alert).not.toHaveBeenCalled();
  });
});
