// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

import { BuyTokenModal } from "@/app/agents/[id]/components/BuyTokenModal";
import type { TalosDetail } from "@/app/agents/[id]/components/types";

function renderModal(pulsePrice: string, buyAmount: string) {
  const talos = {
    id: "talos-1",
    name: "Test Talos",
    agentName: "Test Agent",
    tokenSymbol: "TEST",
    pulsePrice,
  } as TalosDetail;

  return render(
    <BuyTokenModal
      talos={talos}
      buyAmount={buyAmount}
      buyStatus="idle"
      buyResult={null}
      onAmountChange={() => {}}
      onBuy={() => {}}
      onClose={() => {}}
    />,
  );
}

afterEach(cleanup);

describe("BuyTokenModal cost preview", () => {
  it("previews a price that floating-point math rounds down in exact USDC units", () => {
    // 3 * 1.005 === 3.0149999999999997 in floating point, so cent rounding showed $3.01
    renderModal("$1.005", "3");
    expect(screen.getByText("$3.015 USDC")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Buy 3 TEST for $3.015" })).toBeInTheDocument();
  });

  it("shows the full seven-decimal cost for sub-cent prices", () => {
    renderModal("$0.0000001", "3");
    expect(screen.getByText("$0.0000003 USDC")).toBeInTheDocument();
  });

  it("keeps two-decimal display for whole-cent costs", () => {
    renderModal("$0.25", "1000");
    expect(screen.getByText("$250.00 USDC")).toBeInTheDocument();
  });

  it("previews zero cost when the price cannot be parsed", () => {
    renderModal("$abc", "10");
    expect(screen.getByText("$0.00 USDC")).toBeInTheDocument();
  });
});
