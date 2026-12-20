/**
 * Webhook delivery engine.
 *
 * Handles the lifecycle of a delivery record:
 *   pending → (delivered | failed) → dead_letter (after max attempts)
 *
 * Supports:
 *   - Exponential backoff retries
 *   - HTTP timeout
 *   - Signature generation
 *   - Payload size limits
 *   - Concurrent-safe lease acquisition (fencing tokens)
 *   - Structured logging (secrets and payload bodies are never logged)
 */

import { db } from "@/db";
import { eq, and, lt, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { logger } from "@/lib/logger";
import {
  tlsWebhookSubscriptions,
  tlsWebhookDeliveries,
} from "@/db/schema";
import { signPayloadWithKeyIds } from "./signing";
import { resolveSigningSecrets } from "./rotation";
import { isSubscriptionDestinationVerified } from "./verification";
import {
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  DEFAULT_LEASE_TTL_SECONDS,
  DEFAULT_MAX_ATTEMPTS,
  DELIVERY_TIMEOUT_MS,
  MAX_PAYLOAD_BYTES,
  MAX_RESPONSE_BYTES,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_KEY_ID_HEADER,
  WEBHOOK_PAYLOAD_HASH_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "./config";
import { isWebhookDeliveryEnabled } from "./config";
import { safeFetch } from "@/lib/security/ssrf";

// ─── Types ───────────────────────────────────────────────────────

export interface WebhookEvent {
  /** Event type, e.g. "approval.completed", "revenue.recorded" */
  type: string;
  /** TALOS ID that owns this event */
  talosId: string;
  /** Event payload (will be JSON-serialised for delivery) */
  payload: Record<string, unknown>;
}

export interface DeliveryResult {
  id: string;
  subscriptionId: string;
  status: "pending" | "delivered" | "failed" | "dead_letter";
  attempts: number;
  lastStatusCode: number | null;
}

// ─── Event emission ──────────────────────────────────────────────

/**
 * Emit a webhook event across all active subscriptions for the given TALOS.
 *
 * Creates delivery records for matching subscriptions. Returns immediately
 * — actual HTTP delivery is handled by a worker that polls pending deliveries.
 *
 * This is fire-and-forget from the caller's perspective. Errors creating
 * delivery records are logged but never propagated.
 */
export async function emitWebhookEvent(event: WebhookEvent): Promise<void> {
  if (!isWebhookDeliveryEnabled()) {
    return;
  }

  try {
    // Validate payload size
    const payloadJson = JSON.stringify(event.payload);
    const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
    if (payloadBytes > MAX_PAYLOAD_BYTES) {
      logger.warn(
        { eventType: event.type, talosId: event.talosId, payloadBytes },
        "webhook_payload_too_large",
      );
      return;
    }

    // Find active subscriptions matching this event type
    const subscriptions = await db
      .select({
        id: tlsWebhookSubscriptions.id,
        eventTypes: tlsWebhookSubscriptions.eventTypes,
        destinationVerificationStatus: tlsWebhookSubscriptions.destinationVerificationStatus,
        destinationVerifiedAt: tlsWebhookSubscriptions.destinationVerifiedAt,
        destinationVerificationExpiresAt: tlsWebhookSubscriptions.destinationVerificationExpiresAt,
      })
      .from(tlsWebhookSubscriptions)
      .where(
        and(
          eq(tlsWebhookSubscriptions.talosId, event.talosId),
          eq(tlsWebhookSubscriptions.active, true),
          eq(tlsWebhookSubscriptions.paused, false),
          sql`${event.type} = ANY(${tlsWebhookSubscriptions.eventTypes})`,
        ),
      );

    const eligibleSubscriptions = subscriptions.filter(isSubscriptionDestinationVerified);
    if (eligibleSubscriptions.length === 0) return;

    const payloadHash = createHash("sha256")
      .update(payloadJson)
      .digest("hex");

    // Create delivery records
    const deliveries = eligibleSubscriptions.map((sub) => ({
      subscriptionId: sub.id,
      eventType: event.type,
      // Store hash + event type and talos ID as reference for retry reconstruction
      payloadHash: `${payloadHash}:${event.type}@${event.talosId}`,
      status: "pending" as const,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      nextAttemptAt: new Date(), // Deliver ASAP
    }));

    for (const delivery of deliveries) {
      try {
        await db.insert(tlsWebhookDeliveries).values(delivery).onConflictDoNothing();
      } catch (err) {
        logger.error(
          { subscriptionId: delivery.subscriptionId, eventType: event.type, err },
          "webhook_delivery_create_failed",
        );
      }
    }

    logger.info(
      { talosId: event.talosId, eventType: event.type, count: deliveries.length },
      "webhook_deliveries_created",
    );
  } catch (err) {
    logger.error(
      { talosId: event.talosId, eventType: event.type, err },
      "webhook_emit_error",
    );
  }
}

// ─── Delivery execution ──────────────────────────────────────────

/**
 * Attempt to deliver a single webhook.
 *
 * Claims the delivery (with fencing token), performs the HTTP call,
 * and records the result. Returns the updated delivery state.
 *
 * @throws If the delivery cannot be claimed (worker coordination).
 */
export async function attemptDelivery(
  deliveryId: string,
  workerId: string,
  ttlSeconds: number = DEFAULT_LEASE_TTL_SECONDS,
): Promise<DeliveryResult | null> {
  if (!isWebhookDeliveryEnabled()) {
    return null;
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

  // Atomic lease acquisition
  const [claimed] = await db
    .update(tlsWebhookDeliveries)
    .set({
      leasedBy: workerId,
      leasedAt: now,
      leaseExpiresAt: expiresAt,
      fencingToken: sql`${tlsWebhookDeliveries.fencingToken} + 1`,
    })
    .where(
      and(
        eq(tlsWebhookDeliveries.id, deliveryId),
        sql`${tlsWebhookDeliveries.status} = ANY(ARRAY['pending', 'failed'])`,
        or(
          eq(tlsWebhookDeliveries.leasedBy, null as unknown as string),
          eq(tlsWebhookDeliveries.leasedBy, workerId),
          lt(tlsWebhookDeliveries.leaseExpiresAt, now),
        ),
      ),
    )
    .returning({
      id: tlsWebhookDeliveries.id,
      subscriptionId: tlsWebhookDeliveries.subscriptionId,
      status: tlsWebhookDeliveries.status,
      attempts: tlsWebhookDeliveries.attempts,
      maxAttempts: tlsWebhookDeliveries.maxAttempts,
      fencingToken: tlsWebhookDeliveries.fencingToken,
      payloadHash: tlsWebhookDeliveries.payloadHash,
      eventType: tlsWebhookDeliveries.eventType,
    });

  if (!claimed) {
    return null;
  }

  // Fetch subscription to get the URL and secret
  const subscription = await db
    .select()
    .from(tlsWebhookSubscriptions)
    .where(eq(tlsWebhookSubscriptions.id, claimed.subscriptionId))
    .limit(1)
    .then((r) => r[0] ?? null);

  if (!subscription) {
    await markDeliveryFailed(deliveryId, "subscription_not_found", claimed.fencingToken);
    return null;
  }

  if (!subscription.active) {
    await markDeliveryFailed(deliveryId, "subscription_inactive", claimed.fencingToken);
    return null;
  }

  if (subscription.paused) {
    await markDeliveryFailed(deliveryId, "subscription_paused", claimed.fencingToken);
    return null;
  }

  // Re-check at attempt time: a destination may lose verification after the delivery was enqueued.
  if (!isSubscriptionDestinationVerified(subscription)) {
    await markDeliveryFailed(deliveryId, "destination_unverified", claimed.fencingToken);
    return null;
  }

  // For retries, we reconstruct the event payload from the stored payload
  // hash prefix. The full event payload is not persisted in the delivery
  // record (by design — no sensitive data in the delivery history).
  // If the prefix doesn't yield valid JSON, we return a minimal event stub.
  const payloadJson = reconstructPayload(claimed.payloadHash);

  // Decrypt current (+ previous if rotation grace is active) and dual-sign with key IDs
  let signature: string;
  let keyIdHeader: string;
  try {
    const { keys, signatureVersion } = resolveSigningSecrets(subscription);
    const signed = signPayloadWithKeyIds(payloadJson, keys, signatureVersion);
    signature = signed.signature;
    keyIdHeader = signed.keyIdHeader;
  } catch (err) {
    logger.error(
      { deliveryId, subscriptionId: subscription.id, err },
      "webhook_secret_decrypt_failed",
    );
    await markDeliveryFailed(deliveryId, "secret_decrypt_failed", claimed.fencingToken);
    return null;
  }

  // Perform the HTTP delivery
  const startTime = Date.now();
  let statusCode: number | null = null;
  let responseBody: string | null = null;
  let error: string | null = null;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);

    const response = await safeFetch(subscription.url, {
      method: "POST",
      headers: buildDeliveryHeaders({
        signature,
        keyIdHeader,
        eventType: claimed.eventType,
        payloadHash: claimed.payloadHash,
      }),
      body: payloadJson,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    statusCode = response.status;
    responseBody = await readBoundedResponseBody(response, MAX_RESPONSE_BYTES).catch(() => null);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Redact sensitive info from errors
    error = message.replace(/secret|token|key|auth|password/i, "[REDACTED]");
  }

  const durationMs = Date.now() - startTime;

  // Determine if delivery was successful
  const isSuccess = statusCode !== null && statusCode >= 200 && statusCode < 500;
  const newAttempts = claimed.attempts + 1;

  if (isSuccess) {
    await db
      .update(tlsWebhookDeliveries)
      .set({
        status: "delivered",
        attempts: newAttempts,
        lastStatusCode: statusCode,
        responseBody: responseBody,
        lastAttemptAt: new Date(),
        completedAt: new Date(),
        nextAttemptAt: null,
      })
      .where(
        and(
          eq(tlsWebhookDeliveries.id, deliveryId),
          eq(tlsWebhookDeliveries.fencingToken, claimed.fencingToken),
        ),
      );

    logger.info(
      {
        deliveryId,
        subscriptionId: subscription.id,
        statusCode,
        durationMs,
        attempts: newAttempts,
      },
      "webhook_delivered",
    );

    return {
      id: deliveryId,
      subscriptionId: subscription.id,
      status: "delivered",
      attempts: newAttempts,
      lastStatusCode: statusCode,
    };
  } else {
    // Delivery failed — schedule retry or dead-letter
    const maxAttempts = claimed.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const newStatus = newAttempts >= maxAttempts
      ? "dead_letter"
      : "failed";

    const nextAttemptAt = newStatus === "failed"
      ? calculateBackoff(newAttempts)
      : null;

    await db
      .update(tlsWebhookDeliveries)
      .set({
        status: newStatus,
        attempts: newAttempts,
        lastStatusCode: statusCode,
        lastError: error,
        responseBody,
        lastAttemptAt: new Date(),
        nextAttemptAt,
        completedAt: newStatus === "dead_letter" ? new Date() : null,
      })
      .where(
        and(
          eq(tlsWebhookDeliveries.id, deliveryId),
          eq(tlsWebhookDeliveries.fencingToken, claimed.fencingToken),
        ),
      );

    const logLevel = newStatus === "dead_letter" ? "error" : "warn";
    logger[logLevel](
      {
        deliveryId,
        subscriptionId: subscription.id,
        statusCode,
        error,
        attempts: newAttempts,
        nextAttemptAt,
      },
      newStatus === "dead_letter" ? "webhook_dead_letter" : "webhook_delivery_failed",
    );

    return {
      id: deliveryId,
      subscriptionId: subscription.id,
      status: newStatus,
      attempts: newAttempts,
      lastStatusCode: statusCode,
    };
  }
}

// ─── Helpers ─────────────────────────────────────────────────────

/** Event type sent when a delivery row carries no usable event type. */
const FALLBACK_EVENT_TYPE = "webhook_retry";

/**
 * Resolve the event type for the `X-Webhook-Event` header.
 *
 * The delivery row's `event_type` column is authoritative. Older or partial
 * rows fall back to the `<sha256>:<event_type>@<talos_id>` reference kept in
 * `payload_hash`. The result is restricted to printable ASCII without spaces
 * so it can never split or inject a header line.
 */
export function resolveDeliveryEventType(
  eventType: string | null | undefined,
  payloadHash: string,
): string {
  const clean = (value: string | null | undefined): string =>
    typeof value === "string" ? value.replace(/[^\x21-\x7e]/g, "") : "";

  const direct = clean(eventType);
  if (direct) return direct;

  const colonIndex = payloadHash.indexOf(":");
  if (colonIndex > 0) {
    const reference = payloadHash.slice(colonIndex + 1);
    const atIndex = reference.indexOf("@");
    if (atIndex > 0) {
      const fromReference = clean(reference.slice(0, atIndex));
      if (fromReference) return fromReference;
    }
  }

  return FALLBACK_EVENT_TYPE;
}

/**
 * Build the outgoing request headers for one delivery attempt.
 *
 * `X-Webhook-Event` is the event type. The payload hash lives in the separate
 * `X-Webhook-Payload-Hash` header and is omitted when the stored value does not
 * start with a SHA-256 hex digest (legacy rows).
 */
export function buildDeliveryHeaders(input: {
  signature: string;
  keyIdHeader: string;
  eventType: string | null | undefined;
  payloadHash: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    [WEBHOOK_SIGNATURE_HEADER]: input.signature,
    [WEBHOOK_KEY_ID_HEADER]: input.keyIdHeader,
    [WEBHOOK_EVENT_HEADER]: resolveDeliveryEventType(input.eventType, input.payloadHash),
    "User-Agent": "Talos-Webhook/1.0",
  };

  const hashPrefix = /^[a-f0-9]{16}/.exec(input.payloadHash)?.[0];
  if (hashPrefix) {
    headers[WEBHOOK_PAYLOAD_HASH_HEADER] = hashPrefix;
  }

  return headers;
}

async function markDeliveryFailed(
  deliveryId: string,
  error: string,
  fencingToken: number,
): Promise<void> {
  await db
    .update(tlsWebhookDeliveries)
    .set({
      status: "dead_letter",
      lastError: error,
      lastAttemptAt: new Date(),
      completedAt: new Date(),
      nextAttemptAt: null,
    })
    .where(
      and(
        eq(tlsWebhookDeliveries.id, deliveryId),
        eq(tlsWebhookDeliveries.fencingToken, fencingToken),
      ),
    );
}

/**
 * Calculate the next retry time using exponential backoff with jitter.
 */
export function calculateBackoff(attempt: number): Date {
  const delay = Math.min(
    BACKOFF_BASE_MS * Math.pow(2, attempt - 1),
    BACKOFF_MAX_MS,
  );
  // Add ±25% jitter
  const jitter = delay * (0.75 + Math.random() * 0.5);
  return new Date(Date.now() + jitter);
}

/**
 * Reconstruct a JSON payload from the stored payload hash.
 *
 * The payload hash format is: `<sha256_hex>:<event_type>@<record_id>`
 * We embed the event type and a record identifier so that the worker can
 * reconstruct the full payload from current DB state on retry.
 * If no reference data is available, we return a minimal event stub.
 */
function reconstructPayload(payloadHash: string): string {
  const colonIndex = payloadHash.indexOf(":");
  if (colonIndex > 0 && colonIndex < payloadHash.length - 1) {
    const reference = payloadHash.slice(colonIndex + 1);
    // Format is either raw JSON prefix (migration compat) or event_type@record_id
    if (reference.includes("@")) {
      const [eventType, recordId] = reference.split("@", 2);
      return JSON.stringify({
        event: eventType,
        id: recordId ?? reference,
        _retry: true,
      });
    }

    // Legacy format: try to complete as JSON
    const trimmed = reference.replace(/[{,"'][^{}"' ]*$/, "");
    for (const attempt of [trimmed, trimmed + "}", trimmed + '"}']) {
      try {
        JSON.parse(attempt);
        return attempt;
      } catch {
        continue;
      }
    }
  }

  return JSON.stringify({ event: "webhook_retry" });
}

/**
 * Reads at most maxBytes from a Response body stream.
 *
 * If the response body exceeds maxBytes, reading is halted, the stream is cancelled,
 * and the captured prefix is returned with a trailing ellipsis indicator "...".
 * If the response body is empty or absent, returns null.
 */
export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number = MAX_RESPONSE_BYTES,
): Promise<string | null> {
  if (!response.body) {
    const text = await response.text().catch(() => "");
    if (!text) return null;
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength > maxBytes) {
      return buf.subarray(0, maxBytes).toString("utf8") + "...";
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (totalBytes + value.byteLength > maxBytes) {
          const needed = maxBytes - totalBytes;
          if (needed > 0) {
            chunks.push(value.subarray(0, needed));
            totalBytes += needed;
          }
          truncated = true;
          await reader.cancel("response_body_limit_exceeded").catch(() => {});
          break;
        } else {
          chunks.push(value);
          totalBytes += value.byteLength;
        }
      }
    }
  } catch {
    // If stream reading fails or is cancelled, preserve whatever was captured
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0 && !truncated) {
    return null;
  }

  const fullBuffer = Buffer.concat(chunks, totalBytes);
  const text = fullBuffer.toString("utf8");
  return truncated ? text + "..." : text;
}
