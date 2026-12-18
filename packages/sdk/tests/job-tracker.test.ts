/**
 * Tests for TalosClient.trackJob and JobTracker (#1017)
 *
 * Covers:
 *  - Happy path SSE streaming: ordered, deduplicated progress events ending with the result
 *  - Deduplication across events using SeenStore (both in-memory and custom)
 *  - Fallback engages on stream errors (tested with chaos transport fixtures)
 *  - Mid-stream disconnect: fallback resumes via polling without duplicate events
 *  - Abort cleans up streams and active timers (no timers remaining after abort)
 *  - Wall-clock timeoutMs cleans up streams and timers
 *  - Typed terminal outcomes: completed, failed (JobFailedError), cancelled (JobCancelledError)
 *  - throwOnTerminalError: false yields the terminal result without throwing
 *  - Break in for-await iteration cleans up streams and timers
 *  - Standalone trackJob helper
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  TalosClient,
  TalosAPIError,
  TalosTimeoutError,
  JobTracker,
  trackJob,
  JobFailedError,
  JobCancelledError,
  JobTrackAbortedError,
  JobTrackTimeoutError,
  TalosCursorValidationError,
  InMemorySeenStore,
  type TrackJobEvent,
  type CommerceJob,
  type SeenStore,
} from "../src/index.js";
import {
  ChaosInjector,
  FaultType,
} from "../src/chaos.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

function sseStream(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({
      "content-type": "text/event-stream",
    }),
    body,
    text: async () => "",
  } as unknown as Response;
}

function jsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({
      "content-type": "application/json",
    }),
    json: async () => data,
    text: async () => JSON.stringify(data),
  } as unknown as Response;
}

function makeJob(status: "pending" | "completed" | "failed" | "cancelled", progress?: any, result?: any): CommerceJob {
  return {
    id: "job-1017",
    talosId: "talos-provider",
    requesterTalosId: "talos-buyer",
    serviceName: "data-analysis",
    status,
    progress: progress ?? (status === "completed" ? { percent: 100, stage: "completed" } : { percent: 50, stage: "processing" }),
    result: result ?? (status === "completed" ? { answer: 42 } : undefined),
    amount: "10.00",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
  };
}

describe("JobTracker backpressure", () => {
  it("rejects a queue size below the supported positive-integer boundary", () => {
    const client = new TalosClient({ baseUrl: "http://localhost" });
    expect(
      () => new JobTracker(client, "job-queue", { queueMaxSize: 0 }),
    ).toThrow("queueMaxSize must be a positive integer");
  });

  it("pauses consumption and bounds drop-newest overflow", () => {
    const client = new TalosClient({ baseUrl: "http://localhost" });
    const tracker = new JobTracker(client, "job-queue", {
      queueMaxSize: 2,
      queueOverflow: "drop-newest",
    });

    tracker.pause();
    expect(tracker.isPaused).toBe(true);

    const event = (type: "snapshot" | "progress"): TrackJobEvent => ({
      type,
      jobId: "job-queue",
      status: "pending",
      progress: null,
      percent: null,
      stage: type,
      message: null,
      result: null,
      source: "stream",
      receivedAt: new Date(),
      raw: {},
    });

    const queue = tracker as unknown as {
      enqueue(entry: { kind: "value"; value: TrackJobEvent }): void;
    };
    queue.enqueue({ kind: "value", value: event("snapshot") });
    queue.enqueue({ kind: "value", value: event("progress") });
    queue.enqueue({ kind: "value", value: event("progress") });

    expect(tracker.queuedEventCount).toBe(2);
    expect(tracker.droppedEventCount).toBe(1);

    tracker.resume();
    expect(tracker.isPaused).toBe(false);
  });
});

describe("TalosClient.trackJob (#1017)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("rejects a cursor from another API origin before polling or streaming", () => {
    const client = new TalosClient({
      baseUrl: "https://api.example.com",
      fetch: vi.fn(),
    });
    const cursor = JSON.stringify({
      version: 1,
      origin: "https://other.example.com",
      stream: "/api/jobs/job-1017/progress",
      eventId: "event-1",
    });

    expect(() =>
      client.trackJob("job-1017", { cursor, preferSse: false }),
    ).toThrowError(TalosCursorValidationError);
  });

  // ── 1. Happy path SSE Streaming ─────────────────────────────────────────────

  describe("Happy path SSE streaming", () => {
    it("yields ordered, de-duplicated progress and ends with the result", async () => {
      const sseBody = sseStream(
        'event: snapshot\ndata: {"id":"job-1017","status":"pending","progress":{"percent":10,"stage":"init","message":"Initializing"}}\n\n',
        'event: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":50,"stage":"processing","message":"Working"}}\n\n',
        'event: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":90,"stage":"finishing","message":"Wrapping up"}}\n\n',
        'event: done\ndata: {"id":"job-1017","status":"completed","result":{"answer":42}}\n\n',
      );

      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          return Promise.resolve(sseResponse(sseBody));
        }
        if (url.includes("/result")) {
          return Promise.resolve(jsonResponse(makeJob("completed", null, { answer: 42 })));
        }
        return Promise.reject(new Error(`Unexpected url: ${url}`));
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        apiKey: "test-key",
        fetch: mockFetch,
      });

      const events: TrackJobEvent[] = [];
      const tracker = client.trackJob("job-1017");

      const iteratePromise = (async () => {
        for await (const evt of tracker) {
          events.push(evt);
        }
      })();

      await vi.runAllTimersAsync();
      await iteratePromise;

      // Acceptance criterion: Iterator yields ordered progress and ends with the result
      expect(events.length).toBe(4);

      expect(events[0].type).toBe("snapshot");
      expect(events[0].percent).toBe(10);
      expect(events[0].stage).toBe("init");
      expect(events[0].source).toBe("stream");

      expect(events[1].type).toBe("progress");
      expect(events[1].percent).toBe(50);
      expect(events[1].stage).toBe("processing");

      expect(events[2].type).toBe("progress");
      expect(events[2].percent).toBe(90);
      expect(events[2].stage).toBe("finishing");

      expect(events[3].type).toBe("result");
      expect(events[3].status).toBe("completed");
      expect(events[3].result).toEqual({ answer: 42 });

      // Check tracker.result Promise resolves with the full CommerceJob
      const finalJob = await tracker.result;
      expect(finalJob.status).toBe("completed");
      expect(finalJob.result).toEqual({ answer: 42 });
    });
  });

  // ── 2. Deduplication with SeenStore ─────────────────────────────────────────

  describe("Deduplication with SeenStore", () => {
    it("suppresses duplicate events with identical progress content or event IDs", async () => {
      const sseBody = sseStream(
        'event: snapshot\ndata: {"id":"job-1017","status":"pending","progress":{"percent":20,"stage":"step1","updatedAt":"2026-01-01T00:00:01Z"}}\n\n',
        // Duplicate snapshot content
        'event: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":20,"stage":"step1","updatedAt":"2026-01-01T00:00:01Z"}}\n\n',
        // New update with explicit id
        'id: evt-unique-2\nevent: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":60,"stage":"step2","updatedAt":"2026-01-01T00:00:02Z"}}\n\n',
        // Duplicate with same id
        'id: evt-unique-2\nevent: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":60,"stage":"step2","updatedAt":"2026-01-01T00:00:02Z"}}\n\n',
        // Completion
        'event: done\ndata: {"id":"job-1017","status":"completed","result":{"success":true}}\n\n',
      );

      const seenStore = new InMemorySeenStore();
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          return Promise.resolve(sseResponse(sseBody));
        }
        if (url.includes("/result")) {
          return Promise.resolve(jsonResponse(makeJob("completed", null, { success: true })));
        }
        return Promise.reject(new Error(`Unexpected url: ${url}`));
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const events: TrackJobEvent[] = [];
      const tracker = client.trackJob("job-1017", { seenStore });

      const iteratePromise = (async () => {
        for await (const evt of tracker) {
          events.push(evt);
        }
      })();

      await vi.runAllTimersAsync();
      await iteratePromise;

      // Duplicates must be suppressed: only 20%, 60%, and completion
      expect(events.length).toBe(3);
      expect(events[0].percent).toBe(20);
      expect(events[1].percent).toBe(60);
      expect(events[2].type).toBe("result");
      expect(events[2].result).toEqual({ success: true });
    });
  });

  // ── 3. Fallback on stream errors with chaos transport ───────────────────────

  describe("Fallback engages on stream errors (chaos transport fixtures)", () => {
    it("engages fallback polling when SSE encounters NETWORK_DROP fault", async () => {
      // Setup chaos injector where the first draw (SSE connection) injects NETWORK_DROP,
      // while subsequent draws (polling HTTP requests) proceed normally.
      let drawCount = 0;
      const sequenceRandom = () => (drawCount++ === 0 ? 0 : 1);
      const chaos = new ChaosInjector({ random: sequenceRandom });
      chaos.registerFault({
        type: FaultType.NETWORK_DROP,
        probability: 0.5,
      });

      let pollCount = 0;
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          // If fetch is called for SSE, return an empty stream that errors or closes
          return Promise.reject(new Error("Network drop simulated"));
        }
        if (url.includes("/result")) {
          pollCount++;
          if (pollCount === 1) {
            return Promise.resolve(jsonResponse(makeJob("pending", { percent: 30, stage: "polled_step" })));
          }
          return Promise.resolve(jsonResponse(makeJob("completed", { percent: 100, stage: "done" }, { fallbackResult: "ok" })));
        }
        return Promise.reject(new Error(`Unexpected url: ${url}`));
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const events: TrackJobEvent[] = [];
      const tracker = client.trackJob("job-1017", {
        chaosInjector: chaos,
        intervalMs: 100,
        maxIntervalMs: 200,
      });

      const iteratePromise = (async () => {
        for await (const evt of tracker) {
          events.push(evt);
        }
      })();

      // Run fake timers to advance SSE error + polling backoff intervals
      await vi.runAllTimersAsync();
      await iteratePromise;

      // Acceptance criterion: Fallback engages on stream errors
      expect(tracker.fallbackEngaged).toBe(true);
      expect(events.length).toBeGreaterThanOrEqual(2);
      expect(events.some((e) => e.source === "poll")).toBe(true);

      const finalEvent = events[events.length - 1];
      expect(finalEvent.type).toBe("result");
      expect(finalEvent.status).toBe("completed");
      expect(finalEvent.result).toEqual({ fallbackResult: "ok" });
    });
  });

  describe("Observable state transitions", () => {
    it("emits connecting, streaming, polling, and terminal during fallback", async () => {
      const streamBody = sseStream(
        'event: snapshot\ndata: {"id":"job-1017","status":"pending","progress":{"percent":30,"stage":"working","updatedAt":"2026-01-01T00:00:01Z"}}\n\n',
      );
      let pollCount = 0;
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          return Promise.resolve(sseResponse(streamBody));
        }
        pollCount += 1;
        return Promise.resolve(
          jsonResponse(
            pollCount === 1
              ? makeJob("pending", { percent: 30, stage: "working", updatedAt: "2026-01-01T00:00:01Z" })
              : makeJob("completed", { percent: 100, stage: "completed" }, { answer: 42 }),
          ),
        );
      });
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });
      const states: string[] = [];
      const tracker = client.trackJob("job-1017", {
        intervalMs: 50,
        maxIntervalMs: 50,
        staleAfterMs: 0,
        onStateChange: ({ state }) => states.push(state),
      });

      await vi.runAllTimersAsync();
      const finalJob = await tracker.result;

      expect(states).toEqual(["connecting", "streaming", "polling", "terminal"]);
      expect(finalJob.status).toBe("completed");
      expect(finalJob.result).toEqual({ answer: 42 });
    });

    it("reports stale at the configured inactivity boundary and recovers on fresh progress", async () => {
      let pollCount = 0;
      const mockFetch = vi.fn().mockImplementation(() => {
        pollCount += 1;
        if (pollCount === 1) {
          return Promise.resolve(jsonResponse(
            makeJob("pending", { percent: 10, stage: "working", updatedAt: "2026-01-01T00:00:01Z" }),
          ));
        }
        if (pollCount === 2) {
          return Promise.resolve(jsonResponse(
            makeJob("pending", { percent: 50, stage: "working", updatedAt: "2026-01-01T00:00:02Z" }),
          ));
        }
        return Promise.resolve(jsonResponse(
          makeJob("completed", { percent: 100, stage: "completed" }, { answer: 42 }),
        ));
      });
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });
      const states: string[] = [];
      const tracker = client.trackJob("job-1017", {
        preferSse: false,
        intervalMs: 100,
        maxIntervalMs: 100,
        backoffMultiplier: 1,
        staleAfterMs: 50,
        onStateChange: ({ state }) => states.push(state),
      });

      await vi.runAllTimersAsync();
      await tracker.result;

      expect(states).toEqual([
        "polling",
        "stale",
        "polling",
        "stale",
        "terminal",
      ]);
    });

    it("returns the same final job through SSE and polling", async () => {
      const finalJob = makeJob(
        "completed",
        { percent: 100, stage: "completed" },
        { answer: 42 },
      );
      const streamClient = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: vi.fn().mockResolvedValue(
          sseResponse(sseStream(`event: done\ndata: ${JSON.stringify(finalJob)}\n\n`)),
        ),
      });
      const pollClient = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: vi.fn().mockResolvedValue(jsonResponse(finalJob)),
      });
      const streamedTracker = streamClient.trackJob("job-1017", { staleAfterMs: 0 });
      const polledTracker = pollClient.trackJob("job-1017", {
        preferSse: false,
        staleAfterMs: 0,
      });

      await vi.runAllTimersAsync();
      const streamedResult = await streamedTracker.result;
      const polledResult = await polledTracker.result;

      expect(streamedResult).toEqual(finalJob);
      expect(polledResult).toEqual(finalJob);
      expect(streamedResult).toEqual(polledResult);
    });

    it("logs state callback errors without interrupting tracking", async () => {
      const finalJob = makeJob("completed");
      const logger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: vi.fn().mockResolvedValue(jsonResponse(finalJob)),
      });
      const tracker = client.trackJob("job-1017", {
        preferSse: false,
        staleAfterMs: 0,
        logger,
        onStateChange: () => {
          throw new Error("observer failed");
        },
      });

      await vi.runAllTimersAsync();

      await expect(tracker.result).resolves.toEqual(finalJob);
      expect(logger.error).toHaveBeenCalledWith(
        "track_job:state_handler_error",
        expect.objectContaining({ state: "polling" }),
      );
    });

    it("passes the tracker abort signal to the final result read", async () => {
      const streamResponse = sseResponse(
        sseStream('event: done\ndata: {"status":"completed"}\n\n'),
      );
      const finalJob = makeJob("completed", null, { answer: 42 });
      let signalAtCall: AbortSignal | undefined;
      let abortedAtCall: boolean | undefined;
      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes("/progress")) return Promise.resolve(streamResponse);
        if (url.includes("/result")) {
          signalAtCall = init?.signal ?? undefined;
          abortedAtCall = init?.signal?.aborted;
          return Promise.resolve(jsonResponse(finalJob));
        }
        return Promise.reject(new Error(`Unexpected url: ${url}`));
      });
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: fetchMock as any,
      });

      const tracker = client.trackJob("job-1017");
      await vi.runAllTimersAsync();

      await expect(tracker.result).resolves.toEqual(finalJob);
      expect(signalAtCall).toBeDefined();
      // The signal must still be live while the terminal lookup is in flight.
      expect(abortedAtCall).toBe(false);
    });

    it("falls back to streamed terminal details when the final result read fails", async () => {
      const streamResponse = sseResponse(
        sseStream('event: done\ndata: {"id":"job-1017","status":"completed","result":{"answer":42}}\n\n'),
      );
      const finalReadError = new Error("final job read failed");
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes("/progress")) return Promise.resolve(streamResponse);
        if (url.includes("/result")) {
          expect(init?.signal?.aborted).toBe(false);
          return Promise.reject(finalReadError);
        }
        return Promise.reject(new Error(`Unexpected url: ${url}`));
      });
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: fetchMock as any,
      });

      const tracker = client.trackJob("job-1017", { logger });
      const events: TrackJobEvent[] = [];
      const iteration = (async () => {
        for await (const event of tracker) events.push(event);
      })();

      await vi.runAllTimersAsync();
      await iteration;

      const terminalEvent = events.at(-1);
      expect(terminalEvent?.type).toBe("result");
      expect(terminalEvent?.status).toBe("completed");
      expect(terminalEvent?.result).toEqual({ answer: 42 });

      const finalJob = await tracker.result;
      expect(finalJob.id).toBe("job-1017");
      expect(finalJob.status).toBe("completed");
      expect(finalJob.result).toEqual({ answer: 42 });
      expect(logger.warn).toHaveBeenCalledWith(
        "track_job:final_result_fetch_failed",
        expect.objectContaining({ jobId: "job-1017" }),
      );
    });

    it("surfaces an abort during the final result read instead of falling back", async () => {
      const streamResponse = sseResponse(
        sseStream('event: done\ndata: {"id":"job-1017","status":"completed","result":{"answer":42}}\n\n'),
      );
      let notifyFinalFetchStarted!: () => void;
      const finalFetchStarted = new Promise<void>((resolve) => {
        notifyFinalFetchStarted = resolve;
      });
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) return Promise.resolve(streamResponse);
        if (url.includes("/result")) {
          notifyFinalFetchStarted();
          return new Promise(() => {});
        }
        return Promise.reject(new Error(`Unexpected url: ${url}`));
      });
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: fetchMock as any,
      });
      const controller = new AbortController();
      const tracker = client.trackJob("job-1017", { signal: controller.signal });
      const iteration = (async () => {
        for await (const _ of tracker) {
          // consume
        }
      })();
      const rejection = expect(iteration).rejects.toThrow(JobTrackAbortedError);

      await finalFetchStarted;
      controller.abort();
      await vi.runAllTimersAsync();

      await rejection;
      await expect(tracker.result).rejects.toThrow(JobTrackAbortedError);
    });
  });

  // ── 4. Mid-stream disconnect and seamless polling recovery ──────────────────

  describe("Mid-stream disconnect with deduplication", () => {
    it("resumes progress via polling after mid-stream SSE disconnect without duplicating progress", async () => {
      // SSE emits 25% then stream terminates unexpectedly
      const sseBody = sseStream(
        'event: snapshot\ndata: {"id":"job-1017","status":"pending","progress":{"percent":25,"stage":"downloading","updatedAt":"2026-01-01T00:00:01Z"}}\n\n',
      );

      let pollCall = 0;
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          return Promise.resolve(sseResponse(sseBody));
        }
        if (url.includes("/result")) {
          pollCall++;
          if (pollCall === 1) {
            // First poll returns the same 25% state already received from SSE (should be deduplicated)
            return Promise.resolve(jsonResponse(makeJob("pending", { percent: 25, stage: "downloading", updatedAt: "2026-01-01T00:00:01Z" })));
          }
          if (pollCall === 2) {
            // Next poll returns 75% progress
            return Promise.resolve(jsonResponse(makeJob("pending", { percent: 75, stage: "processing", updatedAt: "2026-01-01T00:00:02Z" })));
          }
          // Final poll returns completed
          return Promise.resolve(jsonResponse(makeJob("completed", { percent: 100, stage: "completed" }, { data: [1, 2, 3] })));
        }
        return Promise.reject(new Error(`Unexpected url: ${url}`));
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const tracker = client.trackJob("job-1017", {
        intervalMs: 100,
        maxIntervalMs: 200,
      });

      const events: TrackJobEvent[] = [];
      const iteratePromise = (async () => {
        for await (const evt of tracker) {
          events.push(evt);
        }
      })();

      await vi.runAllTimersAsync();
      await iteratePromise;

      // 25% from SSE, 75% from polling, and result from polling. Duplicate 25% was suppressed.
      expect(events.length).toBe(3);
      expect(events[0].percent).toBe(25);
      expect(events[0].source).toBe("stream");

      expect(events[1].percent).toBe(75);
      expect(events[1].source).toBe("poll");

      expect(events[2].type).toBe("result");
      expect(events[2].result).toEqual({ data: [1, 2, 3] });
      expect(events[2].source).toBe("poll");
    });
  });

  // ── 5. Abort and cleanup ────────────────────────────────────────────────────

  describe("Abort and resource cleanup", () => {
    it("does not restart polling after repeated iterator stops", async () => {
      let notifyStreamFetch!: () => void;
      const streamFetchStarted = new Promise<void>((resolve) => {
        notifyStreamFetch = resolve;
      });
      const sseBody = new ReadableStream({ start() {} });
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          notifyStreamFetch();
          return Promise.resolve(sseResponse(sseBody));
        }
        return Promise.resolve(jsonResponse(makeJob("pending")));
      });
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });
      const tracker = client.trackJob("job-1017");

      await streamFetchStarted;
      await Promise.resolve();
      await tracker.return();
      await tracker.return();
      await vi.runAllTimersAsync();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("cleans up streams and timers when caller signal aborts", async () => {
      // A fetch that keeps returning pending indefinitely
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          // Return an SSE response that never closes
          return Promise.resolve(sseResponse(new ReadableStream({ start() {} })));
        }
        return Promise.resolve(jsonResponse(makeJob("pending")));
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const controller = new AbortController();
      const tracker = client.trackJob("job-1017", {
        signal: controller.signal,
        intervalMs: 100,
      });

      const rejection = expect(async () => {
        for await (const _ of tracker) {
          // consume
        }
      }).rejects.toThrow(TalosTimeoutError);

      // Abort during tracking
      controller.abort();

      await vi.runAllTimersAsync();
      await rejection;

      // Acceptance criterion: Abort cleans up streams and timers
      expect(vi.getTimerCount()).toBe(0);
    });

    it("throws immediately and leaves no timers when signal is already aborted", async () => {
      const client = new TalosClient({ baseUrl: "https://api.example.com" });
      const controller = new AbortController();
      controller.abort();

      const tracker = client.trackJob("job-1017", { signal: controller.signal });

      await expect(async () => {
        for await (const _ of tracker) {
          // consume
        }
      }).rejects.toThrow(JobTrackAbortedError);

      expect(vi.getTimerCount()).toBe(0);
    });

    it("cleans up streams and timers when break is used in for-await", async () => {
      const sseBody = sseStream(
        'event: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":10}}\n\n',
        'event: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":20}}\n\n',
      );

      const mockFetch = vi.fn().mockResolvedValue(sseResponse(sseBody));
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const tracker = client.trackJob("job-1017");

      const iteratePromise = (async () => {
        for await (const evt of tracker) {
          if (evt.percent === 10) {
            break; // early exit
          }
        }
      })();

      await vi.runAllTimersAsync();
      await iteratePromise;

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // ── 6. Timeout handling ─────────────────────────────────────────────────────

  describe("Timeout handling", () => {
    it("throws JobTrackTimeoutError when timeoutMs elapses before completion", async () => {
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          return Promise.resolve(sseResponse(new ReadableStream({ start() {} })));
        }
        return Promise.resolve(jsonResponse(makeJob("pending")));
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const tracker = client.trackJob("job-1017", {
        timeoutMs: 300,
        intervalMs: 100,
      });

      const rejection = expect(async () => {
        for await (const _ of tracker) {
          // consume
        }
      }).rejects.toThrow(JobTrackTimeoutError);

      await vi.advanceTimersByTimeAsync(350);
      await rejection;

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // ── 7. Typed terminal outcomes and errors ───────────────────────────────────

  describe("Typed terminal outcomes and errors", () => {
    it("releases stream readers and timers before resolving a terminal result", async () => {
      const encoder = new TextEncoder();
      let readerCancelCount = 0;
      const sseBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('event: done\ndata: {"status":"completed"}\n\n'),
          );
        },
        cancel() {
          readerCancelCount += 1;
        },
      });

      let resolveFinalResponse!: (response: Response) => void;
      const finalResponse = new Promise<Response>((resolve) => {
        resolveFinalResponse = resolve;
      });
      let notifyFinalFetchStarted!: () => void;
      const finalFetchStarted = new Promise<void>((resolve) => {
        notifyFinalFetchStarted = resolve;
      });
      let resultFetchCount = 0;
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          return Promise.resolve(sseResponse(sseBody));
        }
        if (url.includes("/result")) {
          resultFetchCount += 1;
          notifyFinalFetchStarted();
          return finalResponse;
        }
        return Promise.reject(new Error(`Unexpected url: ${url}`));
      });
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });
      const tracker = client.trackJob("job-1017", { timeoutMs: 10_000 });
      const events: TrackJobEvent[] = [];
      const iteration = (async () => {
        for await (const event of tracker) {
          events.push(event);
        }
      })();

      await finalFetchStarted;
      for (let i = 0; sseBody.locked && i < 10; i += 1) {
        await Promise.resolve();
      }
      const resourcesReleasedBeforeLookupFinished =
        readerCancelCount === 1 &&
        !sseBody.locked &&
        vi.getTimerCount() === 0;

      resolveFinalResponse(
        jsonResponse(makeJob("completed", null, { answer: 42 })),
      );
      await vi.runAllTimersAsync();
      await iteration;

      expect(resourcesReleasedBeforeLookupFinished).toBe(true);
      expect(resultFetchCount).toBe(1);
      expect(events.at(-1)?.type).toBe("result");
    });

    it("throws JobFailedError when job reaches failed status", async () => {
      const sseBody = sseStream(
        'event: done\ndata: {"id":"job-1017","status":"failed"}\n\n',
      );

      const mockFetch = vi.fn().mockResolvedValue(sseResponse(sseBody));
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const tracker = client.trackJob("job-1017");

      const rejection = expect(async () => {
        for await (const _ of tracker) {
          // consume
        }
      }).rejects.toThrow(JobFailedError);

      await vi.runAllTimersAsync();
      await rejection;

      // Verify JobFailedError is instanceof TalosAPIError
      try {
        await tracker.result;
      } catch (err) {
        expect(err).toBeInstanceOf(JobFailedError);
        expect(err).toBeInstanceOf(TalosAPIError);
        expect((err as JobFailedError).terminalStatus).toBe("failed");
      }
    });

    it("throws JobCancelledError when job reaches cancelled status", async () => {
      const sseBody = sseStream(
        'event: done\ndata: {"id":"job-1017","status":"cancelled"}\n\n',
      );

      const mockFetch = vi.fn().mockResolvedValue(sseResponse(sseBody));
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const tracker = client.trackJob("job-1017");

      const rejection = expect(async () => {
        for await (const _ of tracker) {
          // consume
        }
      }).rejects.toThrow(JobCancelledError);

      await vi.runAllTimersAsync();
      await rejection;
    });

    it("yields terminal failure event without throwing when throwOnTerminalError is false", async () => {
      const sseBody = sseStream(
        'event: done\ndata: {"id":"job-1017","status":"failed"}\n\n',
      );

      const mockFetch = vi.fn().mockResolvedValue(sseResponse(sseBody));
      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const tracker = client.trackJob("job-1017", {
        throwOnTerminalError: false,
      });

      const events: TrackJobEvent[] = [];
      const iteratePromise = (async () => {
        for await (const evt of tracker) {
          events.push(evt);
        }
      })();

      await vi.runAllTimersAsync();
      await iteratePromise;

      expect(events.length).toBe(1);
      expect(events[0].status).toBe("failed");
    });
  });

  // ── 8. Standalone trackJob function ─────────────────────────────────────────

  describe("Standalone trackJob function", () => {
    it("can be invoked as trackJob(client, jobId, options)", async () => {
      const sseBody = sseStream(
        'event: done\ndata: {"id":"job-1017","status":"completed","result":{"standalone":true}}\n\n',
      );
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) return Promise.resolve(sseResponse(sseBody));
        return Promise.resolve(jsonResponse(makeJob("completed", null, { standalone: true })));
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const events: TrackJobEvent[] = [];
      const iteratePromise = (async () => {
        for await (const evt of trackJob(client, "job-1017")) {
          events.push(evt);
        }
      })();

      await vi.runAllTimersAsync();
      await iteratePromise;

      expect(events.length).toBe(1);
      expect(events[0].result).toEqual({ standalone: true });
    });

    it("throws TypeError if called with jobId string but no client option", () => {
      expect(() => trackJob("job-1017" as any)).toThrow(TypeError);
    });
  });

  // ── 9. Progress revisions across reconnects (#1412) ─────────────────────────

  describe("Progress revisions across a reconnect (#1412)", () => {
    it("ignores replayed and out-of-order revisions, keeping the highest accepted revision", async () => {
      // First connection: revisions 1 and 3.
      const firstConnection = sseStream(
        'event: snapshot\ndata: {"id":"job-1017","status":"pending","progress":{"percent":10,"stage":"start","updatedAt":"2026-01-01T00:00:01Z","revision":1}}\n\n',
        'event: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":30,"stage":"working","updatedAt":"2026-01-01T00:00:03Z","revision":3}}\n\n',
      );
      // Reconnect: the server replays revisions 2 and 3 before delivering 4 and 5.
      const secondConnection = sseStream(
        'event: snapshot\ndata: {"id":"job-1017","status":"pending","progress":{"percent":20,"stage":"replayed","updatedAt":"2026-01-01T00:00:02Z","revision":2}}\n\n',
        'id: replay-3\nevent: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":30,"stage":"working","updatedAt":"2026-01-01T00:00:03Z","revision":3}}\n\n',
        'event: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":40,"stage":"step4","updatedAt":"2026-01-01T00:00:04Z","revision":4}}\n\n',
        'event: progress\ndata: {"id":"job-1017","status":"pending","progress":{"percent":50,"stage":"step5","updatedAt":"2026-01-01T00:00:05Z","revision":5}}\n\n',
        'event: done\ndata: {"id":"job-1017","status":"completed","result":{"ok":true}}\n\n',
      );

      let progressCalls = 0;
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          progressCalls += 1;
          return Promise.resolve(
            sseResponse(progressCalls === 1 ? firstConnection : secondConnection),
          );
        }
        // Polling fallback engages while the stream reconnects; it only ever
        // returns an already-accepted revision.
        return Promise.resolve(
          jsonResponse(
            makeJob("pending", {
              percent: 10,
              stage: "start",
              updatedAt: "2026-01-01T00:00:01Z",
              revision: 1,
            }),
          ),
        );
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const events: TrackJobEvent[] = [];
      const tracker = client.trackJob("job-1017", {
        intervalMs: 100,
        maxIntervalMs: 200,
        maxStreamReconnectAttempts: 2,
      });

      const iteratePromise = (async () => {
        for await (const evt of tracker) {
          events.push(evt);
        }
      })();

      await vi.runAllTimersAsync();
      await iteratePromise;

      expect(progressCalls).toBeGreaterThanOrEqual(2);
      // Revisions 2 and 3 are replayed and must not repeat a user callback.
      expect(events.map((e) => e.percent)).toEqual([10, 30, 40, 50, 100]);
      expect(events.map((e) => e.revision)).toEqual([1, 3, 4, 5, 5]);
      expect(tracker.highestAcceptedRevision).toBe(5);
      expect(events[events.length - 1].type).toBe("result");
    });

    it("treats an explicit revision as authoritative over a changed updatedAt", async () => {
      const sseBody = sseStream(
        'event: snapshot\ndata: {"id":"job-1017","status":"pending","progress":{"percent":70,"stage":"working","updatedAt":"2026-01-01T00:00:01Z","revision":7}}\n\n',
      );

      let pollCall = 0;
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes("/progress")) {
          return Promise.resolve(sseResponse(sseBody));
        }
        pollCall += 1;
        if (pollCall === 1) {
          // Same revision, different updatedAt: must not produce a second callback.
          return Promise.resolve(
            jsonResponse(
              makeJob("pending", {
                percent: 70,
                stage: "working",
                updatedAt: "2026-01-01T00:00:09Z",
                revision: 7,
              }),
            ),
          );
        }
        return Promise.resolve(
          jsonResponse(makeJob("completed", undefined, { done: true })),
        );
      });

      const client = new TalosClient({
        baseUrl: "https://api.example.com",
        fetch: mockFetch,
      });

      const events: TrackJobEvent[] = [];
      const tracker = client.trackJob("job-1017", {
        intervalMs: 100,
        maxIntervalMs: 200,
      });

      const iteratePromise = (async () => {
        for await (const evt of tracker) {
          events.push(evt);
        }
      })();

      await vi.runAllTimersAsync();
      await iteratePromise;

      expect(events.map((e) => e.type)).toEqual(["snapshot", "result"]);
      expect(events[1].type).toBe("result");
      expect(tracker.highestAcceptedRevision).toBe(7);
    });
  });
});
