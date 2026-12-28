"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useSentencePlans } from "@soulledger/core/hooks/useSentencePlans";
import { PAGE_SIZE } from "@soulledger/core/api/client";
import { formatListDate } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall, useHallCivilization } from "@/src/components/plaque/useHall";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { useTenant } from "@/src/contexts/TenantContext";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { PageShell } from "@/src/components/ui/PageShell";
import { Badge } from "@/src/components/ui/Badge";
import { StatusBadge } from "@/src/components/ui/StatusBadge";
import { DomainEnum, MissingValue } from "@/src/components/ui/DomainValue";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError } from "@/src/components/ui/PageError";
import { Pagination } from "@/src/components/ui/Pagination";
import { ListSkeleton } from "@/components/ui/skeleton";
import { PLAN_TONES, RequestChanges, TenantName } from "@/src/components/sentence-plan/sentencePlanDisplay";
import { SentenceRequestActions } from "@/src/components/sentence-plan/SentenceRequestActions";

/*
 * 受刑请求收件箱:加减项 / 重开审判请求,待原审判官决定的那些
 * (`sentence-plans/?pending_request=true`,docs/ARCHITECTURE-sentence-plan.md §4)。
 *
 * 一份计划同一时刻至多一条 PENDING 请求(约束 `unique_pending_sentence_request`),所以一行一份计划。
 * 列表里有两种:本租户是原属的(等我决定)与本租户提出的(可撤回);哪种由行上的按钮说明,
 * 按钮规则在 `SentenceRequestActions`。已决定的请求留在灵魂详情的计划面板里看。
 * `?soul=<id>`(官员 App 分享的链接)把列表收窄到这一个灵魂,后端的 `soul` 过滤。
 */

const MUTED = "text-xs text-[oklch(var(--color-ink-subtle))]";

function SentenceRequestsContent() {
  const { t, locale } = useI18n();
  usePlaque({ hall: useHall(t("plaque.office.trials")) });
  const { user } = useTenant();
  const [page, setPage] = useState(1);
  const soul = useSearchParams()?.get("soul") || undefined;
  const list = useSentencePlans({ pending_request: true, page, soul });
  const plans = list.data?.results ?? [];
  const count = list.data?.count ?? 0;
  const mine = user?.tenant?.code;
  // 地府叫「受刑请求」,别处与全局管理员是中性的「去处请求」(第十三批)。
  const hallCiv = useHallCivilization();
  const inboxTitle = t(civKey(t, "sentence_plan.inbox_title", hallCiv));

  return (
    <PageShell variant="full" title={inboxTitle} subtitle={t("sentence_plan.inbox_subtitle")}>
      {soul && (
        <p className="mb-3 text-sm">
          <Link href="/sentence-requests" className="underline underline-offset-2">
            {t(civKey(t, "sentence_plan.inbox_show_all", hallCiv))}
          </Link>
        </p>
      )}
      {list.isLoading ? (
        <ListSkeleton count={3} />
      ) : list.isError && !list.data ? (
        <QueryError onRetry={() => list.refetch()} error={list.error} />
      ) : plans.length === 0 ? (
        <EmptyState title={t("sentence_plan.inbox_empty")} reason={t("sentence_plan.inbox_empty_reason")} />
      ) : (
        <>
          {/* 账页(规范 v1 §2):不装框,行与行之间是行线,顶上是区块边界线。
              行尾的决定 / 撤回按钮照旧(`SentenceRequestActions`,灵魂详情的计划面板也用它)。 */}
          <ul aria-label={inboxTitle} className="border-t border-[oklch(var(--color-block))]">
            {plans.map((plan) => {
              const request = plan.requests.find((r) => r.status === "PENDING");
              if (!request) return null;
              return (
                <li key={plan.id} data-plan-id={plan.id} className="px-3 py-3 space-y-2 border-b border-[oklch(var(--color-rule))]">
                  <p className="flex flex-wrap items-center gap-2">
                    <Link href={`/souls/${plan.soul}`} className="text-sm font-medium text-[oklch(var(--color-ink))] hover:underline underline-offset-2">
                      {/* 缺键 = 字段权限藏了灵魂姓名(P-11)。 */}
                      {plan.soul_name === undefined ? <MissingValue kind="unrecorded" reason={t("souls.field_withheld")} /> : plan.soul_name}
                    </Link>
                    <StatusBadge namespace="sentence_plan.plan_states" value={plan.status} tone={PLAN_TONES[plan.status] ?? "neutral"} />
                    {mine === plan.tenant_code && <Badge tone="accent" glyph="→">{t("sentence_plan.awaiting_you")}</Badge>}
                  </p>
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <DomainEnum namespace="sentence_plan.request_kinds" value={request.kind} />
                    <span className={MUTED}>
                      {t("sentence_plan.request_from")} <TenantName code={request.from_tenant_code} />
                      {" · "}
                      {t("sentence_plan.home")} <TenantName code={plan.tenant_code} />
                      {" · "}
                      <span className="font-mono">{formatListDate(request.create_time, locale)}</span>
                    </span>
                  </p>
                  <RequestChanges request={request} plan={plan} />
                  {/* 请求理由是人写的话:衬线(DESIGN.md「Things a person said」)。 */}
                  {request.reason && <p className="font-serif text-sm text-[oklch(var(--color-ink-muted))]">{request.reason}</p>}
                  <SentenceRequestActions plan={plan} request={request} />
                </li>
              );
            })}
          </ul>
          {count > PAGE_SIZE && (
            <Pagination page={page} totalPages={Math.ceil(count / PAGE_SIZE)} count={count} onPageChange={setPage} />
          )}
        </>
      )}
    </PageShell>
  );
}

export default function SentenceRequestsPage() {
  return (
    <RequirePermission permissions="judgment.read" fallback={<PermissionDenied permission="judgment.read" />}>
      <Suspense fallback={null}>
        <SentenceRequestsContent />
      </Suspense>
    </RequirePermission>
  );
}
