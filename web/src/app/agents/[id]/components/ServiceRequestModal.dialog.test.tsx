// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { useState } from "react";
import { ServiceRequestModal } from "./ServiceRequestModal";
import type { TalosDetail } from "./types";

afterEach(cleanup);

const talos = {
  id: "t1",
  name: "Test Agent",
  tokenSymbol: "TST",
  pulsePrice: "$0.10",
  service: {
    name: "Summarize",
    description: "Summarizes text",
    price: "1.00",
    currency: "USDC",
  },
} as unknown as TalosDetail;

type Status = "idle" | "paying" | "success" | "error";

function Host({
  status = "idle",
  withService = true,
  onCloseSpy,
}: {
  status?: Status;
  withService?: boolean;
  onCloseSpy: () => void;
}) {
  const [open, setOpen] = useState(false);
  const t = withService ? talos : ({ ...talos, service: undefined } as unknown as TalosDetail);
  return (
    <>
      <button data-testid="opener" onClick={() => setOpen(true)}>
        open
      </button>
      {open && (
        <ServiceRequestModal
          talos={t}
          servicePayload=""
          serviceStatus={status}
          serviceResult={null}
          onPayloadChange={() => {}}
          onRequest={() => {}}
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

describe("ServiceRequestModal dialog semantics", () => {
  it("exposes a modal dialog labelled by its title", () => {
    render(<Host onCloseSpy={() => {}} />);
    openModal();
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const labelId = dialog.getAttribute("aria-labelledby");
    expect(document.getElementById(labelId!)?.textContent).toContain("REQUEST SERVICE");
  });

  it("closes on Escape and returns focus to the opening control", () => {
    const spy = vi.fn();
    render(<Host onCloseSpy={spy} />);
    const opener = openModal();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
  });

  it("ignores Escape while payment is processing (not closable)", () => {
    const spy = vi.fn();
    render(<Host status="paying" onCloseSpy={spy} />);
    openModal();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(spy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("wraps Tab from the last control to the first and Shift+Tab back", () => {
    render(<Host onCloseSpy={() => {}} />);
    openModal();
    const dialog = screen.getByRole("dialog");
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>("button:not([disabled]), textarea"),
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

  it("renders nothing when the agent has no service", () => {
    render(<Host withService={false} onCloseSpy={() => {}} />);
    openModal();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
