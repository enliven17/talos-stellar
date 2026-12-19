import { vi, describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { inArray } from "drizzle-orm";
import { GET as compareRoute } from "../src/app/api/marketplace/compare/route";

// ─── Hoisted mocks ────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  _dbSelectResults: [] as any[],
  _dbSelectCallCount: 0,
}));

vi.mock("drizzle-orm", () => ({
  inArray: vi.fn(),
}));

vi.mock("@/db/schema", () => ({
  marketplaceItems: {
    id: "id",
  },
}));

vi.mock("@/db", () => ({
  db: {
    select: vi.fn(() => {
      const callIndex = mocks._dbSelectCallCount++;
      const row = mocks._dbSelectResults[callIndex] ?? [];
      const chain: any = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        then: vi.fn().mockImplementation((cb: (rows: any[]) => any) => cb(row)),
      };
      return chain;
    }),
  },
}));

// ─── Setup / teardown ─────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  mocks._dbSelectCallCount = 0;
  mocks._dbSelectResults = [];
});

// Helper: reset DB select sequence and enqueue results per call index
function setupDbSelects(...rows: Array<any[] | null>) {
  mocks._dbSelectCallCount = 0;
  mocks._dbSelectResults = rows.map((r) => r ?? []);
}

function makeItem(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Title ${id}`,
    description: `Desc ${id}`,
    price: 100,
    currency: "USD",
    provider: `Prov ${id}`,
    rating: 5,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("GET /api/marketplace/compare", () => {
  it("returns 400 when missing ids parameter and attaches x-request-id", async () => {
    const res = await compareRoute(new NextRequest("http://localhost/api/marketplace/compare"));
    expect(res.status).toBe(400);
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  it("returns 400 when ids parameter is empty or whitespace-only", async () => {
    const resEmpty = await compareRoute(new NextRequest("http://localhost/api/marketplace/compare?ids="));
    expect(resEmpty.status).toBe(400);

    const resSpaces = await compareRoute(new NextRequest("http://localhost/api/marketplace/compare?ids=%20,%20"));
    expect(resSpaces.status).toBe(400);
  });

  it("returns 400 with invalidIds when ids contain malformed entries or empty segments", async () => {
    const resMalformed = await compareRoute(
      new NextRequest("http://localhost/api/marketplace/compare?ids=id1,bad%20id,../etc")
    );
    expect(resMalformed.status).toBe(400);
    const bodyMalformed = await resMalformed.json();
    expect(bodyMalformed.error).toBe("Invalid ids parameter");
    expect(bodyMalformed.invalidIds).toEqual(["bad id", "../etc"]);

    const resEmptySegment = await compareRoute(
      new NextRequest("http://localhost/api/marketplace/compare?ids=id1,,id2")
    );
    expect(resEmptySegment.status).toBe(400);
    const bodyEmptySegment = await resEmptySegment.json();
    expect(bodyEmptySegment.invalidIds).toEqual([""]);
  });

  it("returns 400 when too many unique ids are provided", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `id-${i + 1}`).join(",");
    const res = await compareRoute(new NextRequest(`http://localhost/api/marketplace/compare?ids=${ids}`));
    expect(res.status).toBe(400);
  });

  it("returns items and empty notFoundIds when valid ids are provided", async () => {
    setupDbSelects([makeItem("id1")]);

    const res = await compareRoute(
      new NextRequest("http://localhost/api/marketplace/compare?ids=id1", {
        headers: { "x-request-id": "req-compare-123" },
      })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("req-compare-123");
    const body = await res.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0].id).toBe("id1");
    expect(body.items[0].createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(body.notFoundIds).toEqual([]);
  });

  it("de-duplicates ids, preserves request order, and reports notFoundIds", async () => {
    // Database returns rows in reverse / arbitrary order and omits missing-1, missing-2
    setupDbSelects([makeItem("id-3"), makeItem("id-1")]);

    const res = await compareRoute(
      new NextRequest(
        "http://localhost/api/marketplace/compare?ids=%20id-1%20,missing-1,id-3,id-1,missing-2,missing-1"
      )
    );
    expect(res.status).toBe(200);
    expect(inArray).toHaveBeenCalledWith("id", ["id-1", "missing-1", "id-3", "missing-2"]);

    const body = await res.json();
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(["id-1", "id-3"]);
    expect(body.notFoundIds).toEqual(["missing-1", "missing-2"]);
  });

  it("allows duplicate raw ids when unique count is within the 10-item limit", async () => {
    const duplicateIds = Array(11).fill("id-1").join(",");
    setupDbSelects([makeItem("id-1")]);

    const res = await compareRoute(
      new NextRequest(`http://localhost/api/marketplace/compare?ids=${duplicateIds}`)
    );
    expect(res.status).toBe(200);
    expect(inArray).toHaveBeenCalledWith("id", ["id-1"]);
    const body = await res.json();
    expect(body.items).toHaveLength(1);
    expect(body.notFoundIds).toEqual([]);
  });
});
