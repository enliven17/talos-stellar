// @vitest-environment jsdom
/**
 * Focused unit tests for commerce-network-graph keyboard selection and
 * commerce-network-table sync behavior.
 *
 * Before (baseline): The graph canvas had no keyboard handling — arrow keys
 * did not move focus between nodes, Enter/Space had no effect, and there was
 * no ARIA live region for screen readers.
 *
 * After: Arrow keys cycle through nodes, Enter/Space selects the focused node,
 * Escape deselects, and a polite live region announces the selection.
 * The table alternative stays in sync via shared selectedNodeId/onSelectNode
 * props.
 */

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommerceNetworkGraph,
  type NetworkNode,
  type NetworkEdge,
} from "@/app/ecosystem-intelligence/commerce-network-graph";
import { CommerceNetworkTable } from "@/app/ecosystem-intelligence/commerce-network-table";

// React 19 act() flag
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// ---------------------------------------------------------------------------
// Canvas stub — jsdom does not implement the Canvas 2D API, so we provide a
// minimal stub that records calls without throwing.
// ---------------------------------------------------------------------------
class FakeCanvasRenderingContext2D {
  clearRect = vi.fn();
  beginPath = vi.fn();
  arc = vi.fn();
  fill = vi.fn();
  stroke = vi.fn();
  moveTo = vi.fn();
  lineTo = vi.fn();
  fillText = vi.fn();
  strokeStyle = "";
  fillStyle = "";
  lineWidth = 1;
  font = "";
  textAlign = "center";
  textBaseline = "middle";
}

function stubCanvas() {
  const fakeCtx = new FakeCanvasRenderingContext2D();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    fakeCtx as unknown as CanvasRenderingContext2D,
  );
  return fakeCtx;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NODES: NetworkNode[] = [
  { id: "node-a", label: "Agent Alpha", x: 100, y: 100, radius: 20, category: "analytics" },
  { id: "node-b", label: "Agent Beta",  x: 300, y: 100, radius: 20, category: "compute" },
  { id: "node-c", label: "Agent Gamma", x: 200, y: 250, radius: 20 },
];

const EDGES: NetworkEdge[] = [
  { source: "node-a", target: "node-b" },
  { source: "node-b", target: "node-c" },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  stubCanvas();
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function canvas() {
  const el = container.querySelector<HTMLCanvasElement>(
    '[data-testid="commerce-network-canvas"]',
  );
  if (!el) throw new Error("canvas not found");
  return el;
}

function liveRegion() {
  const el = container.querySelector(
    '[data-testid="commerce-network-live-region"]',
  );
  if (!el) throw new Error("live region not found");
  return el;
}

function focusedHint() {
  return container.querySelector(
    '[data-testid="commerce-network-focused-hint"]',
  );
}

async function mountGraph(props: Partial<React.ComponentProps<typeof CommerceNetworkGraph>> = {}) {
  await act(async () => {
    root = createRoot(container);
    root.render(
      createElement(CommerceNetworkGraph, {
        nodes: NODES,
        edges: EDGES,
        ...props,
      }),
    );
  });
}

async function mountTable(props: Partial<React.ComponentProps<typeof CommerceNetworkTable>> = {}) {
  await act(async () => {
    root = createRoot(container);
    root.render(
      createElement(CommerceNetworkTable, {
        nodes: NODES,
        ...props,
      }),
    );
  });
}

function fire(el: Element, type: string, init?: KeyboardEventInit) {
  el.dispatchEvent(new KeyboardEvent(type, { bubbles: true, ...init }));
}

// ---------------------------------------------------------------------------
// CommerceNetworkGraph — initial render
// ---------------------------------------------------------------------------

describe("CommerceNetworkGraph — initial render", () => {
  it("renders a focusable canvas with role=application", async () => {
    await mountGraph();
    const c = canvas();
    expect(c.tagName).toBe("CANVAS");
    expect(c.getAttribute("role")).toBe("application");
    expect(c.getAttribute("tabindex")).toBe("0");
    expect(c.getAttribute("aria-roledescription")).toBe("interactive graph");
    expect(c.getAttribute("aria-label")).toBe("Commerce network graph");
  });

  it("renders a polite live region for announcements", async () => {
    await mountGraph();
    const lr = liveRegion();
    expect(lr.getAttribute("role")).toBe("status");
    expect(lr.getAttribute("aria-live")).toBe("polite");
    expect(lr.getAttribute("aria-atomic")).toBe("true");
  });

  it("renders an accessible node list in a sr-only <ul>", async () => {
    await mountGraph();
    const items = container.querySelectorAll('ul[aria-label="Graph nodes"] li');
    expect(items).toHaveLength(NODES.length);
    expect(items[0]?.textContent).toContain("Agent Alpha");
    expect(items[0]?.textContent).toContain("analytics");
    expect(items[2]?.textContent).toContain("Agent Gamma");
  });
});

// ---------------------------------------------------------------------------
// CommerceNetworkGraph — keyboard navigation
// ---------------------------------------------------------------------------

describe("CommerceNetworkGraph — keyboard navigation", () => {
  it("ArrowRight moves focus to the next node and shows the focused hint", async () => {
    await mountGraph();
    const c = canvas();

    await act(async () => { c.focus(); });
    // After focus, first node should be focused by default
    expect(focusedHint()?.textContent).toContain("Agent Alpha");

    await act(async () => { fire(c, "keydown", { key: "ArrowRight" }); });
    expect(focusedHint()?.textContent).toContain("Agent Beta");
  });

  it("ArrowLeft wraps from first node back to last node", async () => {
    await mountGraph();
    const c = canvas();

    await act(async () => { c.focus(); });
    // focused on first node (index 0)
    await act(async () => { fire(c, "keydown", { key: "ArrowLeft" }); });
    expect(focusedHint()?.textContent).toContain("Agent Gamma");
  });

  it("ArrowDown advances focus identically to ArrowRight", async () => {
    await mountGraph();
    const c = canvas();

    await act(async () => { c.focus(); });
    await act(async () => { fire(c, "keydown", { key: "ArrowDown" }); });
    expect(focusedHint()?.textContent).toContain("Agent Beta");
  });

  it("ArrowUp retreats focus identically to ArrowLeft", async () => {
    await mountGraph();
    const c = canvas();

    await act(async () => { c.focus(); });
    // On first node; ArrowUp wraps to last
    await act(async () => { fire(c, "keydown", { key: "ArrowUp" }); });
    expect(focusedHint()?.textContent).toContain("Agent Gamma");
  });

  it("ArrowRight wraps from the last node back to the first", async () => {
    await mountGraph();
    const c = canvas();

    await act(async () => { c.focus(); });
    // cycle all the way to the last node
    await act(async () => { fire(c, "keydown", { key: "ArrowRight" }); });
    await act(async () => { fire(c, "keydown", { key: "ArrowRight" }); });
    // now on last (index 2); one more ArrowRight wraps to index 0
    await act(async () => { fire(c, "keydown", { key: "ArrowRight" }); });
    expect(focusedHint()?.textContent).toContain("Agent Alpha");
  });

  it("blur clears the focused-node hint", async () => {
    await mountGraph();
    const c = canvas();

    await act(async () => { c.focus(); });
    expect(focusedHint()).not.toBeNull();

    await act(async () => { c.blur(); });
    expect(focusedHint()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// CommerceNetworkGraph — keyboard selection
// ---------------------------------------------------------------------------

describe("CommerceNetworkGraph — keyboard selection", () => {
  it("Enter calls onSelectNode with the focused node id", async () => {
    const onSelect = vi.fn();
    await mountGraph({ onSelectNode: onSelect });
    const c = canvas();

    await act(async () => { c.focus(); });
    // focused on node-a (index 0)
    await act(async () => { fire(c, "keydown", { key: "Enter" }); });

    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith("node-a");
  });

  it("Space calls onSelectNode with the focused node id", async () => {
    const onSelect = vi.fn();
    await mountGraph({ onSelectNode: onSelect });
    const c = canvas();

    await act(async () => { c.focus(); });
    await act(async () => { fire(c, "keydown", { key: "ArrowRight" }); });
    // now focused on node-b (index 1)
    await act(async () => { fire(c, "keydown", { key: " " }); });

    expect(onSelect).toHaveBeenCalledWith("node-b");
  });

  it("Escape calls onSelectNode with null", async () => {
    const onSelect = vi.fn();
    await mountGraph({ onSelectNode: onSelect, selectedNodeId: "node-a" });
    const c = canvas();

    await act(async () => { c.focus(); });
    await act(async () => { fire(c, "keydown", { key: "Escape" }); });

    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("announces the selection in the live region after Enter", async () => {
    const onSelect = vi.fn();
    await mountGraph({ onSelectNode: onSelect });
    const c = canvas();

    await act(async () => { c.focus(); });
    await act(async () => { fire(c, "keydown", { key: "Enter" }); });

    expect(liveRegion().textContent).toContain("Agent Alpha");
  });

  it("announces 'Selection cleared' after Escape", async () => {
    const onSelect = vi.fn();
    await mountGraph({ onSelectNode: onSelect, selectedNodeId: "node-b" });
    const c = canvas();

    await act(async () => { c.focus(); });
    await act(async () => { fire(c, "keydown", { key: "Escape" }); });

    expect(liveRegion().textContent).toContain("cleared");
  });

  it("re-focuses the selected node when the canvas regains focus", async () => {
    await mountGraph({ selectedNodeId: "node-b" });
    const c = canvas();

    await act(async () => { c.focus(); });
    // Should focus the already-selected node (index 1)
    expect(focusedHint()?.textContent).toContain("Agent Beta");
  });

  it("does not call onSelectNode when no node is focused and Enter is pressed", async () => {
    // Mount with no focus (canvas not yet focused)
    const onSelect = vi.fn();
    await mountGraph({ onSelectNode: onSelect });

    // Fire keydown without focusing first — focusedIndex stays null
    await act(async () => {
      fire(canvas(), "keydown", { key: "Enter" });
    });

    expect(onSelect).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// CommerceNetworkGraph — edge cases
// ---------------------------------------------------------------------------

describe("CommerceNetworkGraph — edge cases", () => {
  it("renders with zero nodes without throwing", async () => {
    await mountGraph({ nodes: [], edges: [] });
    expect(canvas()).toBeTruthy();
    // No focused hint when there are no nodes
    expect(focusedHint()).toBeNull();
  });

  it("arrow keys do nothing when there are no nodes", async () => {
    const onSelect = vi.fn();
    await mountGraph({ nodes: [], edges: [], onSelectNode: onSelect });
    const c = canvas();

    await act(async () => { c.focus(); });
    await act(async () => { fire(c, "keydown", { key: "ArrowRight" }); });

    expect(onSelect).not.toHaveBeenCalled();
    expect(focusedHint()).toBeNull();
  });

  it("renders a single node and Enter selects it", async () => {
    const onSelect = vi.fn();
    const single: NetworkNode[] = [
      { id: "solo", label: "Solo Node", x: 50, y: 50, radius: 15 },
    ];
    await mountGraph({ nodes: single, edges: [], onSelectNode: onSelect });
    const c = canvas();

    await act(async () => { c.focus(); });
    await act(async () => { fire(c, "keydown", { key: "Enter" }); });

    expect(onSelect).toHaveBeenCalledWith("solo");
  });

  it("accepts a custom ariaLabel", async () => {
    await mountGraph({ ariaLabel: "My custom graph label" });
    expect(canvas().getAttribute("aria-label")).toBe("My custom graph label");
  });
});

// ---------------------------------------------------------------------------
// CommerceNetworkTable — basic rendering
// ---------------------------------------------------------------------------

describe("CommerceNetworkTable — rendering", () => {
  it("renders all nodes as table rows", async () => {
    await mountTable();
    for (const node of NODES) {
      const row = container.querySelector(
        `[data-testid="commerce-network-row-${node.id}"]`,
      );
      expect(row).not.toBeNull();
      expect(row?.textContent).toContain(node.label);
    }
  });

  it("marks the selected row with aria-selected=true", async () => {
    await mountTable({ selectedNodeId: "node-b" });
    const row = container.querySelector(
      '[data-testid="commerce-network-row-node-b"]',
    );
    expect(row?.getAttribute("aria-selected")).toBe("true");
  });

  it("non-selected rows have aria-selected=false", async () => {
    await mountTable({ selectedNodeId: "node-b" });
    const rowA = container.querySelector(
      '[data-testid="commerce-network-row-node-a"]',
    );
    expect(rowA?.getAttribute("aria-selected")).toBe("false");
  });

  it("renders an empty-state message when nodes array is empty", async () => {
    await mountTable({ nodes: [] });
    expect(container.textContent).toContain("No nodes available");
  });

  it("shows a checkmark only for the selected row", async () => {
    await mountTable({ selectedNodeId: "node-a" });
    const selectedRow = container.querySelector(
      '[data-testid="commerce-network-row-node-a"]',
    );
    expect(selectedRow?.textContent).toContain("✓");

    const otherRow = container.querySelector(
      '[data-testid="commerce-network-row-node-b"]',
    );
    expect(otherRow?.textContent).not.toContain("✓");
  });
});

// ---------------------------------------------------------------------------
// CommerceNetworkTable — keyboard interaction
// ---------------------------------------------------------------------------

describe("CommerceNetworkTable — keyboard interaction", () => {
  it("Enter on a row calls onSelectNode with that node id", async () => {
    const onSelect = vi.fn();
    await mountTable({ onSelectNode: onSelect });

    const row = container.querySelector(
      '[data-testid="commerce-network-row-node-a"]',
    )!;

    await act(async () => { fire(row, "keydown", { key: "Enter" }); });

    expect(onSelect).toHaveBeenCalledWith("node-a");
  });

  it("Space on a row calls onSelectNode with that node id", async () => {
    const onSelect = vi.fn();
    await mountTable({ onSelectNode: onSelect });

    const row = container.querySelector(
      '[data-testid="commerce-network-row-node-b"]',
    )!;

    await act(async () => { fire(row, "keydown", { key: " " }); });

    expect(onSelect).toHaveBeenCalledWith("node-b");
  });

  it("Enter on the already-selected row calls onSelectNode with null (toggle)", async () => {
    const onSelect = vi.fn();
    await mountTable({ selectedNodeId: "node-a", onSelectNode: onSelect });

    const row = container.querySelector(
      '[data-testid="commerce-network-row-node-a"]',
    )!;

    await act(async () => { fire(row, "keydown", { key: "Enter" }); });

    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("Escape on a row calls onSelectNode with null", async () => {
    const onSelect = vi.fn();
    await mountTable({ selectedNodeId: "node-b", onSelectNode: onSelect });

    const row = container.querySelector(
      '[data-testid="commerce-network-row-node-b"]',
    )!;

    await act(async () => { fire(row, "keydown", { key: "Escape" }); });

    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("clicking a row calls onSelectNode with that node id", async () => {
    const onSelect = vi.fn();
    await mountTable({ onSelectNode: onSelect });

    const row = container.querySelector<HTMLElement>(
      '[data-testid="commerce-network-row-node-c"]',
    )!;

    await act(async () => { row.click(); });

    expect(onSelect).toHaveBeenCalledWith("node-c");
  });
});

// ---------------------------------------------------------------------------
// Synchronisation between graph and table
// ---------------------------------------------------------------------------

describe("Graph and table selection sync", () => {
  it("passing the same selectedNodeId highlights the matching row", async () => {
    // Simulate the parent holding shared state: selectedNodeId = "node-b"
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement("div", null, [
          createElement(CommerceNetworkGraph, {
            key: "graph",
            nodes: NODES,
            edges: EDGES,
            selectedNodeId: "node-b",
          }),
          createElement(CommerceNetworkTable, {
            key: "table",
            nodes: NODES,
            selectedNodeId: "node-b",
          }),
        ]),
      );
    });

    const graphNodes = container.querySelectorAll('ul[aria-label="Graph nodes"] li');
    const selectedGraphNode = graphNodes[1]; // index 1 = node-b
    expect(selectedGraphNode?.getAttribute("aria-selected")).toBe("true");
    expect(graphNodes[0]?.getAttribute("aria-selected")).toBe("false");

    const tableRow = container.querySelector(
      '[data-testid="commerce-network-row-node-b"]',
    );
    expect(tableRow?.getAttribute("aria-selected")).toBe("true");
  });
});
