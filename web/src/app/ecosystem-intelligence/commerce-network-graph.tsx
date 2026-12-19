"use client";

import {
  useRef,
  useEffect,
  useCallback,
  useState,
  useId,
} from "react";

export interface NetworkNode {
  id: string;
  label: string;
  x: number;
  y: number;
  radius: number;
  /** Optional category used for colour-coding. */
  category?: string;
}

export interface NetworkEdge {
  source: string;
  target: string;
}

export interface CommerceNetworkGraphProps {
  nodes: NetworkNode[];
  edges: NetworkEdge[];
  /** Currently selected node id (controlled). */
  selectedNodeId?: string | null;
  /** Called when the user selects a node via pointer or keyboard. */
  onSelectNode?: (id: string | null) => void;
  width?: number;
  height?: number;
  /** Label used for the canvas role description. */
  ariaLabel?: string;
}

const NODE_FILL = "hsl(var(--accent, 210 100% 56%))";
const NODE_SELECTED_FILL = "hsl(var(--accent-muted, 210 80% 70%))";
const NODE_FOCUSED_STROKE = "#fff";
const EDGE_STROKE = "rgba(255,255,255,0.15)";
const LABEL_COLOR = "#fff";

function drawGraph(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  nodes: NetworkNode[],
  edges: NetworkEdge[],
  selectedId: string | null,
  focusedIndex: number | null,
) {
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);

  const nodeMap = new Map<string, NetworkNode>(nodes.map((n) => [n.id, n]));

  // Draw edges
  ctx.strokeStyle = EDGE_STROKE;
  ctx.lineWidth = 1;
  for (const edge of edges) {
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;
    ctx.beginPath();
    ctx.moveTo(src.x, src.y);
    ctx.lineTo(tgt.x, tgt.y);
    ctx.stroke();
  }

  // Draw nodes
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const isSelected = node.id === selectedId;
    const isFocused = i === focusedIndex;

    ctx.beginPath();
    ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
    ctx.fillStyle = isSelected ? NODE_SELECTED_FILL : NODE_FILL;
    ctx.fill();

    if (isFocused) {
      ctx.strokeStyle = NODE_FOCUSED_STROKE;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // Label
    ctx.fillStyle = LABEL_COLOR;
    ctx.font = "11px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(node.label, node.x, node.y + node.radius + 12);
  }
}

function hitTest(
  nodes: NetworkNode[],
  x: number,
  y: number,
): NetworkNode | null {
  for (const node of nodes) {
    const dx = x - node.x;
    const dy = y - node.y;
    if (Math.sqrt(dx * dx + dy * dy) <= node.radius) {
      return node;
    }
  }
  return null;
}

/**
 * CommerceNetworkGraph
 *
 * A canvas-based graph of commerce network nodes. Supports:
 * - Pointer (click) selection
 * - Full keyboard navigation: Tab to focus the canvas, then
 *   ArrowRight/ArrowLeft/ArrowUp/ArrowDown to move between nodes,
 *   Enter/Space to select the focused node, Escape to deselect.
 * - A polite ARIA live region that announces the selected node to
 *   screen-reader users.
 */
export function CommerceNetworkGraph({
  nodes,
  edges,
  selectedNodeId = null,
  onSelectNode,
  width = 600,
  height = 400,
  ariaLabel = "Commerce network graph",
}: CommerceNetworkGraphProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const liveRegionId = useId();

  // The announcement text shown in the live region.
  const [announcement, setAnnouncement] = useState("");

  const getSelectedNode = useCallback(
    () => nodes.find((n) => n.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId],
  );

  // Redraw whenever props or focus change.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    drawGraph(ctx, width, height, nodes, edges, selectedNodeId ?? null, focusedIndex);
  }, [nodes, edges, selectedNodeId, focusedIndex, width, height]);

  const handlePointerClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      const x = (e.clientX - rect.left) * scaleX;
      const y = (e.clientY - rect.top) * scaleY;

      const hit = hitTest(nodes, x, y);
      if (hit) {
        const idx = nodes.findIndex((n) => n.id === hit.id);
        setFocusedIndex(idx);
        onSelectNode?.(hit.id);
        setAnnouncement(`Selected: ${hit.label}`);
      } else {
        onSelectNode?.(null);
        setAnnouncement("Selection cleared");
      }
    },
    [nodes, onSelectNode],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLCanvasElement>) => {
      if (nodes.length === 0) return;

      switch (e.key) {
        case "ArrowRight":
        case "ArrowDown": {
          e.preventDefault();
          setFocusedIndex((prev) => {
            const next = prev === null ? 0 : (prev + 1) % nodes.length;
            return next;
          });
          break;
        }
        case "ArrowLeft":
        case "ArrowUp": {
          e.preventDefault();
          setFocusedIndex((prev) => {
            const next =
              prev === null
                ? nodes.length - 1
                : (prev - 1 + nodes.length) % nodes.length;
            return next;
          });
          break;
        }
        case "Enter":
        case " ": {
          e.preventDefault();
          if (focusedIndex !== null && nodes[focusedIndex]) {
            const node = nodes[focusedIndex];
            onSelectNode?.(node.id);
            setAnnouncement(`Selected: ${node.label}`);
          }
          break;
        }
        case "Escape": {
          e.preventDefault();
          onSelectNode?.(null);
          setAnnouncement("Selection cleared");
          break;
        }
        default:
          break;
      }
    },
    [nodes, focusedIndex, onSelectNode],
  );

  const handleFocus = useCallback(() => {
    // When the canvas receives focus and no node is focused yet, focus the
    // selected node (if any) or the first node.
    setFocusedIndex((prev) => {
      if (prev !== null) return prev;
      const selectedIdx = selectedNodeId
        ? nodes.findIndex((n) => n.id === selectedNodeId)
        : -1;
      return selectedIdx >= 0 ? selectedIdx : nodes.length > 0 ? 0 : null;
    });
  }, [nodes, selectedNodeId]);

  const handleBlur = useCallback(() => {
    setFocusedIndex(null);
  }, []);

  // Build the accessible node description from the focused node for aria-activedescendant.
  const focusedNode =
    focusedIndex !== null ? (nodes[focusedIndex] ?? null) : null;

  const selectedNode = getSelectedNode();

  return (
    <div className="relative">
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        tabIndex={0}
        role="application"
        aria-label={ariaLabel}
        aria-describedby={liveRegionId}
        aria-roledescription="interactive graph"
        style={{ display: "block", width: "100%", cursor: "pointer", outline: "none" }}
        onClick={handlePointerClick}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
        data-testid="commerce-network-canvas"
      />

      {/* Polite live region for screen-reader announcements */}
      <div
        id={liveRegionId}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="commerce-network-live-region"
      >
        {announcement}
      </div>

      {/* Keyboard hint shown below the canvas */}
      <p className="text-xs text-muted mt-1" aria-hidden="true">
        Use arrow keys to move between nodes, Enter or Space to select,
        Escape to deselect.
      </p>

      {/* Current selection summary for keyboard / screen-reader users */}
      {selectedNode && (
        <p className="text-xs text-muted mt-0.5" aria-live="polite">
          Selected node:{" "}
          <span className="font-medium text-foreground">{selectedNode.label}</span>
          {selectedNode.category ? ` (${selectedNode.category})` : ""}
        </p>
      )}

      {/* Hidden descriptions for each node so screen readers can read them */}
      <ul className="sr-only" aria-label="Graph nodes" role="listbox">
        {nodes.map((node, i) => (
          <li
            key={node.id}
            id={`commerce-node-${node.id}`}
            role="option"
            aria-selected={node.id === selectedNodeId}
            aria-current={i === focusedIndex ? "true" : undefined}
          >
            {node.label}
            {node.category ? `, category: ${node.category}` : ""}
          </li>
        ))}
      </ul>

      {/* Focused node hint (visible) */}
      {focusedNode && (
        <p
          className="text-xs text-muted mt-0.5"
          aria-live="off"
          data-testid="commerce-network-focused-hint"
        >
          Focused: <span className="font-medium text-foreground">{focusedNode.label}</span>
        </p>
      )}
    </div>
  );
}
