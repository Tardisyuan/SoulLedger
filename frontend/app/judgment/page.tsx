"use client";

import { localName } from "@soulledger/core/domain/localName";
import { formatListDate } from "@soulledger/core/domain/dates";
import { courtLabel } from "@soulledger/core/domain/courts";
import { Suspense, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "@/src/contexts/I18nContext";
import { useRowPrefetch } from "@/src/hooks/usePrefetchRecord";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { useMenuButtonConfig } from "@/src/hooks/useMenuButtonConfig";
import { judgmentApi, PAGE_SIZE, type Judgment } from "@soulledger/core/api";
import { useSoul } from "@soulledger/core/hooks/useSouls";
import { DataTable, parseOrdering, ROW_LINK, type DataTableColumn } from "@/components/ui/data-table";
import { ColumnMenu, useColumnVisibility } from "@/components/ui/data-grid";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { FilterBar, filterChipClass } from "@/src/components/ui/FilterChip";
import { verdictGlyph } from "@/src/lib/verdictGlyph";
import { fieldControl } from "@/src/components/ui/Field";
import { useDebouncedValue } from "@soulledger/core/hooks/useDebouncedValue";
import { resolveEnumDisplay } from "@soulledger/core/domain/enumDisplay";
import { CIVILIZATION_OPTIONS } from "@soulledger/core/config/civilizations";
import { DomainEnum, IdentifierChip, MissingValue } from "@/src/components/ui/DomainValue";
import { PageShell } from "@/src/components/ui/PageShell";
import { buttonVariants } from "@/src/components/ui/Button";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { Kbd } from "@/src/components/judgment/JudgmentDesk";
import { useHotkeys } from "@/src/lib/hotkeys";
import { VerdictBadge } from "@/src/components/ui/StatusBadge";
import { verdictNamespace } from "@/src/lib/domainNames";
import { TAB_BASE, TAB_OFF, TAB_ON } from "@/src/lib/tabClasses";
import { useInitialUrlFilters, useUrlFilters, type UrlFieldRule } from "@/src/lib/useUrlFilters";
import { ExportCsvButton } from "@/src/components/ExportCsvButton";
import { JudgmentClaimQueue } from "@/src/components/judgment/JudgmentClaimQueue";

/**
 * 审判队列(规范 v1 第三类 A·02)。
 *
 * 「待审」一面按「谁在处理」分组 —— 我认领 / 待认领 / 他人认领 / 暂缓 —— 带勾选列与批量条
 * (认领 / 改派 / 暂缓)、搜索与殿筛选、余额与证据两列;见 `JudgmentClaimQueue`。认领人
 * (`claimed_by`)是正在办这件案子的操作员,不是 `judge` —— 后者是神话里的判官(阎罗王、米诺斯)。
 *
 * 「已结案」一面仍是一张平表:它回答「判过什么」,没有谁在办的问题。分段切换带两边的真实计数,
 * 「进入队列」主按钮与 Q 键不变。
 *
 * 规范 v3 第 7 轮(2026-10-01):页头是眉题「审判」+ 标题「审判队列」(与侧栏、匾同名),
 * 「待审」一面在主按钮左边多一行快捷键(↑↓ / Enter / C / S / R)。
 */

type Tab = "pending" | "concluded";

/** `?soul=` 只认合法的灵魂 id(UUID);别的值忽略,也不带进任何请求(后端对坏 UUID 回 400)。 */
/** 列菜单的偏好(「已结案」那张表),一个列表一份。 */
const JUDGMENT_COLUMNS_KEY = "soulledger.judgment.columns";

/** `Verdict` (apps/judgment/models.py) — the concluded tab filters on it. */
const VERDICT_OPTIONS = ["PASSED", "FAILED", "PURGATORY", "RETRY"] as const;

const SOUL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 筛选在地址里的样子(`useUrlFilters`);`?q=` 与全局搜索带来的是同一个参数。 */
const JUDGMENT_FILTERS_KEY = "soulledger.judgment.filters";
const JUDGMENT_URL_FIELDS = {
  tab: ["concluded"],
  q: "text",
  verdict: VERDICT_OPTIONS,
  civilization: CIVILIZATION_OPTIONS,
  ordering: /^-?created_at$/,
  // 待办条「改派请求」带来的 `?reassign_requested=true`:待审一面只列有人请求改派的(服务端同名筛选)。
  reassign_requested: ["true"],
} satisfies Record<string, UrlFieldRule>;

/** 「灵魂：某某 ×」。名字取不到时显示编号(`IdentifierChip`),不把裸 id 当名字印。× 是单独的按钮,不嵌在别的按钮里。 */
function SoulFilterChip({ soulId, onClear }: { soulId: string; onClear: () => void }) {
  const { t } = useI18n();
  const name = useSoul(soulId).data?.name;
  return (
    <div className="pb-3">
      <span data-filter-chip="" data-active="" data-testid="soul-filter" className={filterChipClass(true)}>
        <span aria-hidden="true">✓</span>
        <span>{t("judgment.soul_filter")} ·</span>
        {name ? <span>{name}</span> : <IdentifierChip id={soulId} />}
        <button type="button" aria-label={t("judgment.soul_filter_clear")} onClick={onClear} className="text-inherit">
          ×
        </button>
      </span>
    </div>
  );
}

/** 「✓ 改派请求 ×」:待审一面只列有人请求改派的;× 清掉回到整个队列。 */
function ReassignRequestedChip({ onClear }: { onClear: () => void }) {
  const { t } = useI18n();
  const label = t("dashboard.todo.reassign_requests");
  return (
    <div className="pb-3">
      <span data-filter-chip="" data-active="" data-testid="reassign-requested-filter" className={filterChipClass(true)}>
        <span aria-hidden="true">✓</span>
        <span>{label}</span>
        <button type="button" aria-label={t("filter.clear_one", { name: label })} onClick={onClear} className="text-inherit">
          ×
        </button>
      </span>
    </div>
  );
}

function JudgmentQueuePageContent() {
  const { t, locale } = useI18n();
  const hall = useHall(t("plaque.office.trials"));
  usePlaque({ hall });
  const rowPrefetch = useRowPrefetch();
  const buttonOn = useMenuButtonConfig();
  const router = useRouter();
  // 全局搜索「查看全部 N 个案件 →」带来的 `?q=`:待审一面填进搜索框,已结案一面同样按它筛。
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const q = searchParams?.get("q")?.trim() ?? "";
  // 灵魂详情右栏「全部 N 场 ›」带来的 `?soul=`:只看这个灵魂的审判。
  const rawSoul = searchParams?.get("soul")?.trim() ?? "";
  const soul = SOUL_ID.test(rawSoul) ? rawSoul : "";
  const clearSoul = () => {
    const next = new URLSearchParams(searchParams?.toString() ?? "");
    next.delete("soul");
    const qs = next.toString();
    setPage(1);
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  };
  const { values: fromUrl, page: urlPage } = useInitialUrlFilters(JUDGMENT_URL_FIELDS);
  const [tab, setTab] = useState<Tab>(fromUrl.tab === "concluded" ? "concluded" : "pending");
  const [page, setPage] = useState(urlPage);
  const [ordering, setOrdering] = useState(fromUrl.ordering);
  // 「已结案」一面的筛选(review-2026-11-01 Web 6):此前一条都没有,只能翻页找。
  // 搜索框从 `?q=` 起步;裁决、文明是后端 `JudgmentFilter` 已有的两个字段。
  // 2026-11-15(用户决定,推翻此前「只属于这次到访,不进 URL」):分段、搜索、裁决、文明、排序和页码都进地址
  // (`useUrlFilters`),链接与刷新回到同一页;裁决、文明、排序另记在本浏览器,地址里一项都没写时才用。
  const [search, setSearch] = useState(q);
  const [verdict, setVerdict] = useState(fromUrl.verdict);
  const [civilization, setCivilization] = useState(fromUrl.civilization);
  const [reassignRequested, setReassignRequested] = useState(fromUrl.reassign_requested);
  const debouncedSearch = useDebouncedValue(search.trim());
  useUrlFilters({
    storageKey: JUDGMENT_FILTERS_KEY,
    fields: JUDGMENT_URL_FIELDS,
    remember: ["verdict", "civilization", "ordering"],
    values: { tab: tab === "concluded" ? "concluded" : "", q: search, verdict, civilization, ordering, reassign_requested: reassignRequested },
    page,
    restore: (v, p) => {
      setTab(v.tab === "concluded" ? "concluded" : "pending");
      setSearch(v.q);
      setVerdict(v.verdict);
      setCivilization(v.civilization);
      setOrdering(v.ordering);
      setReassignRequested(v.reassign_requested);
      setPage(p);
    },
  });

  const listParams = (which: Tab) => {
    const params: Record<string, string> = { has_verdict: which === "pending" ? "false" : "true" };
    if (ordering) params.ordering = ordering;
    if (which === "concluded") {
      if (debouncedSearch) params.search = debouncedSearch;
      if (verdict) params.verdict = verdict;
      if (civilization) params.civilization = civilization;
    } else if (q) params.search = q;
    if (soul) params.soul = soul;
    return params;
  };
  const exportParams = listParams("concluded");
  const listQuery = (which: Tab, p: number) => ({
    queryKey: ["judgments", which, p, ordering, soul, ...(which === "concluded" ? [debouncedSearch, verdict, civilization] : [q])],
    queryFn: async () => {
      const res = await judgmentApi.list({ page: String(p), ...listParams(which) });
      return res.data;
    },
    // The pending tab is a shared worklist other officers are taking cases from.
    staleTime: 0,
    // 翻页 / 换排序时留着上一页，不闪骨架;换分段、换灵魂不留(别的段、别的灵魂的行不能当这里的显示)。
    placeholderData: <T,>(previous: T | undefined, previousQuery?: { queryKey: readonly unknown[] }) =>
      previousQuery?.queryKey[1] === which && previousQuery.queryKey[4] === soul ? previous : undefined,
  });
  // Params live in the queryKey, so tab/page/ordering changes refetch on their own.
  const { data: judgmentData, isLoading, isError, error: listError, refetch } = useQuery(listQuery(tab, page));
  // 另一段只为分段切换上的计数:取它的第一页(与切过去时第一眼看到的是同一份缓存)。
  const other: Tab = tab === "pending" ? "concluded" : "pending";
  const { data: otherData } = useQuery(listQuery(other, 1));
  const counts: Record<Tab, number | undefined> = {
    [tab]: judgmentData?.count,
    [other]: otherData?.count,
  } as Record<Tab, number | undefined>;

  const judgments = judgmentData?.results ?? [];
  const totalPages = judgmentData ? Math.ceil(judgmentData.count / PAGE_SIZE) : 0;

  useHotkeys({ q: () => router.push("/desk") });

  const pending = tab === "pending";
  // 只有「已结案」一面是按列排的表;「待审」是认领队列(卡片行),没有列可选。
  const allColumns: DataTableColumn[] = [
    { key: "soul_name", header: t("judgment.soul_name"), pinned: true },
    { key: "civilization", header: t("judgment.civilization") },
    { key: "court", header: t("judgment.court") },
    { key: "verdict", header: t("judgment.verdict") },
    { key: "created_at", header: t("judgment.created"), sortable: true, align: "right" },
  ];
  const columnVis = useColumnVisibility(JUDGMENT_COLUMNS_KEY, allColumns);
  // 选了文明就按那个文明叫(欧洲「炼狱」、埃及「天平摇摆」);没选文明是几个文明一起筛,写通用的「存疑」。
  const verdictOptions = [
    { value: "", label: t("filter.all") },
    ...VERDICT_OPTIONS.map((v) => ({ value: v, label: resolveEnumDisplay(t, verdictNamespace(t, civilization, v), v).label ?? v })),
  ];

  return (
    <PageShell
      variant="full"
      /* v3 页头:眉题「审判」+ 标题「审判队列」(与侧栏、匾同一个名字),右侧主按钮;快捷键条在页脚(用户 2026-12-28)。 */
      eyebrow={t("judgment.title")}
      title={
        <>
          {t("breadcrumb.menu.judgment")}
          <MenuGloss path="/judgment" />
        </>
      }
      actions={
        <div className="flex items-center gap-4">
          {/* 「待审」那一面的导出带队列自己的筛选,由 `JudgmentClaimQueue` 经 `PageActions` 送上来。 */}
          {!pending && buttonOn("judgment.export") && (
            <RequirePermission permissions="judgment.export">
              <ExportCsvButton
                fetchCsv={() => judgmentApi.exportCsv(exportParams)}
                page={t("judgment.title")}
                hall={hall}
                count={judgmentData?.count}
              />
            </RequirePermission>
          )}
          {/* The list answers "which judgments exist"; the queue (§4.2) answers
              "what do I decide next". An anchor, not a Button — it navigates. */}
          <Link href="/desk" className={`${buttonVariants({ variant: "primary", size: "md" })} gap-2`}>
            {t("judgment.queue.enter")}
            <Kbd>Q</Kbd>
          </Link>
        </div>
      }
      tabs={
        /* 补足 B9:两个标签,当前 = ink 字 600 + 2px ink 下划线,计数 11 等宽 ink3。
           `aria-pressed`,不是 role="tab" —— 它不控制一组 tabpanel,只换同一张表的问题。 */
        <div className="flex border-b border-[oklch(var(--color-line))]">
          {(["pending", "concluded"] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={tab === key}
              onClick={() => { setTab(key); setPage(1); }}
              className={`${TAB_BASE} flex items-center gap-2 ${tab === key ? TAB_ON : TAB_OFF}`}
            >
              {t(key === "pending" ? "judgment.pending" : "judgment.concluded")}
              {counts[key] !== undefined && (
                <span className="font-mono text-2xs font-normal tabular-nums text-[oklch(var(--color-ink-subtle))]">{counts[key]}</span>
              )}
            </button>
          ))}
        </div>
      }
    >
      {soul && <SoulFilterChip soulId={soul} onClear={clearSoul} />}
      {pending && reassignRequested && <ReassignRequestedChip onClear={() => setReassignRequested("")} />}
      {pending ? (
        <>
        <JudgmentClaimQueue
          key={`${q}|${soul}|${reassignRequested}`}
          initialSearch={q}
          soul={soul}
          reassignRequested={reassignRequested === "true"}
          onViewConcluded={() => {
            setTab("concluded");
            setPage(1);
          }}
        />
        <QueueShortcuts />
        </>
      ) : (
      <>
      {/* 「已结案」的筛选条:搜索 / 裁决 / 文明;导出在页头,带同一组筛选与灵魂、排序(不带页码)。
          第三十批起走共享的 `FilterBar`:桌面照旧一行;393 窄屏是 搜索 +「筛选 · N」、裁决的快捷 chip 横滑、其余进底部抽屉。 */}
      <FilterBar
        testId="concluded-filters"
        search={(where) => (
          <input
            type="search"
            data-testid={where === "wide" ? "concluded-search" : "concluded-search-narrow"}
            placeholder={t("judgment.concluded_filter.search")}
            aria-label={t("judgment.concluded_filter.search")}
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            className={`${fieldControl({ size: "md" })} min-w-0 ${where === "wide" ? "flex-1 basis-auto min-w-[200px]" : "w-full"}`}
          />
        )}
        selects={[
          {
            label: t("judgment.verdict"),
            value: verdict,
            options: verdictOptions,
            clearLabel: t("filter.clear_one", { name: t("judgment.verdict") }),
            onChange: (v) => { setVerdict(v); setPage(1); },
          },
          {
            label: t("judgment.civilization"),
            value: civilization,
            options: [
              { value: "", label: t("filter.all") },
              ...CIVILIZATION_OPTIONS.map((c) => ({ value: c, label: resolveEnumDisplay(t, "souls.civilizations", c).label ?? c })),
            ],
            clearLabel: t("filter.clear_one", { name: t("judgment.civilization") }),
            onChange: (v) => { setCivilization(v); setPage(1); },
          },
        ]}
        /* 窄屏的快捷 chip:四种裁决,带各自的字形;再点一次是取消。 */
        quick={VERDICT_OPTIONS.map((v) => ({
          label: (
            <>
              <span aria-hidden="true">{verdictGlyph(v)}</span>
              {verdictOptions.find((o) => o.value === v)?.label ?? v}
            </>
          ),
          active: verdict === v,
          onToggle: () => { setVerdict(verdict === v ? "" : v); setPage(1); },
        }))}
        trailing={
          <>
            <ColumnMenu
              columns={allColumns.map((c) => ({ key: c.key, header: String(c.header), pinned: c.pinned }))}
              visibility={columnVis}
              buttonLabel={t("list.columns.button", { shown: String(columnVis.shown), total: String(columnVis.total) })}
              pinnedLabel={t("list.columns.pinned")}
              hintLabel={t("list.columns.hint")}
              resetLabel={t("list.columns.reset")}
            />
          </>
        }
      />
      <div {...rowPrefetch}>
      <DataTable<Judgment>
        linkedRows
        caption={t("judgment.title")}
        columns={allColumns.filter((c) => columnVis.isVisible(c.key))}
        data={judgments}
        /* Tab, page and sort — the three things that make this a different
           question. A `JUDGMENT_CONCLUDED` pushed by another operator moves a
           row between the two tabs without any of them changing, which is the
           case this exists to show. */
        transitionKey={`${tab}|${page}|${ordering}|${soul}|${debouncedSearch}|${verdict}|${civilization}`}
        isLoading={isLoading}
        isError={isError}
        error={listError}
        onRetry={() => refetch()}
        keyExtractor={(judgment) => String(judgment.id)}
        renderRow={(judgment) => {
          const bench = [courtLabel(t, judgment.court, locale), localName(judgment, locale, "judge_name")].filter(Boolean).join(" · ");
          return (
            <>
              <td className="px-3 font-medium text-[oklch(var(--color-ink))] whitespace-nowrap max-w-64 truncate" title={judgment.soul_name || undefined}>
                <Link href={`/judgment/${judgment.id}`} className={ROW_LINK}>
                  {/* `MissingValue`,不是 UUID:`soul_name || soul` 在名字缺失时把主键印成
                      灵魂名 —— 兜底方向违反 IDENTIFIER_POLICY。 */}
                  {/* 缺键 = 字段权限藏了灵魂姓名(P-11);空值 = 后端没给。 */}
                  {judgment.soul_name ? (
                    judgment.soul_name
                  ) : (
                    <MissingValue
                      kind="unrecorded"
                      reason={t(judgment.soul_name === undefined ? "souls.field_withheld" : "judgment.soul_name_not_returned")}
                    />
                  )}
                </Link>
              </td>
              {columnVis.isVisible("civilization") && <td className="px-3 text-xs text-[oklch(var(--color-ink-muted))] whitespace-nowrap">
                <DomainEnum namespace="souls.civilizations" value={judgment.civilization} />
              </td>}
              {columnVis.isVisible("court") && <td className="px-3 text-xs text-[oklch(var(--color-ink-muted))] whitespace-nowrap max-w-64 truncate" title={bench || undefined}>
                {bench || <MissingValue kind="unrecorded" />}
              </td>}
              {columnVis.isVisible("verdict") && <td className="px-3 whitespace-nowrap">
                {judgment.verdict && <VerdictBadge verdict={judgment.verdict} civilization={judgment.civilization} />}
              </td>}
              {columnVis.isVisible("created_at") && <td className="px-3 text-right text-xs tabular-nums text-[oklch(var(--color-ink-muted))] whitespace-nowrap">
                {/* 第三十批:列表日期当年省年份、跨年写全年(core `formatListDate`),sans + tabular-nums。 */}
                {formatListDate(judgment.concluded_at ?? judgment.created_at, locale, { time: false })}
              </td>}
            </>
          );
        }}
        sort={parseOrdering(ordering)}
        onSortChange={(next) => {
          setOrdering(next ? `${next.direction === "desc" ? "-" : ""}${next.key}` : "");
          setPage(1);
        }}
        emptyMessage={t("judgment.no_judgments")}
        isFiltered={Boolean(debouncedSearch || verdict || civilization)}
        onClearFilters={() => { setSearch(""); setVerdict(""); setCivilization(""); setPage(1); }}
        page={page}
        totalPages={totalPages}
        totalCount={judgmentData?.count}
        onPageChange={setPage}
      />
      </div>
      </>
      )}
    </PageShell>
  );
}


/** v3 `.queue-shortcuts`:「待审」一面的键。窄于 lg 不显示(那时多半没有实体键盘)。 */
function QueueShortcuts() {
  const { t } = useI18n();
  const keys: [string, string][] = [
    ["↑↓", t("judgment.claim.key_move")],
    ["Enter", t("judgment.claim.key_open")],
    ["C", t("judgment.claim.claim")],
    ["S", t("judgment.claim.col_deferred")],
    ["R", t("judgment.claim.key_restore")],
  ];
  return (
    <p data-testid="queue-shortcuts" className="mt-6 flex gap-3 text-2xs text-[oklch(var(--color-ink-muted))] max-lg:hidden">
      {keys.map(([key, label]) => (
        <span key={key} className="flex items-center gap-1 whitespace-nowrap">
          <Kbd>{key}</Kbd>
          {label}
        </span>
      ))}
    </p>
  );
}

/* 页级门。后端才是正解(这几个 viewset 都挂了 `CodenamePermission`),这里是纵深:
   侧边栏的菜单过滤**只藏链接、不挡路由**,所以在补上这道门之前,直接输 URL 就能
   打开一个功能完整的页面。码名与后端 `permission_codename` 对齐,不是猜的角色名 ——
   `tests/test_page_gates_match_the_backend.py` 会因为路由没有门而红。 */
export default function JudgmentQueuePage() {
  return (
    <RequirePermission permissions="judgment.read" fallback={<PermissionDenied permission="judgment.read" />}>
      {/* useSearchParams needs a Suspense boundary under the App Router build (as app/corpus/page.tsx). */}
      <Suspense fallback={null}>
        <JudgmentQueuePageContent />
      </Suspense>
    </RequirePermission>
  );
}
