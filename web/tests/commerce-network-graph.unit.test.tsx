// @vitest-environment jsdom
/**
 * Keyboard selection for the commerce network canvas graph (#1723).
 *
 * Before: the canvas was not focusable and had no keyboard handling or live
 * region. After: arrow keys / Home / End move between agents, Enter or Space
 * selects, Escape clears, a polite live region announces the state, and the
 * table view highlights the relationships of the shared selection.
 */

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommerceNetworkGraph,
  graphNodes,
} from "@/app/ecosystem-intelligence/commerce-network-graph";
import {
  CommerceNetworkTable,
  type CommerceNetworkEdge,
} from "@/app/ecosystem-intelligence/commerce-network-table";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EDGES: CommerceNetworkEdge[] = [
  { buyer: { id: "a", name: "Alpha" }, seller: { id: "b", name: "Beta" }, jobCount: 3, volume: 1.5 },
  { buyer: { id: "b", name: "Beta" }, seller: { id: "c", name: "Gamma" }, jobCount: 2, volume: 4 },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // jsdom has no ResizeObserver; the 2D context is null, so drawing is skipped.
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render(props: Partial<Parameters<typeof CommerceNetworkGraph>[0]> = {}) {
  act(() => root.render(createElement(CommerceNetworkGraph, { edges: EDGES, ...props })));
  return container.querySelector("canvas")!;
}

function press(canvas: HTMLCanvasElement, key: string) {
  act(() => {
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

const status = () => container.querySelector('[aria-live="polite"]')!.textContent;

describe("CommerceNetworkGraph keyboard selection", () => {
  it("lists nodes once in first-seen order", () => {
    expect(graphNodes(EDGES).map(node => node.id)).toEqual(["a", "b", "c"]);
  });

  it("is focusable and announces the focused agent", () => {
    const canvas = render();
    expect(canvas.tabIndex).toBe(0);
    expect(status()).toBe("");

    press(canvas, "ArrowRight");
    expect(status()).toBe("Alpha, 1 of 3. Press Enter to select.");
    press(canvas, "End");
    expect(status()).toBe("Gamma, 3 of 3. Press Enter to select.");
    press(canvas, "ArrowRight"); // wraps
    expect(status()).toContain("Alpha, 1 of 3");
    press(canvas, "ArrowLeft"); // wraps backwards
    expect(status()).toContain("Gamma, 3 of 3");
  });

  it("selects with Enter or Space and clears with Escape", () => {
    const onSelectedChange = vi.fn();
    const canvas = render({ onSelectedChange });

    press(canvas, "Enter"); // nothing focused yet
    expect(onSelectedChange).not.toHaveBeenCalled();

    press(canvas, "Home");
    press(canvas, "ArrowDown");
    press(canvas, "Enter");
    expect(onSelectedChange).toHaveBeenLastCalledWith("b");
    expect(status()).toBe("Selected Beta");

    press(canvas, "ArrowDown");
    press(canvas, " ");
    expect(onSelectedChange).toHaveBeenLastCalledWith("c");

    press(canvas, "Escape");
    expect(onSelectedChange).toHaveBeenLastCalledWith(null);
    expect(status()).toContain("Gamma, 3 of 3");
  });

  it("follows a controlled selection", () => {
    render({ selectedId: "c", onSelectedChange: vi.fn() });
    expect(status()).toBe("Selected Gamma");
  });

  it("ignores keys when there are no nodes", () => {
    const onSelectedChange = vi.fn();
    const canvas = render({ edges: [], onSelectedChange });
    press(canvas, "ArrowRight");
    press(canvas, "Enter");
    expect(status()).toBe("");
    expect(onSelectedChange).not.toHaveBeenCalled();
  });
});

describe("CommerceNetworkTable selection sync", () => {
  it("highlights only the relationships of the selected node", () => {
    const markup = renderToStaticMarkup(
      createElement(CommerceNetworkTable, { edges: EDGES, selectedId: "c" }),
    );
    expect(markup.match(/data-selected="true"/g)).toHaveLength(1);

    const none = renderToStaticMarkup(createElement(CommerceNetworkTable, { edges: EDGES }));
    expect(none).not.toContain("data-selected");
  });
});
