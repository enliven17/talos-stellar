import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { withTransactionRetry } from "@/db/db-retry";
import { tlsTalos, tlsPatrons, tlsCommerceServices } from "@/db/schema";
import { and, desc, eq, ilike, isNull, lt, or, sql, type SQLWrapper } from "drizzle-orm";
import { randomBytes } from "crypto";
import { createAgentKeypair, fundTestnetAccount, verifyStellarSignature } from "@/lib/stellar";
import { createTalosSchema, parseBody } from "@/lib/schemas";
import { parseLimit } from "@/lib/parse-limit";
import { TimeoutError, withTimeout } from "@/lib/timeout";
import { fetchReputations } from "@/lib/reputation-ledger";
import { withDriftDetection } from "@/lib/drift";
import { badRequest, forbidden, internalError } from "@/lib/api-response";
import { withRequestId } from "@/lib/with-request-id";
import { revalidateTag } from "next/cache";
import { AGENTS_LIST_TAG, agentTag } from "@/lib/cache-tags";
import {
  buildMarketplaceOrderBy,
  DIRECTORY_SORT_FIELDS,
  isDefaultMarketplaceSort,
  parseDirectoryAddressFilter,
  parseDirectoryCategoryFilter,
  parseDirectoryStatusFilter,
  parseMarketplaceSort,
  type DirectorySortField,
} from "@/lib/marketplace-sort";

export type TalosCursor = {
  createdAt: string;
  id: string;
};

export function encodeTalosCursor(cursor: TalosCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeTalosCursor(raw: string | null): TalosCursor | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    ) as Partial<TalosCursor>;
    const date = new Date(parsed.createdAt ?? '');
    if (
      typeof parsed.createdAt !== 'string' ||
      Number.isNaN(date.getTime()) ||
      typeof parsed.id !== 'string' ||
      parsed.id.length === 0
    ) {
      return null;
    }
    return { createdAt: date.toISOString(), id: parsed.id };
  } catch {
    return null;
  }
}

// GET /api/talos — List TALOS entries with cursor-based pagination
async function _GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const rawCursor = searchParams.get("cursor");
    const cursor = decodeTalosCursor(rawCursor);
    if (searchParams.has("cursor") && !cursor) {
      return Response.json(
        { error: "cursor must be a valid agent cursor" },
        { status: 400 },
      );
    }
    const parsedLimit = parseLimit(searchParams.get("limit"), 50, 100);
    if (!parsedLimit.ok) return parsedLimit.response;
    const limit = parsedLimit.limit;

    // -----------------------------------------------------------------------
    // Sort validation
    // -----------------------------------------------------------------------
    const parsedSort = parseMarketplaceSort(
      searchParams.get("sort"),
      searchParams.get("direction"),
      { allowedFields: DIRECTORY_SORT_FIELDS, fieldLabel: "createdAt, name" },
    );
    if (!parsedSort.ok) return parsedSort.response;
    const sort = parsedSort.sort;

    // Cursor pagination is only compatible with the default createdAt desc sort.
    if (cursor && !isDefaultMarketplaceSort(sort)) {
      return Response.json(
        {
          error:
            "cursor pagination is only supported with the default createdAt desc sort",
        },
        { status: 400 },
      );
    }

    // -----------------------------------------------------------------------
    // Filter validation
    // -----------------------------------------------------------------------
    const parsedStatus = parseDirectoryStatusFilter(searchParams.get("status"));
    if (!parsedStatus.ok) return parsedStatus.response;
    const statusFilter = parsedStatus.status;

    const parsedCategory = parseDirectoryCategoryFilter(searchParams.get("category"));
    if (!parsedCategory.ok) return parsedCategory.response;
    const categoryFilter = parsedCategory.category;

    const parsedAddress = parseDirectoryAddressFilter(searchParams.get("address"));
    if (!parsedAddress.ok) return parsedAddress.response;
    const addressFilter = parsedAddress.address;

    // -----------------------------------------------------------------------
    // Numeric filter validation
    // -----------------------------------------------------------------------
    const rawMinScore = searchParams.get("minScore");
    const rawMinConfidence = searchParams.get("minConfidence");

    const minScore = searchParams.has("minScore") ? Number(rawMinScore) : undefined;
    const minConfidence = searchParams.has("minConfidence") ? Number(rawMinConfidence) : undefined;

    if (minScore !== undefined && !Number.isFinite(minScore)) {
      return Response.json(
        { error: "minScore must be a finite number" },
        { status: 400 },
      );
    }
    if (minConfidence !== undefined && !Number.isFinite(minConfidence)) {
      return Response.json(
        { error: "minConfidence must be a finite number" },
        { status: 400 },
      );
    }

    const allowColdStart = searchParams.get("allowColdStart") === "true";

    // -----------------------------------------------------------------------
    // Sort columns mapping
    // -----------------------------------------------------------------------
    const sortColumns: Record<DirectorySortField, SQLWrapper> = {
      createdAt: tlsTalos.createdAt,
      name: tlsTalos.name,
    };
    const orderBy = buildMarketplaceOrderBy(sort, sortColumns, tlsTalos.id);

    // Add timeout for patron count query
    const patronCountQuery = db
      .select({
        talosId: tlsPatrons.talosId,
        count: sql<number>`count(*)::int`.as("count"),
      })
      .from(tlsPatrons)
      .groupBy(tlsPatrons.talosId)
      .as("patronCount");

    const patronCount = patronCountQuery;
    let currentCursor: TalosCursor | null = cursor;
    const accumulated: Array<Record<string, unknown>> = [];
    let exhausted = false;

    // Loop until we fulfill the limit or exhaust the DB
    while (accumulated.length < limit && !exhausted) {
      const conditions = [isNull(tlsTalos.deletedAt)];

      // Apply status filter (defaults to excluding "Deleted" if no filter provided)
      if (statusFilter !== null) {
        conditions.push(eq(tlsTalos.status, statusFilter));
      }

      // Apply category filter
      if (categoryFilter !== null) {
        conditions.push(ilike(tlsTalos.category, categoryFilter));
      }

      if (addressFilter !== null) {
        conditions.push(or(
          eq(tlsTalos.walletPublicKey, addressFilter),
          eq(tlsTalos.creatorPublicKey, addressFilter),
          eq(tlsTalos.investorPublicKey, addressFilter),
          eq(tlsTalos.treasuryPublicKey, addressFilter),
        )!);
      }

      if (currentCursor) {
        const cursorCondition = or(
          lt(tlsTalos.createdAt, new Date(currentCursor.createdAt)),
          and(
            eq(tlsTalos.createdAt, new Date(currentCursor.createdAt)),
            lt(tlsTalos.id, currentCursor.id),
          ),
        );
        if (cursorCondition) conditions.push(cursorCondition);
      }

      let entries;
      try {
        entries = await withTimeout(
          db.select({
            id: tlsTalos.id,
            onChainId: tlsTalos.onChainId,
            agentName: tlsTalos.agentName,
            name: tlsTalos.name,
            category: tlsTalos.category,
            description: tlsTalos.description,
            status: tlsTalos.status,
            stellarAssetCode: tlsTalos.stellarAssetCode,
            pulsePrice: tlsTalos.pulsePrice,
            totalSupply: tlsTalos.totalSupply,
            creatorShare: tlsTalos.creatorShare,
            investorShare: tlsTalos.investorShare,
            treasuryShare: tlsTalos.treasuryShare,
            persona: tlsTalos.persona,
            targetAudience: tlsTalos.targetAudience,
            channels: tlsTalos.channels,
            toneVoice: tlsTalos.toneVoice,
            approvalThreshold: tlsTalos.approvalThreshold,
            gtmBudget: tlsTalos.gtmBudget,
            minPatronPulse: tlsTalos.minPatronPulse,
            agentOnline: tlsTalos.agentOnline,
            agentLastSeen: tlsTalos.agentLastSeen,
            walletPublicKey: tlsTalos.walletPublicKey,
            creatorPublicKey: tlsTalos.creatorPublicKey,
            investorPublicKey: tlsTalos.investorPublicKey,
            treasuryPublicKey: tlsTalos.treasuryPublicKey,
            createdAt: tlsTalos.createdAt,
            updatedAt: tlsTalos.updatedAt,
            patrons: patronCount.count,
          })
          .from(tlsTalos)
          .leftJoin(patronCount, eq(tlsTalos.id, patronCount.talosId))
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(...orderBy)
          .limit(limit * 2), // fetch chunk
          10_000,
          "Talos list query timeout",
        );
      } catch (error) {
        if (error instanceof TimeoutError) {
          return Response.json(
            { error: "Query timeout. Please try again with a simpler query.", details: error.message },
            { status: 408 },
          );
        }
        console.error("Talos list query error:", error);
        return Response.json({ error: "Internal server error" }, { status: 500 });
      }

      if (entries.length === 0) {
        exhausted = true;
        break;
      }

      if (entries.length < limit * 2) {
        exhausted = true;
      }

      const talosIds = entries.map((e) => e.id);
      const reputations = await fetchReputations(talosIds, new Date());

      for (const entry of entries) {
        let valid = true;
        
        if (minScore !== undefined || minConfidence !== undefined || allowColdStart) {
          const rep = reputations.get(entry.id);
          if (rep) {
            if (rep.evidence === "insufficient") {
              if (!allowColdStart) valid = false;
            } else {
              if (minScore !== undefined && rep.score < minScore) valid = false;
              if (minConfidence !== undefined && rep.confidence < minConfidence) valid = false;
            }
          } else {
            // Cold start
            if (!allowColdStart) valid = false;
          }
        }

        if (valid) {
          accumulated.push({ ...entry, patrons: entry.patrons ?? 0 });
          if (accumulated.length === limit) {
            currentCursor = { createdAt: entry.createdAt.toISOString(), id: entry.id };
            break;
          }
        }
        currentCursor = { createdAt: entry.createdAt.toISOString(), id: entry.id };
      }
    }

    const nextCursorEncoded =
      exhausted && accumulated.length < limit
        ? null
        : currentCursor
          ? encodeTalosCursor(currentCursor)
          : null;

    return Response.json({ data: accumulated, nextCursor: nextCursorEncoded });
  } catch {
    return internalError(request);
  }
}

// POST /api/talos — Create a new TALOS (Genesis)
async function _POST(request: NextRequest) {
  try {
    const parsed = await parseBody(request, createTalosSchema);
    if (parsed.error) return parsed.error;

    const {
      name,
      category,
      description,
      totalSupply: supply,
      persona,
      targetAudience,
      channels,
      approvalThreshold,
      gtmBudget,
      creatorPublicKey,
      walletPublicKey,
      onChainId,
      agentName,
      toneVoice,
      initialPrice,
      minPatronPulse,
      stellarAssetCode,
      tokenSymbol,
      serviceName,
      serviceDescription,
      servicePrice,
      signature,
      message,
    } = parsed.data;

    // Verify signature to prove ownership of creatorPublicKey
    // Message includes core immutable fields to prevent parameter tampering.
    const expectedMessage = `talos-genesis:${name}:${onChainId ?? "null"}:${supply}`;
    if (message !== expectedMessage) {
      return badRequest(
        request,
        `Signature message must be exactly '${expectedMessage}'`,
      );
    }

    const sigOk = await verifyStellarSignature(creatorPublicKey, message, signature);
    if (!sigOk) {
      return forbidden(request, "Invalid signature for creatorPublicKey");
    }

    // Generate API key (tak_ prefix = TALOS API Key)
    const apiKey = `tak_${randomBytes(24).toString("hex")}`;

    // Create Stellar keypair for the agent wallet
    // Keypair creation happens BEFORE the DB transaction.
    // If the transaction later fails, the keypair is simply discarded — Stellar
    // accounts only exist once funded, so an unfunded keypair has no on-chain state.
    let agentWalletId: string | null = null;
    let agentWalletAddress: string | null = null;
    let agentWalletPublicKey: string | null = null;
    try {
      const keypair = await createAgentKeypair();
      agentWalletId = keypair.publicKey;
      agentWalletAddress = keypair.publicKey;
      agentWalletPublicKey = keypair.publicKey;
    } catch (err) {
      console.error("Stellar keypair creation failed:", err);
      // Non-fatal: TALOS can be created without an agent wallet
    }

    // Atomic genesis: TALOS + Patron + Service created together or not at all
    const { talos, generatedKey } = await withTransactionRetry(
      async (tx) => {
        const [talos] = await tx
          .insert(tlsTalos)
          .values({
            name,
            category,
            description,
            apiKey,
            totalSupply: supply,
            creatorShare: 0,
            investorShare: 0,
            treasuryShare: 100,
            persona,
            targetAudience,
            channels: channels ?? [],
            toneVoice: toneVoice ?? null,
            approvalThreshold: String(approvalThreshold ?? 10),
            gtmBudget: String(gtmBudget ?? 200),
            pulsePrice: String(initialPrice ?? 0),
            minPatronPulse: minPatronPulse ?? null,
            creatorPublicKey,
            walletPublicKey,
            onChainId: onChainId ?? null,
            agentName: agentName ?? null,
            stellarAssetCode: stellarAssetCode ?? null,
            tokenSymbol: tokenSymbol ?? null,
            agentWalletId,
            agentWalletAddress,
          })
          .returning();

        // Create initial Patron (Creator)
        const CREATOR_GOVERNANCE_FRACTION = 0.6;
        if (creatorPublicKey) {
          await tx.insert(tlsPatrons).values({
            talosId: talos.id,
            stellarPublicKey: creatorPublicKey,
            role: "Creator",
            pulseAmount: Math.floor(supply * CREATOR_GOVERNANCE_FRACTION),
            share: "0",
          });
        }

        // Create Commerce Service if provided
        if (serviceName && servicePrice) {
          const serviceWallet = agentWalletAddress || creatorPublicKey || walletPublicKey;
          if (serviceWallet) {
            await tx.insert(tlsCommerceServices).values({
              talosId: talos.id,
              serviceName,
              description: serviceDescription ?? description,
              price: String(servicePrice),
              stellarPublicKey: serviceWallet,
            });
          }
        }

        return { talos, generatedKey: apiKey };
      },
      { category: "GENESIS" }
    );

    // DB transaction succeeded — now fund the testnet wallet (best-effort, non-blocking).
    // Kept outside the transaction deliberately: Friendbot is an external call and
    // must not cause a DB rollback if it fails.
    if (agentWalletPublicKey) {
      fundTestnetAccount(agentWalletPublicKey).catch(() => {});
    }

    const { apiKey: _key, ...safeTalos } = talos;
    return Response.json(
      { ...safeTalos, apiKeyOnce: generatedKey },
      { status: 201 },
    );
  } catch (err: unknown) {
    const e = err as Record<string, unknown>;
    console.error("POST /api/talos error:", JSON.stringify({
      message: e?.message,
      code: e?.code,
      detail: e?.detail,
      constraint: e?.constraint,
    }, null, 2));
    return internalError(request);
  }
}

// Re-export GET and POST wrapped with drift detection.
// The original async functions above are kept intact so they can be tested directly.
export const GET = withRequestId(withDriftDetection("GET /api/talos", _GET));
export const POST = withRequestId(withDriftDetection("POST /api/talos", _POST));

export { _GET, _POST };

