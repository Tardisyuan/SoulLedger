"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useSouls } from "@soulledger/core/hooks/useSouls";
import { usePermissions } from "@/src/hooks/usePermissions";
import { useMenuButtonConfig } from "@/src/hooks/useMenuButtonConfig";
import { SoulBatchBar, useSoulSelection } from "@/src/components/souls/SoulBatchBar";
import { CIVILIZATION_OPTIONS } from "@soulledger/core/config/civilizations";
import { balanceApplies } from "@soulledger/core/domain/karmicBalance";
import { useI18n } from "@/src/contexts/I18nContext";
import { useRowPrefetch } from "@/src/hooks/usePrefetchRecord";
import { useInitialUrlFilters, useUrlFilters, type UrlFieldRule } from "@/src/lib/useUrlFilters";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { SoulCreateModal } from "@/src/components/souls/SoulCreateModal";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { DataTable, ROW_LINK, parseOrdering } from "@/components/ui/data-table";
import { DomainEnum, DomainNumber, DomainText, MissingValue } from "@/src/components/ui/DomainValue";
import { isColumnUninformative, resolveEnumDisplay } from "@/src/lib/domainDisplay";
import { PAGE_SIZE, soulsApi, type SoulListItem } from "@soulledger/core/api";
import { cn, formatHistoricalDate } from "@/lib/utils";
import { ColumnMenu, useColumnVisibility } from "@/components/ui/data-grid";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { PhoneFold } from "@/src/components/ui/PhoneFold";
import { Badge } from "@/src/components/ui/Badge";
import { fieldControl } from "@/src/components/ui/Field";
import { soulStateBadgeClass, soulStateGlyph } from "@/src/lib/soulStateBadge";
import { FilterRow, FilterChipSelect, FilterChipToggle } from "@/src/components/ui/FilterChip";
import { SoulPreviewDrawer } from "@/src/components/souls/SoulPreviewDrawer";
import { SoupCell } from "@/src/components/souls/SoupCell";
import { SoulImportDialog } from "@/src/components/souls/SoulImportDialog";
import { SoulRegionBackfillDialog } from "@/src/components/souls/SoulRegionBackfillDialog";
import { ExportCsvButton } from "@/src/components/ExportCsvButton";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";

/**
 * ⊘ (red) for any ERROR-severity date problem — either the soul's own
 * dates against each other (death_before_birth, implausible_lifespan, from
 * `soul.date_problems`) or a record's event_before_birth (from
 * `soul.has_record_error`). △ (amber) for a record's unacknowledged
 * event_after_death WARNING when there's no ERROR, from
 * `soul.has_date_warning`. All three fields are computed server-side
 * (SoulListSerializer) from data already loaded per row — no extra
 * per-soul request here. See backend/apps/souls/serializers.py.
 */
function dateProblemMarker(soul: SoulListItem): { glyph: string; className: string; labelKey: string } | null {
  if (soul.date_problems.some((p) => p.severity === "error") || soul.has_record_error) {
    return {
      glyph: "⊘",
      className: "text-[oklch(var(--color-status-error))]",
      labelKey: "souls.date_problem_marker.error",
    };
  }
  if (soul.has_date_warning) {
    return {
      glyph: "△",
      className: "text-[oklch(var(--color-status-warning))]",
      labelKey: "souls.date_problem_marker.warning",
    };
  }
  return null;
}

/**
 * 筛选、排序与页码都在地址里(`useUrlFilters`,2026-11-15):`?q=` 是全局搜索「查看全部 N 个灵魂 →」带来的词,
 * `?state=` 是 /welcome 的「本殿灵魂」格子,`?import_batch=` 是导入框的「查看这一批」。
 * 下拉、余额区间和排序另记在本浏览器,地址里一项都没写时才用;搜索词、导入批次和两个开关不记。
 */
const SOULS_FILTERS_KEY = "soulledger.souls.filters";
/** 列菜单的偏好,记在本浏览器(`ColumnMenu`)。 */
const SOULS_COLUMNS_KEY = "soulledger.souls.columns";
const SOULS_URL_FIELDS = {
  q: "text",
  state: ["ALIVE", "JUDGING", "DISPOSED", "REINCARNATING", "SETTLED"],
  civilization: CIVILIZATION_OPTIONS,
  balanceMin: /^-?\d{1,9}$/,
  balanceMax: /^-?\d{1,9}$/,
  ordering: /^-?(name|karmic_balance)$/,
  import_batch: /^[\w-]{1,64}$/,
  problems: ["1"],
  archived: ["1"],
} satisfies Record<string, UrlFieldRule>;

export default function SoulsPage() {
  // useSearchParams needs a Suspense boundary under the App Router build (as app/corpus/page.tsx).
  // 页级门(rbac-web L-1):主接口 souls/ 要 soul.read。
  return (
    <RequirePermission permissions="soul.read" fallback={<PermissionDenied permission="soul.read" />}>
      <Suspense fallback={null}>
        <SoulsRoute />
      </Suspense>
    </RequirePermission>
  );
}

function SoulsRoute() {
  return <SoulsList />;
}

function SoulsList() {
  const { t, locale } = useI18n();
  const hall = useHall(t("plaque.office.records"));
  usePlaque({ hall });
  const rowPrefetch = useRowPrefetch();
  const { values: fromUrl, page: urlPage } = useInitialUrlFilters(SOULS_URL_FIELDS);
  const [page, setPage] = useState(urlPage);
  const [stateFilter, setStateFilter] = useState(fromUrl.state);
  const [civilizationFilter, setCivilizationFilter] = useState(fromUrl.civilization);
  const [searchInput, setSearchInput] = useState(fromUrl.q);
  const [search, setSearch] = useState(fromUrl.q);
  const [balanceMin, setBalanceMin] = useState(fromUrl.balanceMin);
  const [balanceMax, setBalanceMax] = useState(fromUrl.balanceMax);
  const [ordering, setOrdering] = useState(fromUrl.ordering);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isRegionOpen, setIsRegionOpen] = useState(false);
  const [batch, setBatch] = useState(fromUrl.import_batch);
  const [problemsOnly, setProblemsOnly] = useState(fromUrl.problems === "1");
  // 「显示已归档」:同处置页的开关(后端 `show_archived`)。不记在浏览器里 —— 归档的灵魂只在要找它时才看。
  const [showArchived, setShowArchived] = useState(fromUrl.archived === "1");
  useUrlFilters({
    storageKey: SOULS_FILTERS_KEY,
    fields: SOULS_URL_FIELDS,
    remember: ["state", "civilization", "balanceMin", "balanceMax", "ordering"],
    values: {
      q: searchInput.trim(),
      state: stateFilter,
      civilization: civilizationFilter,
      balanceMin,
      balanceMax,
      ordering,
      import_batch: batch,
      problems: problemsOnly ? "1" : "",
      archived: showArchived ? "1" : "",
    },
    page,
    restore: (v, p) => {
      setSearchInput(v.q);
      setSearch(v.q);
      setStateFilter(v.state);
      setCivilizationFilter(v.civilization);
      setBalanceMin(v.balanceMin);
      setBalanceMax(v.balanceMax);
      setOrdering(v.ordering);
      setBatch(v.import_batch);
      setProblemsOnly(v.problems === "1");
      setShowArchived(v.archived === "1");
      setPage(p);
    },
  });
  // The previewed row's id, not its index: a background refetch can reorder
  // the page, and the drawer must keep showing the soul it was opened on.
  const [previewId, setPreviewId] = useState<string | null>(null);
  const previewButtons = useRef(new Map<string, HTMLButtonElement>());
  // Last id shown — NOT cleared on close, because the drawer asks where to put
  // focus after `previewId` has already gone back to null.
  const lastPreviewId = useRef<string | null>(null);
  const openPreview = (id: string) => {
    lastPreviewId.current = id;
    setPreviewId(id);
  };

  // Debounce the search box so typing doesn't fire a request per keystroke. Nothing to do when the box
  // already matches the search (mount, or a restore from the address): that would reset the page to 1.
  useEffect(() => {
    if (searchInput === search) return;
    const timer = setTimeout(() => {
      setSearch(searchInput);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, search]);

  // Build query params from filter state
  const params: Record<string, string | number | undefined> = { page };
  if (stateFilter) params.state = stateFilter;
  if (civilizationFilter) params.civilization = civilizationFilter;
  if (search) params.search = search;
  if (balanceMin) params.karma_min = parseInt(balanceMin, 10);
  if (balanceMax) params.karma_max = parseInt(balanceMax, 10);
  if (ordering) params.ordering = ordering;
  if (problemsOnly) params.has_date_problem = "true";
  if (batch) params.import_batch = batch;
  if (showArchived) params.show_archived = "1";

  // TanStack Query — automatic caching, background refetch, loading/error states.
  // Params live in the queryKey, so filter/sort/page changes refetch on their own.
  const { data, isLoading, isError, error: listError, isPlaceholderData, refetch } = useSouls(params);
  const souls = data?.results ?? [];
  // 规范 v1 §3.1 批量条。The selection is keyed by the query itself, so a page
  // turn or a filter change empties it without an effect: a selection the
  // operator can no longer see is not one they should be able to act on.
  const { hasPermission } = usePermissions();
  const canRecycle = hasPermission("soul.delete");
  // 菜单按钮配置(第四十批 W-b):新建与导出另要配置允许;权限门照旧。
  const buttonOn = useMenuButtonConfig();
  // 「移交…」打开发起移交表单,那一页要 `dispatch.manage`。
  const canDispatch = hasPermission("dispatch.manage");
  // 导出(页头与批量条同一个接口 `souls/export/`,后端要 soul.read):配置允许且持码(rbac-web L-3 / M-5)。
  const canExport = buttonOn("souls.export") && hasPermission("soul.export");
  const selection = useSoulSelection(JSON.stringify(params), souls);
  const totalPages = data ? Math.ceil(data.count / PAGE_SIZE) : 0;

  // J / K step within the page on screen; at either end they do nothing
  // rather than silently turning the page under the reader.
  const previewIndex = previewId === null ? -1 : souls.findIndex((s) => String(s.id) === previewId);
  const previewSoul = previewIndex >= 0 ? souls[previewIndex] : null;
  const stepPreview = (delta: number) => {
    const next = souls[previewIndex + delta];
    return next ? () => openPreview(String(next.id)) : undefined;
  };

  // Independent of `problemsOnly` — this is the toggle's own badge count, so
  // it has to be visible before the toggle is switched on. A single extra
  // list request (page_size irrelevant, only `.count` is read), not one per
  // row — the thing item 4 said not to do.
  const problemCountQuery = useQuery({
    queryKey: ["souls", "date-problem-count"],
    queryFn: async () => (await soulsApi.list({ has_date_problem: "true", page: 1 })).data.count,
    staleTime: 30_000,
  });

  // Create mutation with auto-invalidation

  /**
   * BRIEF §4.6: "03-souls-list shows a 死亡时间 column that is `—` for every
   * row … columns earning no space." Most souls in the ledger are ALIVE, and
   * an alive soul has no death date — so on a page of living souls the column
   * is a header and a stack of dashes.
   *
   * It is dropped for that page, header and all, and comes straight back on a
   * page where any soul has died. Hiding rather than merging: the column is
   * legitimate, it just has nothing to say about *these* rows.
   */
  const showsDeathColumn = !isColumnUninformative(souls, (s) => Boolean(s.death_date));

  /* 列菜单(Design 第二十八批 W1)。菜单里的列清单是固定五列:死亡列本页没有值时仍在菜单里,
     只是不画(上面的 `showsDeathColumn`),这样「列 · 4/5」不随翻页跳动。名称列钉住。 */
  // 孟婆汤列(第五十四批 R-1):本页有轮回中的地府灵魂才画,和死亡列一样「没话说就不占位」。
  const showsSoupColumn = souls.some((s) => s.civilization === "CHINESE" && s.current_state === "REINCARNATING");
  const columnDefs = [
    { key: "name", header: t("souls.name"), sortable: true, pinned: true },
    { key: "civilization", header: t("souls.civilization") },
    { key: "state", header: t("souls.state") },
    { key: "karmic_balance", header: t("souls.balance"), sortable: true, align: "right" as const },
    { key: "death", header: t("souls.death") },
    { key: "soup", header: t("mengpoSoup.title") },
  ];
  const columnVis = useColumnVisibility(SOULS_COLUMNS_KEY, columnDefs);
  const showsColumn = (key: string) => columnVis.isVisible(key) && (key !== "death" || showsDeathColumn) && (key !== "soup" || showsSoupColumn);

  const states = [
    { value: "", label: t("filter.all") },
    { value: "ALIVE", label: t("souls.states.ALIVE") },
    { value: "JUDGING", label: t("souls.states.JUDGING") },
    { value: "DISPOSED", label: t("souls.states.DISPOSED") },
    { value: "REINCARNATING", label: t("souls.states.REINCARNATING") },
    { value: "SETTLED", label: t("souls.states.SETTLED") },
  ];

  // Built from CIVILIZATION_OPTIONS rather than listed: a civilization missing
  // from this filter is one whose souls cannot be filtered for at all, and the
  // dropdown looks complete either way.
  const civilizations = [
    { value: "", label: t("filter.all") },
    ...CIVILIZATION_OPTIONS.map((civ) => ({
      value: civ,
      label: t(`souls.civilizations.${civ}`),
    })),
  ];

  const isFiltered = Boolean(search || stateFilter || civilizationFilter || balanceMin || balanceMax || problemsOnly || batch);

  const resetFilters = () => {
    setSearchInput("");
    setSearch("");
    setStateFilter("");
    setCivilizationFilter("");
    setBalanceMin("");
    setBalanceMax("");
    setProblemsOnly(false);
    setBatch("");
    setPage(1);
  };

  return (
    /* `page` (1200px), up from the `5xl max width` (1024) this page chose for
       itself. The column count is variable — the death column comes and goes
       with the rows — so the wider column is what stops a page of dead souls
       from being narrower per-column than a page of living ones. */
    <PageShell
      variant="full"
      title={t("souls.title")}
      actions={
        <>
        <PhoneFold label={t("nav.more")}>
        {/* 带当前的筛选 / 搜索 / 排序,不带页码:文件是整份筛选结果,不是这一页。 */}
        {canExport && (
          <ExportCsvButton
            fetchCsv={() => soulsApi.exportCsv({ ...params, page: undefined })}
            page={t("souls.title")}
            hall={hall}
            count={data?.count}
          />
        )}
        <RequirePermission permissions="soul.create">
          <Button type="button" variant="secondary" onClick={() => setIsImportOpen(true)}>
            {t("souls.import.button")}
          </Button>
        </RequirePermission>
        {/* 补录出身地域(第四十六批):紧挨「导入」,自己的弹层;改已有灵魂,所以是 soul.update。 */}
        <RequirePermission permissions="soul.update">
          <Button type="button" variant="secondary" onClick={() => setIsRegionOpen(true)}>
            {t("souls.region_backfill.button")}
          </Button>
        </RequirePermission>
        </PhoneFold>
        <RequirePermission permissions="soul.create">
          {buttonOn("souls.create") && (
            <Button type="button" variant="primary" onClick={() => setIsCreateModalOpen(true)}>
              {t("souls.create")}
            </Button>
          )}
        </RequirePermission>
        </>
      }
      filters={
        /* Filter bar: visible labels would crowd the row — and the sticky slot
           is 32px of content height, which a `Field`'s stacked label does not
           fit in — so each control carries an aria-label instead. A placeholder
           is not an accessible name and disappears once the user types. What is
           new is that the skin is `fieldControl`, the same one `Field` puts on
           every form control, so this row and `app/users/page.tsx` no longer
           disagree about the surface (`surface-2` vs `surface-1`), the corner
           (`` vs ``) or the gap (3 vs 4). */
        <FilterRow
          active={[stateFilter, civilizationFilter, balanceMin || balanceMax, problemsOnly, showArchived, batch].filter(Boolean).length}
          search={
            <input
              type="text"
              placeholder={t("souls.search_placeholder")}
              aria-label={t("souls.search_placeholder")}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              className={cn(fieldControl({ size: "md" }), "flex-1 min-w-[160px]")}
            />
          }
        >
          {/* 筛选签(规范 v1 §2):「状态 · 审判中 ×」。在生效的那一枚有
              下 2 px 强调线和清除用的 ×,不只靠颜色说「这条筛选开着」。 */}
          <FilterChipSelect
            label={t("souls.filter_state")}
            value={stateFilter}
            options={states}
            clearLabel={t("filter.clear_one", { name: t("souls.filter_state") })}
            onChange={(v) => {
              setStateFilter(v);
              setPage(1);
            }}
          />
          <FilterChipSelect
            label={t("souls.filter_civilization")}
            value={civilizationFilter}
            options={civilizations}
            clearLabel={t("filter.clear_one", { name: t("souls.filter_civilization") })}
            onChange={(v) => {
              setCivilizationFilter(v);
              setPage(1);
            }}
          />
          <div className="flex items-center gap-1 shrink-0">
            {/* 抽屉里单独一行,「最小 / 最大」要写明是功过;桌面那一行放不下,由读屏名说。 */}
            <span aria-hidden="true" className="min-[769px]:hidden mr-2 text-md">{t("souls.balance_range")}</span>
            <input
              type="number"
              placeholder={t("souls.balance_min")}
              aria-label={`${t("souls.balance_range")} — ${t("souls.balance_min")}`}
              value={balanceMin}
              onChange={(e) => setBalanceMin(e.target.value)}
              onBlur={() => setPage(1)}
              className={cn(fieldControl({ size: "md" }), "w-20")}
            />
            <span className="text-sm text-[oklch(var(--color-ink-muted))]">-</span>
            <input
              type="number"
              placeholder={t("souls.balance_max")}
              aria-label={`${t("souls.balance_range")} — ${t("souls.balance_max")}`}
              value={balanceMax}
              onChange={(e) => setBalanceMax(e.target.value)}
              onBlur={() => setPage(1)}
              className={cn(fieldControl({ size: "md" }), "w-20")}
            />
          </div>
          {/* Server-side filter (SoulFilter.has_date_problem), not a
              client-side slice of the current page — the badge count and
              the toggle's own result set both come from the same query
              param, so they agree even across pages. */}
          <FilterChipToggle
            pressed={problemsOnly}
            onPressedChange={(next) => {
              setProblemsOnly(next);
              setPage(1);
            }}
          >
            {t("souls.date_problem_filter")}
            {typeof problemCountQuery.data === "number" && (
              <span className="font-mono text-[oklch(var(--color-ink-subtle))]">{problemCountQuery.data}</span>
            )}
          </FilterChipToggle>
          <FilterChipToggle
            pressed={showArchived}
            onPressedChange={(next) => {
              setShowArchived(next);
              setPage(1);
            }}
          >
            {t("records.archive.show_archived")}
          </FilterChipToggle>
          {batch && (
            <FilterChipToggle
              pressed
              onPressedChange={() => {
                setBatch("");
                setPage(1);
              }}
            >
              {t("souls.import.batch_chip")}
            </FilterChipToggle>
          )}
          {/* 右端:列菜单(393 宽不出现,见 ColumnMenu)。 */}
          <ColumnMenu
            className="ml-auto"
            columns={columnDefs}
            visibility={columnVis}
            buttonLabel={t("list.columns.button", { shown: String(columnVis.shown), total: String(columnVis.total) })}
            pinnedLabel={t("list.columns.pinned")}
            hintLabel={t("list.columns.hint")}
            resetLabel={t("list.columns.reset")}
          />
        </FilterRow>
      }
    >
      {/* No `pagination` slot — DataTable renders its own <Pagination>
          (components/ui/data-table.tsx:288) from the four props at the end. */}
      {/* `compact` (~36px rows) because this page is scan-and-find: the operator
          is looking for a row, not deciding on each one. Decision surfaces
          (the judgment list) stay `comfortable`. */}
      <div {...rowPrefetch}>
      <DataTable<SoulListItem>
        linkedRows
        caption={t("souls.title")}
        columns={columnDefs.filter((c) => showsColumn(c.key))}
        data={souls}
        /* The query's identity, so a page turn or a filter change re-baselines
           instead of flagging all twenty rows. `params` is what the queryKey is
           built from a few lines above, which is precisely the right answer to
           "is this the same question as last time". */
        transitionKey={JSON.stringify(params)}
        isRefreshing={isPlaceholderData}
        isLoading={isLoading}
        isError={isError}
        error={listError}
        onRetry={() => refetch()}
        keyExtractor={(soul) => String(soul.id)}
        renderRow={(soul) => {
          const marker = dateProblemMarker(soul);
          // karmic_balance (merit − demerit) is the CHINESE/BALANCE
          // instrument specifically — see SoulReadingPanel and
          // backend/apps/ledger/readings.py. Showing it for every
          // civilization used to put a netted number next to an
          // Egyptian or European soul that reads on a completely
          // different mechanic; this column now only claims a balance
          // for the one civilization where that claim is true, and
          // points elsewhere for the rest rather than guessing at their
          // headline figure without the actual reading in hand.
          const showsBalance = balanceApplies(soul.civilization);
          const withheld = t("souls.field_withheld");
          return (
          <>
            {/* `whitespace-nowrap` on every cell: at 393 px the auto-layout table
                squeezed CJK names to their min-content — one character per line —
                instead of letting the table scroll sideways inside its own
                `overflow-x-auto` box. The page itself still does not scroll. */}
            <td className="px-4 py-3 font-medium whitespace-nowrap text-[oklch(var(--color-ink))]">
              <span className="flex items-center gap-1">
                {marker && (
                  <span className={marker.className} aria-hidden="true" title={t(marker.labelKey)}>
                    {marker.glyph}
                  </span>
                )}
                <Link href={`/souls/${soul.id}`} className={ROW_LINK}>
                  {/* A field the caller's field permissions hide is absent from the row (P-11), not empty. */}
                  {soul.name === undefined ? <MissingValue kind="unrecorded" reason={withheld} /> : (
                    <span className="block max-w-64 truncate" title={soul.name}>{soul.name}</span>
                  )}
                </Link>
                {/* The drawer's trigger. The row stays one link to the full
                    record (click, middle-click, screen readers — unchanged);
                    this is a separate, visible control lifted above the row
                    link's `::after` overlay, so previewing is an explicit ask
                    and a plain row click still does what it did before. */}
                <button
                  type="button"
                  ref={(el) => {
                    if (el) previewButtons.current.set(String(soul.id), el);
                    else previewButtons.current.delete(String(soul.id));
                  }}
                  onClick={() => openPreview(String(soul.id))}
                  aria-label={t("souls.preview.open_aria", { name: soul.name })}
                  className="tap relative z-[1] ml-2 font-mono text-2xs font-normal text-[oklch(var(--color-ink-subtle))] hover:text-[oklch(var(--color-ink))] hover:underline"
                >
                  {t("souls.preview.open")}
                </button>
              </span>
            </td>
            {showsColumn("civilization") && (
            <td className="px-4 py-3 whitespace-nowrap text-[oklch(var(--color-ink-muted))]">
              <DomainEnum
                namespace="souls.civilizations"
                value={soul.civilization}
                missingReason={soul.civilization === undefined ? withheld : undefined}
              />
            </td>
            )}
            {showsColumn("state") && (
            <td className="px-4 py-3 whitespace-nowrap">
              {/* 领域枚举徽章(补足 C15):ink 字 + ink3 框,审判中加 s2 底,不用状态色。
                  表在 src/lib/soulStateBadge.ts —— 它曾是这里与详情页两份逐字相同的拷贝。 */}
              {soul.current_state === undefined ? (
                <MissingValue kind="unrecorded" reason={withheld} />
              ) : (
              <Badge
                title={soul.current_state}
                glyph={soulStateGlyph(soul.current_state)}
                className={soulStateBadgeClass(soul.current_state)}
              >
                {resolveEnumDisplay(t, "souls.states", soul.current_state).label ?? t("common.value.unrecorded")}
              </Badge>
              )}
              {soul.is_archived && (
                <span data-testid="soul-archived" className="ml-2 text-xs text-[oklch(var(--color-ink-muted))]">
                  <span aria-hidden="true">□ </span>
                  {t("records.archive.badge")}
                </span>
              )}
            </td>
            )}
            {/* §4.6: this column was `+0` on every row. A sign is only ever
                attached to a value that has one, so a zero balance now
                prints a bare neutral `0` — a recorded fact — while a soul
                whose cosmology does not net merit against demerit gets the
                "not applicable" dot, visibly different from both. */}
            {showsColumn("karmic_balance") && (
            <td className="px-4 py-3 text-right whitespace-nowrap">
              {/* `?? 0` rendered a confident zero -- signed and toned -- for a
                  value the backend deliberately withholds. `SoulSerializer
                  .to_representation` deletes merit/demerit/karmic_balance for
                  VIEWER, so the key is absent, not zero. Measured 2026-08-29:
                  a VIEWER's row read `... 审判中 0 ...`, indistinguishable
                  from a soul whose balance really is zero. Every other missing
                  value on this page goes through MissingValue; this column was
                  the one exception. */}
              {!showsBalance ? (
                <MissingValue kind="inapplicable" reason={t("souls.balance_not_applicable")} />
              ) : soul.karmic_balance === undefined || soul.karmic_balance === null ? (
                <MissingValue kind="unrecorded" reason={t("souls.balance_withheld")} />
              ) : (
                <DomainNumber value={soul.karmic_balance} signed toned />
              )}
            </td>
            )}
            {showsColumn("death") && (
              /* 02 档：日期是元数据，不是正文。 */
              <td className="px-4 py-3 text-xs whitespace-nowrap text-[oklch(var(--color-ink-muted))]">
                {soul.death_date === undefined ? (
                  <MissingValue kind="unrecorded" reason={withheld} />
                ) : (
                  <DomainText value={formatHistoricalDate(soul.death_date, locale)} />
                )}
              </td>
            )}
            {showsColumn("soup") && (
              <td className="px-4 py-3 text-xs whitespace-nowrap">
                <SoupCell soul={soul} onChanged={() => void refetch()} />
              </td>
            )}
          </>
          );
        }}
        sort={parseOrdering(ordering)}
        onSortChange={(next) => {
          setOrdering(next ? `${next.direction === "desc" ? "-" : ""}${next.key}` : "");
          setPage(1);
        }}
        isFiltered={isFiltered}
        onClearFilters={resetFilters}
        emptyMessage={t("souls.no_souls")}
        page={page}
        totalPages={totalPages}
        totalCount={data?.count}
        onPageChange={setPage}
        selection={selection.tableSelection}
      />
      </div>

      <SoulBatchBar selection={selection} canRecycle={canRecycle} canDispatch={canDispatch} canExport={canExport} />

      <SoulPreviewDrawer
        soul={previewSoul}
        onClose={() => setPreviewId(null)}
        onNext={stepPreview(1)}
        onPrev={stepPreview(-1)}
        finalFocus={() => previewButtons.current.get(lastPreviewId.current ?? "") ?? null}
      />

      <SoulImportDialog isOpen={isImportOpen} onClose={() => setIsImportOpen(false)} />
      {/* 打开时才挂:它的两个 hook 不该在列表页每次加载时都跑。 */}
      {isRegionOpen && <SoulRegionBackfillDialog isOpen onClose={() => setIsRegionOpen(false)} />}

      <SoulCreateModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        onCreated={() => {
          setIsCreateModalOpen(false);
          refetch();
        }}
      />
    </PageShell>
  );
}
