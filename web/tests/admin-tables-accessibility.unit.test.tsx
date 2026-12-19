// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { AuditLogClient } from "../src/app/admin/audit/audit-client";
import { DeadLetterClient } from "../src/app/admin/outbox/dead-letter-client";

const sampleAuditLogs = [
  {
    id: "audit_1",
    talosId: "talos_agent_1",
    method: "POST",
    path: "/api/talos/sign",
    statusCode: 200,
    denialReason: null,
    scopesRequired: ["sign"],
    ipAddress: "127.0.0.1",
    createdAt: "2026-10-20T08:00:00.000Z",
  },
];

const sampleDeadLetters = [
  {
    id: "dlq_1",
    eventType: "commerce_job.completed",
    aggregateType: "commerce_job",
    aggregateId: "job_101",
    attempts: 5,
    maxAttempts: 5,
    lastError: "Webhook 500",
    createdAt: "2026-10-20T07:00:00.000Z",
    deadLetteredAt: "2026-10-20T08:00:00.000Z",
  },
  {
    id: "dlq_2",
    eventType: "payout.failed",
    aggregateType: "payout",
    aggregateId: "pay_202",
    attempts: 3,
    maxAttempts: 3,
    lastError: null,
    createdAt: "2026-10-20T07:30:00.000Z",
    deadLetteredAt: "2026-10-20T08:15:00.000Z",
  },
];

describe("Admin table accessibility semantics", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  describe("AuditLogClient", () => {
    it("renders a table caption and scope=col on all column headers", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ logs: sampleAuditLogs, nextCursor: null }),
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<AuditLogClient />);
      fireEvent.change(screen.getByTestId("audit-admin-key"), {
        target: { value: "test-admin-key" },
      });
      fireEvent.click(screen.getByTestId("audit-search"));

      const table = await screen.findByRole("table", { name: "Admin audit log entries" });
      expect(table).toBeTruthy();

      const caption = table.querySelector("caption");
      expect(caption?.textContent).toBe("Admin audit log entries");

      const headers = Array.from(table.querySelectorAll("thead th"));
      expect(headers).toHaveLength(7);
      for (const th of headers) {
        expect(th.getAttribute("scope")).toBe("col");
      }
    });

    it("preserves table caption and header scopes for empty results", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ logs: [], nextCursor: null }),
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<AuditLogClient />);
      fireEvent.change(screen.getByTestId("audit-admin-key"), {
        target: { value: "test-admin-key" },
      });
      fireEvent.click(screen.getByTestId("audit-search"));

      const table = await screen.findByRole("table", { name: "Admin audit log entries" });
      expect(table.textContent).toContain("No audit entries match these filters.");

      const headers = Array.from(table.querySelectorAll("thead th"));
      expect(headers).toHaveLength(7);
      for (const th of headers) {
        expect(th.getAttribute("scope")).toBe("col");
      }
    });

    it("renders an alert instead of a table when the request fails", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ error: "Forbidden" }),
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<AuditLogClient />);
      fireEvent.change(screen.getByTestId("audit-admin-key"), {
        target: { value: "bad-key" },
      });
      fireEvent.click(screen.getByTestId("audit-search"));

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Forbidden");
      expect(screen.queryByRole("table")).toBeNull();
    });
  });

  describe("DeadLetterClient", () => {
    it("renders a table caption, scope=col headers, and unique accessible names for row retry actions", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          deadLetters: sampleDeadLetters,
          nextCursor: null,
          summary: {
            total: 2,
            byEventType: [
              { eventType: "commerce_job.completed", count: 1 },
              { eventType: "payout.failed", count: 1 },
            ],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DeadLetterClient />);
      fireEvent.change(screen.getByTestId("dlq-admin-key"), {
        target: { value: "test-admin-key" },
      });
      fireEvent.click(screen.getByTestId("dlq-load"));

      const table = await screen.findByRole("table", { name: "Outbox dead-letter events" });
      expect(table).toBeTruthy();

      const caption = table.querySelector("caption");
      expect(caption?.textContent).toBe("Outbox dead-letter events");

      const headers = Array.from(table.querySelectorAll("thead th"));
      expect(headers).toHaveLength(6);
      for (const th of headers) {
        expect(th.getAttribute("scope")).toBe("col");
      }

      const retryFirst = screen.getByRole("button", {
        name: "Retry dead-letter event commerce_job.completed for commerce_job:job_101",
      });
      const retrySecond = screen.getByRole("button", {
        name: "Retry dead-letter event payout.failed for payout:pay_202",
      });
      expect(retryFirst).toBeTruthy();
      expect(retrySecond).toBeTruthy();
    });

    it("announces row retry failure and retains accessible retry action on error", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            deadLetters: [sampleDeadLetters[0]],
            nextCursor: null,
            summary: { total: 1, byEventType: [{ eventType: "commerce_job.completed", count: 1 }] },
          }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          json: async () => ({ error: "Requeue failed" }),
        });
      vi.stubGlobal("fetch", fetchMock);

      render(<DeadLetterClient />);
      fireEvent.change(screen.getByTestId("dlq-admin-key"), {
        target: { value: "test-admin-key" },
      });
      fireEvent.click(screen.getByTestId("dlq-load"));

      const retryBtn = await screen.findByRole("button", {
        name: "Retry dead-letter event commerce_job.completed for commerce_job:job_101",
      });
      fireEvent.click(retryBtn);

      await waitFor(() => {
        const alert = screen.getByRole("alert");
        expect(alert.textContent).toContain("Requeue failed");
      });

      expect(
        screen.getByRole("button", {
          name: "Retry dead-letter event commerce_job.completed for commerce_job:job_101",
        }),
      ).toBeTruthy();
    });

    it("preserves table caption and header scopes when there are no dead letters", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          deadLetters: [],
          nextCursor: null,
          summary: { total: 0, byEventType: [] },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DeadLetterClient />);
      fireEvent.change(screen.getByTestId("dlq-admin-key"), {
        target: { value: "test-admin-key" },
      });
      fireEvent.click(screen.getByTestId("dlq-load"));

      const table = await screen.findByRole("table", { name: "Outbox dead-letter events" });
      expect(table.textContent).toContain("No dead-lettered events.");

      const headers = Array.from(table.querySelectorAll("thead th"));
      expect(headers).toHaveLength(6);
      for (const th of headers) {
        expect(th.getAttribute("scope")).toBe("col");
      }
    });
  });
});
