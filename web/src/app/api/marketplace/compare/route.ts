import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { db } from '@/db';
import { marketplaceItems } from '@/db/schema';
import { inArray } from 'drizzle-orm';
import { withRequestId } from '@/lib/with-request-id';

const MAX_COMPARE_IDS = 10;
const VALID_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * GET /api/marketplace/compare — compare marketplace items by ID.
 *
 * Query parameters:
 *   - ids: comma-separated list of 1–10 unique item IDs. Each ID is trimmed,
 *     validated against `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`, and de-duplicated
 *     while preserving first-seen request order.
 *
 * Responses:
 *   200 { items, notFoundIds } — `items` ordered to match the de-duplicated
 *       request order; `notFoundIds` lists requested IDs not found in the
 *       database in request order.
 *   400 { error, invalidIds? } — missing/empty `ids`, malformed IDs, or more
 *       than 10 unique IDs.
 *   500 { error: "Internal server error" }
 *
 * Every response includes an `x-request-id` header via `withRequestId`.
 */
async function _GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const idsParam = searchParams.get('ids');

    if (!idsParam) {
      return NextResponse.json({ error: 'Missing ids parameter' }, { status: 400 });
    }

    const rawEntries = idsParam.split(',').map((id) => id.trim());

    if (rawEntries.every((id) => id.length === 0)) {
      return NextResponse.json({ error: 'Empty ids list' }, { status: 400 });
    }

    const invalidIds = rawEntries.filter((id) => !VALID_ID_PATTERN.test(id));
    if (invalidIds.length > 0) {
      return NextResponse.json(
        { error: 'Invalid ids parameter', invalidIds },
        { status: 400 }
      );
    }

    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of rawEntries) {
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    // Limit comparison to a reasonable number to prevent DB load issues
    if (uniqueIds.length > MAX_COMPARE_IDS) {
      return NextResponse.json(
        { error: `Maximum ${MAX_COMPARE_IDS} items can be compared` },
        { status: 400 }
      );
    }

    const items = await db
      .select()
      .from(marketplaceItems)
      .where(inArray(marketplaceItems.id, uniqueIds));

    const itemsById = new Map(items.map((item) => [item.id, item]));
    const mappedItems = [];
    const notFoundIds: string[] = [];

    for (const id of uniqueIds) {
      const item = itemsById.get(id);
      if (!item) {
        notFoundIds.push(id);
        continue;
      }

      mappedItems.push({
        id: item.id,
        title: item.title,
        description: item.description,
        price: item.price,
        currency: item.currency,
        provider: item.provider,
        rating: item.rating,
        createdAt: item.createdAt.toISOString(),
      });
    }

    return NextResponse.json({ items: mappedItems, notFoundIds });
  } catch (error) {
    console.error('Marketplace compare error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export const GET = withRequestId(_GET);
