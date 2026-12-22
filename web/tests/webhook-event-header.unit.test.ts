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
  buildDeliveryHeaders,
  resolveDeliveryEventType,
} from "@/lib/webhooks/delivery";
import { encryptSecret, verifySignature } from "@/lib/webhooks/signing";

const SECRET = "whsec_event_header_test_secret";
const HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function claimChain(rows: unknown[]) {
  return {
    set: vi.fn(() => ({
      where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue(rows) })),
    })),
  };
}

function finishChain() {
  return {
    set: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })),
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

/** Runs one delivery attempt and returns the request that was sent. */
async function deliver(claimed: Record<string, unknown>) {
  mocks.update
    .mockImplementationOnce(() =>
      claimChain([
        { id: "del_1", subscriptionId: "sub_1", status: "pending", attempts: 0, maxAttempts: 5, fencingToken: 1, ...claimed },
      ]),
    )
    .mockImplementationOnce(() => finishChain());
  mocks.select.mockReturnValueOnce(
    selectChain([
      {
        id: "sub_1",
        talosId: "talos_1",
        url: "https://example.com/hook",
        active: true,
        paused: false,
        signatureVersion: 1,
        secretCiphertext: encryptSecret(SECRET),
      },
    ]),
  );
  mocks.safeFetch.mockResolvedValueOnce(new Response("ok", { status: 200 }));

  const result = await attemptDelivery("del_1", "worker_1");
  expect(result?.status).toBe("delivered");
  const [, init] = mocks.safeFetch.mock.calls[0] as [string, RequestInit];
  return { headers: new Headers(init.headers), body: init.body as string };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.WEBHOOK_SECRET_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.WEBHOOK_DELIVERY_ENABLED = "true";
});

afterEach(() => {
  delete process.env.WEBHOOK_SECRET_ENCRYPTION_KEY;
  delete process.env.WEBHOOK_DELIVERY_ENABLED;
});

describe("X-Webhook-Event delivery header (#1734)", () => {
  it("sends the event type, not a prefix of the payload hash", async () => {
    const { headers } = await deliver({
      eventType: "revenue.recorded",
      payloadHash: `${HASH}:revenue.recorded@talos_1`,
    });

    expect(headers.get("X-Webhook-Event")).toBe("revenue.recorded");
    expect(headers.get("X-Webhook-Event")).not.toBe(HASH.slice(0, 16));
  });

  it("keeps the hash available in the separately named X-Webhook-Payload-Hash header", async () => {
    const { headers } = await deliver({
      eventType: "approval.completed",
      payloadHash: `${HASH}:approval.completed@talos_1`,
    });

    expect(headers.get("X-Webhook-Payload-Hash")).toBe(HASH.slice(0, 16));
  });

  it("does not change the signature, key-id, content-type or user-agent headers", async () => {
    const { headers, body } = await deliver({
      eventType: "revenue.recorded",
      payloadHash: `${HASH}:revenue.recorded@talos_1`,
    });

    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("User-Agent")).toBe("Talos-Webhook/1.0");
    expect(headers.get("X-Webhook-Key-Id")).toMatch(/^whkid_[a-f0-9]{16}$/);
    expect(verifySignature(body, headers.get("X-Webhook-Signature"), SECRET)).toBe(true);
  });

  it("matches the event field of the body that is delivered", async () => {
    const { headers, body } = await deliver({
      eventType: "revenue.recorded",
      payloadHash: `${HASH}:revenue.recorded@talos_1`,
    });

    expect(JSON.parse(body).event).toBe(headers.get("X-Webhook-Event"));
  });

  it("falls back to the event type stored in payload_hash when the row has none", async () => {
    const { headers } = await deliver({
      payloadHash: `${HASH}:approval.completed@talos_1`,
    });

    expect(headers.get("X-Webhook-Event")).toBe("approval.completed");
  });
});

describe("resolveDeliveryEventType boundaries", () => {
  it("prefers the event_type column over the payload_hash reference", () => {
    expect(resolveDeliveryEventType("a.b", `${HASH}:c.d@talos_1`)).toBe("a.b");
  });

  it("strips characters that could split or inject a header line", () => {
    expect(resolveDeliveryEventType("evil\r\nX-Injected: 1", "x")).toBe("evilX-Injected:1");
    expect(resolveDeliveryEventType("has space", "x")).toBe("hasspace");
  });

  it("uses the webhook_retry placeholder when nothing usable is stored", () => {
    expect(resolveDeliveryEventType("", "")).toBe("webhook_retry");
    expect(resolveDeliveryEventType(null, "legacy-no-reference")).toBe("webhook_retry");
    expect(resolveDeliveryEventType(undefined, `${HASH}:no-at-sign`)).toBe("webhook_retry");
  });
});

describe("buildDeliveryHeaders boundaries", () => {
  const base = { signature: "v1=abc,t=1", keyIdHeader: "whkid_0000000000000000" };

  it("omits X-Webhook-Payload-Hash for legacy rows that do not start with a SHA-256 digest", () => {
    const headers = buildDeliveryHeaders({
      ...base,
      eventType: "revenue.recorded",
      payloadHash: '{"event":"revenue.recorded"',
    });

    expect(headers["X-Webhook-Event"]).toBe("revenue.recorded");
    expect(headers).not.toHaveProperty("X-Webhook-Payload-Hash");
  });

  it("emits exactly 16 hex characters in X-Webhook-Payload-Hash", () => {
    const headers = buildDeliveryHeaders({
      ...base,
      eventType: "e.t",
      payloadHash: `${HASH}:e.t@talos_1`,
    });

    expect(headers["X-Webhook-Payload-Hash"]).toMatch(/^[a-f0-9]{16}$/);
  });
});
