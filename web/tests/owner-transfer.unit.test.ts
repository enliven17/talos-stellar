import { describe, expect, it } from "vitest";
import {
  buildOwnerTransferPreview,
  computeUndistributedRevenueUSDC,
  ownerTransferMessage,
} from "../src/lib/governance/owner-transfer";

describe("computeUndistributedRevenueUSDC", () => {
  it.each([
    ["0", "0", "0"],
    ["50.000000", "30.000000", "20"],
    ["0.300000", "0.100000", "0.2"],
    ["0.3", "0.2", "0.1"],
    ["1.005", "0.005", "1"],
    ["9007199254740993.000001", "0.000001", "9007199254740993"],
    ["1000000000.0000001", "1000000000.0000000", "0.0000001"],
    ["10.000000", "10.000000", "0"],
    ["10.000000", "25.000000", "0"],
  ])("computes %s - %s = %s in exact USDC units", (revenue, dividends, expected) => {
    expect(computeUndistributedRevenueUSDC(revenue, dividends)).toBe(expected);
  });

  it.each(["", "-1", "1e5", "1.00000001", ".5", "1,000", " 1", "NaN"])(
    "throws RangeError for invalid revenue total %j",
    (bad) => {
      expect(() => computeUndistributedRevenueUSDC(bad, "0")).toThrow(RangeError);
    },
  );

  it.each(["", "-0.000001", "2e-7", "0.00000001", "abc", "1 "])(
    "throws RangeError for invalid dividend total %j",
    (bad) => {
      expect(() => computeUndistributedRevenueUSDC("10", bad)).toThrow(RangeError);
    },
  );
});

describe("buildOwnerTransferPreview", () => {
  it("preserves undistributedRevenueUSDC as an exact decimal string", () => {
    const granted = ["update_pricing", "manage_keys"] as const;
    const now = new Date("2026-12-20T00:00:00.000Z");

    const preview = buildOwnerTransferPreview(
      {
        agentId: "talos_1",
        currentOwner: "G" + "A".repeat(55),
        grantedPermissions: granted,
        pendingJobs: 3,
        undistributedRevenueUSDC: "9007199254740993.000001",
        activePatronCount: 4,
      },
      now,
    );

    expect(preview).toEqual({
      agentId: "talos_1",
      currentOwner: "G" + "A".repeat(55),
      affectedPermissions: ["update_pricing", "manage_keys"],
      pendingObligations: {
        pendingJobs: 3,
        undistributedRevenueUSDC: "9007199254740993.000001",
        activePatronCount: 4,
      },
      previewedAt: "2026-12-20T00:00:00.000Z",
    });
    expect(preview.affectedPermissions).not.toBe(granted);
  });
});

describe("ownerTransferMessage", () => {
  it("keeps the canonical signing message format unchanged", () => {
    expect(ownerTransferMessage("talos_1", "G_OLD", "G_NEW")).toBe(
      "owner-transfer:talos_1:G_OLD:G_NEW",
    );
  });
});
