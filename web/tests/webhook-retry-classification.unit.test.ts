import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  select: vi.fn(),
  safeFetch: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: { update: mocks.update, select: mocks.select, insert: vi.fn() },
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/security/ssrf", () => ({
  validateUrl: vi.fn(),
  safeFetch: mocks.safeFetch,
}));

import {
  attemptDelivery,
  classifyDeliveryStatus,
  parseRetryAfterMs,
  scheduleRetry,
} from "@/lib/webhooks/delivery";
import { BACKOFF_MAX_MS, RETRY_AFTER_MAX_MS } from "@/lib/webhooks/config";
import { encryptSecret } from "@/lib/webhooks/signing";

const HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function claimChain(rows: unknown[]) {
  return {
    set: vi.fn(() => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue(rows) })),
    })),
  };
}

function selectChain(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.then = (cb: (r: unknown[]) => unknown) => Promise.resolve(cb(rows));
  return chain;
}

/** Runs one delivery attempt against `response` and returns the persisted row update. */
async function deliverWith(response: Response, claimed: Record<string, unknown> = {}) {
  let written: Record<string, unknown> | null = null;
  mocks.update
    .mockImplementationOnce(() =>
      claimChain([
        {
          id: "del_1",
          subscriptionId: "sub_1",
          status: "pending",
          attempts: 0,
          maxAttempts: 5,
          fencingToken: 1,
          eventType: "revenue.recorded",
          payloadHash: `${HASH}:revenue.recorded@talos_1`,
          ...claimed,
        },
      ]),
    )
    .mockImplementationOnce(() => ({
      set: vi.fn((fields: Record<string, unknown>) => {
        written = fields;
        return { where: vi.fn().mockResolvedValue([]) };
      }),
    }));
  mocks.select.mockReturnValueOnce(
    selectChain([
      {
        id: "sub_1",
        talosId: "talos_1",
        url: "https://example.com/hook",
        active: true,
        paused: false,
        signatureVersion: 1,
        secretCiphertext: encryptSecret("whsec_retry_classification_secret"),
      },
    ]),
  );
  mocks.safeFetch.mockResolvedValueOnce(response);

  const result = await attemptDelivery("del_1", "worker_1");
  return { result, written: written as unknown as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.WEBHOOK_SECRET_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.WEBHOOK_DELIVERY_ENABLED = "true";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.WEBHOOK_SECRET_ENCRYPTION_KEY;
  delete process.env.WEBHOOK_DELIVERY_ENABLED;
});

describe("classifyDeliveryStatus", () => {
  it.each([200, 201, 204, 301, 399])("treats %i as delivered", (code) => {
    expect(classifyDeliveryStatus(code)).toEqual({ outcome: "delivered", classification: null });
  });

  it.each([408, 429])("treats %i as retryable", (code) => {
    expect(classifyDeliveryStatus(code)).toEqual({
      outcome: "retryable",
      classification: `http_${code}_retryable`,
    });
  });

  it.each([400, 401, 403, 404, 409, 410, 422, 499])("keeps %i terminal", (code) => {
    expect(classifyDeliveryStatus(code)).toEqual({
      outcome: "terminal",
      classification: `http_${code}_terminal`,
    });
  });

  it.each([500, 502, 503, 504])("treats %i as retryable", (code) => {
    expect(classifyDeliveryStatus(code).outcome).toBe("retryable");
  });

  it("treats a missing status (transport error) as retryable", () => {
    expect(classifyDeliveryStatus(null)).toEqual({
      outcome: "retryable",
      classification: "network_error_retryable",
    });
  });
});

describe("parseRetryAfterMs", () => {
  it("parses delta-seconds", () => {
    expect(parseRetryAfterMs("120", NOW)).toBe(120_000);
    expect(parseRetryAfterMs(" 0 ", NOW)).toBe(0);
  });

  it("parses an HTTP-date relative to now", () => {
    expect(parseRetryAfterMs(new Date(NOW + 30_000).toUTCString(), NOW)).toBe(30_000);
  });

  it("returns 0 for an HTTP-date in the past", () => {
    expect(parseRetryAfterMs(new Date(NOW - 60_000).toUTCString(), NOW)).toBe(0);
  });

  it("clamps long values to the configured maximum", () => {
    expect(parseRetryAfterMs("999999999", NOW)).toBe(RETRY_AFTER_MAX_MS);
    expect(parseRetryAfterMs("7200", NOW, 60_000)).toBe(60_000);
    expect(parseRetryAfterMs(new Date(NOW + 365 * 86_400_000).toUTCString(), NOW)).toBe(RETRY_AFTER_MAX_MS);
  });

  it.each([undefined, null, "", "   ", "soon", "-5", "1.5"])("ignores unusable value %p", (value) => {
    expect(parseRetryAfterMs(value as string | null | undefined, NOW)).toBeNull();
  });
});

describe("scheduleRetry", () => {
  it("honours a Retry-After longer than the backoff for 429", () => {
    const next = scheduleRetry(1, 429, "300", NOW);
    expect(next.getTime()).toBe(NOW + 300_000);
  });

  it("honours an HTTP-date Retry-After for 408", () => {
    const at = NOW + 120_000;
    const next = scheduleRetry(1, 408, new Date(at).toUTCString(), NOW);
    expect(next.getTime()).toBe(at);
  });

  it("never retries sooner than the backoff when Retry-After is shorter", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const next = scheduleRetry(1, 429, "0", NOW);
    // attempt 1 backoff is BACKOFF_BASE_MS ±25% jitter, always > 0
    expect(next.getTime()).toBeGreaterThan(NOW);
    expect(next.getTime()).toBeLessThanOrEqual(NOW + BACKOFF_MAX_MS * 1.25);
  });

  it("bounds the delay at WEBHOOK_RETRY_AFTER_MAX_MS", () => {
    const next = scheduleRetry(1, 429, "999999999", NOW);
    expect(next.getTime()).toBe(NOW + RETRY_AFTER_MAX_MS);
  });

  it("ignores Retry-After for 5xx and uses plain backoff", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const next = scheduleRetry(1, 503, "3600", NOW);
    expect(next.getTime()).toBeLessThan(NOW + 3_600_000);
  });
});

describe("attemptDelivery response classification (#1708)", () => {
  it("retries a 429 instead of marking it delivered, honouring Retry-After", async () => {
    const before = Date.now();
    const { result, written } = await deliverWith(
      new Response("slow down", { status: 429, headers: { "Retry-After": "600" } }),
    );

    expect(result?.status).toBe("failed");
    expect(written.status).toBe("failed");
    expect(written.lastStatusCode).toBe(429);
    expect(written.lastError).toBe("http_429_retryable");
    expect(written.completedAt).toBeNull();
    const next = (written.nextAttemptAt as Date).getTime();
    expect(next).toBeGreaterThanOrEqual(before + 600_000);
    expect(next).toBeLessThanOrEqual(Date.now() + 600_000);
  });

  it("retries a 408 with normal backoff when no Retry-After is sent", async () => {
    const { result, written } = await deliverWith(new Response("timeout", { status: 408 }));

    expect(result?.status).toBe("failed");
    expect(written.lastError).toBe("http_408_retryable");
    expect(written.nextAttemptAt).toBeInstanceOf(Date);
  });

  it("dead-letters a 429 once max attempts are exhausted", async () => {
    const { result, written } = await deliverWith(
      new Response("slow down", { status: 429, headers: { "Retry-After": "60" } }),
      { attempts: 4, maxAttempts: 5 },
    );

    expect(result?.status).toBe("dead_letter");
    expect(written.nextAttemptAt).toBeNull();
    expect(written.completedAt).toBeInstanceOf(Date);
    expect(written.lastError).toBe("http_429_retryable");
  });

  it("keeps other 4xx terminal (completed, not retried) and records the classification", async () => {
    const { result, written } = await deliverWith(new Response("gone", { status: 404 }));

    expect(result?.status).toBe("delivered");
    expect(written.status).toBe("delivered");
    expect(written.nextAttemptAt).toBeNull();
    expect(written.completedAt).toBeInstanceOf(Date);
    expect(written.lastStatusCode).toBe(404);
    expect(written.lastError).toBe("http_404_terminal");
  });

  it("records no classification for a successful delivery", async () => {
    const { result, written } = await deliverWith(new Response("ok", { status: 200 }));

    expect(result?.status).toBe("delivered");
    expect(written.lastError).toBeNull();
  });

  it("still retries 5xx and records the classification", async () => {
    const { result, written } = await deliverWith(new Response("oops", { status: 503 }));

    expect(result?.status).toBe("failed");
    expect(written.lastError).toBe("http_503_retryable");
  });
});
