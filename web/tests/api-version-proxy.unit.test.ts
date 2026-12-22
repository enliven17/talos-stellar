import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../src/proxy";
import { UNSUPPORTED_API_VERSION_CODE } from "../src/lib/api-versioning";

function makeRequest(path: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://localhost${path}`, { headers });
}

describe("proxy API version rejection", () => {
  it("answers an unknown /api/vN path with a structured 404 naming supported versions", async () => {
    const res = await proxy(makeRequest("/api/v99/talos"));
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toMatchObject({
      code: UNSUPPORTED_API_VERSION_CODE,
      message: 'Unsupported API version "99" in the request path. Supported versions: 1.',
      supportedVersions: ["1"],
    });
    expect(typeof body.requestId).toBe("string");
    expect(res.headers.get("x-request-id")).toBe(body.requestId);
    expect(res.headers.has("X-API-Version")).toBe(false);
  });

  it("answers an unknown Accept-Version header with a structured 400", async () => {
    const res = await proxy(
      makeRequest("/api/talos", { "accept-version": "99", "x-request-id": "req-42" }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({
      code: UNSUPPORTED_API_VERSION_CODE,
      message:
        'Unsupported API version "99" in the Accept-Version header. Supported versions: 1.',
      requestId: "req-42",
      supportedVersions: ["1"],
    });
  });

  it("keeps unversioned requests on the default version", async () => {
    const res = await proxy(makeRequest("/api/talos"));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-API-Version")).toBe("1");
  });

  it("serves supported versioned paths and ignores an unknown Accept-Version header", async () => {
    const res = await proxy(
      makeRequest("/api/v1/talos", { "accept-version": "99" }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-API-Version")).toBe("1");
  });

  it("serves unversioned paths with a supported Accept-Version header", async () => {
    const res = await proxy(
      makeRequest("/api/talos", { "accept-version": "1" }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-API-Version")).toBe("1");
  });
});
