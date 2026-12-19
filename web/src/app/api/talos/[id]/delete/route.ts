import { NextRequest } from "next/server";
import { db } from "@/db";
import { tlsTalos, tlsPatrons, tlsActivities, tlsApprovals, tlsCommerceJobs, tlsCommerceServices, tlsPlaybooks } from "@/db/schema";
import { eq } from "drizzle-orm";
import { deleteAgentSchema, parseBody } from "@/lib/schemas";
import { validateOwnerProof } from "@/lib/owner-proof";
import { revalidateTag } from "next/cache";
import { agentMutationTags } from "@/lib/cache-tags";

// POST /api/talos/:id/delete - Privacy deletion (soft delete, preserves historical links)
// Requires a Stellar ED25519 signature over an action-specific, timestamped
// owner-proof message: talos:delete-agent:<id>:<isoTimestamp>
// Proofs older than 5 minutes or signed for a different action are rejected.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const parsed = await parseBody(request, deleteAgentSchema);
    if (parsed.error) return parsed.error;

    const { reason, stellarPublicKey, signature, message } = parsed.data;

    // Validate the owner-proof message is bound to this action, this TALOS,
    // and falls within the 5-minute freshness window. This prevents a signature
    // produced for retire-agent, regenerate-key, or any other owner action from
    // authorizing a soft delete, even when it contains the same TALOS ID.
    const proofResult = validateOwnerProof(message, "delete-agent", id);
    if (!proofResult.ok) {
      const reasons: Record<string, string> = {
        "missing-action": "Signature message must be in the form talos:delete-agent:<id>:<timestamp>",
        "wrong-action": "Signature message action must be 'delete-agent'",
        "missing-talos-id": "Signature message must contain the correct TALOS ID",
        "missing-timestamp": "Signature message must include an ISO 8601 timestamp",
        "invalid-timestamp": "Signature message timestamp is not a valid ISO 8601 date",
        "expired": "Owner proof has expired; generate a fresh proof and retry",
        "future": "Owner proof timestamp is too far in the future",
      };
      for (const tag of agentMutationTags(id)) revalidateTag(tag);
      return Response.json(
        { error: reasons[proofResult.reason] ?? "Invalid owner proof message" },
        { status: 400 }
      );
    }

    // Use transaction for atomic operation
    const result = await db.transaction(async (tx) => {
      // Check if agent exists and is not already deleted
      const talos = await tx.query.tlsTalos.findFirst({
        where: eq(tlsTalos.id, id),
      });

      if (!talos) {
        return { error: "TALOS not found", status: 404 };
      }

      if (talos.deletedAt) {
        return { error: "TALOS already deleted", status: 400 };
      }

      // Only the creator wallet can delete
      if (
        talos.walletPublicKey !== stellarPublicKey &&
        talos.creatorPublicKey !== stellarPublicKey
      ) {
        return { error: "Unauthorized", status: 403 };
      }

      // Verify Stellar ED25519 signature proves wallet ownership
      try {
        const { Keypair } = await import("@stellar/stellar-sdk");
        const keypair = Keypair.fromPublicKey(stellarPublicKey);
        const messageBuffer = Buffer.from(message, "utf8");
        const signatureBuffer = Buffer.from(signature, "base64");
        const isValid = keypair.verify(messageBuffer, signatureBuffer);
        if (!isValid) {
          return { error: "Invalid signature", status: 403 };
        }
      } catch {
        return { error: "Invalid signature", status: 403 };
      }

      // Soft delete the agent record (preserves ID and historical links)
      const [deletedTalos] = await tx
        .update(tlsTalos)
        .set({
          deletedAt: new Date(),
          deletedReason: reason,
          // Clear sensitive fields but preserve identity
          apiKey: null,
          agentWalletId: null,
          agentWalletAddress: null,
          walletPublicKey: null,
          creatorPublicKey: null,
          investorPublicKey: null,
          treasuryPublicKey: null,
          updatedAt: new Date(),
        })
        .where(eq(tlsTalos.id, id))
        .returning();

      // Mark related records as deleted (soft delete for historical preservation)
      await tx
        .update(tlsPatrons)
        .set({ status: "deleted", updatedAt: new Date() })
        .where(eq(tlsPatrons.talosId, id));

      await tx
        .update(tlsActivities)
        .set({ status: "deleted" })
        .where(eq(tlsActivities.talosId, id));

      await tx
        .update(tlsApprovals)
        .set({ status: "deleted", updatedAt: new Date() })
        .where(eq(tlsApprovals.talosId, id));

      await tx
        .update(tlsCommerceServices)
        .set({ updatedAt: new Date() })
        .where(eq(tlsCommerceServices.talosId, id));

      await tx
        .update(tlsCommerceJobs)
        .set({ status: "deleted", updatedAt: new Date() })
        .where(eq(tlsCommerceJobs.talosId, id));

      await tx
        .update(tlsPlaybooks)
        .set({ status: "deleted", updatedAt: new Date() })
        .where(eq(tlsPlaybooks.talosId, id));

      return { data: deletedTalos };
    });

    if ("error" in result) {
      return Response.json({ error: result.error }, { status: result.status });
    }

    return Response.json({
      id: result.data.id,
      agentName: result.data.agentName,
      deletedAt: result.data.deletedAt,
      deletedReason: result.data.deletedReason,
      message: "Agent soft-deleted. Historical records preserved.",
    });
  } catch (error) {
    console.error("Error deleting TALOS:", error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}
