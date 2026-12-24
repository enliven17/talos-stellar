/**
 * Lifecycle transition signatures must be bound to the requested transition
 * (#1714): agent, action, Stellar network and a fresh timestamp.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";

import {
  LIFECYCLE_PROOF_MAX_AGE_MS,
  LIFECYCLE_PROOF_MAX_FUTURE_SKEW_MS,
  createLifecycleProofMessage,
  verifyLifecycleProofMessage,
} from "@/lib/governance/lifecycle-proof";
import { createVersionedOwnerProofMessage } from "@/lib/api-key-owner-message";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  emitLifecycleEvent: vi.fn(async () => undefined),
}));

vi.mock("@/db", () => ({ db: { select: mocks.select, update: mocks.update } }));
vi.mock("@/lib/stellar-config", () => ({ STELLAR_NETWORK: "testnet" }));
vi.mock("@/lib/governance/events", () => ({
  LIFECYCLE_EVENTS: {
    ACTIVATED: "activated",
    PAUSED: "paused",
    RECOVERY_REQUESTED: "recovery_requested",
    PROPOSED: "proposed",
    RETIRING: "retiring",
    PROVISIONING_STARTED: "provisioning_started",
  },
  emitLifecycleEvent: mocks.emitLifecycleEvent,
  readLifecycleEvents: vi.fn(async () => ({ events: [], nextCursor: null })),
}));
vi.mock("@/lib/governance/effects", () => ({ databaseEffects: {} }));
vi.mock("@/lib/governance/provisioning", () => ({
  submitProvisioningJob: vi.fn(),
  workflowFor: vi.fn(),
}));

const TALOS_ID = "talos_proof_1";
const NOW = 1_750_000_000_000;

const creator = Keypair.random();
const stranger = Keypair.random();

function selectChain(result: unknown) {
  const chain: Record<string, unknown> = {};
  for (const method of ["from", "where", "limit", "orderBy", "innerJoin"]) {
    chain[method] = vi.fn(() => chain);
  }
  chain.then = (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

function updateChain(result: unknown) {
  const chain: Record<string, unknown> = {};
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(async () => result);
  return chain;
}

function agentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: TALOS_ID,
    status: "Active",
    creatorPublicKey: creator.publicKey(),
    walletPublicKey: null,
    treasuryPublicKey: null,
    agentWalletId: "wallet_1",
    agentOnline: true,
    agentLastSeen: null,
    updatedAt: new Date(NOW),
    ...overrides,
  };
}

function sign(keypair: Keypair, message: string): string {
  return keypair.sign(Buffer.from(message, "utf8")).toString("base64");
}

const PAUSE_PAYLOAD = { reason: "Scheduled maintenance window", cancelPendingJobs: false };

async function postLifecycle(body: Record<string, unknown>) {
  const { POST } = await import("../src/app/api/talos/[id]/lifecycle/route");
  const request = new NextRequest(`http://localhost:3000/api/talos/${TALOS_ID}/lifecycle`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return POST(request, { params: Promise.resolve({ id: TALOS_ID }) });
}

function signedPause(message: string, keypair = creator) {
  return {
    action: "pause",
    payload: PAUSE_PAYLOAD,
    address: keypair.publicKey(),
    message,
    signature: sign(keypair, message),
  };
}

describe("verifyLifecycleProofMessage", () => {
  const expected = { talosId: TALOS_ID, action: "retire", network: "testnet", nowMs: NOW };

  it("accepts a fresh proof for exactly the requested transition", () => {
    const message = createLifecycleProofMessage(TALOS_ID, "retire", "testnet", NOW - 1_000);
    expect(message).toBe(`talos:${TALOS_ID}:lifecycle:retire:testnet:${NOW - 1_000}`);
    expect(verifyLifecycleProofMessage(message, expected)).toEqual({
      ok: true,
      action: "retire",
      network: "testnet",
      timestamp: NOW - 1_000,
    });
  });

  it.each([
    ["another agent", createLifecycleProofMessage("talos_other", "retire", "testnet", NOW), "wrong-talos"],
    ["another transition", createLifecycleProofMessage(TALOS_ID, "pause", "testnet", NOW), "wrong-action"],
    ["another network", createLifecycleProofMessage(TALOS_ID, "retire", "mainnet", NOW), "wrong-network"],
    ["an unrelated owner action that merely contains the id", createVersionedOwnerProofMessage("regenerate-key", TALOS_ID, NOW / 1000), "malformed"],
    ["the old untimestamped form", `talos:${TALOS_ID}:lifecycle:retire`, "malformed"],
    ["a seconds timestamp", `talos:${TALOS_ID}:lifecycle:retire:testnet:${Math.floor(NOW / 1000)}`, "malformed"],
    ["trailing data", `${createLifecycleProofMessage(TALOS_ID, "retire", "testnet", NOW)}:extra`, "malformed"],
    ["an id smuggled into free text", `please ${TALOS_ID} retire`, "malformed"],
  ])("rejects a proof for %s", (_label, message, reason) => {
    const result = verifyLifecycleProofMessage(message, expected);
    expect(result).toMatchObject({ ok: false, reason });
  });

  it("rejects an action the proof names that is not a lifecycle action", () => {
    const message = `talos:${TALOS_ID}:lifecycle:destroy:testnet:${NOW}`;
    expect(verifyLifecycleProofMessage(message, { ...expected, action: "destroy" })).toMatchObject({
      ok: false,
      reason: "wrong-action",
    });
  });

  it("enforces the freshness window at its boundaries", () => {
    const at = (ts: number) =>
      verifyLifecycleProofMessage(createLifecycleProofMessage(TALOS_ID, "retire", "testnet", ts), expected);

    expect(at(NOW - LIFECYCLE_PROOF_MAX_AGE_MS).ok).toBe(true);
    expect(at(NOW - LIFECYCLE_PROOF_MAX_AGE_MS - 1)).toMatchObject({ ok: false, reason: "stale" });
    expect(at(NOW + LIFECYCLE_PROOF_MAX_FUTURE_SKEW_MS).ok).toBe(true);
    expect(at(NOW + LIFECYCLE_PROOF_MAX_FUTURE_SKEW_MS + 1)).toMatchObject({
      ok: false,
      reason: "future-dated",
    });
  });
});

describe("POST /api/talos/:id/lifecycle signature binding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function expectRejected(response: Response, reason: string) {
    expect(response.status).toBe(403);
    return response.json().then((body: Record<string, any>) => {
      expect(body.code).toBe("LIFECYCLE_UNAUTHORIZED");
      expect(body.details.reason).toBe(reason);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.emitLifecycleEvent).not.toHaveBeenCalled();
    });
  }

  it("rejects a valid signature collected for an unrelated owner action", async () => {
    mocks.select.mockReturnValueOnce(selectChain([agentRow()]));
    // Before #1714 this was accepted because it contains the TALOS id.
    const message = createVersionedOwnerProofMessage("regenerate-key", TALOS_ID, NOW / 1000);

    await expectRejected(await postLifecycle(signedPause(message)), "malformed");
  });

  it("rejects a valid signature for a different transition", async () => {
    mocks.select.mockReturnValueOnce(selectChain([agentRow()]));
    const message = createLifecycleProofMessage(TALOS_ID, "retire", "testnet", NOW);

    await expectRejected(await postLifecycle(signedPause(message)), "wrong-action");
  });

  it("rejects a valid signature for another agent", async () => {
    mocks.select.mockReturnValueOnce(selectChain([agentRow()]));
    const message = createLifecycleProofMessage("talos_other", "pause", "testnet", NOW);

    await expectRejected(await postLifecycle(signedPause(message)), "wrong-talos");
  });

  it("rejects a valid signature for another Stellar network", async () => {
    mocks.select.mockReturnValueOnce(selectChain([agentRow()]));
    const message = createLifecycleProofMessage(TALOS_ID, "pause", "mainnet", NOW);

    await expectRejected(await postLifecycle(signedPause(message)), "wrong-network");
  });

  it("rejects a stale proof", async () => {
    mocks.select.mockReturnValueOnce(selectChain([agentRow()]));
    const message = createLifecycleProofMessage(TALOS_ID, "pause", "testnet", NOW - LIFECYCLE_PROOF_MAX_AGE_MS - 1);

    await expectRejected(await postLifecycle(signedPause(message)), "stale");
  });

  it("rejects a matching proof whose signature does not verify", async () => {
    mocks.select.mockReturnValueOnce(selectChain([agentRow()]));
    const message = createLifecycleProofMessage(TALOS_ID, "pause", "testnet", NOW);
    const body = { ...signedPause(message), signature: sign(stranger, message) };

    const response = await postLifecycle(body);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "LIFECYCLE_UNAUTHORIZED", error: "Invalid signature" });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("keeps role resolution: a fresh, matching proof from a non-role address is still refused", async () => {
    mocks.select.mockReturnValueOnce(selectChain([agentRow()]));
    const message = createLifecycleProofMessage(TALOS_ID, "pause", "testnet", NOW);

    const response = await postLifecycle(signedPause(message, stranger));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "LIFECYCLE_UNAUTHORIZED",
      error: "Address holds no role on this agent",
    });
  });

  it("applies the transition for a fresh proof that names it, signed by the creator", async () => {
    mocks.select
      .mockReturnValueOnce(selectChain([agentRow()]))
      .mockReturnValueOnce(selectChain([]));
    mocks.update.mockReturnValueOnce(updateChain([{ id: TALOS_ID }]));
    const message = createLifecycleProofMessage(TALOS_ID, "pause", "testnet", NOW - 30_000);

    const response = await postLifecycle(signedPause(message));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ talosId: TALOS_ID, state: "paused", action: "pause" });
    expect(mocks.emitLifecycleEvent).toHaveBeenCalledWith(
      expect.objectContaining({ talosId: TALOS_ID, actorId: creator.publicKey(), toState: "paused" }),
    );
  });
});
