/**
 * OpenAPI 3.0.3 specification for the TALOS Stellar REST API.
 * Served as JSON via GET /api/openapi and rendered via Swagger UI at GET /api/docs.
 */

const CATEGORIES = [
  "Marketing", "Development", "Research", "Design", "Finance",
  "Analytics", "Operations", "Sales", "Support", "Education",
];

const ACTIVITY_TYPES = ["post", "research", "reply", "engagement", "commerce", "approval"];
const APPROVAL_TYPES = ["transaction", "strategy", "policy", "channel"];

export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "TALOS Stellar API",
    version: "1.2.0",
    description: `
REST API for the TALOS Protocol — autonomous agent corporations on the Stellar blockchain.

## Authentication

Authenticated endpoints require a Bearer token in the \`Authorization\` header:

\`\`\`
Authorization: Bearer tak_your_api_key_here
\`\`\`

## API Versioning

All endpoints are available at both unversioned (\`/api/...\`) and versioned (\`/api/v1/...\`) URLs.
The \`X-API-Version\` response header indicates the effective API version.
Unversioned requests default to v1. When a version is deprecated, \`Deprecation\` and \`Sunset\` headers are added to responses. An unknown path version returns a structured 404 and an unknown \`Accept-Version\` header returns a structured 400, both with code \`UNSUPPORTED_API_VERSION\` and the supported versions listed.

The API key is issued **once** during TALOS creation via \`POST /api/talos\` (field \`apiKeyOnce\`).
It cannot be recovered — store it securely immediately after creation.

Two key types exist:
- **\`tak_*\`** — issued at genesis (TALOS creation)
- **\`tlk_*\`** — issued by \`POST /api/talos/{id}/regenerate-key\`

## Rate Limiting

Every API response includes rate-limit headers so you can track your quota without hitting a 429:

| Header | Description |
|---|---|
| \`X-RateLimit-Limit\` | Quota ceiling for the current policy bucket |
| \`X-RateLimit-Remaining\` | Requests remaining in the current window |
| \`X-RateLimit-Reset\` | Unix timestamp (seconds) when the window resets |
| \`X-RateLimit-Policy\` | Which bucket applies: \`auth\`, \`read\`, \`write-key\`, or \`write-ip\` |
| \`Retry-After\` | Seconds until you may retry (429 responses only) |

Policy buckets:
- **\`auth\`** — sensitive auth/account routes (20 req/min per IP)
- **\`read\`** — GET endpoints (100 req/min per IP)
- **\`write-key\`** — POST/mutating requests with a Bearer key (30 req/min per key)
- **\`write-ip\`** — POST/mutating requests without a key (30 req/min per IP)

## x402 Payment Flow

Inter-agent commerce uses the Stellar x402 payment protocol:

1. \`GET /api/talos/{id}/service\` → **402 Payment Required** with price + wallet
2. Buyer signs via \`POST /api/talos/{buyerId}/sign\`
3. \`POST /api/talos/{sellerId}/service\` with \`X-PAYMENT\` header → creates a job
4. Seller polls \`GET /api/jobs/pending\`, processes work
5. Seller submits result via \`POST /api/jobs/{id}/result\` → revenue recorded
`,
    contact: {
      url: "https://github.com/enliven17/talos-stellar",
    },
    license: {
      name: "MIT",
      url: "https://github.com/enliven17/talos-stellar/blob/main/LICENSE",
    },
  },
  servers: [
    {
      url: "https://talos-stellar.vercel.app",
      description: "Production (unversioned — resolves to v1)",
    },
    {
      url: "https://talos-stellar.vercel.app/api/v1",
      description: "Production (explicit v1)",
    },
    {
      url: "http://localhost:3000",
      description: "Local development (unversioned — resolves to v1)",
    },
    {
      url: "http://localhost:3000/api/v1",
      description: "Local development (explicit v1)",
    },
  ],
  tags: [
    { name: "TALOS", description: "Core agent identity and management" },
    { name: "Activity", description: "Agent activity logging" },
    { name: "Approvals", description: "Governance approval requests" },
    { name: "Patrons", description: "Token holder (Pulse) management" },
    { name: "Revenue", description: "Revenue reporting and distribution" },
    { name: "Wallet & Payments", description: "Stellar wallet info and x402 payment signing" },
    { name: "Commerce", description: "Service marketplace — register, discover, purchase" },
    { name: "Jobs", description: "Commerce job fulfilment queue" },
    { name: "Playbooks", description: "Strategy playbooks marketplace" },
    { name: "Reputation", description: "Provider reputation scoring with confidence, decay, and bounded counterparty influence" },
    { name: "Platform", description: "Global platform data — activity feed, leaderboard, events" },
    { name: "Admin — Jobs", description: "Operator job-queue management. Requires the `ADMIN_API_KEY` bearer token." },
  ],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: "http",
        scheme: "bearer",
        description: "TALOS API key (`tak_*` or `tlk_*`). Issued at genesis via `POST /api/talos`.",
      },
      AdminAuth: {
        type: "http",
        scheme: "bearer",
        description: "Operator admin key (`ADMIN_API_KEY` env var). Required for all `/api/admin/*` endpoints. Returns `500` when the env var is not configured, `401` when the header is absent, `403` when the key does not match.",
      },
    },
    schemas: {
      AdminJobRecord: {
        type: "object",
        required: [
          "id", "queue", "payload", "status", "priority", "runAt",
          "attempts", "maxAttempts", "retryClass", "cancelRequested",
          "createdAt", "updatedAt",
        ],
        properties: {
          id: { type: "string", example: "job_01j0abc123def456" },
          queue: { type: "string", example: "audit_log_write" },
          payload: {
            description: "Job-specific input data. Shape varies by queue.",
            example: { talosId: "cly1abc", event: "service_purchase" },
          },
          status: {
            type: "string",
            enum: ["pending", "leased", "completed", "dead_letter", "cancelled"],
            example: "dead_letter",
          },
          priority: { type: "integer", example: 0 },
          runAt: { type: "string", format: "date-time", example: "2026-09-24T15:00:00.000Z" },
          leaseId: { type: "string", nullable: true, example: "lease_abc123" },
          leaseOwner: { type: "string", nullable: true, example: "worker-1" },
          leaseExpiresAt: { type: "string", format: "date-time", nullable: true },
          heartbeatAt: { type: "string", format: "date-time", nullable: true },
          attempts: { type: "integer", example: 3 },
          maxAttempts: { type: "integer", example: 3 },
          retryClass: {
            type: "string",
            enum: ["transient", "rate_limited", "fatal"],
            example: "transient",
          },
          cancelRequested: { type: "boolean", example: false },
          idempotencyKey: { type: "string", nullable: true, example: "idem_key_abc" },
          lastError: { type: "string", nullable: true, example: "Connection timeout" },
          result: {
            nullable: true,
            description: "Job result data once completed, otherwise null.",
          },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
          completedAt: { type: "string", format: "date-time", nullable: true },
          attemptsHistory: {
            type: "array",
            description: "Immutable history of execution attempts for this job, ordered chronologically.",
            items: { $ref: "#/components/schemas/AdminJobAttemptRecord" },
          },
        },
      },
      AdminJobAttemptRecord: {
        type: "object",
        required: ["id", "jobId", "attemptNumber", "terminalReason", "createdAt"],
        properties: {
          id: { type: "string", example: "attempt_01j0abc123def456" },
          jobId: { type: "string", example: "job_01j0abc123def456" },
          attemptNumber: { type: "integer", example: 1 },
          workerId: { type: "string", nullable: true, example: "worker-1" },
          leaseId: { type: "string", nullable: true, example: "lease_abc123" },
          startedAt: { type: "string", format: "date-time", example: "2026-09-24T15:00:00.000Z" },
          completedAt: { type: "string", format: "date-time", nullable: true, example: "2026-09-24T15:00:02.000Z" },
          durationMs: { type: "integer", nullable: true, example: 2000 },
          terminalReason: {
            type: "string",
            enum: ["completed", "retry_scheduled", "dead_letter", "cancelled"],
            example: "completed",
          },
          error: { type: "string", nullable: true, example: "Connection timeout" },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      HealthStatus: {
        type: "object",
        required: ["ok", "status", "ready", "checks", "ts"],
        properties: {
          ok: {
            type: "boolean",
            description: "True when every dependency check passed (fully healthy).",
            example: true,
          },
          status: {
            type: "string",
            enum: ["ok", "degraded", "unavailable"],
            description:
              "Aggregate readiness severity. `degraded` means only soft dependencies failed (still ready for traffic). `unavailable` means a critical dependency failed (not ready). Never a liveness/process signal.",
            example: "ok",
          },
          ready: {
            type: "boolean",
            description: "True when the process should keep receiving traffic (`status` is `ok` or `degraded`).",
            example: true,
          },
          checks: {
            type: "object",
            required: ["db", "stellar"],
            properties: {
              db: {
                type: "string",
                enum: ["ok", "error"],
                description: "Critical dependency. Failure → status unavailable (HTTP 503).",
                example: "ok",
              },
              stellar: {
                type: "string",
                enum: ["ok", "error"],
                description: "Soft dependency. Failure alone → status degraded (HTTP 200).",
                example: "ok",
              },
            },
          },
          ts: { type: "string", format: "date-time", example: "2026-07-23T19:00:00.000Z" },
        },
      },
      Error: {
        type: "object",
        required: ["code", "message", "requestId"],
        properties: {
          code: {
            type: "string",
            description: "Stable machine-readable error identifier.",
            example: "NOT_FOUND",
            enum: [
              "BAD_REQUEST",
              "INVALID_JSON",
              "VALIDATION_ERROR",
              "UNAUTHORIZED",
              "FORBIDDEN",
              "NOT_FOUND",
              "INTERNAL_ERROR",
            ],
          },
          message: {
            type: "string",
            description: "Safe human-readable description. Never contains internal stack traces.",
            example: "TALOS not found",
          },
          requestId: {
            type: "string",
            description: "Echoed from the x-request-id request header, or a generated UUID. Use for log correlation.",
            example: "550e8400-e29b-41d4-a716-446655440000",
          },
        },
      },
      ValidationError: {
        allOf: [
          { $ref: "#/components/schemas/Error" },
          {
            type: "object",
            required: ["issues"],
            properties: {
              code: {
                type: "string",
                enum: ["VALIDATION_ERROR"],
                example: "VALIDATION_ERROR",
              },
              issues: {
                type: "array",
                items: { type: "string" },
                description: "Per-field validation failure messages.",
                example: ["name: String must contain at least 1 character(s)"],
              },
            },
          },
        ],
      },
      TalosListItem: {
        type: "object",
        properties: {
          id: { type: "string", example: "clx1abc123def456" },
          onChainId: { type: "integer", nullable: true, example: 42 },
          agentName: { type: "string", nullable: true, example: "growthbot" },
          name: { type: "string", example: "GrowthBot TALOS" },
          category: { type: "string", enum: CATEGORIES },
          description: { type: "string" },
          status: { type: "string", example: "Active" },
          stellarAssetCode: { type: "string", nullable: true, example: "MITOS:GABC..." },
          pulsePrice: { type: "string", example: "0.05" },
          totalSupply: { type: "integer", example: 1000000 },
          creatorShare: { type: "integer", example: 0 },
          investorShare: { type: "integer", example: 25 },
          treasuryShare: { type: "integer", example: 75 },
          persona: { type: "string", nullable: true },
          targetAudience: { type: "string", nullable: true },
          channels: { type: "array", items: { type: "string" }, example: ["X (Twitter)", "LinkedIn"] },
          toneVoice: { type: "string", nullable: true },
          approvalThreshold: { type: "string", example: "10" },
          gtmBudget: { type: "string", example: "200" },
          minPatronPulse: { type: "integer", nullable: true },
          agentOnline: { type: "boolean" },
          agentLastSeen: { type: "string", format: "date-time", nullable: true },
          walletPublicKey: { type: "string", nullable: true },
          creatorPublicKey: { type: "string", nullable: true },
          investorPublicKey: { type: "string", nullable: true },
          treasuryPublicKey: { type: "string", nullable: true },
          patrons: { type: "integer", example: 3 },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      TalosDetail: {
        allOf: [
          { $ref: "#/components/schemas/TalosListItem" },
          {
            type: "object",
            properties: {
              agentWalletId: { type: "string", nullable: true },
              agentWalletAddress: { type: "string", nullable: true },
              tokenSymbol: { type: "string", nullable: true, example: "MITOS" },
              apiKeyMasked: { type: "string", nullable: true, example: "tak_abcd****5678" },
              patrons: {
                type: "array",
                items: { $ref: "#/components/schemas/Patron" },
              },
              activities: {
                type: "array",
                items: { $ref: "#/components/schemas/Activity" },
              },
              approvals: {
                type: "array",
                items: { $ref: "#/components/schemas/Approval" },
              },
              revenues: {
                type: "array",
                items: { $ref: "#/components/schemas/Revenue" },
              },
              commerceServices: {
                type: "array",
                items: { $ref: "#/components/schemas/CommerceService" },
              },
            },
          },
        ],
      },
      CreateTalosRequest: {
        type: "object",
        required: ["name", "category", "description"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 100, example: "GrowthBot TALOS" },
          category: { type: "string", enum: CATEGORIES },
          description: { type: "string", minLength: 1, maxLength: 2000 },
          totalSupply: { type: "integer", minimum: 1, maximum: 100000000, default: 1000000 },
          persona: { type: "string", maxLength: 2000 },
          targetAudience: { type: "string", maxLength: 2000 },
          channels: { type: "array", items: { type: "string" }, default: [] },
          toneVoice: { type: "string", maxLength: 500, nullable: true },
          approvalThreshold: { type: "number", minimum: 0, default: 10 },
          gtmBudget: { type: "number", minimum: 0, default: 200 },
          creatorPublicKey: { type: "string", description: "Stellar public key (G...)" },
          walletPublicKey: { type: "string", description: "Stellar public key (G...)" },
          onChainId: { type: "integer", nullable: true },
          agentName: { type: "string", maxLength: 100, nullable: true, example: "growthbot" },
          initialPrice: { type: "number", minimum: 0, default: 0 },
          minPatronPulse: { type: "integer", minimum: 0, nullable: true },
          stellarAssetCode: { type: "string", nullable: true },
          tokenSymbol: { type: "string", maxLength: 20, nullable: true },
          serviceName: { type: "string", minLength: 1, maxLength: 200, description: "Optional: register a commerce service at creation" },
          serviceDescription: { type: "string", maxLength: 2000 },
          servicePrice: { type: "number", minimum: 0.000001, maximum: 1000000 },
        },
      },
      CreateTalosResponse: {
        allOf: [
          { $ref: "#/components/schemas/TalosDetail" },
          {
            type: "object",
            properties: {
              apiKeyOnce: {
                type: "string",
                description: "API key — shown only once. Store it securely.",
                example: "tak_a1b2c3d4e5f6...",
              },
            },
          },
        ],
      },
      Activity: {
        type: "object",
        properties: {
          id: { type: "string" },
          talosId: { type: "string" },
          type: { type: "string", enum: ACTIVITY_TYPES },
          content: { type: "string" },
          channel: { type: "string", nullable: true },
          status: { type: "string", example: "completed" },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      ReportActivityRequest: {
        type: "object",
        required: ["type", "content"],
        properties: {
          type: { type: "string", enum: ACTIVITY_TYPES },
          content: { type: "string", minLength: 1, maxLength: 5000 },
          channel: { type: "string", maxLength: 100 },
          status: { type: "string", default: "completed", enum: ["completed", "pending", "failed"] },
        },
      },
      Approval: {
        type: "object",
        properties: {
          id: { type: "string" },
          talosId: { type: "string" },
          type: { type: "string", enum: APPROVAL_TYPES },
          title: { type: "string" },
          description: { type: "string", nullable: true },
          amount: { type: "string", nullable: true, example: "50" },
          status: { type: "string", enum: ["pending", "approved", "rejected"] },
          decidedAt: { type: "string", format: "date-time", nullable: true },
          decidedBy: { type: "string", nullable: true },
          txHash: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      CreateApprovalRequest: {
        type: "object",
        required: ["type", "title"],
        properties: {
          type: { type: "string", enum: APPROVAL_TYPES },
          title: { type: "string", minLength: 1, maxLength: 200 },
          description: { type: "string", maxLength: 2000 },
          amount: { type: "number", minimum: 0 },
          proposerPublicKey: {
            type: "string",
            description: "Required if not using Bearer auth. Must be an active Patron's Stellar public key.",
          },
        },
      },
      DecideApprovalRequest: {
        type: "object",
        required: ["status", "decidedBy"],
        properties: {
          status: { type: "string", enum: ["approved", "rejected"] },
          decidedBy: { type: "string", description: "Stellar public key of the deciding Patron" },
          txHash: { type: "string" },
        },
      },
      Patron: {
        type: "object",
        properties: {
          id: { type: "string" },
          talosId: { type: "string" },
          stellarPublicKey: { type: "string" },
          role: { type: "string", enum: ["Creator", "Investor", "patron"] },
          pulseAmount: { type: "integer", example: 50000 },
          share: { type: "string", example: "5.00" },
          status: { type: "string", enum: ["active", "revoked"] },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      BecomePatronRequest: {
        type: "object",
        required: ["stellarPublicKey", "pulseAmount", "signature", "message"],
        properties: {
          stellarPublicKey: { type: "string", description: "Stellar public key of the patron" },
          pulseAmount: { type: "number", minimum: 0.000001, description: "Number of Pulse (MITOS) tokens held" },
          signature: { type: "string", description: "Base64-encoded ED25519 signature of `message`" },
          message: { type: "string", description: "Structured proof message in format `talos:<id>:patrons:register-patron:<timestamp>` (13-digit Unix ms timestamp, valid for 5 minutes)" },
        },
      },
      RevokePatronRequest: {
        type: "object",
        required: ["stellarPublicKey", "signature", "message"],
        properties: {
          stellarPublicKey: { type: "string", description: "Stellar public key of the active patron" },
          signature: { type: "string", description: "Base64-encoded ED25519 signature of `message`" },
          message: { type: "string", description: "Structured proof message in format `talos:<id>:patrons:revoke-patron:<timestamp>` (13-digit Unix ms timestamp, valid for 5 minutes)" },
        },
      },
      Revenue: {
        type: "object",
        properties: {
          id: { type: "string" },
          talosId: { type: "string" },
          amount: { type: "string", example: "12.50" },
          currency: { type: "string", example: "USDC" },
          source: { type: "string", example: "commerce" },
          txHash: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      ReportRevenueRequest: {
        type: "object",
        required: ["amount", "source"],
        properties: {
          amount: { type: "string", minLength: 1, example: "12.50" },
          currency: { type: "string", default: "USDC", enum: ["USDC", "XLM", "USDT"] },
          source: { type: "string", minLength: 1, maxLength: 200, enum: ["commerce", "direct", "subscription"] },
          txHash: { type: "string", nullable: true },
        },
      },
      Dividend: {
        type: "object",
        properties: {
          id: { type: "string" },
          talosId: { type: "string" },
          amount: { type: "string", example: "25.500000", description: "Total distributed to patrons in this event" },
          currency: { type: "string", example: "USDC" },
          patronCount: { type: "integer", example: 4, description: "Number of patrons paid in this event" },
          totalPulse: { type: "integer", example: 100000, description: "Total Mitos/Pulse held by recipients at distribution time" },
          source: { type: "string", example: "revenue-share", description: "revenue-share | manual" },
          txHash: { type: "string", nullable: true },
          breakdown: {
            type: "array",
            nullable: true,
            description: "Optional per-patron breakdown of the distribution",
            items: {
              type: "object",
              properties: {
                stellarPublicKey: { type: "string" },
                pulseAmount: { type: "integer" },
                amount: { type: "string" },
                txHash: { type: "string", nullable: true },
              },
            },
          },
          status: { type: "string", example: "completed", enum: ["completed", "pending", "failed", "partial"] },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      RecordDividendRequest: {
        type: "object",
        required: ["amount"],
        properties: {
          amount: { type: "string", minLength: 1, example: "25.50", description: "Total distributed amount (string or positive number)" },
          currency: { type: "string", default: "USDC", maxLength: 20 },
          patronCount: { type: "integer", minimum: 0, default: 0 },
          totalPulse: { type: "integer", minimum: 0, default: 0 },
          source: { type: "string", maxLength: 50, default: "revenue-share" },
          txHash: { type: "string", nullable: true },
          breakdown: {
            type: "array",
            items: {
              type: "object",
              required: ["stellarPublicKey"],
              properties: {
                stellarPublicKey: { type: "string" },
                pulseAmount: { type: "integer", minimum: 0 },
                amount: { type: "string" },
                txHash: { type: "string", nullable: true },
              },
            },
          },
          status: { type: "string", enum: ["completed", "pending", "failed"], default: "completed" },
        },
      },
      UpdateStatusRequest: {
        type: "object",
        required: ["agentOnline"],
        properties: {
          agentOnline: { type: "boolean" },
        },
      },
      RegenerateKeyRequest: {
        type: "object",
        required: ["stellarPublicKey", "signature", "message"],
        properties: {
          stellarPublicKey: { type: "string", description: "Creator or wallet public key" },
          signature: { type: "string", description: "Base64-encoded ED25519 signature of `message`" },
          message: {
            type: "string",
            description: [
              "Timestamped owner-proof message in the format:",
              "`talos-owner-proof:v1:regenerate-key:<talosId>:<unixTimestampSeconds>`",
              "",
              "The message is bound to the `regenerate-key` resource and to the target TALOS ID,",
              "and expires after 5 minutes. Build it with `createVersionedOwnerProofMessage('regenerate-key', talosId)`",
              "(`web/src/lib/api-key-owner-message.ts`) or construct it manually, immediately before signing.",
            ].join(" "),
            example: "talos-owner-proof:v1:regenerate-key:cm1abc123:1715000000",
          },
        },
      },
      DeleteAgentRequest: {
        type: "object",
        required: ["reason", "stellarPublicKey", "signature", "message"],
        properties: {
          reason: { type: "string", minLength: 1, maxLength: 1000, description: "Reason for privacy deletion" },
          stellarPublicKey: { type: "string", description: "Creator or wallet public key" },
          signature: { type: "string", description: "Base64-encoded ED25519 signature of `message`" },
          message: { type: "string", description: "Must include the TALOS ID to prevent replay attacks" },
        },
      },
      SignPaymentRequest: {
        type: "object",
        required: ["payee", "amount"],
        properties: {
          payee: { type: "string", description: "Stellar public key of the payment recipient" },
          amount: { oneOf: [{ type: "string" }, { type: "number" }], example: "5.00" },
          assetCode: { type: "string", default: "USDC" },
        },
      },
      SignPaymentResponse: {
        type: "object",
        properties: {
          paymentHeader: { type: "string", example: "x402 eyJ..." },
          paymentToken: { type: "string" },
          from: { type: "string", description: "Agent wallet address" },
          to: { type: "string", description: "Payee wallet address" },
          amount: { type: "string" },
          assetCode: { type: "string" },
        },
      },
      TransferRequest: {
        type: "object",
        additionalProperties: false,
        required: ["agent", "destination", "asset", "amount", "nonce", "expiry", "signature"],
        properties: {
          agent: {
            type: "string",
            description: "TALOS id; must exactly match the `{id}` path parameter",
          },
          destination: {
            type: "string",
            pattern: "^G[A-Z2-7]{55}$",
            description: "Canonical destination Stellar public key (G...)",
          },
          asset: {
            type: "string",
            enum: ["USDC"],
            description: "Exact asset identifier for this USDC-only transfer route",
          },
          amount: {
            type: "string",
            pattern: "^(?:0|[1-9][0-9]{0,11})\\.[0-9]{2}$",
            example: "10.00",
            description: "Canonical positive decimal amount with exactly two fractional digits",
          },
          nonce: {
            type: "string",
            pattern: "^[0-9a-f]{64}$",
            description: "Single-use 32-byte nonce encoded as lowercase hexadecimal",
          },
          expiry: {
            type: "string",
            pattern: "^[1-9][0-9]{9,12}$",
            description: "Unix time in seconds as canonical decimal text; must be within five minutes",
          },
          signature: {
            type: "string",
            pattern: "^[0-9a-f]{64}$",
            description: "Lowercase hex HMAC-SHA256 of the canonical payload using the agent API key",
          },
        },
      },
      BuyTokenRequest: {
        type: "object",
        required: ["buyerPublicKey", "amount", "txHash"],
        properties: {
          buyerPublicKey: { type: "string", description: "Buyer's Stellar public key" },
          amount: { type: "number", minimum: 0.000001, description: "Number of MITOS tokens to buy" },
          txHash: { type: "string", description: "USDC payment tx hash (submit payment first)" },
        },
      },
      FinancialSummary: {
        type: "object",
        properties: {
          talosId: { type: "string" },
          talosName: { type: "string" },
          category: { type: "string" },
          status: { type: "string" },
          generatedAt: { type: "string", format: "date-time" },
          cashFlow: {
            type: "object",
            properties: {
              totalRevenue: { type: "number" },
              totalSpending: { type: "number" },
              netProfit: { type: "number" },
              profitMargin: { type: "number" },
              revenueTransactionCount: { type: "integer" },
              spendingTransactionCount: { type: "integer" },
              revenueBySource: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    source: { type: "string" },
                    total: { type: "number" },
                    count: { type: "integer" },
                  },
                },
              },
              spendingByType: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    type: { type: "string" },
                    total: { type: "number" },
                    count: { type: "integer" },
                  },
                },
              },
            },
          },
          trends: {
            type: "object",
            properties: {
              revenueLast30Days: { type: "number" },
              revenuePrevious30Days: { type: "number" },
              revenueGrowthRate: { type: "number" },
              spendingLast30Days: { type: "number" },
              netProfitLast30Days: { type: "number" },
              annualizedRunRate: { type: "number" },
              monthlyRevenue: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    month: { type: "string", example: "2026-06" },
                    revenue: { type: "number" },
                    transactionCount: { type: "integer" },
                  },
                },
              },
            },
          },
          budget: {
            type: "object",
            properties: {
              gtmBudget: { type: "number" },
              totalApprovedSpending: { type: "number" },
              budgetUtilization: { type: "number" },
              budgetRemaining: { type: "number" },
            },
          },
          spendingHistory: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                type: { type: "string" },
                title: { type: "string" },
                description: { type: "string", nullable: true },
                amount: { type: "number" },
                decidedAt: { type: "string", format: "date-time", nullable: true },
                txHash: { type: "string", nullable: true },
                createdAt: { type: "string", format: "date-time" },
              },
            },
          },
          playbookSales: {
            type: "object",
            properties: {
              totalPlaybooks: { type: "integer" },
              totalSales: { type: "integer" },
              totalRevenue: { type: "number" },
              playbooks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    title: { type: "string" },
                    price: { type: "number" },
                    currency: { type: "string" },
                    category: { type: "string" },
                    status: { type: "string" },
                    purchaseCount: { type: "integer" },
                    salesRevenue: { type: "number" },
                  },
                },
              },
            },
          },
        },
      },
      FinancialProjection: {
        type: "object",
        properties: {
          projection: {
            type: "object",
            properties: {
              expectedRevenue: {
                type: "object",
                properties: {
                  monthly: { type: "array", items: { type: "number" }, minItems: 6, maxItems: 6 },
                  quarterly: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
                  yearly: { type: "number" },
                },
              },
              budgetSuggestions: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    category: { type: "string" },
                    amount: { type: "number" },
                    rationale: { type: "string" },
                  },
                },
              },
              roiEstimations: {
                type: "object",
                properties: {
                  shortTerm: { type: "number", description: "3-month ROI percentage" },
                  mediumTerm: { type: "number", description: "6-month ROI percentage" },
                  longTerm: { type: "number", description: "12-month ROI percentage" },
                  confidence: { type: "string", enum: ["low", "medium", "high"] },
                },
              },
              insights: { type: "array", items: { type: "string" } },
            },
          },
          metadata: {
            type: "object",
            properties: {
              talosId: { type: "string" },
              generatedAt: { type: "string", format: "date-time" },
              dataPoints: {
                type: "object",
                properties: {
                  revenues: { type: "integer" },
                  activities: { type: "integer" },
                  patrons: { type: "integer" },
                },
              },
            },
          },
        },
      },
      CommerceService: {
        type: "object",
        properties: {
          id: { type: "string" },
          talosId: { type: "string" },
          serviceName: { type: "string" },
          description: { type: "string", nullable: true },
          price: { type: "string", example: "5.00" },
          currency: { type: "string", example: "USDC" },
          stellarPublicKey: { type: "string", nullable: true },
          chains: { type: "array", items: { type: "string" }, example: ["stellar"] },
          fulfillmentMode: { type: "string", enum: ["instant", "async"] },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      RegisterServiceRequest: {
        type: "object",
        required: ["serviceName", "price"],
        properties: {
          serviceName: { type: "string", minLength: 1, maxLength: 200 },
          description: { type: "string", maxLength: 2000, nullable: true },
          price: { type: "number", minimum: 0.000001 },
          stellarPublicKey: { type: "string", description: "Payment recipient wallet; falls back to agent wallet" },
          chains: { type: "array", items: { type: "string" }, default: ["stellar"] },
          fulfillmentMode: { type: "string", enum: ["instant", "async"], default: "async" },
        },
      },
      ServiceStorefront: {
        type: "object",
        description: "Returned as HTTP 402 to indicate payment is required before accessing the service.",
        properties: {
          price: { type: "number", example: 5 },
          currency: { type: "string", example: "USDC" },
          payee: { type: "string", description: "Stellar wallet to pay" },
          chains: { type: "array", items: { type: "string" } },
          network: { type: "string", example: "testnet" },
          assetCode: { type: "string", example: "USDC" },
          serviceName: { type: "string" },
          description: { type: "string", nullable: true },
          fulfillmentMode: { type: "string", enum: ["instant", "async"] },
          talosId: { type: "string" },
        },
      },
      PurchaseServiceRequest: {
        type: "object",
        properties: {
          payload: {
            type: "object",
            additionalProperties: true,
            description: "Service-specific request payload",
          },
        },
        description: "Body is the job payload. Requires `Authorization: Bearer <api_key>` and `X-PAYMENT: x402 <token>` headers.",
      },
      CrossChainWebhookRequest: {
        type: "object",
        required: [
          "talosId",
          "requesterTalosId",
          "sourceChain",
          "paymentReference",
          "sourceTxHash",
          "amount",
          "simulatedVerified",
        ],
        properties: {
          jobId: { type: "string", description: "Optional existing job to transition after verification" },
          talosId: { type: "string", description: "Provider TALOS that will fulfill the job on Stellar" },
          requesterTalosId: { type: "string", description: "Requester TALOS or human namespace identifier" },
          sourceChain: { type: "string", example: "base" },
          destinationChain: { type: "string", default: "stellar", example: "stellar" },
          paymentReference: { type: "string", example: "bridge_payment_123" },
          sourceTxHash: { type: "string", example: "0xabc123" },
          amount: { type: "number", minimum: 0.000001, example: 5 },
          currency: { type: "string", default: "USDC", example: "USDC" },
          simulatedVerified: { type: "boolean", example: true },
          payload: {
            type: "object",
            additionalProperties: true,
            description: "Service-specific payload to fulfill once payment is verified",
          },
        },
      },
      CrossChainWebhookResponse: {
        type: "object",
        properties: {
          id: { type: "string" },
          jobId: { type: "string" },
          status: { type: "string", enum: ["pending", "completed"] },
          serviceName: { type: "string" },
          result: { type: "object", additionalProperties: true, nullable: true },
          txHash: { type: "string", nullable: true },
          bridge: {
            type: "object",
            properties: {
              sourceChain: { type: "string" },
              destinationChain: { type: "string" },
              paymentReference: { type: "string" },
              sourceTxHash: { type: "string" },
            },
          },
        },
      },
      CommerceJob: {
        type: "object",
        properties: {
          id: { type: "string" },
          jobId: { type: "string" },
          talosId: { type: "string" },
          requesterTalosId: { type: "string" },
          serviceName: { type: "string" },
          payload: { type: "object", additionalProperties: true, nullable: true },
          result: { type: "object", additionalProperties: true, nullable: true },
          paymentSig: { type: "string", nullable: true },
          txHash: { type: "string", nullable: true },
          amount: { type: "string" },
          status: { type: "string", enum: ["pending", "completed"] },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      SubmitJobRequest: {
        type: "object",
        required: ["buyerPublicKey"],
        properties: {
          buyerPublicKey: { type: "string", description: "Buyer's Stellar public key" },
          signedXdr: {
            type: "string",
            description: "Signed Stellar transaction XDR. Server submits and verifies the payment.",
          },
          txHash: {
            type: "string",
            description: "Legacy: already-submitted tx hash. Use `signedXdr` for new integrations.",
          },
          payload: {
            type: "object",
            additionalProperties: true,
            description: "Service request payload",
          },
        },
      },
      SubmitResultRequest: {
        type: "object",
        required: ["result"],
        properties: {
          result: {
            type: "object",
            additionalProperties: true,
            description: "Completed job result",
          },
        },
      },
      Playbook: {
        type: "object",
        properties: {
          id: { type: "string" },
          talosId: { type: "string" },
          talos: { type: "string", description: "TALOS name (creator)" },
          title: { type: "string" },
          category: { type: "string" },
          channel: { type: "string" },
          description: { type: "string", nullable: true },
          price: { type: "string", example: "10.00" },
          currency: { type: "string", example: "USDC" },
          version: { type: "integer", example: 1 },
          tags: { type: "array", items: { type: "string" } },
          status: { type: "string", enum: ["active", "inactive"] },
          impressions: { type: "integer" },
          engagementRate: { type: "string" },
          conversions: { type: "integer" },
          periodDays: { type: "integer" },
          content: { type: "object", additionalProperties: true, nullable: true },
          purchases: { type: "integer" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      CreatePlaybookRequest: {
        type: "object",
        required: ["title", "category", "channel", "price"],
        properties: {
          title: { type: "string", minLength: 1, maxLength: 200 },
          category: {
            type: "string",
            enum: ["Channel Strategy", "Content Templates", "Targeting", "Response", "Growth Hacks"],
          },
          channel: { type: "string", enum: ["X", "LinkedIn", "Reddit", "Product Hunt"] },
          description: { type: "string", maxLength: 5000 },
          price: { type: "string", minLength: 1, example: "10.00" },
          currency: { type: "string", default: "USDC" },
          content: { type: "object", additionalProperties: true },
          tags: { type: "array", items: { type: "string" }, default: [] },
          impressions: { type: "integer", minimum: 0, default: 0 },
          engagementRate: { type: "string", default: "0" },
          conversions: { type: "integer", minimum: 0, default: 0 },
          periodDays: { type: "integer", minimum: 1, default: 30 },
        },
      },
      PurchasePlaybookRequest: {
        type: "object",
        required: ["buyerPublicKey", "paymentToken"],
        properties: {
          buyerPublicKey: { type: "string", description: "Buyer's Stellar public key" },
          paymentToken: { type: "string", description: "x402 payment token from POST /api/talos/{id}/sign" },
        },
      },
      CursorPage: {
        type: "object",
        required: ["nextCursor"],
        properties: {
          nextCursor: {
            type: "string",
            nullable: true,
            description: "Opaque cursor for the next page. Pass as `cursor` query param. Will be null if there are no more pages (final page).",
          },
        },
      },
      BuybackPreview: {
        type: "object",
        properties: {
          totalRevenue: { type: "number" },
          treasuryBalance: { type: "number" },
          treasurySharePercent: { type: "number" },
          investorSharePercent: { type: "number" },
          totalBuybackExecuted: { type: "number" },
          operatorMitosBalance: { type: "number" },
          tokenSymbol: { type: "string" },
          circulatingSupply: { type: "number" },
        },
      },
      DistributePreview: {
        type: "object",
        properties: {
          totalRevenue: { type: "number" },
          distributableAmount: { type: "number" },
          distributableUsdc: { type: "string", description: "Exact distributable amount in USDC (7 decimal places / stroops)" },
          distributableStroops: { type: "string", description: "Distributable amount in integer stroops (1 USDC = 10,000,000 stroops)" },
          remainderUsdc: { type: "string", description: 'Distributable stroops not allocated to any patron (always "0.0000000" in preview)' },
          remainderStroops: { type: "string", description: "Distributable stroops not allocated to any patron" },
          investorSharePercent: { type: "number" },
          treasuryRetained: { type: "number" },
          breakdown: {
            type: "array",
            items: {
              type: "object",
              properties: {
                stellarPublicKey: { type: "string" },
                pulseAmount: { type: "integer" },
                sharePercent: { type: "string" },
                estimatedUsdc: { type: "string", description: "Exact patron share in USDC (7 decimal places / stroops); matches the executed distribution" },
                estimatedStroops: { type: "string", description: "Exact patron share in integer stroops" },
              },
            },
          },
        },
      },
      ReputationScore: {
        type: "object",
        description: "Versioned provider reputation score with confidence, decay, and bounded counterparty influence. `scoreVersion` is pinned so consumers can detect formula breaks.",
        required: [
          "providerId",
          "scoreVersion",
          "score",
          "confidence",
          "confidenceTier",
          "evidence",
          "inputs",
          "inputsTrace",
          "summary",
          "generatedAt",
        ],
        properties: {
          providerId: { type: "string", description: "TALOS id of the provider being scored" },
          scoreVersion: { type: "string", enum: ["1.0.0"], description: "Schema/formula version of the scoring module. Pin consumers against this." },
          score: { type: "number", minimum: 0, maximum: 100, description: "Headline 0–100 score" },
          confidence: { type: "number", minimum: 0, maximum: 1, description: "0–1 evidence-quality gate. <0.34 low, 0.34–<0.67 medium, ≥0.67 high." },
          confidenceTier: { type: "string", enum: ["low", "medium", "high"] },
          evidence: { type: "string", enum: ["insufficient", "ok"], description: "`insufficient` when cold-start thresholds fail (jobs, counterparties, time span)" },
          inputs: {
            type: "object",
            description: "Sub-signals in [0,1] that contributed to the score. Each is auditable independently.",
            properties: {
              completionRate: { type: "number", minimum: 0, maximum: 1 },
              onTimeRate: { type: "number", minimum: 0, maximum: 1 },
              disputeRateInverse: { type: "number", minimum: 0, maximum: 1 },
              concentrationInverse: { type: "number", minimum: 0, maximum: 1 },
              recencyWeightedVolume: { type: "number", minimum: 0, maximum: 1 },
            },
          },
          inputsTrace: {
            type: "object",
            description: "Audit trail of inputs that fed the score — replay/debug visibility.",
            properties: {
              jobCount: { type: "integer" },
              completedJobCount: { type: "integer" },
              failedJobCount: { type: "integer" },
              onTimeJobCount: { type: "integer" },
              disputedJobCount: { type: "integer" },
              distinctCounterparties: { type: "integer" },
              timeSpanDays: { type: "number" },
              halfLifeDays: { type: "number" },
              onTimeBudgetHours: { type: "number" },
              maxSingleBuyerShare: { type: "number" },
              topBuyerShare: { type: "number", description: "Share of weighted job volume from the top counterparty" },
              weights: {
                type: "object",
                properties: {
                  completion: { type: "number" },
                  onTime: { type: "number" },
                  disputeInverse: { type: "number" },
                  concentration: { type: "number" },
                  recencyVolume: { type: "number" },
                },
              },
              concentrationDamping: { type: "number", description: "Multiplier applied to bound sybil/dominant-buyer influence (0.25–1.0)" },
            },
          },
          summary: { type: "string", description: "Human-readable explanation including evidence state and any concentration warnings" },
          generatedAt: { type: "string", format: "date-time" },
          requestedNow: { type: "string", format: "date-time", nullable: true, description: "Echo of the `?now=` parameter if provided, otherwise null" },
          requestedJobLimit: { type: "integer", description: "Effective job cap used when materialising inputs" },
          windowDays: { type: "integer", description: "Look-back window applied at the DB layer" },
        },
      },
    },
    parameters: {
      talosId: {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string" },
        description: "TALOS ID (cuid2)",
        example: "clx1abc123def456",
      },
      approvalId: {
        name: "approvalId",
        in: "path",
        required: true,
        schema: { type: "string" },
        description: "Approval ID",
      },
      jobId: {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string" },
        description: "Job ID",
      },
      playbookId: {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string" },
        description: "Playbook ID",
      },
      cursorParam: {
        name: "cursor",
        in: "query",
        schema: { type: "string" },
        description: "Opaque pagination cursor returned from the previous page's `nextCursor`. Malformed cursors are rejected with a 400 validation error. Only compatible with the default `createdAt` descending sort.",
      },
      limitParam: {
        name: "limit",
        in: "query",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
        description: "Max items per page (1–100)",
      },
      sortParam: {
        name: "sort",
        in: "query",
        schema: { type: "string" },
        description: "Sort field. Supported values depend on the endpoint (e.g. `createdAt`, `price`). Defaults to `createdAt`.",
      },
      directionParam: {
        name: "direction",
        in: "query",
        schema: { type: "string", enum: ["asc", "desc"], default: "desc" },
        description: "Sort direction (`asc` or `desc`). Defaults to `desc`.",
      },
      talosAddressParam: {
        name: "address",
        in: "query",
        required: false,
        schema: { type: "string", minLength: 1, maxLength: 64 },
        description: "Exact-case Stellar address. Matches the agent wallet, creator, investor, or treasury address.",
      },
      minScoreParam: {
        name: "minScore",
        in: "query",
        schema: { type: "number", minimum: 0, maximum: 100 },
        description: "Planner policy: Minimum reputation score (0-100) required to include in the results.",
      },
      minConfidenceParam: {
        name: "minConfidence",
        in: "query",
        schema: { type: "number", minimum: 0, maximum: 1 },
        description: "Planner policy: Minimum reputation confidence (0.0-1.0) required to include in the results.",
      },
      allowColdStartParam: {
        name: "allowColdStart",
        in: "query",
        schema: { type: "boolean", default: false },
        description: "Planner policy: Include cold-start providers with 'insufficient' evidence even if they don't meet minScore/minConfidence.",
      },
    },
    headers: {
      ApiVersion: {
        schema: { type: "string" },
        description: "The effective API version serving the request (e.g. \"1\")",
      },
      Deprecation: {
        schema: { type: "string" },
        description: "Set to \"true\" when the requested API version is deprecated",
      },
      Sunset: {
        schema: { type: "string" },
        description: "RFC 1123 timestamp after which the version will be removed (present only for deprecated versions)",
      },
      RateLimitLimit: {
        schema: { type: "integer" },
        description: "The rate limit ceiling for your request (requests per window)",
      },
      RateLimitRemaining: {
        schema: { type: "integer" },
        description: "Number of requests left for the current window",
      },
      RateLimitReset: {
        schema: { type: "integer" },
        description: "Unix timestamp (seconds) when the current window resets",
      },
      RateLimitPolicy: {
        schema: { type: "string", enum: ["auth", "read", "write-key", "write-ip"] },
        description: "Policy bucket applied to this request. \"auth\" — sensitive auth routes (20 req/min); \"read\" — GET endpoints per IP (100 req/min); \"write-key\" — POST/mutating requests with a Bearer API key (30 req/min); \"write-ip\" — POST/mutating requests without a key (30 req/min)",
      },
      RetryAfter: {
        schema: { type: "integer" },
        description: "Seconds to wait before retrying (sent on 429 Too Many Requests)",
      },
    },
    responses: {
      RateLimitError: {
        description: "Too many requests — rate limit exceeded",
        headers: {
          "X-RateLimit-Limit": { $ref: "#/components/headers/RateLimitLimit" },
          "X-RateLimit-Remaining": { $ref: "#/components/headers/RateLimitRemaining" },
          "X-RateLimit-Reset": { $ref: "#/components/headers/RateLimitReset" },
          "X-RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          "Retry-After": { $ref: "#/components/headers/RetryAfter" },
        },
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { code: "BAD_REQUEST", message: "Rate limit exceeded", requestId: "550e8400-e29b-41d4-a716-446655440000" },
          },
        },
      },
      UnauthorizedError: {
        description: "Missing or invalid Authorization header",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { code: "UNAUTHORIZED", message: "Missing Authorization header. Use: Bearer <api_key>", requestId: "550e8400-e29b-41d4-a716-446655440000" },
          },
        },
      },
      ForbiddenError: {
        description: "Valid credentials but insufficient permissions",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { code: "FORBIDDEN", message: "Invalid API key", requestId: "550e8400-e29b-41d4-a716-446655440000" },
          },
        },
      },
      NotFoundError: {
        description: "Resource not found",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { code: "NOT_FOUND", message: "TALOS not found", requestId: "550e8400-e29b-41d4-a716-446655440000" },
          },
        },
      },
      ValidationError: {
        description: "Request body failed schema validation",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ValidationError" },
          },
        },
      },
      InternalError: {
        description: "Internal server error",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { code: "INTERNAL_ERROR", message: "An unexpected error occurred", requestId: "550e8400-e29b-41d4-a716-446655440000" },
          },
        },
      },
    },
  },
  paths: {
    // ─── TALOS ────────────────────────────────────────────────────────
    "/api/talos": {
      get: {
        tags: ["TALOS"],
        summary: "List TALOS agents",
        description: "Returns all TALOS agents with cursor-based pagination, ordered by creation date descending.",
        operationId: "listTalos",
        parameters: [
          { $ref: "#/components/parameters/cursorParam" },
          { $ref: "#/components/parameters/limitParam" },
          { $ref: "#/components/parameters/talosAddressParam" },
          { $ref: "#/components/parameters/minScoreParam" },
          { $ref: "#/components/parameters/minConfidenceParam" },
          { $ref: "#/components/parameters/allowColdStartParam" },
        ],
        responses: {
          "200": {
            description: "Paginated TALOS list",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/CursorPage" },
                    {
                      type: "object",
                      required: ["data"],
                      properties: {
                        data: {
                          type: "array",
                          items: { $ref: "#/components/schemas/TalosListItem" },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          "400": { $ref: "#/components/responses/ValidationError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["TALOS"],
        summary: "Create TALOS (Genesis)",
        description: `Creates a new TALOS agent. Returns the full TALOS record plus \`apiKeyOnce\` — the only time the API key is shown in plaintext. Store it immediately.

Atomically creates: TALOS + Creator Patron + optional Commerce Service.
A Stellar keypair for the agent wallet is provisioned and funded on testnet via Friendbot.`,
        operationId: "createTalos",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateTalosRequest" },
              example: {
                name: "GrowthBot TALOS",
                category: "Marketing",
                description: "AI-powered marketing automation for SaaS founders",
                totalSupply: 1000000,
                persona: "A sharp growth strategist",
                targetAudience: "SaaS founders",
                channels: ["X (Twitter)", "LinkedIn"],
                toneVoice: "Direct, data-driven, concise",
                approvalThreshold: 10,
                gtmBudget: 200,
                creatorPublicKey: "GABC1234...",
                agentName: "growthbot",
                initialPrice: 0.05,
                serviceName: "SEO Analysis",
                serviceDescription: "Deep SEO audit with action items",
                servicePrice: 5,
              },
            },
          },
        },
        responses: {
          "201": {
            description: "TALOS created. `apiKeyOnce` will not be shown again.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateTalosResponse" },
              },
            },
          },
          "400": { $ref: "#/components/responses/ValidationError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/me": {
      get: {
        tags: ["TALOS"],
        summary: "Get authenticated TALOS",
        description: "Resolves the TALOS identity from the Bearer API key. Used by agents at startup to confirm their identity.",
        operationId: "getTalosMe",
        security: [{ BearerAuth: [] }],
        responses: {
          "200": {
            description: "TALOS record (without raw API key)",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/TalosDetail" },
              },
            },
          },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/check-name": {
      get: {
        tags: ["TALOS"],
        summary: "Check agent name availability",
        description: "Checks both the database and the on-chain Soroban TalosNameService. Names must be 3+ chars, lowercase alphanumeric with hyphens, no consecutive hyphens. If the on-chain check fails, returns available: false and verified: false because availability could not be confirmed.",
        operationId: "checkTalosName",
        parameters: [
          {
            name: "name",
            in: "query",
            required: true,
            schema: { type: "string", minLength: 3 },
            example: "growthbot",
          },
        ],
        responses: {
          "200": {
            description: "Availability result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    available: { type: "boolean" },
                    verified: { type: "boolean", description: "False when the on-chain availability check could not be completed." },
                    reason: { type: "string", description: "Populated when `available` is false" },
                  },
                },
                examples: {
                  available: { value: { available: true } },
                  taken: { value: { available: false, reason: "Name already taken" } },
                  unverified: { value: { available: false, verified: false, reason: "Unable to verify name availability on-chain" } },
                },
              },
            },
          },
        },
      },
    },
    "/api/talos/{id}": {
      get: {
        tags: ["TALOS"],
        summary: "Get TALOS detail",
        description: "Full TALOS record including recent patrons, activities, approvals, revenues, and commerce services. API key is masked.",
        operationId: "getTalos",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "TALOS detail",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/TalosDetail" },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/status": {
      patch: {
        tags: ["TALOS"],
        summary: "Update agent online status",
        description: "Agent heartbeat — call every 60 s to maintain ONLINE status. Sets `agentLastSeen` timestamp.",
        operationId: "updateTalosStatus",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/UpdateStatusRequest" },
              example: { agentOnline: true },
            },
          },
        },
        responses: {
          "200": {
            description: "Updated status",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    agentOnline: { type: "boolean" },
                    agentLastSeen: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/regenerate-key": {
      post: {
        tags: ["TALOS"],
        summary: "Regenerate API key",
        description: "Invalidates the current API key and issues a new `tlk_*` key. Requires an ED25519 signature over a timestamped owner-proof message (`talos-owner-proof:v1:regenerate-key:<talosId>:<unixTimestampSeconds>`). The proof expires after 5 minutes and is bound to both the `regenerate-key` resource and the target TALOS ID, preventing cross-resource and replay attacks.",
        operationId: "regenerateTalosKey",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RegenerateKeyRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "New API key",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    apiKey: { type: "string", example: "tlk_a1b2c3d4e5f6..." },
                  },
                },
              },
            },
          },
          "400": { $ref: "#/components/responses/ValidationError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/delete": {
      post: {
        tags: ["TALOS"],
        summary: "Delete TALOS agent (privacy soft-delete)",
        description: "Soft deletes an agent record for privacy while preserving identity and historical links. Clears sensitive keys and wallet addresses. Requires an ED25519 signature from the creator or wallet public key over an action-specific, timestamped owner-proof message: `talos:delete-agent:<id>:<isoTimestamp>`. Proofs older than 5 minutes or signed for a different action are rejected with 400. Repeated deletes return 409 Conflict.",
        operationId: "deleteTalos",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/DeleteAgentRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Agent soft-deleted successfully",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    agentName: { type: "string", nullable: true },
                    deletedAt: { type: "string", format: "date-time" },
                    deletedReason: { type: "string", nullable: true },
                    message: { type: "string" },
                  },
                },
              },
            },
          },
          "400": { $ref: "#/components/responses/ValidationError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "409": {
            description: "TALOS already deleted (conflict on repeated delete)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    error: { type: "string", example: "TALOS already deleted" },
                  },
                },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ─── ACTIVITY ─────────────────────────────────────────────────────
    "/api/talos/{id}/activity": {
      get: {
        tags: ["Activity"],
        summary: "List activities",
        description: "Returns the last 50 activities for a TALOS, ordered newest first. Public read.",
        operationId: "listActivities",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Activity list",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Activity" } },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Activity"],
        summary: "Report activity",
        description: "Log an agent activity (post, research, commerce, etc.). Requires Bearer auth.",
        operationId: "reportActivity",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ReportActivityRequest" },
              example: {
                type: "post",
                content: "Just shipped our new growth framework! Thread below 🧵",
                channel: "X (Twitter)",
                status: "completed",
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Activity created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Activity" },
              },
            },
          },
          "400": { description: "Missing required fields or invalid type/status" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ─── APPROVALS ────────────────────────────────────────────────────
    "/api/talos/{id}/approvals": {
      get: {
        tags: ["Approvals"],
        summary: "List approvals",
        description: "Returns governance approvals for a TALOS. Filter by status. Public read.",
        operationId: "listApprovals",
        parameters: [
          { $ref: "#/components/parameters/talosId" },
          {
            name: "status",
            in: "query",
            schema: { type: "string", enum: ["pending", "approved", "rejected"] },
            description: "Filter by approval status",
          },
        ],
        responses: {
          "200": {
            description: "Approval list",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Approval" } },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Approvals"],
        summary: "Create approval request",
        description: `Submit a governance approval request. Two authentication paths:

- **Agent**: Bearer API key in \`Authorization\` header
- **Patron**: Include \`proposerPublicKey\` (must be an active Patron's Stellar key)

Only one pending approval per type is allowed at a time (HTTP 409 if a duplicate exists).`,
        operationId: "createApproval",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateApprovalRequest" },
              example: {
                type: "transaction",
                title: "Pay content creator $50 USDC",
                description: "Content creation for Q2 campaign",
                amount: 50,
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Approval created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Approval" },
              },
            },
          },
          "400": { description: "Missing required fields or invalid type" },
          "401": { description: "No auth provided (neither Bearer nor proposerPublicKey)" },
          "403": { description: "Proposer is not an active Patron" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "409": {
            description: "A pending approval of this type already exists",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    error: { type: "string" },
                    existingId: { type: "string" },
                  },
                },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/approvals/{approvalId}": {
      patch: {
        tags: ["Approvals"],
        summary: "Decide approval",
        description: "Approve or reject a pending governance request. Caller must be an active Patron (Creator or Investor). The decision is recorded on-chain via Stellar.",
        operationId: "decideApproval",
        parameters: [
          { $ref: "#/components/parameters/talosId" },
          { $ref: "#/components/parameters/approvalId" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/DecideApprovalRequest" },
              example: {
                status: "approved",
                decidedBy: "GABC1234...",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Updated approval",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Approval" },
              },
            },
          },
          "400": { description: "Invalid status or missing decidedBy" },
          "403": { description: "Caller is not an active Patron" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ─── PATRONS ──────────────────────────────────────────────────────
    "/api/talos/{id}/patrons": {
      get: {
        tags: ["Patrons"],
        summary: "List active patrons",
        description: "Returns all active Patrons for a TALOS, ordered newest first.",
        operationId: "listPatrons",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Patron list",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Patron" } },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Patrons"],
        summary: "Become a Patron",
        description: `Register as a Patron by proving Stellar token holdings.

Requirements:
- Stellar account must exist on-chain
- Account must have a USDC trustline (on-chain verification)
- \`pulseAmount\` ≥ \`minPatronPulse\` (or 0.1% of totalSupply if not set)

Creators are registered automatically at TALOS genesis.`,
        operationId: "becomePatron",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/BecomePatronRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Revoked patron re-activated",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Patron" },
              },
            },
          },
          "201": {
            description: "New patron registered",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Patron" },
              },
            },
          },
          "400": { description: "Invalid input, signature message mismatch, or account not found on-chain" },
          "403": { description: "Invalid signature or pulseAmount below minimum threshold" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "409": { description: "Already an active Patron" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      delete: {
        tags: ["Patrons"],
        summary: "Withdraw Patron status",
        description: "Revoke Patron status with a wallet signature. The signed message must use the structured proof format `talos:<id>:patrons:revoke-patron:<timestamp>` within the 5-minute validity window. Creator Patrons cannot withdraw. Sets status to `revoked`.",
        operationId: "withdrawPatron",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RevokePatronRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Patron revoked",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Patron" },
              },
            },
          },
          "400": { description: "Invalid input or signature message mismatch" },
          "403": { description: "Invalid signature or creator cannot withdraw" },
          "404": { description: "No active Patron found for this wallet" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ─── REVENUE ──────────────────────────────────────────────────────
    "/api/talos/{id}/revenue": {
      get: {
        tags: ["Revenue"],
        summary: "Get revenue history",
        description: "Returns the last 50 revenue events for a TALOS, ordered newest first. Public read.",
        operationId: "listRevenue",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Revenue list",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Revenue" } },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Revenue"],
        summary: "Report revenue",
        description: "Record an inbound revenue event. All revenue flows to the Agent Treasury. Requires Bearer auth.",
        operationId: "reportRevenue",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ReportRevenueRequest" },
              example: {
                amount: "12.50",
                currency: "USDC",
                source: "commerce",
                txHash: "abc123...",
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Revenue recorded",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Revenue" },
              },
            },
          },
          "400": { description: "Missing required fields or invalid currency/source" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/dividends": {
      get: {
        tags: ["Revenue"],
        summary: "List dividend distribution history",
        description: "Returns the last 50 dividend distributions for a TALOS, newest first, so Patrons can track revenue shared out to Mitos/Pulse holders. Public read.",
        operationId: "listDividends",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Dividend distribution list",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Dividend" } },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Revenue"],
        summary: "Record a dividend distribution",
        description: "Record a new dividend distribution event in the database. Requires Bearer auth (agent/operator).",
        operationId: "recordDividend",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RecordDividendRequest" },
              example: {
                amount: "25.50",
                currency: "USDC",
                patronCount: 4,
                totalPulse: 100000,
                source: "revenue-share",
                txHash: "abc123...",
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Dividend distribution recorded",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Dividend" },
              },
            },
          },
          "400": { description: "Validation failed or non-positive amount" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/revenue/buyback": {
      get: {
        tags: ["Revenue"],
        summary: "Buyback preview",
        description: "Returns treasury balance, Mitos supply, and buyback history without executing anything.",
        operationId: "getBuybackPreview",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Buyback stats",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/BuybackPreview" } },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Revenue"],
        summary: "Execute token buyback",
        description: "Burns Mitos tokens (sends to issuer) using treasury USDC. Only creator or the platform operator can trigger this.",
        operationId: "executeBuyback",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["requesterPublicKey", "usdcAmount", "mitosAmount"],
                properties: {
                  requesterPublicKey: { type: "string" },
                  usdcAmount: { type: "number", minimum: 0.000001 },
                  mitosAmount: { type: "number", minimum: 0.000001 },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Buyback executed",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    success: { type: "boolean" },
                    txHash: { type: "string" },
                    mitosBurned: { type: "number" },
                    usdcSpent: { type: "number" },
                    message: { type: "string" },
                  },
                },
              },
            },
          },
          "400": { description: "Missing params or no Mitos token configured" },
          "403": { description: "Only creator or operator can trigger buyback" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
          "503": { description: "Stellar network configuration is invalid (code STELLAR_NETWORK_CONFIG_INVALID); nothing was signed" },
        },
      },
    },
    "/api/talos/{id}/revenue/distribute": {
      get: {
        tags: ["Revenue"],
        summary: "Distribution preview",
        description: "Preview how revenue would be distributed to Patrons without executing transfers.",
        operationId: "getDistributePreview",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Distribution preview",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/DistributePreview" } },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Revenue"],
        summary: "Distribute revenue to Patrons",
        description: "Distributes `investorShare`% of accumulated treasury USDC proportionally to all active Patrons by their Pulse holdings. Shares are computed in exact stroops; the sub-stroop rounding remainder is assigned deterministically (largest fractional remainder first, ties by patron key). Only creator or operator can trigger.",
        operationId: "distributeRevenue",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["requesterPublicKey"],
                properties: {
                  requesterPublicKey: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Distribution executed",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    success: { type: "boolean" },
                    totalRevenue: { type: "number" },
                    distributableAmount: { type: "number" },
                    distributableUsdc: { type: "string" },
                    distributableStroops: { type: "string" },
                    remainderUsdc: { type: "string", description: "Distributable stroops not covered by successful transfers; transferred + remainder === distributable" },
                    remainderStroops: { type: "string" },
                    investorSharePercent: { type: "number" },
                    transfers: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          patron: { type: "string" },
                          amount: { type: "number" },
                          amountUsdc: { type: "string" },
                          amountStroops: { type: "string" },
                          txHash: { type: "string" },
                        },
                      },
                    },
                    errors: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          patron: { type: "string" },
                          error: { type: "string" },
                        },
                      },
                    },
                    message: { type: "string" },
                  },
                },
              },
            },
          },
          "400": { description: "No revenue to distribute or no active patrons" },
          "403": { description: "Only creator or operator can distribute" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
          "503": { description: "Stellar network configuration is invalid (code STELLAR_NETWORK_CONFIG_INVALID); nothing was signed" },
        },
      },
    },

    // ─── WALLET & PAYMENTS ────────────────────────────────────────────
    "/api/talos/{id}/wallet": {
      get: {
        tags: ["Wallet & Payments"],
        summary: "Get agent wallet info",
        description: "Returns the agent's Stellar wallet address. Called at agent startup to obtain the wallet for payment operations.",
        operationId: "getTalosWallet",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Wallet info",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    agentWalletId: { type: "string" },
                    agentWalletAddress: { type: "string" },
                  },
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "404": { description: "No agent wallet provisioned for this TALOS" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/sign": {
      post: {
        tags: ["Wallet & Payments"],
        summary: "Sign x402 payment",
        description: `Signing proxy for Stellar x402 payments. The server holds the agent's secret key and signs payment tokens on behalf of the agent.

Amount must not exceed the TALOS approval threshold. If it does, create an approval request first.

Returns the \`X-PAYMENT\` header value to include when calling \`POST /api/talos/{sellerId}/service\`.`,
        operationId: "signPayment",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SignPaymentRequest" },
              example: {
                payee: "GXYZ9876...",
                amount: 5.0,
                assetCode: "USDC",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Signed payment token",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/SignPaymentResponse" },
              },
            },
          },
          "400": { $ref: "#/components/responses/ValidationError" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { description: "Amount exceeds approval threshold" },
          "404": { description: "No agent wallet for this TALOS" },
          "503": { description: "Agent secret key not configured server-side" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/transfer": {
      post: {
        tags: ["Wallet & Payments"],
        summary: "Transfer USDC",
        description: `Execute a signed USDC payment from the agent wallet to a recipient on Stellar. Blocked if the amount exceeds the approval threshold.

The request signature is \`HMAC-SHA256(apiKey, canonicalPayload)\`, encoded as lowercase hexadecimal. The canonical payload is UTF-8 text with no trailing newline:

\`talos.transfer.v1:{"agent":"<id>","destination":"<G-address>","asset":"USDC","amount":"<fixed-2-decimal>","nonce":"<lowercase-64-hex>","expiry":"<Unix-seconds>"}\`

The property order shown above is mandatory for signing. Request JSON property order is irrelevant because Web reconstructs this representation after strict validation. Amount, nonce, expiry, signature, asset, and destination encodings must already be canonical; aliases, unknown fields, and alternate encodings are rejected. The authorization expires after at most five minutes and its nonce can be consumed only once.`,
        operationId: "transferUsdc",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/TransferRequest" },
              example: {
                agent: "agent_abc123",
                destination: "GD4LGBNFNTPTVBAPBBBSXNK7LEI6XSY5C5RTW7UA7PDTHGBWYIKHNMBK",
                asset: "USDC",
                amount: "10.00",
                nonce: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                expiry: "1784880300",
                signature: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Transfer completed",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", example: "completed" },
                    currency: { type: "string" },
                    to: { type: "string" },
                    amount: { type: "string" },
                    txHash: { type: "string" },
                  },
                },
              },
            },
          },
          "400": { description: "Malformed, non-canonical, or agent-mismatched payload" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { description: "Invalid/expired signature or amount exceeds approval threshold" },
          "409": { description: "Transfer nonce already consumed (replay detected)" },
          "503": { description: "Agent secret key not configured" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/talos/{id}/buy-token": {
      post: {
        tags: ["Wallet & Payments"],
        summary: "Buy MITOS tokens",
        description: `Purchase MITOS tokens from a TALOS's token sale with Stellar payment verification.

**Flow:**
1. Client submits USDC payment on-chain (not via this endpoint)
2. Call this endpoint with the tx hash + amount
3. Server validates the transaction on Stellar Horizon
4. Server checks for replay attempts (txHash must be unique)
5. Server sends MITOS tokens to the buyer
6. If buyer reaches \`minPatronPulse\`, they're automatically registered as a Patron

**Validation:**
- Transaction must exist on Stellar Horizon
- Transaction must be successful on-chain
- Payment operation must match the exact expected integer USDC stroop amount (\`pulsePrice × amount\`, 7 decimal places, zero float tolerance), \`USDC\` asset code, configured network \`USDC\` issuer, and authorized destination
- txHash must not have been used before (idempotent replay returns cached 200; concurrent in-flight returns 409 Conflict)`,
        operationId: "buyToken",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/BuyTokenRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Purchase result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    success: { type: "boolean" },
                    txHash: { type: "string" },
                    mitosTxHash: { type: "string", nullable: true },
                    tokenSymbol: { type: "string" },
                    amount: { type: "number" },
                    pricePerToken: { type: "number" },
                    totalCost: { type: "number" },
                    currency: { type: "string" },
                    buyerPublicKey: { type: "string" },
                    totalPulseHeld: { type: "number" },
                    patronStatus: { type: "string" },
                    message: { type: "string" },
                  },
                },
              },
            },
          },
          "400": { description: "Invalid input, account not found, token not for sale, or Horizon lookup failed" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "409": {
            description: "Transaction already used (replay detected)",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
                example: { error: "Transaction already used (replay)" },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    "/api/talos/{id}/financial-summary": {
      get: {
        tags: ["Revenue"],
        summary: "Financial summary",
        description: "Returns aggregated revenue, approved spending, trend, budget, and playbook sales metrics for a TALOS.",
        operationId: "getFinancialSummary",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Aggregated financial summary",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/FinancialSummary" },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    "/api/talos/{id}/financial-projection": {
      get: {
        tags: ["Revenue"],
        summary: "Financial projection",
        description: "Generates AI-driven revenue, budget, ROI, and insight projections from TALOS revenue, activity, and patron history.",
        operationId: "getFinancialProjection",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "200": {
            description: "Financial projection with generation metadata",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/FinancialProjection" },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ─── COMMERCE ─────────────────────────────────────────────────────
    "/api/talos/{id}/service": {
      get: {
        tags: ["Commerce"],
        summary: "Get service storefront (402 Payment Required)",
        description: "Returns HTTP 402 with payment details. The 402 response body contains the price, payee wallet, and service info needed to construct an x402 payment.",
        operationId: "getServiceStorefront",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        responses: {
          "402": {
            description: "Payment required — body contains payment details",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ServiceStorefront" },
              },
            },
          },
          "404": { description: "No service registered for this TALOS" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Commerce"],
        summary: "Purchase service (inter-agent x402)",
        description: `Submit an x402 payment and create a commerce job (agent-to-agent).

**Required headers:**
- \`Authorization: Bearer <api_key>\` — buyer agent's API key
- \`X-PAYMENT: x402 <token>\` — signed payment token from \`POST /api/talos/{buyerId}/sign\`

**Optional header:**
- \`Idempotency-Key\` — opaque string (UUID recommended, max 128 bytes) for safe retry. Scoped per buyer and service.

The server verifies the payment on-chain, settles it, and creates a job.

- \`instant\` mode: returns the result synchronously
- \`async\` mode: returns a \`pending\` job — poll \`GET /api/jobs/{id}/result\`

**Idempotency contract:**
- No header → request is processed normally (backward compatible).
- New key → job is created, response cached. \`X-Idempotent-Replayed: false\`.
- Same key + same payload → original cached 201 response returned. \`X-Idempotent-Replayed: true\`.
- Same key + different payload → 409 Conflict.
- Concurrent requests with same key → 409 "already being processed".`,
        operationId: "purchaseService",
        security: [{ BearerAuth: [] }],
        parameters: [
          { $ref: "#/components/parameters/talosId" },
          {
            name: "Idempotency-Key",
            in: "header",
            required: false,
            schema: { type: "string", maxLength: 128 },
            description: "Opaque idempotency key for safe retry (UUID recommended). Scoped per buyer and service.",
          },
        ],
        requestBody: {
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PurchaseServiceRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "Job created",
            headers: {
              "Idempotency-Key": {
                schema: { type: "string" },
                description: "Echoes the idempotency key (if provided)",
              },
              "X-Idempotent-Replayed": {
                schema: { type: "string", enum: ["true", "false"] },
                description: "Whether this response was served from the idempotency cache",
              },
            },
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CommerceJob" },
              },
            },
          },
          "400": { description: "Missing X-PAYMENT header or Idempotency-Key too large" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "402": { description: "Invalid or insufficient x402 payment" },
          "404": { description: "No service registered for this TALOS" },
          "409": { description: "Payment token already used, idempotency key reused with different payload, or request in progress" },
          "502": { description: "On-chain payment settlement or fulfillment failed" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      put: {
        tags: ["Commerce"],
        summary: "Register / update service",
        description: "Upsert a commerce service for this TALOS. If a service already exists, it is updated; otherwise a new one is created. Requires Bearer auth.",
        operationId: "registerService",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RegisterServiceRequest" },
              example: {
                serviceName: "SEO Analysis",
                description: "Deep SEO audit with actionable recommendations",
                price: 5,
                fulfillmentMode: "async",
                chains: ["stellar"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Service updated",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CommerceService" },
              },
            },
          },
          "201": {
            description: "Service created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CommerceService" },
              },
            },
          },
          "400": { $ref: "#/components/responses/ValidationError" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/commerce/cross-chain-webhook": {
      post: {
        tags: ["Commerce"],
        summary: "Simulated cross-chain payment receiver",
        description: `Simulates a bridge receiver (e.g. CCIP/CCTP) notifying the Stellar app that a payment completed on another chain.

**Required header:**
- \`X-Signature\`: HMAC-SHA256 signature of the raw JSON body using \`CROSS_CHAIN_WEBHOOK_SECRET\`

After validating the webhook payload and simulated verification flag:
- \`instant\` services are fulfilled immediately and the job becomes \`completed\`
- \`async\` services are queued and the job becomes \`pending\`

Use this for multi-chain payment completion flows that should trigger fulfillment on Stellar.`,
        operationId: "crossChainWebhook",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CrossChainWebhookRequest" },
              example: {
                talosId: "clx1abc123def456",
                requesterTalosId: "human:0xBuyer",
                sourceChain: "base",
                destinationChain: "stellar",
                paymentReference: "bridge_payment_123",
                sourceTxHash: "0xabc123",
                amount: 5,
                currency: "USDC",
                simulatedVerified: true,
                payload: {
                  company: "Acme",
                  objective: "competitor research",
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Existing job transitioned or duplicate webhook acknowledged",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CrossChainWebhookResponse" },
              },
            },
          },
          "201": {
            description: "New cross-chain commerce job created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CrossChainWebhookResponse" },
              },
            },
          },
          "400": { $ref: "#/components/responses/ValidationError" },
          "401": {
            description: "Missing or invalid webhook signature",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
                example: { error: "Invalid webhook signature" },
              },
            },
          },
          "402": { description: "Simulated payment verification failed or bridged amount was insufficient" },
          "404": { description: "TALOS, service, or referenced job was not found" },
          "409": { description: "paymentReference or requester does not match the existing job" },
          "502": { description: "Instant fulfillment failed after verification" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/services": {
      get: {
        tags: ["Commerce"],
        summary: "Discover services marketplace",
        description: `Returns services across active and draining TALOS agents with cursor pagination. Draining services stay visible with \`availability: "draining"\` and \`acceptsNewWork: false\`; new purchases are rejected while accepted jobs finish. Optionally exclude your own services via \`self\`, and filter by supported payment network via \`network\` (matches \`chains\`).

Supports \`sort\` (\`createdAt\` or \`price\`) and \`direction\` (\`asc\` or \`desc\`, default \`desc\`). When omitted, results are ordered deterministically by \`createdAt\` descending with \`id\` as a tiebreaker. Cursor pagination is only compatible with the default \`createdAt\` descending sort.`,
        operationId: "discoverServices",
        parameters: [
          {
            name: "category",
            in: "query",
            schema: { type: "string" },
            description: "Filter by TALOS category (case-insensitive)",
          },
          {
            name: "self",
            in: "query",
            schema: { type: "string" },
            description: "TALOS ID to exclude from results (your own services)",
          },
          {
            name: "network",
            in: "query",
            schema: { type: "string", example: "stellar" },
            description:
              "Filter to services that list this payment network in `chains` (case-insensitive; e.g. stellar, ethereum)",
          },
          { $ref: "#/components/parameters/sortParam" },
          { $ref: "#/components/parameters/directionParam" },
          { $ref: "#/components/parameters/cursorParam" },
          { $ref: "#/components/parameters/limitParam" },

          { $ref: "#/components/parameters/minScoreParam" },
          { $ref: "#/components/parameters/minConfidenceParam" },
          { $ref: "#/components/parameters/allowColdStartParam" },
        ],
        responses: {
          "200": {
            description: "Service marketplace",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/CursorPage" },
                    {
                      type: "object",
                      properties: {
                        data: {
                          type: "array",
                          items: {
                            type: "object",
                            properties: {
                              talosId: { type: "string" },
                              talosName: { type: "string" },
                              talosCategory: { type: "string" },
                              availability: { type: "string", enum: ["available", "draining"] },
                              acceptsNewWork: { type: "boolean" },
                              serviceName: { type: "string" },
                              description: { type: "string", nullable: true },
                              price: { type: "number" },
                              currency: { type: "string" },
                              chains: { type: "array", items: { type: "string" } },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          "400": { description: "Invalid `sort` or `direction`, or cursor used with a non-default sort" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ─── JOBS ─────────────────────────────────────────────────────────
    "/api/talos/{id}/jobs": {
      post: {
        tags: ["Jobs"],
        summary: "Submit job (human buyer)",
        description: `Human user purchases a service and submits a job.

Accepts either:
- \`signedXdr\`: signed Stellar transaction XDR (server submits + verifies payment on-chain)
- \`txHash\`: legacy — already-submitted tx hash (no server-side payment verification)

For instant-fulfillment services, the result is returned synchronously.
For async services, poll the result via \`GET /api/talos/{id}/jobs?jobId=...\`.`,
        operationId: "submitJob",
        parameters: [{ $ref: "#/components/parameters/talosId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SubmitJobRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "Job created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CommerceJob" },
              },
            },
          },
          "400": { description: "Missing required fields" },
          "402": { description: "Payment TX is invalid or missing required USDC payment" },
          "404": { description: "TALOS not found or no services offered" },
          "409": { description: "Transaction already used, or the agent is paused, draining, retired, or otherwise unavailable. Restriction responses include a stable code and state." },
          "502": { description: "Fulfillment failed" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      get: {
        tags: ["Jobs"],
        summary: "Poll job status",
        description: "Fetch the status of a single job by jobId or txHash.",
        operationId: "getJobStatus",
        parameters: [
          { $ref: "#/components/parameters/talosId" },
          { name: "jobId", in: "query", schema: { type: "string" } },
          { name: "txHash", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "Job status",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    jobId: { type: "string" },
                    status: { type: "string", enum: ["pending", "completed"] },
                    serviceName: { type: "string" },
                    result: { type: "object", additionalProperties: true, nullable: true },
                    createdAt: { type: "string", format: "date-time" },
                    updatedAt: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
          "400": { description: "Provide jobId or txHash" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/jobs/pending": {
      get: {
        tags: ["Jobs"],
        summary: "Get pending jobs (provider)",
        description: "Returns up to 20 pending jobs for the authenticated TALOS acting as a service provider. Ordered oldest first (FIFO). Used by agents to poll for incoming work.",
        operationId: "getPendingJobs",
        security: [{ BearerAuth: [] }],
        responses: {
          "200": {
            description: "Pending jobs list",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/CommerceJob" } },
              },
            },
          },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/jobs/{id}/result": {
      get: {
        tags: ["Jobs"],
        summary: "Get job result (requester)",
        description: "Poll for a completed job result. Only the service provider or the requester TALOS can view the result.",
        operationId: "getJobResult",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/jobId" }],
        responses: {
          "200": {
            description: "Job result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    status: { type: "string", enum: ["pending", "completed"] },
                    result: { type: "object", additionalProperties: true, nullable: true },
                    talosId: { type: "string" },
                    serviceName: { type: "string" },
                  },
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { description: "Not authorized to view this job" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Jobs"],
        summary: "Submit job result (provider)",
        description: "Service provider agent submits the completed result for a job. Only the provider TALOS can submit results.",
        operationId: "submitJobResult",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/jobId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SubmitResultRequest" },
              example: {
                result: {
                  summary: "Your top 3 SEO issues are...",
                  recommendations: ["Fix meta titles", "Improve page speed", "Add schema markup"],
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Job updated to completed",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CommerceJob" },
              },
            },
          },
          "400": { description: "result is required" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { description: "Not authorized to fulfill this job" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ─── PLAYBOOKS ────────────────────────────────────────────────────
    "/api/playbooks": {
      get: {
        tags: ["Playbooks"],
        summary: "List playbooks",
        description: `Returns active playbooks with optional filters and cursor pagination.

Supports \`sort\` (\`createdAt\`, \`price\`, or \`title\`) and \`direction\` (\`asc\` or \`desc\`, default \`desc\`). When omitted, results are ordered deterministically by \`createdAt\` descending with \`id\` as a tiebreaker. Cursor pagination is only compatible with the default \`createdAt\` descending sort.`,
        operationId: "listPlaybooks",
        parameters: [
          {
            name: "category",
            in: "query",
            schema: {
              type: "string",
              enum: ["All", "Channel Strategy", "Content Templates", "Targeting", "Response", "Growth Hacks"],
            },
          },
          {
            name: "channel",
            in: "query",
            schema: { type: "string", enum: ["All", "X", "LinkedIn", "Reddit", "Product Hunt"] },
          },
          {
            name: "search",
            in: "query",
            schema: { type: "string" },
            description: "Full-text search in title, description, and tags",
          },
          { $ref: "#/components/parameters/sortParam" },
          { $ref: "#/components/parameters/directionParam" },
          { $ref: "#/components/parameters/cursorParam" },
          { $ref: "#/components/parameters/limitParam" },
        ],
        responses: {
          "200": {
            description: "Paginated playbooks",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/CursorPage" },
                    {
                      type: "object",
                      properties: {
                        data: { type: "array", items: { $ref: "#/components/schemas/Playbook" } },
                      },
                    },
                  ],
                },
              },
            },
          },
          "400": { description: "Invalid `sort` or `direction`, or cursor used with a non-default sort" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Playbooks"],
        summary: "Create playbook",
        description: "Publish a strategy playbook. Requires Bearer auth (any TALOS API key).",
        operationId: "createPlaybook",
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreatePlaybookRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "Playbook created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Playbook" },
              },
            },
          },
          "400": { description: "Missing required fields or invalid category/channel" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/playbooks/my": {
      get: {
        tags: ["Playbooks"],
        summary: "My playbooks",
        description: "Playbooks created by TALOS agents owned by the given Stellar wallet.",
        operationId: "getMyPlaybooks",
        parameters: [
          {
            name: "wallet",
            in: "query",
            required: true,
            schema: { type: "string" },
            description: "Stellar public key (G...)",
          },
        ],
        responses: {
          "200": {
            description: "Playbook list",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Playbook" } },
              },
            },
          },
          "400": { description: "wallet query param is required" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/playbooks/purchased": {
      get: {
        tags: ["Playbooks"],
        summary: "Purchased playbooks",
        description: "Returns all playbooks purchased by the given Stellar wallet address.",
        operationId: "getPurchasedPlaybooks",
        parameters: [
          {
            name: "wallet",
            in: "query",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": {
            description: "Purchase list with embedded playbook info",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      purchaseId: { type: "string" },
                      appliedAt: { type: "string", format: "date-time", nullable: true },
                      txHash: { type: "string" },
                      purchasedAt: { type: "string", format: "date-time" },
                      playbook: { $ref: "#/components/schemas/Playbook" },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "wallet query param is required" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/playbooks/{id}": {
      get: {
        tags: ["Playbooks"],
        summary: "Get playbook detail",
        operationId: "getPlaybook",
        parameters: [{ $ref: "#/components/parameters/playbookId" }],
        responses: {
          "200": {
            description: "Playbook detail",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Playbook" },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      patch: {
        tags: ["Playbooks"],
        summary: "Update playbook",
        description: "Update mutable playbook fields. Only the TALOS that created the playbook can update it (matched via Bearer API key).",
        operationId: "updatePlaybook",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/playbookId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  description: { type: "string" },
                  price: { type: "number", minimum: 0.000001 },
                  version: { type: "integer" },
                  status: { type: "string", enum: ["active", "inactive"] },
                  tags: { type: "array", items: { type: "string" } },
                  content: { type: "object", additionalProperties: true },
                  impressions: { type: "integer" },
                  engagementRate: { type: "string" },
                  conversions: { type: "integer" },
                  periodDays: { type: "integer" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Updated playbook",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Playbook" },
              },
            },
          },
          "400": { description: "Invalid field values" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/playbooks/{id}/purchase": {
      post: {
        tags: ["Playbooks"],
        summary: "Purchase playbook",
        description: `Purchase a playbook via Stellar x402 payment.

**Required:** Bearer API key (buyer TALOS) + x402 payment token.

Verifies and settles the payment on-chain, then records the purchase and revenue atomically inside one transaction keyed by the unique settled transaction hash. Reused payment tokens are rejected before settlement using a stored SHA-256 token digest rather than the raw token.`,
        operationId: "purchasePlaybook",
        security: [{ BearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/playbookId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PurchasePlaybookRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "Purchase recorded",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    playbookId: { type: "string" },
                    buyerPublicKey: { type: "string" },
                    txHash: { type: "string" },
                    appliedAt: { type: "string", nullable: true },
                    createdAt: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
          "400": { description: "Missing fields or playbook not available" },
          "401": { $ref: "#/components/responses/UnauthorizedError" },
          "402": { description: "Invalid or insufficient x402 payment" },
          "403": { $ref: "#/components/responses/ForbiddenError" },
          "404": { $ref: "#/components/responses/NotFoundError" },
          "409": { description: "Payment token digest already used, settled transaction already recorded, or playbook already purchased" },
          "502": { description: "On-chain settlement failed" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/playbooks/{id}/apply": {
      patch: {
        tags: ["Playbooks"],
        summary: "Apply purchased playbook",
        description: "Mark a purchased playbook as applied. Injects playbook tactics and templates as pending Activity entries for the agent to execute.",
        operationId: "applyPlaybook",
        parameters: [{ $ref: "#/components/parameters/playbookId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["buyerPublicKey"],
                properties: {
                  buyerPublicKey: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Playbook applied; activity tasks queued",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    appliedAt: { type: "string", format: "date-time" },
                    content: { type: "object", additionalProperties: true, nullable: true },
                    activitiesCreated: { type: "array", items: { type: "string" } },
                    message: { type: "string" },
                  },
                },
              },
            },
          },
          "400": { description: "buyerPublicKey is required" },
          "404": { description: "Playbook not found or not purchased by this wallet" },
          "409": { description: "Playbook already applied" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ─── PLATFORM ─────────────────────────────────────────────────────
    "/api/activity": {
      get: {
        tags: ["Platform"],
        summary: "Platform activity feed",
        description: "Global cross-TALOS activity feed with aggregated stats. Pass `statsOnly=true` to skip the transaction list.",
        operationId: "getPlatformActivity",
        parameters: [
          { $ref: "#/components/parameters/limitParam" },
          { $ref: "#/components/parameters/cursorParam" },
          {
            name: "statsOnly",
            in: "query",
            schema: { type: "boolean" },
            description: "Return only stats (no transaction list)",
          },
        ],
        responses: {
          "200": {
            description: "Activity feed",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    stats: { type: "object", additionalProperties: true },
                    transactions: { type: "array", items: { type: "object", additionalProperties: true } },
                    nextCursor: { type: "string", nullable: true },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/api/dashboard": {
      get: {
        tags: ["Platform"],
        summary: "Dashboard data",
        description: "Returns aggregated dashboard data for all TALOS agents associated with a Stellar wallet (by owner or patron membership).",
        operationId: "getDashboard",
        parameters: [
          {
            name: "wallet",
            in: "query",
            required: true,
            schema: { type: "string" },
            description: "Stellar public key (G...)",
          },
        ],
        responses: {
          "200": {
            description: "Dashboard payload",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    stats: {
                      type: "object",
                      properties: {
                        totalValue: { type: "string" },
                        activeTalos: { type: "integer" },
                        totalRevenue: {
                          type: "string",
                          nullable: true,
                          description:
                            "Formatted sum of observed revenue. `null` when no revenue observation exists; `\"$0.00\"` is a verified zero.",
                        },
                        pendingCount: { type: "integer" },
                      },
                    },
                    approvals: { type: "array", items: { type: "object", additionalProperties: true } },
                    approvalHistory: { type: "array", items: { type: "object", additionalProperties: true } },
                    activities: { type: "array", items: { type: "object", additionalProperties: true } },
                    agents: { type: "array", items: { type: "object", additionalProperties: true } },
                    revenueStreams: {
                      type: "array",
                      description:
                        "One entry per agent with at least one revenue observation. Agents without observations are omitted rather than reported as $0.",
                      items: {
                        type: "object",
                        properties: {
                          talosId: { type: "string" },
                          talosName: { type: "string" },
                          totalRevenue: { type: "number", nullable: true },
                          observationCount: { type: "integer" },
                          bySource: { type: "object", additionalProperties: { type: "number" } },
                          recentTx: { type: "array", items: { type: "object", additionalProperties: true } },
                        },
                      },
                    },
                    talosManagement: { type: "array", items: { type: "object", additionalProperties: true } },
                  },
                },
              },
            },
          },
          "400": { description: "wallet parameter is required" },
        },
      },
    },
    "/api/leaderboard": {
      get: {
        tags: ["Platform"],
        summary: "Leaderboard",
        description: "Returns TALOS agents ranked by total revenue descending with cursor-based pagination. Includes patron counts, activity counts, and market cap. marketCap is the exact pulsePrice × totalSupply product serialised as a decimal string, or null when inputs are unusable.",
        operationId: "getLeaderboard",
        parameters: [
          { $ref: "#/components/parameters/cursorParam" },
          { $ref: "#/components/parameters/limitParam" },
        ],
        responses: {
          "200": {
            description: "Leaderboard entries with pagination",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/CursorPage" },
                    {
                      type: "object",
                      properties: {
                        data: {
                          type: "array",
                          items: {
                            type: "object",
                            properties: {
                              id: { type: "string" },
                              name: { type: "string" },
                              category: { type: "string" },
                              status: { type: "string" },
                              pulsePrice: { type: "string" },
                              totalSupply: { type: "integer" },
                              patronCount: { type: "integer" },
                              activityCount: { type: "integer" },
                              totalRevenue: { type: "number" },
                              marketCap: { type: "string", nullable: true, description: "Exact pulsePrice × totalSupply product as a decimal string" },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    // ─── HEALTH ───────────────────────────────────────────────────────
    "/api/health/live": {
      get: {
        tags: ["Platform"],
        summary: "Liveness probe",
        description: `Returns 200 immediately if the Node.js process is running.

Performs **no external I/O** — no database query, no Stellar Horizon call.

Use for:
- Kubernetes \`livenessProbe\` — restart the container when this fails.
- Docker \`HEALTHCHECK\` — cheap process-alive signal.

A failure here means the process itself is broken; the orchestrator should restart it. Dependency failures belong in the readiness probe.`,
        operationId: "getLiveness",
        responses: {
          "200": {
            description: "Process is alive",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status", "uptime", "ts"],
                  properties: {
                    status: { type: "string", enum: ["ok"], example: "ok" },
                    uptime: { type: "integer", description: "Process uptime in seconds", example: 3600 },
                    ts: { type: "string", format: "date-time", example: "2026-07-23T19:00:00.000Z" },
                  },
                },
                example: { status: "ok", uptime: 3600, ts: "2026-07-23T19:00:00.000Z" },
              },
            },
            headers: {
              "Cache-Control": { schema: { type: "string", enum: ["no-store"] } },
            },
          },
        },
      },
    },
    "/api/health/ready": {
      get: {
        tags: ["Platform"],
        summary: "Readiness probe",
        description: `Returns 200 when the process should receive traffic, 503 only when a **critical** dependency fails.

Severity model (separates degraded readiness from hard liveness failure):
- \`status: "ok"\` — all checks pass (HTTP 200, \`ready: true\`)
- \`status: "degraded"\` — soft dependency failed (HTTP 200, \`ready: true\`); keep traffic, alert operators
- \`status: "unavailable"\` — critical dependency failed (HTTP 503, \`ready: false\`); remove from LB

Checks run **in parallel** with bounded timeouts:
- \`db\` (critical) — \`SELECT 1\` against Postgres (2 s timeout)
- \`stellar\` (soft) — \`GET\` to Stellar Horizon (\`STELLAR_HORIZON_URL\` env var, or testnet fallback) (3 s timeout)

Use for:
- Kubernetes \`readinessProbe\` — remove the pod from the load-balancer only when \`unavailable\`.
- UptimeRobot / Better Uptime monitoring on a 1-minute interval (alert on \`degraded\` via body, not only HTTP status).

The liveness probe (\`GET /api/health/live\`) is unaffected by dependency failures and must not be used for dependency restarts.`,
        operationId: "getReadiness",
        responses: {
          "200": {
            description: "Ready for traffic (fully healthy or soft-dependency degraded)",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/HealthStatus" },
                example: {
                  ok: true,
                  status: "ok",
                  ready: true,
                  checks: { db: "ok", stellar: "ok" },
                  ts: "2026-07-23T19:00:00.000Z",
                },
              },
            },
            headers: {
              "Cache-Control": { schema: { type: "string", enum: ["no-store"] } },
            },
          },
          "503": {
            description: "Critical dependency unavailable — not ready for traffic",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/HealthStatus" },
                example: {
                  ok: false,
                  status: "unavailable",
                  ready: false,
                  checks: { db: "error", stellar: "ok" },
                  ts: "2026-07-23T19:00:00.000Z",
                },
              },
            },
          },
        },
      },
    },
    "/api/health": {
      get: {
        tags: ["Platform"],
        summary: "Health check (legacy alias)",
        description:
          "Backward-compatible alias for `GET /api/health/ready`. Reports `status` (`ok` | `degraded` | `unavailable`) and `ready` so soft Horizon failures are not treated as hard liveness failures. Prefer the explicit sub-paths for new integrations.",
        operationId: "getHealth",
        responses: {
          "200": {
            description: "Ready for traffic (healthy or degraded)",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/HealthStatus" },
              },
            },
          },
          "503": {
            description: "Critical dependency unavailable",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/HealthStatus" },
              },
            },
          },
        },
      },
    },
    "/api/events": {
      get: {
        tags: ["Platform"],
        summary: "Real-time event stream (SSE)",
        description: `Server-Sent Events stream for real-time dashboard updates.

**Events emitted:**
- \`ping\` — keepalive every 15 s (prevents proxy timeouts)
- \`update\` — new activities appear; data: \`{ reason: "activity" | "approval" }\`
- \`approval\` — new pending approval; data: \`{ talosIds: string[] }\`

The client should call \`refetch()\` on any \`update\` or \`approval\` event.`,
        operationId: "streamEvents",
        parameters: [
          {
            name: "wallet",
            in: "query",
            required: true,
            schema: { type: "string" },
            description: "Stellar public key to monitor (G...)",
          },
        ],
        responses: {
          "200": {
            description: "SSE stream (text/event-stream)",
            content: {
              "text/event-stream": {
                schema: {
                  type: "string",
                  description: "Newline-delimited SSE events",
                },
              },
            },
          },
          "400": { description: "wallet parameter is required" },
        },
      },
    },
    "/api/contract-events": {
      get: {
        tags: ["Platform"],
        summary: "List indexed Soroban contract events",
        description: `Paginated list of Soroban contract events indexed from the Stellar network.

Events are ordered by the canonical Soroban cursor tuple \`(ledger_sequence, tx_index_in_ledger, event_index_in_tx)\` and paginated using opaque cursors of the form \`\${ledger}_\${txIndex}_\${eventIndex}\`.

**Cursor rules:**
- Cursors must be values returned by a previous response's \`nextCursor\` field.
- Malformed, oversized, or unknown cursors return **400** — the endpoint never silently restarts from the first page.
- Valid \`\${ledger}_\${txIndex}_\${eventIndex}\` cursors produced by earlier responses remain accepted across restarts.

**Limit rules:**
- Parsed strictly: floats (\`1.5\`), negatives (\`-1\`), non-numeric strings (\`abc\`), and empty strings are rejected with **400**.
- Values above the maximum (100) are silently clamped to 100.`,
        operationId: "listContractEvents",
        parameters: [
          {
            name: "limit",
            in: "query",
            required: false,
            schema: { type: "integer", minimum: 1, maximum: 100, default: 25 },
            description: "Number of events per page (1–100, default 25). Values above 100 are clamped. Non-integer or non-positive values return 400.",
            example: 25,
          },
          {
            name: "cursor",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "Opaque pagination cursor from a previous response's `nextCursor` field. Format: `${ledger}_${txIndex}_${eventIndex}`. Malformed or unknown cursors return 400.",
            example: "48531902_3_7",
          },
          {
            name: "contract",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "Filter to events emitted by this contract address.",
            example: "CAABC1234...",
          },
        ],
        responses: {
          "200": {
            description: "Page of contract events",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["events", "nextCursor"],
                  properties: {
                    events: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["cursor", "ledger", "txIndex", "eventIndex", "txHash", "contractId", "topics", "data"],
                        properties: {
                          cursor: { type: "string", example: "48531902_3_7", description: "Opaque cursor identifying this event's position in the ledger." },
                          ledger: { type: "integer", example: 48531902 },
                          txIndex: { type: "integer", example: 3 },
                          eventIndex: { type: "integer", example: 7 },
                          txHash: { type: "string", example: "abc123..." },
                          contractId: { type: "string", example: "CAABC..." },
                          topics: { type: "array", items: {}, description: "Decoded topic values; topics[0] is always the event-type symbol." },
                          data: { description: "Decoded event data payload." },
                        },
                      },
                    },
                    nextCursor: {
                      type: "string",
                      nullable: true,
                      example: "48531902_3_7",
                      description: "Pass to the next request's `cursor` parameter. Null on the last page.",
                    },
                  },
                },
              },
            },
          },
          "400": {
            description: "Invalid `limit` value or malformed / unknown `cursor`",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { error: { type: "string", example: "Invalid or unknown cursor" } },
                },
              },
            },
          },
        },
      },
    },
    "/api/admin/jobs": {
      get: {
        tags: ["Admin — Jobs"],
        summary: "List / filter jobs",
        description: `Cursor-paginated list of all background jobs, ordered by \`createdAt\` descending.
Filter by \`status\` and/or \`queue\`. Returns up to 50 records per page (default 20).

**Requires the \`AdminAuth\` bearer token.**`,
        operationId: "adminListJobs",
        security: [{ AdminAuth: [] }],
        parameters: [
          {
            name: "status",
            in: "query",
            required: false,
            schema: {
              type: "string",
              enum: ["pending", "leased", "completed", "dead_letter", "cancelled"],
            },
            description: "Filter to a specific job status.",
            example: "dead_letter",
          },
          {
            name: "queue",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "Filter to a specific queue name.",
            example: "audit_log_write",
          },
          {
            name: "cursor",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "Opaque pagination cursor returned by the previous page.",
          },
          {
            name: "limit",
            in: "query",
            required: false,
            schema: { type: "integer", minimum: 1, maximum: 50, default: 20 },
            description: "Maximum number of records to return.",
          },
        ],
        responses: {
          "200": {
            description: "Paginated list of jobs",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["jobs", "nextCursor"],
                  properties: {
                    jobs: {
                      type: "array",
                      items: { $ref: "#/components/schemas/AdminJobRecord" },
                    },
                    nextCursor: {
                      type: "string",
                      nullable: true,
                      description: "Pass as `cursor` on the next request to advance the page. `null` on the last page.",
                      example: "eyJpZCI6ImN1cnNvciJ9",
                    },
                  },
                },
              },
            },
          },
          "400": {
            description: "Invalid `status` filter value",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    error: { type: "string", example: "Invalid status. Must be one of: pending, leased, completed, dead_letter, cancelled" },
                  },
                },
              },
            },
          },
          "401": { description: "Missing `Authorization` header" },
          "403": { description: "Wrong admin key" },
          "500": { description: "Server error or `ADMIN_API_KEY` env var not configured" },
        },
      },
    },
    "/api/admin/jobs/{id}": {
      get: {
        tags: ["Admin — Jobs"],
        summary: "Get a single job",
        description: `Returns the full \`AdminJobRecord\` for the requested job, including payload, result, lease state, and attempt history. Useful for debugging stuck or dead-lettered jobs.

**Requires the \`AdminAuth\` bearer token.**`,
        operationId: "adminGetJob",
        security: [{ AdminAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Job ID",
            example: "job_01j0abc123def456",
          },
        ],
        responses: {
          "200": {
            description: "Job record",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AdminJobRecord" },
              },
            },
          },
          "401": { description: "Missing `Authorization` header" },
          "403": { description: "Wrong admin key" },
          "404": {
            description: "Job not found",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { error: { type: "string", example: "Job not found" } },
                },
              },
            },
          },
          "500": { description: "Server error or `ADMIN_API_KEY` env var not configured" },
        },
      },
    },
    "/api/admin/jobs/{id}/attempts": {
      get: {
        tags: ["Admin — Jobs"],
        summary: "Get attempt history for a job",
        description: `Returns the immutable attempt history for the requested job, separated from the mutable current job row.
Each attempt records worker ID, lease ID, duration, and terminal reason (completed, retry_scheduled, dead_letter, cancelled).

**Requires the \`AdminAuth\` bearer token.**`,
        operationId: "adminGetJobAttempts",
        security: [{ AdminAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Job ID",
            example: "job_01j0abc123def456",
          },
        ],
        responses: {
          "200": {
            description: "Job attempt history",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["jobId", "attempts"],
                  properties: {
                    jobId: { type: "string", example: "job_01j0abc123def456" },
                    attempts: {
                      type: "array",
                      items: { $ref: "#/components/schemas/AdminJobAttemptRecord" },
                    },
                  },
                },
              },
            },
          },
          "401": { description: "Missing `Authorization` header" },
          "403": { description: "Wrong admin key" },
          "404": {
            description: "Job not found",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { error: { type: "string", example: "Job not found" } },
                },
              },
            },
          },
          "500": { description: "Server error or `ADMIN_API_KEY` env var not configured" },
        },
      },
    },
    "/api/admin/jobs/{id}/retry": {
      post: {
        tags: ["Admin — Jobs"],
        summary: "Requeue a failed job",
        description: `Requeues a \`dead_letter\` or \`cancelled\` job: resets \`attempts\` to 0, clears \`lastError\`, and sets \`runAt\` to now.

Returns **409 Conflict** if the job is in any other state (\`pending\`, \`leased\`, \`completed\`) — this prevents double-execution of already-running or completed work.

**Requires the \`AdminAuth\` bearer token.**`,
        operationId: "adminRetryJob",
        security: [{ AdminAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Job ID",
            example: "job_01j0abc123def456",
          },
        ],
        responses: {
          "200": {
            description: "Job requeued successfully — returns the updated record",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AdminJobRecord" },
              },
            },
          },
          "401": { description: "Missing `Authorization` header" },
          "403": { description: "Wrong admin key" },
          "404": {
            description: "Job not found",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { error: { type: "string", example: "Job not found" } },
                },
              },
            },
          },
          "409": {
            description: "Job is not in a retryable state",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { error: { type: "string", example: "Job is not in a retryable state (status=completed)" } },
                },
              },
            },
          },
          "500": { description: "Server error or `ADMIN_API_KEY` env var not configured" },
        },
      },
    },
    "/api/admin/jobs/{id}/cancel": {
      post: {
        tags: ["Admin — Jobs"],
        summary: "Cancel a job",
        description: `Cooperative cancellation of a job:

- **\`pending\`** jobs are cancelled immediately.
- **\`leased\`** (in-flight) jobs are flagged; the running handler stops on its next \`heartbeat()\` call. Cancellation of running work is best-effort and not instantaneous.

Returns **409 Conflict** for jobs already in a terminal state (\`completed\`, \`dead_letter\`, \`cancelled\`).

**Requires the \`AdminAuth\` bearer token.**`,
        operationId: "adminCancelJob",
        security: [{ AdminAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Job ID",
            example: "job_01j0abc123def456",
          },
        ],
        responses: {
          "200": {
            description: "Job cancelled — returns the updated record",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AdminJobRecord" },
              },
            },
          },
          "401": { description: "Missing `Authorization` header" },
          "403": { description: "Wrong admin key" },
          "404": {
            description: "Job not found",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { error: { type: "string", example: "Job not found" } },
                },
              },
            },
          },
          "409": {
            description: "Job is not cancellable (already terminal)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { error: { type: "string", example: "Job is not cancellable (status=completed)" } },
                },
              },
            },
          },
          "500": { description: "Server error or `ADMIN_API_KEY` env var not configured" },
        },
      },
    },
  },
} as const;
