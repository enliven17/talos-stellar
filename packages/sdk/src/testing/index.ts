/**
 * Test utilities for mocking the Talos API (`@talos-protocol/sdk/testing`).
 *
 * `createMockFetch` returns a `fetch`-compatible function driven by a route
 * table keyed by `"METHOD /path"` (query strings are ignored when matching).
 * Every call is recorded on `mock.requests` for assertions. No network I/O.
 */

/** A request as seen by a mock route handler and recorded on `mock.requests`. */
export interface MockRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

export type MockRouteHandler = (request: MockRequest) => Response | Promise<Response>;

/**
 * Route table: keys are `"METHOD /path"` (e.g. `"GET /v1/health"`); the key
 * `"*"` matches any request no other route matched.
 */
export type MockRoutes = Record<string, MockRouteHandler>;

export interface MockFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
  readonly requests: MockRequest[];
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export function createMockFetch(routes: MockRoutes): MockFetch {
  const requests: MockRequest[] = [];
  const mock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const isRequest = typeof Request !== "undefined" && input instanceof Request;
    const url = isRequest ? (input as Request).url : String(input);
    const method = (init?.method ?? (isRequest ? (input as Request).method : "GET")).toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    const request: MockRequest = {
      method,
      url,
      headers: headersToRecord(init?.headers ?? (isRequest ? (input as Request).headers : undefined)),
      body,
    };
    requests.push(request);

    const pathname = new URL(url, "http://mock.invalid").pathname;
    const handler = routes[`${method} ${pathname}`] ?? routes["*"];
    if (!handler) {
      throw new Error(`createMockFetch: no route matched ${method} ${pathname}`);
    }
    return handler(request);
  };
  return Object.assign(mock, { requests });
}

export const builders = {
  json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  },
  text(body: string, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(body, {
      status,
      headers: { "content-type": "text/plain; charset=utf-8", ...headers },
    });
  },
  empty(status = 204): Response {
    return new Response(null, { status });
  },
};

const MOCK_JOB_ID = "job_mock_123";

export const presets = {
  /** `POST /v1/jobs` answers with an x402 payment challenge. */
  x402Challenge(): MockRoutes {
    return {
      "POST /v1/jobs": () =>
        builders.json(
          {
            x402Version: "1",
            error: "payment_required",
            accepts: [
              {
                scheme: "exact",
                network: "stellar-testnet",
                maxAmountRequired: "1000000",
                asset: "USDC",
                payTo: "GMOCKPAYEE",
                resource: "/v1/jobs",
              },
            ],
          },
          402,
        ),
    };
  },

  /** Create a job, then each `GET` advances it: queued → running → succeeded. */
  jobLifecycle(): MockRoutes {
    const states = ["running", "succeeded"];
    let polls = 0;
    return {
      "POST /v1/jobs": () => builders.json({ id: MOCK_JOB_ID, status: "queued" }, 202),
      [`GET /v1/jobs/${MOCK_JOB_ID}`]: () => {
        const status = states[Math.min(polls, states.length - 1)];
        polls += 1;
        return builders.json({ id: MOCK_JOB_ID, status }, 200);
      },
    };
  },

  /** `GET /v1/jobs` pages through `items` using an opaque offset cursor. */
  pagination<T>(options: { items: readonly T[]; pageSize?: number; path?: string }): MockRoutes {
    const pageSize = options.pageSize ?? 10;
    return {
      [`GET ${options.path ?? "/v1/jobs"}`]: (request) => {
        const query = new URL(request.url, "http://mock.invalid").searchParams;
        const start = Number(query.get("cursor") ?? 0) || 0;
        const limit = Number(query.get("limit") ?? pageSize) || pageSize;
        const end = start + limit;
        return builders.json(
          {
            items: options.items.slice(start, end),
            nextCursor: end < options.items.length ? String(end) : null,
          },
          200,
        );
      },
    };
  },

  /** Every request answers with a structured `{ error: { code, message } }` envelope. */
  errorEnvelope(options: { status: number; code: string; message: string }): MockRoutes {
    return {
      "*": () =>
        builders.json({ error: { code: options.code, message: options.message } }, options.status),
    };
  },
};
