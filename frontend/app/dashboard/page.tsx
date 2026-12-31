"use client";

import { Suspense, useCallback, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "@/src/contexts/I18nContext";
import { auditResourceLabel } from "@/src/components/audit/auditLabels";
import { useTenant } from "@/src/contexts/TenantContext";
import { hasRebirth } from "@/src/lib/hasRebirth";
import { useToast } from "@/src/contexts/ToastContext";
import { ledgerApi, LedgerStatsOverview } from "@soulledger/core/api";
import Link from "next/link";
import { LegendLedger, STATE_SWATCH, orderLifecycle, sharePercent } from "@/src/components/dashboard/LegendLedger";
import { BalanceHistogram, histogramFromBuckets } from "@/src/components/dashboard/BalanceHistogram";
import { soulStateGlyph } from "@/src/lib/soulStateBadge";
import { CIVILIZATION_MARK } from "@/src/lib/civilizationIdentity";
import { Skeleton } from "@/components/ui/skeleton";
import { DataTable } from "@/components/ui/data-table";
import { CIVILIZATION_OPTIONS, getCivilizationFromTenantCode } from "@soulledger/core/config/civilizations";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { usePermissions } from "@/src/hooks/usePermissions";
import { RealmBars, RealmLegend, PATTERN_CLASS, patternOf } from "@/src/components/dashboard/RealmBars";
import { realmTypeNamespace } from "@/src/lib/domainNames";
import { TodoStrip } from "@/src/components/dashboard/TodoStrip";
import { TrendsPanel } from "@/src/components/dashboard/TrendsPanel";
import { HallOverview } from "@/src/components/dashboard/HallOverview";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { DomainEnum, MissingValue } from "@/src/components/ui/DomainValue";
import { resolveEnumDisplay } from "@/src/lib/domainDisplay";
import { PageShell } from "@/src/components/ui/PageShell";
import { formatAsOf, formatListDate } from "@soulledger/core/domain/dates";
import { saveBlob } from "@/src/lib/saveBlob";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useCourtOffice, useHall } from "@/src/components/plaque/useHall";
import { TAB_BASE, TAB_ON, TAB_OFF } from "@/src/lib/tabClasses";
import { Button } from "@/src/components/ui/Button";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { StatCard } from "@/src/components/dashboard/StatCard";
import { signedNumber } from "@soulledger/core/domain/signedNumber";

/**
 * 三个标签:概览 = v4 三张卡;更多 = v3 起就在这一页的待办条与普查图(用户 2026-11-06:收进「更多」,默认不显示);
 * 账本要 `ledger.read`。和原来两个一样是 aria-pressed 的一组开关,选中的写进 `?tab=`。
 */
type DashboardTab = "overview" | "more" | "ledger";

/** One card: s1, 1px line, padding 16, a 20/28 h2 with an optional aside; v4 `.v4-card` (light theme: shadow, no line) and the 6px panel radius. */
function ChartCard({ title, aside, children }: { title: React.ReactNode; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="v4-card flex min-w-0 flex-col gap-3 rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="font-title text-lg text-[oklch(var(--color-ink))]">{title}</h2>
        {aside && <div className="text-xs text-[oklch(var(--color-ink-muted))]">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

/** 平均余额带正负号、一位小数(「+42.7」、「−3.2」U+2212);零不带号。 */
const signedBalance = (n: number): string => signedNumber(n, { fractionDigits: 1 });

/** 「占容量」:在押 / 容量,与界域页同一条线 —— 在押 ≥ 容量即满;容量未记录写「未记录」,永恒的去处写「不设容量」。 */
function Occupancy({ held, capacity, eternal }: { held: number; capacity: number | null; eternal: boolean }) {
  const { t } = useI18n();
  if (eternal) return <span className="font-sans text-[oklch(var(--color-ink-muted))]">{t("realms.table.no_capacity")}</span>;
  if (capacity == null) return <MissingValue kind="unrecorded" />;
  if (held >= capacity) {
    return (
      <span data-occupancy="full" className="font-semibold text-[oklch(var(--color-ink))]">
        <span aria-hidden="true">■ </span>
        {t("realms.table.full")}
      </span>
    );
  }
  return <span data-occupancy="">{`${Math.round((held / capacity) * 100)}%`}</span>;
}


function DashboardContent() {
  const { t, locale, formatDate, formatDateTime } = useI18n();
  const { user } = useTenant();
  const { showToast } = useToast();
  const router = useRouter();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get("tab");
  const activeTab: DashboardTab = tabParam === "ledger" || tabParam === "more" ? tabParam : "overview";

  const { hasPermission } = usePermissions();
  const canReadLedger = hasPermission("ledger.read");
  const canReadAudit = hasPermission("audit.read");
  const { data: stats, isLoading: loading, error: queryError } = useQuery<LedgerStatsOverview>({
    queryKey: ["dashboard", "stats"],
    queryFn: async () => {
      const res = await ledgerApi.statsOverview();
      return res.data;
    },
    staleTime: 60_000,
    // The census is `ledger.read`'s (backend); without it the request is a 403, which read as 「加载统计数据失败」.
    enabled: canReadLedger,
  });
  const error = queryError ? t("dashboard.error_load") : null;

  // 身份带(A4):题是当前标签名(「概览」/「账本」),右栏「今天的日期 · 数据截至 HH:MM」。
  // 「数据截至」读统计接口的 `as_of`(这份聚合算出来的时刻,接口不缓存,所以就是这次请求的时刻);
  // 接口没给就整句不写,不放占位。
  const hall = useHall(useCourtOffice());
  const today = formatDate(new Date());
  const asOf = formatAsOf(stats?.as_of, new Date(), formatDateTime);
  usePlaque({
    hall,
    title: t(activeTab === "ledger" ? "dashboard.tab_ledger" : activeTab === "more" ? "nav.more" : "dashboard.tab_overview"),
    meta: asOf ? `${today} · ${t("dashboard.data_as_of", { time: asOf })}` : today,
  });

  const setTab = useCallback(
    (tab: DashboardTab) => {
      const params = new URLSearchParams(searchParams.toString());
      if (tab === "overview") {
        params.delete("tab");
      } else {
        params.set("tab", tab);
      }
      const qs = params.toString();
      router.replace(`/dashboard${qs ? `?${qs}` : ""}`, { scroll: false });
    },
    [router, searchParams]
  );

  /**
   * 导出正在进行 —— 此前没有任何东西记录这件事。
   *
   * `Button` 从写出来就有 `loading`(它会禁用按钮并挂上 `aria-busy`),全站 21
   * 处在用。这一处没用:一次导出要走完整的服务端统计再下载,而按钮在这期间
   * 看起来和空闲时**逐字节相同**,也接受点击 —— 点三下就下三个文件。
   *
   * 这不是缺一个组件,是既有的 prop 没接上。
   */
  const [exporting, setExporting] = useState(false);

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const response = await ledgerApi.exportStats();
      // The shared helper, which also revokes the object URL (this copy never did, so each export kept its blob).
      saveBlob(response.data, "souls_ledger_export.csv");
    } catch {
      showToast(t("dashboard.error_export"), "error");
    } finally {
      setExporting(false);
    }
  };

  // 标题、副标题、动作三样各进 PageShell 的一个槽。原先它们挤在一条页面自己
  // 画的 `border-b pb-4` 里,那条线与 PageShell 页头的下边框是同一条。
  const pageTitle = (
    <>
      {t("dashboard.title")}
      <MenuGloss path="/dashboard" />
    </>
  );

  // /ledger/stats/export/ is gated by `ledger.export` since 2026-10-29 (user items 3 / 33); until then it was
  // a hardcoded `role == "ADMIN"` check and this button sat behind RequireAdmin.
  const pageActions = (
    <RequirePermission permissions="ledger.export">
      {/* v4 页头的导出是次要按钮(定稿 `.btn.g`):主按钮让给概览卡里的「认领下一件」。 */}
      <Button type="button" variant="secondary" loading={exporting} onClick={handleExport}>
        {t("dashboard.export_stats")}
      </Button>
    </RequirePermission>
  );

  const tabs: { key: DashboardTab; label: string }[] = [
    { key: "overview", label: t("dashboard.tab_overview") },
    { key: "more", label: t("nav.more") },
    { key: "ledger", label: t("dashboard.tab_ledger") },
  ];

  // 交给 PageShell 的 `tabs` 槽。外层那条 `border-b border-hairline/50` 和
  // `gap-1` 都由槽自己给了 —— 这里只剩按钮,顺带把站里两派写法(gap-1 + 半透明
  // 线 / gap-2 + 实线)中的这一派也收掉。
  const pageTabs = tabs.map((tabItem) => {
    const button = (
      <button
        key={tabItem.key}
        type="button"
        // `aria-pressed`, not `role="tab"`. These are not a real tablist —
        // they do not own a `tabpanel`, arrow keys do not move between them,
        // and claiming the role without that contract is the defect this
        // repo already has three instances of. What they ARE is a set of
        // toggles where exactly one is on, and `aria-pressed` says that
        // truthfully. Before this the selected one differed only by border
        // and text COLOUR, so a screen-reader user heard two identical
        // buttons and could not tell which view was showing.
        // `src/components/ui/FilterChip.tsx`'s `FilterChipToggle` already does this.
        aria-pressed={activeTab === tabItem.key}
        onClick={() => setTab(tabItem.key)}
        className={`${TAB_BASE} ${activeTab === tabItem.key ? TAB_ON : TAB_OFF}`}
      >
        {tabItem.label}
      </button>
    );
    // The ledger tab reads /ledger/stats/overview/, which asks `ledger.read` alone since 2026-10-29 (item 33).
    return tabItem.key === "ledger" ? (
      <RequirePermission key={tabItem.key} permissions="ledger.read">
        {button}
      </RequirePermission>
    ) : (
      button
    );
  });

  // WHAT THE API ACTUALLY SENDS. `{"label": s}` — **the SCREAMING_SNAKE enum
  // member verbatim** (backend/apps/ledger/views.py). This comment used to say
  // it was an English label ("Alive", "Judging", …), and that reading made
  // `apiLabel` look like a safe fallback. It is not: on the day a
  // `souls.states.*` key goes missing, that fallback puts the raw enum member
  // into the chart legend — the exact defect §4.6 exists to remove.
  //
  // The branch is dead today (all six keys exist, pinned by
  // src/__tests__/domainNamespaceContract.test.ts). It is kept only for the
  // shape of the fallback chain; the value it prefers now is the convention's
  // own copy, never the server's string.
  const stateLabel = (state: string, apiLabel?: string) => {
    const resolved = resolveEnumDisplay(t, "souls.states", state);
    // The server's English label beats the convention's generic
    // "unrecognized" copy, but the raw enum member is never the fallback.
    // `label` is null only for an absent state; a chart axis needs a string.
    if (resolved.state === "known") return resolved.label;
    // `apiLabel` is deliberately NOT consulted — see above. It is the raw enum
    // member, and printing it is what the convention forbids.
    void apiLabel;
    return resolved.label || t("common.value.unrecorded");
  };

  /**
   * The lifecycle row and its 图例账 (规范 v1 §3.4). The five lifecycle states
   * in their fixed order, then any other state the payload carries (LOST, or
   * one this build does not know) so nothing it counted is dropped.
   */
  const stateCount = (state: string) =>
    stats?.state_distribution?.find((s) => s.state === state)?.count ?? 0;
  const LIFECYCLE = ["ALIVE", "JUDGING", "DISPOSED", "REINCARNATING", "SETTLED"];
  // No wheel in this hall: an empty 轮回中 row says something its doctrine does not. A count, should one exist, still shows.
  const emptyWheelRow = (state: string) =>
    state === "REINCARNATING" && !hasRebirth(user?.tenant?.civilization) && stateCount(state) === 0;
  const lifecycleStates = orderLifecycle(LIFECYCLE, (stats?.state_distribution ?? []).map((s) => s.state)).filter(
    (state) => !emptyWheelRow(state),
  );

  /** 各文明: all four civilizations, from the tenants that carry them. */
  const civCount = (civ: string) =>
    (stats?.tenants ?? [])
      .filter((tn) => getCivilizationFromTenantCode(tn.tenant_code) === civ)
      .reduce((sum, tn) => sum + tn.total_souls, 0);
  const civTotal = CIVILIZATION_OPTIONS.reduce((sum, civ) => sum + civCount(civ), 0);
  const civMax = Math.max(1, ...CIVILIZATION_OPTIONS.map(civCount));

  const realmBars = [...(stats?.souls_by_realm ?? [])]
    .sort((a, b) => b.count - a.count)
    .map((r) => ({ key: r.realm_code, name: r.realm_name || r.realm_code, count: r.count, realmType: r.realm_type }));
  const topRealms = [...(stats?.souls_by_realm ?? [])].sort((a, b) => b.count - a.count).slice(0, 10);
  /** 按界域图上只有一个文明时,图例用它的界域类型叫法。 */
  const realmCivs = new Set((stats?.souls_by_realm ?? []).map((r) => r.civilization).filter(Boolean));
  const realmCiv = realmCivs.size === 1 ? [...realmCivs][0] : undefined;

  /** 今天的只写 HH:MM;更早的写月 / 日(Design A4 最近动态的右栏)。 */
  const formatTimestamp = (ts: string) => {
    const d = new Date(ts);
    const today = !Number.isNaN(d.getTime()) && d.toDateString() === new Date().toDateString();
    return today ? formatDateTime(ts, { hour: "2-digit", minute: "2-digit" }) : (formatListDate(ts, locale, { time: false }) ?? "");
  };

  // 账本页的平均余额:服务端算的精确均值(此前按七格的中点估,两端开口的格还各硬加 ±10)。
  const avgBalance = stats?.average_balance ?? null;
  const total = stats?.total_souls ?? 0;
  const histogram = stats?.balance_histogram ? histogramFromBuckets(stats.balance_histogram.buckets) : null;

  return (
    <PageShell
      variant="page"
      title={pageTitle}
      subtitle={t("dashboard.subtitle")}
      actions={pageActions}
      tabs={pageTabs}
    >
      <div className="space-y-4 md:space-y-6">
        {activeTab === "overview" ? (
          // v4 概览(第七批 S04):今日待审、近 12 周结案、待经手。
          <RequirePermission permissions="judgment.read" fallback={<PermissionDenied permission="judgment.read" />}>
            <HallOverview />
          </RequirePermission>
        ) : activeTab === "more" ? (
          <>
            {/* 更多:v3 的待办条与普查图,定稿概览屏没画它们(用户 2026-11-06 定:收在这里,点开才看)。 */}
            <TodoStrip />

            {/* The census below is the ledger's: without `ledger.read`, the 403 state, not a failed load. */}
            <RequirePermission permissions="ledger.read" fallback={<PermissionDenied permission="ledger.read" />}>

            {error && (
              <p role="alert" className="text-sm text-[oklch(var(--color-danger))]">
                <span aria-hidden="true">✕ </span>
                {error}
              </p>
            )}

            {/* 状态卡(Design A4):五个生命周期状态,五等分;393 宽下前四张 2 × 2,已终结是网格下的一行。
                迷失与本版本不认得的状态不另起卡片 —— 它们在下面的图例账里,一个都不少。 */}
            <div className={`grid grid-cols-2 gap-2 md:gap-4 ${emptyWheelRow("REINCARNATING") ? "md:grid-cols-4" : "md:grid-cols-5"}`}>
              {LIFECYCLE.filter((state) => !emptyWheelRow(state)).map((state) => (
                <StatCard
                  key={state}
                  id={state}
                  label={
                    <>
                      <span aria-hidden="true" className="font-mono">{soulStateGlyph(state)}</span>{" "}
                      <span title={state}>{stateLabel(state)}</span>
                    </>
                  }
                  // A state missing from `state_distribution` means zero souls are
                  // in it — a real count, so `?? 0` here is honest.
                  value={stateCount(state)}
                  total={total}
                  barClass={STATE_SWATCH[state] ?? "bg-[oklch(var(--color-chart-1))]"}
                  isLoading={loading}
                  compactLine={state === "SETTLED"}
                />
              ))}
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.2fr_1.2fr]">
              {/* 按文明 — all four civilizations, one ramp step; civ colour stays out of charts. */}
              <ChartCard title={t("dashboard.souls_by_civilization")}>
                <div className="space-y-3">
                  {/* 殿内账号只数得到本殿:别的文明不是「没有」,是看不到,所以不画那几行。 */}
                  {CIVILIZATION_OPTIONS.filter((civ) => !user?.tenant || loading || civCount(civ) > 0).map((civ) => {
                    const n = civCount(civ);
                    return (
                      <div
                        key={civ}
                        data-civ-row={civ}
                        className="grid grid-cols-[minmax(40px,auto)_1fr_80px_48px] items-center gap-x-3 text-sm"
                      >
                        <span className="flex items-baseline gap-1 whitespace-nowrap text-[oklch(var(--color-ink))]">
                          <span aria-hidden="true" className="font-mono text-[oklch(var(--color-ink-subtle))]">{CIVILIZATION_MARK[civ]}</span>
                          <DomainEnum namespace="souls.civilizations" value={civ} />
                        </span>
                        {loading ? (
                          <Skeleton className="h-3 w-full" />
                        ) : n > 0 ? (
                          <span aria-hidden="true" className="block h-3 bg-[oklch(var(--color-surface-2))]">
                            <span className="block h-full min-w-0.5 bg-[oklch(var(--color-chart-3))]" style={{ width: `${(n / civMax) * 100}%` }} />
                          </span>
                        ) : (
                          // 没有灵魂的文明是一行,带去处,不画空条(规范 v1)。
                          <Link href="/souls" className="text-xs leading-tight [word-break:keep-all] text-[oklch(var(--color-ink-subtle))] underline">
                            {t("dashboard.civ_empty")}
                          </Link>
                        )}
                        <span className={`text-right font-mono ${n ? "text-[oklch(var(--color-ink))]" : "text-[oklch(var(--color-ink-subtle))]"}`}>
                          {loading ? <Skeleton as="span" className="inline-block h-4 w-6" /> : n}
                        </span>
                        <span className="text-right font-mono text-xs text-[oklch(var(--color-ink-muted))]">
                          {loading ? null : sharePercent(n, civTotal)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </ChartCard>

              {/* 状态分布 — the 图例账 that replaces the pie chart. */}
              <ChartCard title={t("dashboard.state_distribution")}>
                {loading ? (
                  <Skeleton className="h-40 w-full" />
                ) : (
                  <LegendLedger
                    rows={lifecycleStates.map((state) => ({
                      key: state,
                      label: (
                        <>
                          <span aria-hidden="true" className="font-mono">{soulStateGlyph(state)}</span>{" "}
                          <span title={state}>{stateLabel(state)}</span>
                        </>
                      ),
                      count: stateCount(state),
                      swatchClass: STATE_SWATCH[state] ?? "border-2 border-[oklch(var(--color-ink-subtle))]",
                    }))}
                  />
                )}
              </ChartCard>

              {/* 余额分布 — 0 左右两档明度,0 线墨色,负值不用红。 */}
              <ChartCard
                title={t("dashboard.balance_distribution")}
                aside={
                  // 只数已处置的灵魂(Design A4「已处置 · 每格 50」,用户 2026-10-02),所以 n 是直方图自己的
                  // total(= 已处置人数),不是 total_souls。
                  stats?.balance_histogram ? (
                    <span className="font-mono" data-histogram-scope="">
                      {t("dashboard.disposed")} · n = {stats.balance_histogram.total} ·{" "}
                      {t("dashboard.bucket_width", { n: String(stats.balance_histogram.bucket_width) })}
                    </span>
                  ) : null
                }
              >
                {loading ? (
                  <Skeleton className="h-50 w-full" />
                ) : histogram ? (
                  <BalanceHistogram bars={histogram.bars} ticks={histogram.ticks} />
                ) : null}
              </ChartCard>
            </div>

            {/* 趋势:日快照的折线(暂无 Design 稿,沿用 A4 的图表约定)。 */}
            <TrendsPanel />

            <div className={`grid grid-cols-1 gap-4 ${canReadAudit ? "lg:grid-cols-[1.6fr_1fr]" : ""}`}>
              {/* 按界域 — sorted descending: realms have no canonical order, so the
                  server's is arbitrary and a reader comparing magnitudes would have to
                  hunt. Each bar takes its realm type's pattern. */}
              <ChartCard title={t("dashboard.souls_by_realm")} aside={<RealmLegend civilization={realmCiv} />}>
                {loading ? (
                  <Skeleton className="h-60 w-full" />
                ) : realmBars.length > 0 ? (
                  <RealmBars bars={realmBars} />
                ) : (
                  <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("dashboard.no_realm_data")}</p>
                )}
              </ChartCard>

              {/* 最近动态 — grouped by action. 审计行只给持 audit.read 的人;没有这项就不画,不说「暂无」。 */}
              {canReadAudit && <ChartCard title={t("dashboard.recent_activity")}>
                {loading ? (
                  <div className="space-y-3">
                    {[0, 1, 2].map((i) => (
                      <Skeleton key={i} className="h-11 w-full" />
                    ))}
                  </div>
                ) : stats?.recent_activity && stats.recent_activity.length > 0 ? (
                  <div className="space-y-4">
                    {Object.entries(
                      stats.recent_activity.reduce<Record<string, typeof stats.recent_activity>>((acc, log) => {
                        (acc[log.action || "OTHER"] ??= []).push(log);
                        return acc;
                      }, {})
                    ).map(([action, logs]) => (
                      <div key={action}>
                        <div className="flex items-baseline gap-1 pb-1 text-2xs text-[oklch(var(--color-ink-subtle))]">
                          {/* `OTHER` is this block's own bucket for rows with no action, not a
                              member the backend emits — so it goes to the screen as a missing
                              value, not as an unrecognised one. */}
                          <DomainEnum namespace="audit.actions" value={action === "OTHER" ? null : action} />
                          <span aria-hidden="true">·</span>
                          <span>{t("dashboard.activity_count", { count: String(logs.length) })}</span>
                        </div>
                        <ul className="border-t border-[oklch(var(--color-line))]">
                          {logs.map((log) => (
                            <li
                              key={log.id}
                              className="grid min-h-11 grid-cols-[1fr_auto] items-center gap-x-3 border-b border-[oklch(var(--color-line))] py-1"
                            >
                              <div className="min-w-0">
                                <div title={log.description || log.resource} className="truncate text-sm text-[oklch(var(--color-ink))]">
                                  {log.description || auditResourceLabel(t, log.resource)}
                                </div>
                                <div className="text-xs text-[oklch(var(--color-ink-muted))]">{log.user}</div>
                              </div>
                              <time dateTime={log.timestamp} className="font-mono text-xs text-[oklch(var(--color-ink-muted))]">
                                {formatTimestamp(log.timestamp)}
                              </time>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                ) : error ? null : (
                  // Not on error: "no recent activity" would be the failed request
                  // speaking as if it had succeeded (the alert above says why).
                  <EmptyState title={t("dashboard.no_activity")} />
                )}
              </ChartCard>}
            </div>
            </RequirePermission>
          </>
        ) : (
          <RequirePermission permissions="ledger.read" fallback={<PermissionDenied permission="ledger.read" />}>
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-[320px_1fr]">
                <ChartCard title={t("admin.avg_balance")}>
                  {loading ? (
                    <Skeleton className="h-16 w-32" />
                  ) : (
                    <div data-avg-balance="" className="font-title text-display-lg tabular-nums text-[oklch(var(--color-ink))]">
                      {avgBalance == null ? <MissingValue kind="unrecorded" /> : signedBalance(avgBalance)}
                    </div>
                  )}
                  <p className="text-xs text-[oklch(var(--color-ink-muted))]">
                    {t("dashboard.avg_scope")}
                    {/* 较上月:上月的余额快照(apps/ledger/snapshots.py)。没有上月快照时后端给 null,这半句不写(Design A4)。 */}
                    {stats?.average_balance_delta != null && (
                      <>
                        {" · "}
                        {t("dashboard.vs_last_month")}{" "}
                        <span data-avg-delta="" className="font-mono tabular-nums">
                          {signedBalance(stats.average_balance_delta)}
                        </span>
                      </>
                    )}
                  </p>
                </ChartCard>
                <section
                  aria-labelledby="dash-state-breakdown"
                  className="v4-card min-w-0 rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))]"
                >
                  <h2 id="dash-state-breakdown" className="px-4 pt-4 font-title text-lg text-[oklch(var(--color-ink))]">
                    {t("admin.state_breakdown")}
                  </h2>
                  <div className="grid grid-cols-[20px_1fr_140px_120px] px-4 max-sm:grid-cols-[20px_1fr_64px_72px]">
                    <div className="col-span-4 grid h-10 grid-cols-subgrid items-center text-2xs text-[oklch(var(--color-ink-subtle))]">
                      <span />
                      <span>{t("souls.state")}</span>
                      <span className="text-right">{t("admin.soul_count")}</span>
                      <span className="text-right">{t("admin.avg_balance")}</span>
                    </div>
                    {loading ? (
                      <Skeleton className="col-span-4 h-32 w-full" />
                    ) : (
                      stats?.state_distribution?.filter((s) => !emptyWheelRow(s.state)).map((s) => (
                        <div
                          key={s.state}
                          data-breakdown-row={s.state}
                          className="col-span-4 grid min-h-(--table-row-h) grid-cols-subgrid items-center border-t border-[oklch(var(--color-line))] text-sm"
                        >
                          <span aria-hidden="true" className={`block size-3 ${STATE_SWATCH[s.state] ?? "border-2 border-[oklch(var(--color-ink-subtle))]"}`} />
                          <span className="text-[oklch(var(--color-ink))]">
                            <span aria-hidden="true" className="font-mono">{soulStateGlyph(s.state)}</span>{" "}
                            <span title={s.state}>{stateLabel(s.state, s.label)}</span>
                          </span>
                          <span className="text-right font-mono">{s.count}</span>
                          <span className="text-right" data-avg-of={s.state}>
                            {/* 没有灵魂的状态没有均值:写「不适用」,不写 0。 */}
                            {s.average_balance == null ? (
                              <MissingValue kind="inapplicable" />
                            ) : (
                              <span className="font-mono tabular-nums">{signedBalance(s.average_balance)}</span>
                            )}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </section>
              </div>

              {/* 界域前十 — the realms holding the most souls. It used to be titled
                  「功过榜首灵魂」, which is not what `souls_by_realm` holds. */}
              <ChartCard title={t("dashboard.top_realms")}>
                <DataTable<LedgerStatsOverview["souls_by_realm"][number]>
                  caption={t("dashboard.top_realms")}
                  // 窄屏收起「类型」:留着它,数量与占容量就在屏外。
                  phone="table"
                  className="max-md:[&_:is(td,th)]:px-2 max-md:[&_:is(td,th):nth-child(3)]:hidden"
                  columns={[
                    { key: "rank", header: "#" },
                    { key: "realm_name", header: t("admin.realm") },
                    { key: "realm_type", header: t("realms.table.col_kind") },
                    { key: "count", header: t("admin.soul_count"), align: "right" },
                    { key: "occupancy", header: t("dashboard.occupancy"), align: "right" },
                  ]}
                  data={topRealms}
                  // DataTable suppresses its own empty state when isError is set, so a
                  // failed load never reads as "no realms" beside an error.
                  isError={!!queryError}
                  error={queryError}
                  keyExtractor={(realm, idx) => `${realm.realm_code}-${idx}`}
                  renderRow={(realm, idx) => (
                    <>
                      <td className="px-4 font-mono text-[oklch(var(--color-ink-muted))]">{idx + 1}</td>
                      <td className="px-4 whitespace-nowrap text-[oklch(var(--color-ink))]">
                        {realm.realm_name || realm.realm_code}
                        <span className="text-[oklch(var(--color-ink-muted))]">
                          {" · "}
                          <DomainEnum namespace="souls.civilizations" value={realm.civilization} />
                        </span>
                      </td>
                      <td className="px-4 whitespace-nowrap">
                        <span className="flex items-center gap-2">
                          <span aria-hidden="true" className={`block size-3 ${PATTERN_CLASS[patternOf(realm.realm_type)]}`} />
                          <DomainEnum namespace={realmTypeNamespace(t, realm.civilization, realm.realm_type)} value={realm.realm_type} />
                        </span>
                      </td>
                      <td className="px-4 text-right font-mono">{realm.count}</td>
                      <td className="px-4 text-right font-mono tabular-nums whitespace-nowrap">
                        <Occupancy held={realm.held} capacity={realm.capacity} eternal={realm.is_eternal} />
                      </td>
                    </>
                  )}
                  emptyMessage={t("admin.no_realm_data")}
                />
              </ChartCard>
            </div>
          </RequirePermission>
        )}
      </div>
    </PageShell>
  );
}

export default function DashboardPage() {
  // 不是 `min-h-screen`:AppLayout 给的槽位已经是 min-h-[calc(100vh-4rem)],
  // 再写一次就永远多出 64px 死滚动(PageShell 文件头第 3 条)。
  return (
    <Suspense fallback={<div className="min-h-[60vh] bg-[oklch(var(--color-canvas))]" />}>
      <DashboardContent />
    </Suspense>
  );
}
