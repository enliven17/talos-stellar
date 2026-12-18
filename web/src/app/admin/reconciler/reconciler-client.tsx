"use client";

import { useCallback, useEffect, useId, useState } from "react";
import {
  STATUS_FILTERS,
  buildReconcilerViewModel,
  formatTimeSold,
  type ReconcilerRecord,
  type ReconcilerStats,
  type TickResult,
  type Tone,
} from "./view-model";

// Same key as the other admin pages so the operator enters it once per session.
const STORAGE_KEY = "talos_admin_api_key";

const TONE_CLASS: Record<Tone, string> = {
  success: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400",
  warning: "border-amber-500/40 bg-amber-500/10 text-amber-500",
  danger: "border-red-500/40 bg-red-500/10 text-red-500",
  neutral: "border-border text-foreground",
};

const EMPTY_STATS: ReconcilerStats = { pending: 0, confirmed: 0, failed: 0, lastTickAt: null };

interface RawStats {
  lastTickAt?: string | null;
  totalConfirmed?: number;
  totalFailed?: number;
  activeCount?: number;
  queueCount?: number;
}

interface RawTickSummary {
  processed?: number;
  confirmed?: number;
  failed?: number;
}

function errorFrom(body: unknown, status: number): string {
  const message = (body as { error?: unknown } | null)?.error;
  return typeof message === "string" ? message : `Request failed (${status})`;
}

export default function ReconcilerClient() {
  const adminKeyInputId = useId();
  const statusFilterId = useId();

  const [adminKey, setAdminKey] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [stats, setStats] = useState<ReconcilerStats>(EMPTY_STATS);
  const [records, setRecords] = useState<ReconcilerRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [tick, setTick] = useState<TickResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [ticking, setTicking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const stored = sessionStorage.getItem(STORAGE_KEY);
      if (stored) setAdminKey(stored);
    } catch {
      /* ignore storage errors */
    }
  }, []);

  const persistKey = (value: string) => {
    setAdminKey(value);
    try {
      if (value) sessionStorage.setItem(STORAGE_KEY, value);
      else sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore storage errors */
    }
  };

  const load = useCallback(
    async (cursor: string | null) => {
      if (!adminKey) return;
      setLoading(true);
      setError(null);
      const headers = { Authorization: `Bearer ${adminKey}` };
      try {
        const params = new URLSearchParams();
        if (statusFilter) params.set("status", statusFilter);
        if (cursor) params.set("cursor", cursor);
        const [statsRes, recordsRes] = await Promise.all([
          fetch("/api/admin/reconciler", { headers }),
          fetch(`/api/admin/reconciler/records?${params}`, { headers }),
        ]);
        const statsBody = await statsRes.json().catch(() => null);
        const recordsBody = await recordsRes.json().catch(() => null);
        if (!statsRes.ok) throw new Error(errorFrom(statsBody, statsRes.status));
        if (!recordsRes.ok) throw new Error(errorFrom(recordsBody, recordsRes.status));

        const raw: RawStats = statsBody?.stats ?? {};
        setStats({
          // The scheduler only tracks in-flight work, so "pending" is active + queued checks.
          pending: (raw.activeCount ?? 0) + (raw.queueCount ?? 0),
          confirmed: raw.totalConfirmed ?? 0,
          failed: raw.totalFailed ?? 0,
          lastTickAt: raw.lastTickAt ?? null,
        });
        const page: ReconcilerRecord[] = recordsBody?.records ?? [];
        setRecords((prev) => (cursor ? [...prev, ...page] : page));
        setNextCursor(recordsBody?.nextCursor ?? null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load reconciler data");
      } finally {
        setLoading(false);
      }
    },
    [adminKey, statusFilter],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  const runTick = async () => {
    if (!adminKey) return;
    setTicking(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/reconciler/force", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminKey}` },
      });
      const body = await res.json().catch(() => null);
      if (!res.ok && res.status !== 503) throw new Error(errorFrom(body, res.status));
      const summary: RawTickSummary = body?.summary ?? {};
      setTick({
        ok: res.ok,
        partial: res.status === 503,
        message: res.ok ? "Tick completed" : errorFrom(body, res.status),
        processed: summary.processed ?? 0,
        confirmed: summary.confirmed ?? 0,
        failed: summary.failed ?? 0,
      });
      await load(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Tick failed");
    } finally {
      setTicking(false);
    }
  };

  const vm = buildReconcilerViewModel(stats, records, tick);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-4">
        <div>
          <label htmlFor={adminKeyInputId} className="block text-xs text-muted mb-1">
            Admin API key
          </label>
          <input
            id={adminKeyInputId}
            type="password"
            autoComplete="off"
            value={adminKey}
            onChange={(e) => persistKey(e.target.value)}
            className="bg-background border border-border px-3 py-1.5 text-sm"
          />
        </div>
        <div>
          <label htmlFor={statusFilterId} className="block text-xs text-muted mb-1">
            Status
          </label>
          <select
            id={statusFilterId}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="bg-background border border-border px-3 py-1.5 text-sm"
          >
            <option value="">All statuses</option>
            {STATUS_FILTERS.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={runTick}
          disabled={!adminKey || ticking}
          className="border border-border px-4 py-1.5 text-sm disabled:opacity-40"
        >
          {ticking ? "Running tick..." : "Run tick now"}
        </button>
      </div>

      {error && (
        <div role="alert" className="border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm text-red-500">
          {error}
        </div>
      )}

      <div aria-live="polite">
        {vm.tickSummary && (
          <div className={`border px-4 py-2 text-sm ${TONE_CLASS[vm.tickSummary.tone]}`}>
            <p className="font-medium">{vm.tickSummary.message}</p>
            <p className="text-xs">{vm.tickSummary.detail}</p>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {vm.statsCards.map((card) => (
          <div key={card.label} className={`border px-4 py-3 ${TONE_CLASS[card.tone]}`}>
            <div className="text-xs">{card.label}</div>
            <div className="text-2xl font-semibold">{card.value}</div>
          </div>
        ))}
      </div>
      <p className="text-xs text-muted">Last tick: {vm.lastTickLabel}</p>

      {!adminKey ? (
        <p className="text-sm text-muted">Enter the admin API key to load reconciler records.</p>
      ) : vm.isEmpty && !loading ? (
        <p className="text-sm text-muted">No reconciler records.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted">
                <th className="py-2 pr-4">Tx hash</th>
                <th className="py-2 pr-4">Source</th>
                <th className="py-2 pr-4">Status</th>
                <th className="py-2 pr-4">Polls</th>
                <th className="py-2 pr-4">Last error</th>
                <th className="py-2 pr-4">Updated</th>
              </tr>
            </thead>
            <tbody>
              {vm.rows.map((row) => (
                <tr key={row.id} className="border-t border-border">
                  <td className="py-2 pr-4 font-mono">{row.txHashTruncated}</td>
                  <td className="py-2 pr-4">
                    {row.sourceType}
                    {row.sourceId ? ` / ${row.sourceId}` : ""}
                  </td>
                  <td className="py-2 pr-4">
                    <span className={`border px-2 py-0.5 text-xs ${TONE_CLASS[row.statusTone]}`}>
                      {row.finalityStatus}
                    </span>
                  </td>
                  <td className="py-2 pr-4">{row.pollCount}</td>
                  <td className="py-2 pr-4 text-red-500">{row.hasError ? row.lastError : "—"}</td>
                  <td className="py-2 pr-4" title={row.updatedAt}>
                    {formatTimeSold(row.updatedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {nextCursor && (
        <button
          type="button"
          onClick={() => load(nextCursor)}
          disabled={loading}
          className="border border-border px-4 py-1.5 text-sm disabled:opacity-40"
        >
          {loading ? "Loading..." : "Load more"}
        </button>
      )}
    </div>
  );
}
