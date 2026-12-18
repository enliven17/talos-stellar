import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockListContractEvents = vi.fn();
const mockLoggerError = vi.fn();

vi.mock("@/lib/contract-events", () => ({
  listContractEvents: (...args: unknown[]) => mockListContractEvents(...args),
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    error: (...args: unknown[]) => mockLoggerError(...args),
  },
}));

import { GET } from "../route";

describe("GET /api/contract-events error logging", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("logs errorClass via redacting logger without raw error object and keeps 500 response", async () => {
    const rawError = new TypeError("postgres://user:supersecret@db:5432/talos");
    mockListContractEvents.mockRejectedValueOnce(rawError);

    const req = new NextRequest("http://localhost/api/contract-events");
    const res = await GET(req);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    expect(mockLoggerError).toHaveBeenCalledWith(
      { errorClass: "TypeError" },
      "contract_events_get_error",
    );
    const loggedPayload = mockLoggerError.mock.calls[0][0];
    expect(loggedPayload).not.toHaveProperty("err");
    expect(JSON.stringify(loggedPayload)).not.toContain("supersecret");
  });

  it("falls back to UnknownError when a non-Error value is thrown", async () => {
    mockListContractEvents.mockRejectedValueOnce("raw-string-secret");

    const req = new NextRequest("http://localhost/api/contract-events");
    const res = await GET(req);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(mockLoggerError).toHaveBeenCalledWith(
      { errorClass: "UnknownError" },
      "contract_events_get_error",
    );
  });
});
