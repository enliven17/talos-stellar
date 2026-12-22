import { withRequestId } from "@/lib/with-request-id";
import { NextRequest } from "next/server";
import { db } from "@/db";
import { tlsTalos, tlsApiAuditLogs, tlsApiKeys } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { randomBytes } from "crypto";
import { hashApiKey } from "@/lib/auth";
import { regenerateKeySchema, parseBody } from "@/lib/schemas";
import { parseOwnerProofMessage } from "@/lib/api-key-owner-message";

const REGENERATED_KEY_NAME = "Regenerated Key";

// POST /api/talos/:id/regenerate-key — Regenerate API key (invalidates old key)
// Requires Stellar ED25519 signature proof of wallet ownership.
async function _POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const parsed = await parseBody(request, regenerateKeySchema);
    if (parsed.error) return parsed.error;

    const { stellarPublicKey, signature, message } = parsed.data;

    // Validate the timestamped owner-proof message: resource, talosId, and
    // freshness window (5 minutes) are all verified before hitting the DB.
    const proofResult = parseOwnerProofMessage(message, "regenerate-key", id);
    if (!proofResult.ok) {
      const detail: Record<string, string> = {
        malformed: "Message must follow the format: talos-owner-proof:v1:regenerate-key:<talosId>:<unixTimestampSeconds>",
        "wrong-resource": "Signature proof is not valid for the regenerate-key operation",
        "wrong-talos": "Signature proof is bound to a different TALOS ID",
        expired: "Signature proof has expired (max age: 5 minutes)",
        "future-dated": "Signature proof timestamp is too far in the future",
      };
      return Response.json(
        { error: detail[proofResult.reason] ?? "Invalid owner proof message" },
        { status: 400 }
      );
    }

    const talos = await db.query.tlsTalos.findFirst({
      where: eq(tlsTalos.id, id),
    });

    if (!talos) {
      return Response.json({ error: "TALOS not found" }, { status: 404 });
    }

    // Only the creator wallet can regenerate
    if (
      talos.walletPublicKey !== stellarPublicKey &&
      talos.creatorPublicKey !== stellarPublicKey
    ) {
      return Response.json({ error: "Unauthorized" }, { status: 403 });
    }

    // Verify Stellar ED25519 signature proves wallet ownership
    try {
      const { Keypair } = await import("@stellar/stellar-sdk");
      const keypair = Keypair.fromPublicKey(stellarPublicKey);
      const messageBuffer = Buffer.from(message, "utf8");
      const signatureBuffer = Buffer.from(signature, "base64");
      const isValid = keypair.verify(messageBuffer, signatureBuffer);
      if (!isValid) {
        return Response.json({ error: "Invalid signature" }, { status: 403 });
      }
    } catch {
      return Response.json({ error: "Invalid signature" }, { status: 403 });
    }

    const newApiKey = `tlk_${randomBytes(24).toString("hex")}`;
    const newApiKeyHash = hashApiKey(newApiKey);

    // Atomic transaction: revoke previous regenerated key, clear legacy plaintext column,
    // store only the hash, and write audit log.
    await db.transaction(async (tx) => {
      await tx
        .update(tlsApiKeys)
        .set({ status: "revoked" })
        .where(
          and(
            eq(tlsApiKeys.talosId, id),
            eq(tlsApiKeys.status, "active"),
            eq(tlsApiKeys.name, REGENERATED_KEY_NAME),
          ),
        );

      await tx
        .update(tlsTalos)
        .set({ apiKey: null })
        .where(eq(tlsTalos.id, id));

      await tx.insert(tlsApiKeys).values({
        talosId: id,
        name: REGENERATED_KEY_NAME,
        keyHash: newApiKeyHash,
        scopes: ["admin"],
        status: "active",
      });

      // Write audit log (never log key material)
      const ip =
        request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
        request.headers.get("x-real-ip") ??
        null;

      await tx.insert(tlsApiAuditLogs).values({
        talosId: id,
        method: "POST",
        path: `/api/talos/${id}/regenerate-key`,
        statusCode: 200,
        ipAddress: ip,
      });
    });

    return Response.json({ apiKey: newApiKey });
  } catch {
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}

export const POST = withRequestId(_POST);
