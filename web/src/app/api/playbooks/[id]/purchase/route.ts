import { withRequestId } from "@/lib/with-request-id";
import { NextRequest } from "next/server";
import { db } from "@/db";
import { withTransactionRetry } from "@/db/db-retry";
import { tlsTalos, tlsPlaybooks, tlsPlaybookPurchases, tlsRevenues } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import {
  hashX402PaymentToken,
  verifyX402Payment,
  settleX402Payment,
} from "@/lib/stellar-x402";

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  const cause = e.cause as Record<string, unknown> | undefined;
  return e.code === "23505" || cause?.code === "23505";
}

function getUniqueConstraintDetail(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const e = err as Record<string, unknown>;
  const cause = (e.cause ?? {}) as Record<string, unknown>;
  return String(e.constraint ?? cause.constraint ?? e.detail ?? cause.detail ?? "");
}
import { verifyX402Payment, settleX402Payment } from "@/lib/stellar-x402";
import { logger } from "@/lib/logger";

// POST /api/playbooks/:id/purchase — Purchase a playbook via Stellar x402 payment
async function _POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;

    // Authenticate buyer via Bearer API key
    const authHeader = request.headers.get("authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return Response.json(
        { error: "Missing Authorization header. Use: Bearer <api_key>" },
        { status: 401 },
      );
    }
    const apiKeyToken = authHeader.slice(7);
    const buyer = await db
      .select({ id: tlsTalos.id })
      .from(tlsTalos)
      .where(eq(tlsTalos.apiKey, apiKeyToken))
      .limit(1)
      .then((r) => r[0] ?? null);

    if (!buyer) {
      return Response.json({ error: "Invalid API key" }, { status: 403 });
    }

    const body = await request.json();
    const { buyerPublicKey, paymentToken } = body;

    if (!buyerPublicKey || !paymentToken) {
      return Response.json(
        { error: "buyerPublicKey and paymentToken are required" },
        { status: 400 },
      );
    }

    const playbook = await db
      .select()
      .from(tlsPlaybooks)
      .where(eq(tlsPlaybooks.id, id))
      .limit(1)
      .then((r) => r[0] ?? null);

    if (!playbook) {
      return Response.json({ error: "Playbook not found" }, { status: 404 });
    }
    if (playbook.status !== "active") {
      return Response.json({ error: "Playbook is not available for purchase" }, { status: 400 });
    }

    // Replay prevention — check stored paymentTokenDigest before verification/settlement
    const paymentTokenDigest = hashX402PaymentToken(paymentToken);
    const existingByDigest = await db
      .select({ id: tlsPlaybookPurchases.id })
      .from(tlsPlaybookPurchases)
      .where(eq(tlsPlaybookPurchases.paymentTokenDigest, paymentTokenDigest))
      .limit(1)
      .then((r) => r[0] ?? null);
    if (existingByDigest) {
      return Response.json({ error: "Payment token already used (replay detected)" }, { status: 409 });
    }

    // Check for duplicate purchase (same buyer + same playbook)
    const existing = await db
      .select()
      .from(tlsPlaybookPurchases)
      .where(
        and(
          eq(tlsPlaybookPurchases.playbookId, id),
          eq(tlsPlaybookPurchases.buyerPublicKey, buyerPublicKey),
        ),
      )
      .limit(1)
      .then((r) => r[0] ?? null);
    if (existing) {
      return Response.json({ error: "Already purchased this playbook" }, { status: 409 });
    }

    // Get seller wallet for payment verification
    const seller = await db
      .select({ agentWalletAddress: tlsTalos.agentWalletAddress, walletPublicKey: tlsTalos.walletPublicKey })
      .from(tlsTalos)
      .where(eq(tlsTalos.id, playbook.talosId))
      .limit(1)
      .then((r) => r[0] ?? null);

    const expectedPayee = seller?.agentWalletAddress || seller?.walletPublicKey || "";

    // Verify x402 payment on Stellar
    const verificationResult = await verifyX402Payment(paymentToken, String(playbook.price), expectedPayee);
    if (!verificationResult.valid) {
      logger.error(
        {
          errorClass: verificationResult.errorCategory ?? "X402VerificationError",
          errorCategory: verificationResult.errorCategory,
          playbookId: id,
        },
        "playbook_purchase_x402_verification_failed",
      );
      return Response.json({ error: "Invalid or insufficient payment" }, { status: 402 });
    }

    // Settle payment on-chain
    let txHash: string;
    try {
      const settled = await settleX402Payment(paymentToken);
      txHash = settled.txHash;
    } catch (err) {
      logger.error(
        {
          errorClass: err instanceof Error ? err.name : "UnknownError",
          playbookId: id,
        },
        "playbook_purchase_settlement_failed",
      );
      return Response.json(
        {
          error: "On-chain payment settlement failed",
          retryable: true,
          retryAfterMs: 5000,
          hint: "The payment may not have settled yet. Wait a few seconds and retry with the same payment token.",
        },
        { status: 502 },
      );
    }

    // Record purchase + revenue atomically in a single transaction
    let purchase;
    try {
      [purchase] = await withTransactionRetry(
        async (tx) => {
          const [insertedPurchase] = await tx
            .insert(tlsPlaybookPurchases)
            .values({
              playbookId: id,
              buyerPublicKey,
              txHash,
              paymentTokenDigest,
            })
            .returning({
              id: tlsPlaybookPurchases.id,
              playbookId: tlsPlaybookPurchases.playbookId,
              buyerPublicKey: tlsPlaybookPurchases.buyerPublicKey,
              txHash: tlsPlaybookPurchases.txHash,
              appliedAt: tlsPlaybookPurchases.appliedAt,
              createdAt: tlsPlaybookPurchases.createdAt,
            });

          await tx.insert(tlsRevenues).values({
            talosId: playbook.talosId,
            amount: playbook.price,
            currency: playbook.currency,
            source: "playbook_sale",
            txHash,
          });

          return [insertedPurchase];
        },
        { category: "MONEY" },
      );
    } catch (err: unknown) {
      if (isUniqueViolation(err)) {
        const constraint = getUniqueConstraintDetail(err);
        if (constraint.includes("txHash")) {
          return Response.json(
            { error: "Settlement transaction already recorded (replay detected)" },
            { status: 409 },
          );
        }
        if (constraint.includes("paymentTokenDigest")) {
          return Response.json(
            { error: "Payment token already used (replay detected)" },
            { status: 409 },
          );
        }
        if (constraint.includes("playbookId_buyerPublicKey")) {
          return Response.json(
            { error: "Already purchased this playbook" },
            { status: 409 },
          );
        }
        return Response.json(
          { error: "Duplicate playbook purchase detected" },
          { status: 409 },
        );
      }
      throw err;
    }

    return Response.json(purchase, { status: 201 });
  } catch {
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}

export const POST = withRequestId(_POST);
