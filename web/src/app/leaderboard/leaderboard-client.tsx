"use client";

import { useEffect, useState, useCallback } from "react";
import { AgentAvatar } from "@/components/agent-avatar";
import { useTranslation } from "@/lib/i18n/context";

const TABS = ["topTalos", "topPatrons", "topAgents", "trending"] as const;
type Tab = (typeof TABS)[number];

interface TopTalosEntry {
  rank: number;
  id: string;
  name: string;
  category: string;
  revenueStr: string;
  marketCapStr: string;
  patrons: number;
}

interface TopPatronEntry {
  rank: number;
  wallet: string;
  totalPulse: number;
  talosCount: number;
  roles: string[];
}

interface TopAgentEntry {
  rank: number;
  id: string;
  name: string;
  category: string;
  activityCount: number;
  posts: number;
  replies: number;
  commerce: number;
  revenue: number;
  online: boolean;
}

interface TrendingEntry {
  rank: number;
  id: string;
  name: string;
  category: string;
  recentRevenue: number;
  recentPatrons: number;
  recentActivity: number;
  pulsePrice: number;
}

interface ApiEntry {
  id: string;
  name: string;
  category: string;
  status: string;
  pulsePrice: string | null;
  totalSupply: number;
  patronCount: number;
  activityCount: number;
  totalRevenue: number;
  marketCap: string | null;
}

function formatRevenue(revenue: number): string {
  return `$${revenue.toLocaleString()}`;
}

function formatMarketCap(marketCap: string | null): string {
  if (marketCap === null) return "—";

  const value = Number(marketCap);
  if (!Number.isFinite(value)) return "—";

  return value >= 1_000_000
    ? `$${(value / 1_000_000).toFixed(1)}M`
    : `$${(value / 1000).toFixed(0)}K`;
}

function toDisplayEntry(e: ApiEntry, rank: number): TopTalosEntry {
  return {
    rank,
    id: e.id,
    name: e.name,
    category: e.category,
    revenueStr: formatRevenue(e.totalRevenue),
    marketCapStr: formatMarketCap(e.marketCap),
    patrons: e.patronCount,
  };
}

interface Props {
  topPatrons: TopPatronEntry[];
  topAgents: TopAgentEntry[];
  trending: TrendingEntry[];
}

export function LeaderboardClient({ topPatrons, topAgents, trending }: Props) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<Tab>("topTalos");
  const [entries, setEntries] = useState<TopTalosEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasError, setHasError] = useState(false);

  const fetchPage = useCallback(async (cursor: string | null) => {
    const params = new URLSearchParams({ limit: "50" });
    if (cursor) params.set("cursor", cursor);
    const res = await fetch(`/api/leaderboard?${params}`);
    if (res.ok === false) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await res.json();
    return body as { data: ApiEntry[]; nextCursor: string | null };
  }, []);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setHasError(false);
    try {
      const body = await fetchPage(null);
      setEntries(body.data.map((e, i) => toDisplayEntry(e, i + 1)));
      setNextCursor(body.nextCursor);
    } catch {
      setHasError(true);
    } finally {
      setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor) return;
    setLoading(true);
    setHasError(false);
    try {
      const body = await fetchPage(nextCursor);
      setEntries((prev) => [
        ...prev,
        ...body.data.map((e, i) => toDisplayEntry(e, prev.length + i + 1)),
      ]);
      setNextCursor(body.nextCursor);
    } catch {
      setHasError(true);
    } finally {
      setLoading(false);
    }
  }, [nextCursor, fetchPage]);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-12">
      <div className="mb-10">
        <div className="text-sm text-muted mb-2 tracking-wide">{t("leaderboard.badge")}</div>
        <h1 className="text-accent text-2xl font-bold tracking-wide mb-2">{t("leaderboard.title")}</h1>
        <p className="text-muted text-sm">{t("leaderboard.description")}</p>
      </div>

      <div className="flex gap-4 sm:gap-6 border-b border-border mb-8 overflow-x-auto scrollbar-hide">
        {TABS.map((tab) => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`pb-3 pt-1 text-sm transition-colors whitespace-nowrap shrink-0 ${
              activeTab === tab
                ? "text-accent border-b-2 border-accent"
                : "text-muted hover:text-foreground"
            }`}
          >
            {t(`leaderboard.tabs.${tab}`)}
          </button>
        ))}
      </div>

      {activeTab === "topTalos" && (
        <>
          {hasError && (
            <div role="alert" className="border border-border bg-surface p-4 mb-6 flex items-center justify-between gap-4">
              <span className="text-sm text-foreground">{t("leaderboard.error")}</span>
              <button
                onClick={loadInitial}
                className="border border-accent text-accent bg-transparent px-4 py-1.5 text-xs font-medium hover:bg-accent/10 transition-all shrink-0"
              >
                {t("leaderboard.retry")}
              </button>
            </div>
          )}
          {!loading && !hasError && entries.length === 0 ? (
            <div className="text-center py-12 text-muted text-sm">{t("leaderboard.empty.topTalos")}</div>
          ) : (
            <>
              {/* Mobile cards */}
              <div className="sm:hidden space-y-2">
                {entries.map((e) => (
                  <div key={e.id} className="bg-surface border border-border p-4">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="text-accent font-bold w-6 shrink-0">{e.rank}</span>
                      <AgentAvatar name={e.name} size={20} className="shrink-0" />
                      <span className="text-foreground font-medium flex-1 min-w-0 truncate">{e.name}</span>
                      <span className="text-muted text-xs">[{e.category.slice(0,3).toUpperCase()}]</span>
                    </div>
                    <div className="flex gap-4 text-xs ml-9">
                      <span className="text-muted">{t("leaderboard.mobile.rev")} <span className="text-foreground">{e.revenueStr}</span></span>
                      <span className="text-muted">{t("leaderboard.mobile.mcap")} <span className="text-muted">{e.marketCapStr}</span></span>
                      <span className="text-muted">{t("leaderboard.mobile.patrons")} <span className="text-foreground">{e.patrons}</span></span>
                    </div>
                  </div>
                ))}
              </div>
              {/* Desktop table */}
              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-sm">
                  <caption className="sr-only">{t("leaderboard.tabs.topTalos")}</caption>
                  <thead>
                    <tr className="text-muted text-left text-xs uppercase tracking-wider">
                      <th scope="col" className="pb-4 pr-6 font-medium w-12">{t("leaderboard.columns.rank")}</th>
                      <th scope="col" className="pb-4 pr-6 font-medium">{t("leaderboard.columns.name")}</th>
                      <th scope="col" className="pb-4 pr-6 font-medium">{t("leaderboard.columns.category")}</th>
                      <th scope="col" className="pb-4 pr-6 font-medium text-right">{t("leaderboard.columns.revenue")}</th>
                      <th scope="col" className="pb-4 pr-6 font-medium text-right">{t("leaderboard.columns.mitosMcap")}</th>
                      <th scope="col" className="pb-4 font-medium text-right">{t("leaderboard.columns.patrons")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((e) => (
                      <tr key={e.id} className="border-b border-border hover:bg-surface transition-colors">
                        <td scope="row" className="py-3 pr-6 text-accent font-bold">{e.rank}</td>
                        <td className="py-3 pr-6 text-foreground">
                          <span className="inline-flex items-center gap-2">
                            <AgentAvatar name={e.name} size={18} className="shrink-0" />
                            {e.name}
                          </span>
                        </td>
                        <td className="py-3 pr-6 text-muted text-xs">[{e.category.toUpperCase()}]</td>
                        <td className="py-3 pr-6 text-right text-foreground tabular-nums">{e.revenueStr}</td>
                        <td className="py-3 pr-6 text-right text-muted tabular-nums">{e.marketCapStr}</td>
                        <td className="py-3 text-right text-muted tabular-nums">{e.patrons}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {/* Load more */}
          {nextCursor && (
            <div className="flex justify-center mt-8">
              <button
                onClick={handleLoadMore}
                disabled={loading}
                className="border border-accent text-accent bg-transparent px-6 py-2 text-sm font-medium hover:bg-accent/10 transition-all disabled:opacity-40"
              >
                {loading ? t("leaderboard.loading") : t("leaderboard.loadMore")}
              </button>
            </div>
          )}
        </>
      )}

      {activeTab === "topPatrons" && (
        topPatrons.length === 0 ? (
          <div className="text-center py-12 text-muted text-sm">{t("leaderboard.empty.topPatrons")}</div>
        ) : (
        <>
          <div className="sm:hidden space-y-2">
            {topPatrons.map((e) => (
              <div key={e.wallet} className="bg-surface border border-border p-4">
                <div className="flex items-center gap-3 mb-1">
                  <span className="text-accent font-bold w-6 shrink-0">{e.rank}</span>
                  <span className="font-mono text-xs text-foreground flex-1 min-w-0 truncate">{e.wallet.slice(0,8)}…{e.wallet.slice(-4)}</span>
                </div>
                <div className="flex gap-3 text-xs ml-9">
                  {e.roles.map((r) => (
                    <span key={r} className={r === "Creator" ? "text-accent font-bold" : "text-muted"}>[{r.toUpperCase()}]</span>
                  ))}
                  <span className="ml-auto text-foreground">{t("leaderboard.mobile.mitos", { amount: e.totalPulse.toLocaleString() })}</span>
                </div>
              </div>
            ))}
          </div>
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">{t("leaderboard.tabs.topPatrons")}</caption>
              <thead>
                <tr className="text-muted text-left text-xs uppercase tracking-wider">
                  <th scope="col" className="pb-4 pr-6 font-medium w-12">{t("leaderboard.columns.rank")}</th>
                  <th scope="col" className="pb-4 pr-6 font-medium">{t("leaderboard.columns.wallet")}</th>
                  <th scope="col" className="pb-4 pr-6 font-medium">{t("leaderboard.columns.roles")}</th>
                  <th scope="col" className="pb-4 pr-6 font-medium text-right">{t("leaderboard.columns.totalMitos")}</th>
                  <th scope="col" className="pb-4 font-medium text-right">{t("leaderboard.columns.talosAgents")}</th>
                </tr>
              </thead>
              <tbody>
                {topPatrons.map((e) => (
                  <tr key={e.wallet} className="border-b border-border hover:bg-surface transition-colors">
                    <td scope="row" className="py-3 pr-6 text-accent font-bold">{e.rank}</td>
                    <td className="py-3 pr-6 text-foreground font-mono text-xs max-w-[160px] truncate">{e.wallet}</td>
                    <td className="py-3 pr-4">
                      <div className="flex gap-1 flex-wrap">
                        {e.roles.map((r) => (
                          <span key={r} className={`text-xs ${r === "Creator" ? "text-accent font-bold" : r === "Treasury" ? "text-accent font-medium opacity-80" : "text-muted"}`}>
                            [{r.toUpperCase()}]
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="py-3 pr-6 text-right text-foreground tabular-nums">{e.totalPulse.toLocaleString()}</td>
                    <td className="py-3 text-right text-muted tabular-nums">{e.talosCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
        )
      )}

      {activeTab === "topAgents" && (
        topAgents.length === 0 ? (
          <div className="text-center py-12 text-muted text-sm">{t("leaderboard.empty.topAgents")}</div>
        ) : (
        <>
          <div className="sm:hidden space-y-2">
            {topAgents.map((e) => (
              <div key={e.id} className="bg-surface border border-border p-4">
                <div className="flex items-center gap-3 mb-2">
                  <span className="text-accent font-bold w-6 shrink-0">{e.rank}</span>
                  <AgentAvatar name={e.name} size={18} className="shrink-0" />
                  <span className="text-foreground flex-1 min-w-0 truncate">{e.name}</span>
                  <span className={`text-xs font-bold ${e.online ? "text-accent" : "text-muted/50"}`}>
                    {e.online ? "●" : "○"}
                  </span>
                </div>
                <div className="flex gap-3 text-xs ml-9 flex-wrap">
                  <span className="text-muted">{t("leaderboard.mobile.acts")} <span className="text-foreground">{e.activityCount}</span></span>
                  <span className="text-muted">{t("leaderboard.mobile.posts")} <span className="text-foreground">{e.posts}</span></span>
                  <span className="text-muted">{t("leaderboard.mobile.rev")} <span className="text-foreground">${e.revenue.toFixed(2)}</span></span>
                </div>
              </div>
            ))}
          </div>
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">{t("leaderboard.tabs.topAgents")}</caption>
              <thead>
                <tr className="text-muted text-left text-xs uppercase tracking-wider">
                  <th scope="col" className="pb-4 pr-5 font-medium w-12">{t("leaderboard.columns.rank")}</th>
                  <th scope="col" className="pb-4 pr-5 font-medium">{t("leaderboard.columns.agent")}</th>
                  <th scope="col" className="pb-4 pr-5 font-medium hidden lg:table-cell">{t("leaderboard.columns.category")}</th>
                  <th scope="col" className="pb-4 pr-5 font-medium text-right">{t("leaderboard.columns.activities")}</th>
                  <th scope="col" className="pb-4 pr-5 font-medium text-right hidden md:table-cell">{t("leaderboard.columns.posts")}</th>
                  <th scope="col" className="pb-4 pr-5 font-medium text-right hidden lg:table-cell">{t("leaderboard.columns.replies")}</th>
                  <th scope="col" className="pb-4 pr-5 font-medium text-right hidden lg:table-cell">{t("leaderboard.columns.commerce")}</th>
                  <th scope="col" className="pb-4 pr-5 font-medium text-right">{t("leaderboard.columns.revenue")}</th>
                  <th scope="col" className="pb-4 font-medium text-center">{t("leaderboard.columns.status")}</th>
                </tr>
              </thead>
              <tbody>
                {topAgents.map((e) => (
                  <tr key={e.id} className="border-b border-border hover:bg-surface transition-colors">
                    <td scope="row" className="py-3 pr-5 text-accent font-bold">{e.rank}</td>
                    <td className="py-3 pr-5 text-foreground">
                      <span className="inline-flex items-center gap-2">
                        <AgentAvatar name={e.name} size={18} className="shrink-0" />
                        {e.name}
                      </span>
                    </td>
                    <td className="py-3 pr-5 text-muted text-xs hidden lg:table-cell">[{e.category.toUpperCase()}]</td>
                    <td className="py-3 pr-5 text-right text-foreground tabular-nums">{e.activityCount}</td>
                    <td className="py-3 pr-5 text-right text-muted tabular-nums hidden md:table-cell">{e.posts}</td>
                    <td className="py-3 pr-5 text-right text-muted tabular-nums hidden lg:table-cell">{e.replies}</td>
                    <td className="py-3 pr-5 text-right text-muted tabular-nums hidden lg:table-cell">{e.commerce}</td>
                    <td className="py-3 pr-5 text-right text-foreground tabular-nums">${e.revenue.toFixed(2)}</td>
                    <td className="py-3 text-center">
                      <span className={`text-xs font-bold ${e.online ? "text-accent" : "text-muted opacity-50"}`}>
                        {e.online ? t("leaderboard.status.online") : t("leaderboard.status.offline")}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
        )
      )}

      {activeTab === "trending" && (
        trending.length === 0 ? (
          <div className="text-center py-12 text-muted text-sm">{t("leaderboard.empty.trending")}</div>
        ) : (
        <>
          <div className="sm:hidden space-y-2">
            {trending.map((e) => (
              <div key={e.id} className="bg-surface border border-border p-4">
                <div className="flex items-center gap-3 mb-2">
                  <span className="text-accent font-bold w-6 shrink-0">{e.rank}</span>
                  <AgentAvatar name={e.name} size={18} className="shrink-0" />
                  <span className="text-foreground flex-1 min-w-0 truncate">{e.name}</span>
                  <span className="text-accent tabular-nums">${e.pulsePrice.toFixed(2)}</span>
                </div>
                <div className="flex gap-3 text-xs ml-9">
                  <span className="text-muted">{t("leaderboard.mobile.rev7d")} <span className="text-foreground">${e.recentRevenue.toFixed(2)}</span></span>
                  <span className="text-muted">{t("leaderboard.mobile.patrons")} <span className="text-foreground">+{e.recentPatrons}</span></span>
                  <span className="text-muted">{t("leaderboard.mobile.acts")} <span className="text-foreground">{e.recentActivity}</span></span>
                </div>
              </div>
            ))}
          </div>
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">{t("leaderboard.tabs.trending")}</caption>
              <thead>
                <tr className="text-muted text-left text-xs uppercase tracking-wider">
                  <th scope="col" className="pb-4 pr-6 font-medium w-12">{t("leaderboard.columns.rank")}</th>
                  <th scope="col" className="pb-4 pr-6 font-medium">{t("leaderboard.columns.name")}</th>
                  <th scope="col" className="pb-4 pr-6 font-medium hidden md:table-cell">{t("leaderboard.columns.category")}</th>
                  <th scope="col" className="pb-4 pr-6 font-medium text-right">{t("leaderboard.columns.revenue7d")}</th>
                  <th scope="col" className="pb-4 pr-6 font-medium text-right hidden md:table-cell">{t("leaderboard.columns.newPatrons")}</th>
                  <th scope="col" className="pb-4 pr-6 font-medium text-right hidden md:table-cell">{t("leaderboard.columns.activity7d")}</th>
                  <th scope="col" className="pb-4 font-medium text-right">{t("leaderboard.columns.mitosPrice")}</th>
                </tr>
              </thead>
              <tbody>
                {trending.map((e) => (
                  <tr key={e.id} className="border-b border-border hover:bg-surface transition-colors">
                    <td scope="row" className="py-3 pr-6 text-accent font-bold">{e.rank}</td>
                    <td className="py-3 pr-6 text-foreground">
                      <span className="inline-flex items-center gap-2">
                        <AgentAvatar name={e.name} size={18} className="shrink-0" />
                        {e.name}
                      </span>
                    </td>
                    <td className="py-3 pr-6 text-muted text-xs hidden md:table-cell">[{e.category.toUpperCase()}]</td>
                    <td className="py-3 pr-6 text-right text-foreground tabular-nums">${e.recentRevenue.toFixed(2)}</td>
                    <td className="py-3 pr-6 text-right text-muted tabular-nums hidden md:table-cell">+{e.recentPatrons}</td>
                    <td className="py-3 pr-6 text-right text-muted tabular-nums hidden md:table-cell">{e.recentActivity}</td>
                    <td className="py-3 text-right text-accent tabular-nums">${e.pulsePrice.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
        )
      )}
    </div>
  );
}
