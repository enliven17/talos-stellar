import { createHash } from "crypto";
import {
  isRequestSignatureEnforced,
  verifyRequestSignature,
} from "./request-signature";

/**
 * Request-path wiring for `talos-request-v1` signature enforcement.
 *
 * `proxy.ts` calls this for every API request. It is a no-op (and never
 * touches the database) unless the route is listed in
 * `TALOS_REQUEST_SIGNATURE_ROUTES`, so existing API-key clients keep
 * working until an operator opts a route in.
 *
 * When enforcement is on, the signature key ID is bound to the
 * authenticated caller: the Bearer API key resolves to its TALOS record
 * (scoped key first, then the legacy key, mirroring `resolveTalosFromRequest`
 * in `lib/auth.ts`), and `X-Talos-Key-Id` must equal one of the Stellar
 * public keys registered on that record. A self-generated keypair that is
 * not registered for the caller is rejected as `signature_unknown_key`,
 * and a request with no Bearer API key has no registered keys at all.
 */

export interface RequestSignatureGuardDeps {
  /** Environment override for tests. */
  env?: Record<string, string | undefined>;
  /** Path used for the enforcement route match (version prefix stripped). */
  pathname?: string;
  /**
   * Registered Stellar public keys for the caller authenticated by this
   * request. Injectable for tests; defaults to the database lookup below.
   */
  lookupCallerKeys?: (request: Request) => Promise<string[]>;
  /** Clock override for tests. */
  now?: () => number;
}

function bearerToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  return token || null;
}

interface TalosKeyColumns {
  walletPublicKey: string | null;
  creatorPublicKey: string | null;
  agentWalletId: string | null;
  agentWalletAddress: string | null;
}

function registeredKeys(talos: TalosKeyColumns): string[] {
  return [
    talos.walletPublicKey,
    talos.creatorPublicKey,
    talos.agentWalletId,
    talos.agentWalletAddress,
  ].filter((key): key is string => Boolean(key));
}

/**
 * Default caller lookup. The database modules are imported lazily so the
 * proxy bundle and the enforcement-off path never load them, and requests
 * without a Bearer token skip the database entirely.
 */
async function lookupCallerKeysFromDb(request: Request): Promise<string[]> {
  const token = bearerToken(request);
  if (!token) return [];

  const [{ db }, { tlsApiKeys, tlsTalos }, { and, eq }] = await Promise.all([
    import("@/db"),
    import("@/db/schema"),
    import("drizzle-orm"),
  ]);

  const keyColumns = {
    walletPublicKey: tlsTalos.walletPublicKey,
    creatorPublicKey: tlsTalos.creatorPublicKey,
    agentWalletId: tlsTalos.agentWalletId,
    agentWalletAddress: tlsTalos.agentWalletAddress,
  };

  // 1. Scoped API key: hash lookup, must be active and unexpired.
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const scoped = await db
    .select({ ...keyColumns, expiresAt: tlsApiKeys.expiresAt })
    .from(tlsApiKeys)
    .innerJoin(tlsTalos, eq(tlsApiKeys.talosId, tlsTalos.id))
    .where(
      and(eq(tlsApiKeys.keyHash, tokenHash), eq(tlsApiKeys.status, "active")),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (scoped) {
    if (scoped.expiresAt && scoped.expiresAt < new Date()) return [];
    return registeredKeys(scoped);
  }

  // 2. Legacy API key stored on the TALOS record itself.
  const legacy = await db
    .select(keyColumns)
    .from(tlsTalos)
    .where(eq(tlsTalos.apiKey, token))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return legacy ? registeredKeys(legacy) : [];
}

/**
 * Enforce the request signature for this request when its route is opted
 * in. Returns the 401 rejection response, or null when the request may
 * proceed (enforcement off, or signature valid for a registered key).
 */
export async function enforceRequestSignature(
  request: Request,
  deps: RequestSignatureGuardDeps = {},
): Promise<Response | null> {
  const env = deps.env ?? process.env;
  const pathname = deps.pathname ?? new URL(request.url).pathname;
  if (!isRequestSignatureEnforced(pathname, env)) return null;

  const lookup = deps.lookupCallerKeys ?? lookupCallerKeysFromDb;
  let callerKeys: Promise<string[]> | null = null;

  const result = await verifyRequestSignature(request, {
    enabled: true,
    env,
    pathname,
    now: deps.now,
    resolvePublicKey: async (keyId) => {
      callerKeys ??= lookup(request);
      const keys = await callerKeys;
      return keys.includes(keyId) ? keyId : null;
    },
  });
  return result.ok ? null : result.response;
}
