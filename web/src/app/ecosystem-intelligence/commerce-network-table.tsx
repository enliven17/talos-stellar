"use client";

import type { NetworkNode } from "./commerce-network-graph";

export interface CommerceNetworkTableProps {
  nodes: NetworkNode[];
  /** Currently selected node id (controlled). */
  selectedNodeId?: string | null;
  /** Called when the user selects a row via click or keyboard. */
  onSelectNode?: (id: string | null) => void;
}

/**
 * CommerceNetworkTable
 *
 * A tabular alternative to the CommerceNetworkGraph canvas.  It stays in sync
 * with the graph via the shared `selectedNodeId` / `onSelectNode` props so that
 * pointer and keyboard selections in either component are reflected in both.
 *
 * The table is keyboard-accessible: each data row is focusable and can be
 * activated with Enter or Space.
 */
export function CommerceNetworkTable({
  nodes,
  selectedNodeId = null,
  onSelectNode,
}: CommerceNetworkTableProps) {
  function handleRowKeyDown(
    e: React.KeyboardEvent<HTMLTableRowElement>,
    nodeId: string,
  ) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelectNode?.(nodeId === selectedNodeId ? null : nodeId);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onSelectNode?.(null);
    }
  }

  return (
    <div
      className="bg-surface border border-border overflow-x-auto"
      data-testid="commerce-network-table"
    >
      <table
        className="w-full text-sm"
        aria-label="Commerce network nodes"
        aria-describedby="commerce-network-table-desc"
      >
        <caption
          id="commerce-network-table-desc"
          className="sr-only"
        >
          Table of commerce network nodes. Activate a row to select that node
          in the graph.
        </caption>
        <thead>
          <tr className="text-muted text-left text-xs uppercase tracking-wider border-b border-border">
            <th scope="col" className="px-4 py-3 font-medium">
              Node
            </th>
            <th scope="col" className="px-4 py-3 font-medium">
              Category
            </th>
            <th scope="col" className="px-4 py-3 font-medium text-right">
              Position
            </th>
            <th scope="col" className="px-4 py-3 font-medium text-center">
              Selected
            </th>
          </tr>
        </thead>
        <tbody>
          {nodes.length === 0 ? (
            <tr>
              <td
                colSpan={4}
                className="px-4 py-6 text-muted text-sm text-center"
                role="status"
              >
                No nodes available
              </td>
            </tr>
          ) : (
            nodes.map((node) => {
              const isSelected = node.id === selectedNodeId;
              return (
                <tr
                  key={node.id}
                  tabIndex={0}
                  role="row"
                  aria-selected={isSelected}
                  className={`border-b border-border transition-colors cursor-pointer ${
                    isSelected
                      ? "bg-accent/10 hover:bg-accent/15"
                      : "hover:bg-surface-hover"
                  }`}
                  onClick={() =>
                    onSelectNode?.(isSelected ? null : node.id)
                  }
                  onKeyDown={(e) => handleRowKeyDown(e, node.id)}
                  data-testid={`commerce-network-row-${node.id}`}
                >
                  <td className="px-4 py-3 text-foreground font-medium">
                    {node.label}
                  </td>
                  <td className="px-4 py-3 text-muted">
                    {node.category ?? "—"}
                  </td>
                  <td className="px-4 py-3 text-muted text-right tabular-nums">
                    ({Math.round(node.x)}, {Math.round(node.y)})
                  </td>
                  <td className="px-4 py-3 text-center">
                    {isSelected ? (
                      <span className="text-accent font-bold text-xs">✓</span>
                    ) : null}
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
