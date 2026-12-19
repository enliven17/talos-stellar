
import { describe, expect, it, vi } from "vitest";
import {
  detectFeature,
  detectFeatureFromServer,
  FeatureFlags,
  FeatureStatus,
} from "../src/features.js";

describe("feature detection", () => {
  it("preserves synchronous static detection for offline use", () => {
    expect(detectFeature(FeatureFlags.SIGNING)).toEqual({
      name: FeatureFlags.SIGNING,
      available: true,
      status: FeatureStatus.AVAILABLE,
    });

    expect(detectFeature("unknown_feature")).toEqual({
      name: "unknown_feature",
      available: false,
      status: FeatureStatus.UNAVAILABLE,
    });
  });

  it("uses server-advertised capabilities when available", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: {
          "x-talos-features": "signing,proposals",
        },
      }),
    );

    const result = await detectFeatureFromServer(
      FeatureFlags.SIGNING,
      {
        baseUrl: "https://example.test",
        fetch: fetchMock,
      },
    );

    expect(result.available).toBe(true);
    expect(result.status).toBe(FeatureStatus.AVAILABLE);
  });

  it("reports a known feature unavailable when the server does not advertise it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: {
          "x-talos-features": "proposals",
        },
      }),
    );

    const result = await detectFeatureFromServer(
      FeatureFlags.SIGNING,
      {
        baseUrl: "https://example.test",
        fetch: fetchMock,
      },
    );

    expect(result.available).toBe(false);
    expect(result.status).toBe(FeatureStatus.UNAVAILABLE);
  });

  it("falls back to static detection when the server request fails", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("Network error"));

    const result = await detectFeatureFromServer(
      FeatureFlags.SIGNING,
      {
        baseUrl: "https://example.test",
        fetch: fetchMock,
      },
    );

    expect(result.available).toBe(true);
    expect(result.status).toBe(FeatureStatus.AVAILABLE);
  });
});
