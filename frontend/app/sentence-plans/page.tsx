"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useSentencePlans } from "@soulledger/core/hooks/useSentencePlans";
import type { SentencePlanFilters, SentencePlanStatus } from "@soulledger/core/api/sentence-plans";
import { civKey, nodeStateNamespace } from "@soulledger/core/domain/sentenceNodeStates";
import { PAGE_SIZE } from "@soulledger/core/api/client";
import { useDebouncedValue } from "@soulledger/core/hooks/useDebouncedValue";
import { formatListDate } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall, useHallCivilization } from "@/src/components/plaque/useHall";
import { cn } from "@/lib/utils";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { StatusBadge } from "@/src/components/ui/StatusBadge";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError } from "@/src/components/ui/PageError";
import { Pagination } from "@/src/components/ui/Pagination";
import { fieldControl } from "@/src/components/ui/Field";
import { FilterBar } from "@/src/components/ui/FilterChip";
import { ListSkeleton } from "@/components/ui/skeleton";
import { CURRENT_NODE_STATUSES, NODE_TONES, PLAN_TONES, TenantName, endsForever } from "@/src/components/sentence-plan/sentencePlanDisplay";

/*
 * 受刑计划列表(审计 2026-10-17 第 8 条):本殿原属、或本殿有一站的计划(`SentencePlanViewSet.get_queryset`)。
 * 此前只有受刑请求收件箱与灵魂详情的计划卡;首页「待重发的调拨」只能链到第一份计划的灵魂,其余找不到。
 *
 * 筛选都是服务端已有的:状态、`awaiting_redispatch`、`pending_request`、`search`(灵魂姓名)。
 * `?awaiting_redispatch=true` 是首页那一格带来的。版式照受刑请求收件箱(账页的行,不装框);
 * 行上的动作(重发、撤销、决定请求)都在灵魂详情的计划卡上,这里只链过去。
 */

const STATUSES: SentencePlanStatus[] = ["ACTIVE", "RETRIAL", "HELD", "COMPLETED", "CANCELLED"];
const MUTED = "text-xs text-[oklch(var(--color-ink-subtle))]";

function SentencePlansContent() {
  const { t, locale } = useI18n();
  usePlaque({ hall: useHall(t("plaque.office.trials")) });
  const urlParams = useSearchParams();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [awaitingRedispatch, setAwaitingRedispatch] = useState(urlParams?.get("awaiting_redispatch") === "true");
  const [pendingRequest, setPendingRequest] = useState(false);
  const change = (apply: () => void) => {
    apply();
    setPage(1);
  };

  const debouncedSearch = useDebouncedValue(search.trim());
  const filters: SentencePlanFilters = { page };
  if (debouncedSearch) filters.search = debouncedSearch;
  if (status) filters.status = status as SentencePlanStatus;
  if (awaitingRedispatch) filters.awaiting_redispatch = true;
  if (pendingRequest) filters.pending_request = true;
  const isFiltered = Object.keys(filters).length > 1;
  const list = useSentencePlans(filters);
  const plans = list.data?.results ?? [];
  const count = list.data?.count ?? 0;
  // 地府叫「受刑计划」,别处与全局管理员是中性的「去处计划」(第十三批)。
  const hallCiv = useHallCivilization();
  const listTitle = t(civKey(t, "sentence_plan.list_title", hallCiv));

  return (
    <PageShell
      variant="full"
      title={
        <>
          {listTitle}
          <MenuGloss path="/sentence-plans" />
        </>
      }
      subtitle={t(civKey(t, "sentence_plan.list_subtitle", hallCiv))}
    >
      {/* 共享的 `FilterBar`(用户 2026-11-14):桌面一行;393 是 搜索 +「筛选 · N」、两个开关的快捷 chip、状态进底部抽屉。 */}
      <FilterBar
        testId="sentence-plan-filters"
        search={(where) => (
          <input
            type="text"
            data-testid={where === "wide" ? "sentence-plan-search" : "sentence-plan-search-narrow"}
            placeholder={t("sentence_plan.filter.search")}
            aria-label={t("sentence_plan.filter.search")}
            value={search}
            onChange={(e) => change(() => setSearch(e.target.value))}
            className={cn(fieldControl({ size: "md" }), where === "wide" ? "flex-1 min-w-[200px]" : "w-full min-w-0")}
          />
        )}
        selects={[
          {
            label: t("sentence_plan.filter.status"),
            value: status,
            options: [
              { value: "", label: t("filter.all") },
              ...STATUSES.map((s) => ({ value: s, label: t(`sentence_plan.plan_states.${s}`) })),
            ],
            clearLabel: t("filter.clear_one", { name: t("sentence_plan.filter.status") }),
            onChange: (v) => change(() => setStatus(v)),
          },
        ]}
        toggles={[
          {
            label: t("sentence_plan.filter.awaiting_redispatch"),
            active: awaitingRedispatch,
            onToggle: () => change(() => setAwaitingRedispatch(!awaitingRedispatch)),
          },
          {
            label: t("sentence_plan.filter.pending_request"),
            active: pendingRequest,
            onToggle: () => change(() => setPendingRequest(!pendingRequest)),
          },
        ]}
        trailing={
          isFiltered ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                change(() => {
                  setSearch("");
                  setStatus("");
                  setAwaitingRedispatch(false);
                  setPendingRequest(false);
                })
              }
            >
              {t("filter.clear_all")}
            </Button>
          ) : null
        }
      />
      {list.isLoading ? (
        <ListSkeleton count={3} />
      ) : list.isError && !list.data ? (
        <QueryError onRetry={() => list.refetch()} error={list.error} />
      ) : plans.length === 0 ? (
        <EmptyState title={t(civKey(t, "sentence_plan.list_empty", hallCiv))} civilization={hallCiv} />
      ) : (
        <>
          <ul aria-label={listTitle} className="border-t border-[oklch(var(--color-block))]">
            {plans.map((plan) => {
              const current = plan.nodes.find((n) => CURRENT_NODE_STATUSES.includes(n.status));
              return (
                <li key={plan.id} data-plan-id={plan.id} className="px-3 py-3 space-y-1 border-b border-[oklch(var(--color-rule))]">
                  <p className="flex flex-wrap items-center gap-2">
                    <Link href={`/souls/${plan.soul}`} className="tap text-sm font-medium text-[oklch(var(--color-ink))] hover:underline underline-offset-2">
                      {/* 缺键 = 字段权限藏了灵魂姓名(P-11)。 */}
                      {plan.soul_name === undefined ? <MissingValue kind="unrecorded" reason={t("souls.field_withheld")} /> : plan.soul_name}
                    </Link>
                    {!endsForever(plan) && <StatusBadge namespace="sentence_plan.plan_states" value={plan.status} tone={PLAN_TONES[plan.status] ?? "neutral"} />}
                    {current && (
                      <span className="flex items-center gap-2 text-sm">
                        {t("sentence_plan.stop", { order: String(current.order) })}
                        <TenantName code={current.tenant_code} />
                        {current.awaiting_execution ? (
                          <StatusBadge namespace="disposition" value="section_pending" />
                        ) : (
                          <StatusBadge namespace={nodeStateNamespace(t, current.tenant_code, current.realm_code, current.status, plan.greek_account)} value={current.status} tone={NODE_TONES[current.status] ?? "neutral"} />
                        )}
                      </span>
                    )}
                  </p>
                  <p className={MUTED}>
                    {t("sentence_plan.cycle", { cycle: String(plan.cycle + 1) })}
                    {" · "}
                    {t("sentence_plan.home")} <TenantName code={plan.tenant_code} />
                    {" · "}
                    <span className="font-mono">{formatListDate(plan.create_time, locale)}</span>
                  </p>
                </li>
              );
            })}
          </ul>
          {count > PAGE_SIZE && (
            <div className="pt-3">
              <Pagination page={page} totalPages={Math.ceil(count / PAGE_SIZE)} count={count} onPageChange={setPage} />
            </div>
          )}
        </>
      )}
    </PageShell>
  );
}

export default function SentencePlansPage() {
  return (
    <RequirePermission permissions="judgment.read" fallback={<PermissionDenied permission="judgment.read" />}>
      {/* `useSearchParams` 要在 Suspense 里(静态预渲染时它会挂起)。 */}
      <Suspense fallback={<ListSkeleton count={3} />}>
        <SentencePlansContent />
      </Suspense>
    </RequirePermission>
  );
}
