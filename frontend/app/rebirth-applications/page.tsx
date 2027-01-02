"use client";

import { Suspense, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { runTopLine } from "@/lib/topLine";
import { RefreshCw } from "lucide-react";
import { PAGE_SIZE, type OfficerRebirthApplication } from "@soulledger/core/api";
import { soulAccountKeys } from "@soulledger/core/query_keys";
import { useCooldownShorteningCounts, useRebirthApplications } from "@soulledger/core/hooks/useSoulAccounts";
import { useRememberedFilters } from "@/src/lib/rememberedFilters";
import { formatListDate } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { usePermissions } from "@/src/hooks/usePermissions";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { DomainEnum } from "@/src/components/ui/DomainValue";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError } from "@/src/components/ui/PageError";
import { Pagination } from "@/src/components/ui/Pagination";
import { ListSkeleton } from "@/components/ui/skeleton";
import { RebirthApplicationDetail } from "@/src/components/soul-accounts/RebirthApplicationDetail";
import { REBIRTH_FILTERS, lifeNumber, rebirthTone } from "@/src/components/soul-accounts/soulAccountsView";
import { FLOW_GLYPH, StatusBadge } from "@/src/components/ui/StatusBadge";
import { FilterChipToggle } from "@/src/components/ui/FilterChip";
import { CooldownShorteningsContent } from "@/src/components/soul-accounts/CooldownShorteningsContent";
import { TAB_BASE, TAB_OFF, TAB_ON } from "@/src/lib/tabClasses";
import { SoulCode } from "@/src/components/soul-accounts/SoulCode";

// 操作列定宽,不是 `auto`:表头那一格是空的,`auto` 在表头里解成 0、在数据行里解成
// 按钮宽,两边的 fr 列于是按不同的余量分配,表头与数据错开(2026-09-25 截图里实测)。
const ROW_GRID = "md:grid md:grid-cols-[minmax(0,2fr)_minmax(0,0.6fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.3fr)_5rem] md:items-center md:gap-4";

/** 状态签记在本浏览器;「全部」就是没有记。 */
const REBIRTH_FILTERS_KEY = "soulledger.rebirth-applications.filters";

function RebirthApplicationsContent({ tabs }: { tabs: ReactNode }) {
  const { t, locale } = useI18n();
  usePlaque({ hall: useHall() });
  const queryClient = useQueryClient();
  const [status, setStatus] = useState("");
  useRememberedFilters(REBIRTH_FILTERS_KEY, ["status"] as const, { status }, (saved) => {
    if (saved.status && (REBIRTH_FILTERS as readonly string[]).includes(saved.status)) setStatus(saved.status);
  });
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<OfficerRebirthApplication | null>(null);

  const list = useRebirthApplications({ status: status || undefined, page });
  const rows = list.data?.results ?? [];
  const count = list.data?.count ?? 0;
  // Read the open application back out of the list, so a refreshed list shows up in the open dialog.
  const shown = selected ? (rows.find((r) => r.id === selected.id) ?? selected) : null;

  const failed = list.isError && !list.data;
  const empty = failed ? (
    <QueryError onRetry={() => list.refetch()} error={list.error} />
  ) : status === "" ? (
    <EmptyState title={t("soul_accounts.rebirth.empty")} />
  ) : (
    <EmptyState
      title={t("soul_accounts.rebirth.empty_filtered")}
      action={
        <Button type="button" size="sm" variant="secondary" onClick={() => setStatus("")}>
          {t("soul_accounts.rebirth.filters.all")}
        </Button>
      }
    />
  );

  // 手机上一格 =「列名 值」一行,几格并排折行。
  const cell = "min-w-0 max-md:flex max-md:items-baseline max-md:gap-2";
  const label = "md:hidden shrink-0 text-2xs text-[oklch(var(--color-ink-muted))]";

  return (
    <PageShell
      variant="full"
      title={t("soul_accounts.rebirth.title")}
      subtitle={t("soul_accounts.rebirth.subtitle")}
      tabs={tabs}
      actions={
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => { runTopLine(); void queryClient.invalidateQueries({ queryKey: soulAccountKeys.all }); }}
          aria-busy={list.isFetching}
        >
          <RefreshCw aria-hidden="true" className="w-4 h-4 mr-1 inline" />
          {t("soul_accounts.refresh")}
        </Button>
      }
      filters={
        /* 不换行:筛选栏是定高 64 的一行(`PageShell` 的 `h-16` + 横滚),换行的第二排在 393 px
           下被裁掉一半、压在表头上。放不下就在栏里横滚。 */
        <div role="group" aria-label={t("soul_accounts.rebirth.filters.label")} className="flex shrink-0 gap-2 [&>*]:shrink-0">
          {REBIRTH_FILTERS.map((value) => (
            /* 筛选签(规范 v1 §2),单选,aria-pressed 照旧;「全部」是其中一枚。 */
            <FilterChipToggle
              key={value || "all"}
              pressed={status === value}
              onPressedChange={() => {
                setStatus(value);
                setPage(1);
              }}
            >
              {value ? t(`soul_accounts.rebirth_status.${value}`) : t("soul_accounts.rebirth.filters.all")}
            </FilterChipToggle>
          ))}
        </div>
      }
      isLoading={list.isLoading}
      skeleton={<ListSkeleton count={4} />}
      isEmpty={failed || rows.length === 0}
      empty={empty}
      pagination={
        count > PAGE_SIZE
          ? {
              controls: (
                <Pagination page={page} totalPages={Math.ceil(count / PAGE_SIZE)} count={count} onPageChange={setPage} />
              ),
            }
          : undefined
      }
    >
      {/* 规范 v3 列表(审判队列同一种表):表头 `--control-h-sm`、11 px 界面字体,行最小 `--table-row-h`(触屏 64、精确指针 46),行与行之间是行线。
          窄于 md 不是表,是一叠卡片(每格自带标签)。 */}
      <div>
        <div
          aria-hidden="true"
          className={`hidden px-3 md:min-h-11 text-2xs text-[oklch(var(--color-ink-muted))] border-b border-[oklch(var(--color-block))] ${ROW_GRID}`}
        >
          <span>{t("soul_accounts.fields.soul")}</span>
          <span>{t("soul_accounts.fields.cycle")}</span>
          <span>{t("soul_accounts.rebirth.fields.desired_form")}</span>
          <span>{t("soul_accounts.fields.status")}</span>
          <span>{t("soul_accounts.rebirth.fields.created_at")}</span>
          <span />
        </div>
        <ul>
          {rows.map((a) => (
            <li
              key={a.id}
              data-application-id={a.id}
              className={`px-3 py-3 md:py-2 md:min-h-(--table-row-h) max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-4 max-md:gap-y-1 border-b border-[oklch(var(--color-rule))] ${ROW_GRID}`}
            >
              <div className="min-w-0 max-md:flex max-md:w-full max-md:flex-wrap max-md:items-baseline max-md:gap-x-2 md:space-y-1">
                <Link href={`/souls/${a.soul}`} className="tap text-sm font-medium text-[oklch(var(--color-ink))] hover:underline break-words">
                  {a.soul_name}
                </Link>
                <p className="text-xs text-[oklch(var(--color-ink-subtle))] break-all">
                  <SoulCode code={a.soul_code} />
                </p>
              </div>
              <div className={cell}>
                <p className={label}>{t("soul_accounts.fields.cycle")}</p>
                <p className="text-sm">{t("soul_accounts.life", { n: lifeNumber(a.cycle) })}</p>
              </div>
              <div className={cell}>
                <p className={label}>{t("soul_accounts.rebirth.fields.desired_form")}</p>
                <DomainEnum namespace="reincarnation.forms" value={a.desired_form} className="text-sm" />
              </div>
              <div className={cell}>
                <p className={label}>{t("soul_accounts.fields.status")}</p>
                <StatusBadge namespace="soul_accounts.rebirth_status" value={a.status} tone={rebirthTone(a.status)} glyph={FLOW_GLYPH[a.status]} />
              </div>
              <div className={cell}>
                <p className={label}>{t("soul_accounts.rebirth.fields.created_at")}</p>
                <p className="font-mono text-xs">{formatListDate(a.created_at, locale)}</p>
              </div>
              <div className="flex justify-end max-md:ml-auto">
                <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(a)}>
                  {t("soul_accounts.rebirth.view")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </div>

      {shown && <RebirthApplicationDetail key={shown.id} application={shown} onClose={() => setSelected(null)} />}
    </PageShell>
  );
}

const TABS = ["applications", "shortenings"] as const;

export default function RebirthApplicationsPage() {
  // `useSearchParams` 要在 Suspense 里(静态预渲染时它会挂起)。
  // 页级门(rbac-web L-1):两个页签的列表都要 workflow.read。
  return (
    <RequirePermission permissions="workflow.read" fallback={<PermissionDenied permission="workflow.read" />}>
      <Suspense fallback={null}>
        <RebirthApplicationsTabs />
      </Suspense>
    </RequirePermission>
  );
}

function RebirthApplicationsTabs() {
  const { t } = useI18n();
  // `?tab=shortenings`:首页待办条「缩短冷却待批」带来的。
  const [tab, setTab] = useState<(typeof TABS)[number]>(
    useSearchParams()?.get("tab") === "shortenings" ? "shortenings" : "applications"
  );
  const { hasPermission } = usePermissions();
  // 「缩短冷却申请」页签后的待决定数(A11):与筛选签共用同一条 counts 查询。
  const pending = useCooldownShorteningCounts(hasPermission("workflow.read")).data?.PENDING;
  /* 「转生申请 / 缩短冷却申请」: the judgment page's strip (TAB_BASE, aria-pressed — it swaps the
     table under one shell, not a tabpanel set). Both tables are `workflow.read`. */
  const tabs = (
    <div className="flex border-b border-[oklch(var(--color-line))]">
      {TABS.map((key) => (
        <button
          key={key}
          type="button"
          aria-pressed={tab === key}
          onClick={() => setTab(key)}
          className={`${TAB_BASE} ${tab === key ? TAB_ON : TAB_OFF}`}
        >
          {t(`soul_accounts.cooldown.tabs.${key}`)}
          {key === "shortenings" && pending !== undefined && <span className="ml-2 font-mono text-xs">{pending}</span>}
        </button>
      ))}
    </div>
  );
  return (
    <RequirePermission permissions="workflow.read" fallback={<PermissionDenied permission="workflow.read" />}>
      {/* Each tab is its own page shell, so the strip is new with it: the whole fades in. */}
      <div key={tab} data-motion="fade" className="animate-content-in">
        {tab === "applications" ? <RebirthApplicationsContent tabs={tabs} /> : <CooldownShorteningsContent tabs={tabs} />}
      </div>
    </RequirePermission>
  );
}
