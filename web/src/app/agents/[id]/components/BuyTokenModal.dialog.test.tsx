// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { useState } from "react";
import { BuyTokenModal } from "./BuyTokenModal";
import type { TalosDetail } from "./types";

vi.mock("@/components/agent-avatar", () => ({ AgentAvatar: () => null }));

afterEach(cleanup);

// Synthetic fixture: only the fields the modal reads.
const talos = {
  id: "t1",
  name: "Test Agent",
  agentName: "Agent",
  tokenSymbol: "TST",
  pulsePrice: "$0.10",
} as unknown as TalosDetail;

type Status = "idle" | "buying" | "success" | "error";

function Host({ status = "idle", onCloseSpy }: { status?: Status; onCloseSpy: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button data-testid="opener" onClick={() => setOpen(true)}>
        open
      </button>
      {open && (
        <BuyTokenModal
          talos={talos}
          buyAmount="100"
          buyStatus={status}
          buyResult={null}
          onAmountChange={() => {}}
          onBuy={() => {}}
          onClose={() => {
            onCloseSpy();
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

function openModal() {
  const opener = screen.getByTestId("opener");
  opener.focus();
  fireEvent.click(opener);
  return opener;
}

describe("BuyTokenModal dialog semantics", () => {
  it("exposes a modal dialog labelled by its title", () => {
    render(<Host onCloseSpy={() => {}} />);
    openModal();
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const labelId = dialog.getAttribute("aria-labelledby");
    expect(labelId).toBeTruthy();
    expect(document.getElementById(labelId!)?.textContent).toContain("BUY $TST");
  });

  it("moves focus into the dialog on open", () => {
    render(<Host onCloseSpy={() => {}} />);
    openModal();
    expect(document.activeElement).toBe(screen.getByPlaceholderText("e.g. 1000"));
  });

  it("closes on Escape and returns focus to the opening control", () => {
    const spy = vi.fn();
    render(<Host onCloseSpy={spy} />);
    const opener = openModal();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("ignores Escape while a purchase is in flight (not closable)", () => {
    const spy = vi.fn();
    render(<Host status="buying" onCloseSpy={spy} />);
    openModal();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(spy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("keeps Tab focus inside the dialog in both directions", () => {
    render(<Host onCloseSpy={() => {}} />);
    openModal();
    const dialog = screen.getByRole("dialog");
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>("button:not([disabled]), input"),
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("labels the close button", () => {
    render(<Host onCloseSpy={() => {}} />);
    openModal();
    expect(screen.getByRole("button", { name: "Close dialog" })).toBeTruthy();
  });
});
