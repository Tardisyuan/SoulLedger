"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { captureWarrantsApi, type CaptureDueSoul, type CaptureWarrant } from "@soulledger/core/api";
import { PAGE_SIZE } from "@soulledger/core/api/client";
import { formatListDate } from "@soulledger/core/domain/dates";
import { soulKeys } from "@soulledger/core/query_keys";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePermissions } from "@/src/hooks/usePermissions";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { Drawer } from "@/src/components/ui/Drawer";
import { DomainEnum, MissingValue } from "@/src/components/ui/DomainValue";
import { Pagination } from "@/src/components/ui/Pagination";
import { DataTable, type DataTableColumn } from "@/components/ui/data-table";
import { CaptureIssueStep, daysOverdue } from "@/src/components/souls/detail/CapturePanel";

/*
 * 待发勾魂牒(Design 第五十七批 S-7):侧栏「灵魂业务」里排在「城隍初审」前面(流程:勾魂 → 初审 → 十殿)。
 * `capture-warrants/due/`:阳寿已到、还在世、没有未了结勾魂牒的本殿地府灵魂,后端已按阳寿先后排(最多 200 行;页头的数是 `count`,全部待发的数)。
 * 过期写「超 N 天」,红字(2026-12-28,与案卷台、队列的超期同一个写法)。行尾「发牒」是次按钮,打开勾魂卡的发牒步骤(右侧抽屉),不在列表里直接发。
 * 下面两栏「已发牒」「已拘到」(复验 2027-01-01 N3)给去拘、去交接的守卫:点灵魂的名字,在那一页的勾魂卡上做下一步。
 */

/** 全殿某个状态的牒。空的也留着这一栏,守卫看得出「没有要拘的」。 */
function OpenWarrants({ status }: { status: "ISSUED" | "CAPTURED" }) {
  const { t, locale } = useI18n();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: soulKeys.captureByStatus(status, page),
    queryFn: () => captureWarrantsApi.list({ status, page: String(page) }).then((r) => r.data),
  });
  const title = t(`souls.capture.status.${status}`);
  const count = list.data?.count ?? 0;
  return (
    <section className="mt-8 space-y-2" data-testid={`capture-${status.toLowerCase()}`}>
      <h2 className="text-sm font-medium text-[oklch(var(--color-ink))]">
        {title} <span className="font-mono tabular-nums text-[oklch(var(--color-ink-muted))]">{count}</span>
      </h2>
      <DataTable<CaptureWarrant>
        caption={title}
        columns={[
          { key: "soul", header: t("captureDue.soul"), pinned: true },
          { key: "escort", header: t("souls.capture.escort_label") },
          { key: "city_god", header: t("captureDue.city_god") },
          { key: "at", header: title },
        ]}
        data={list.data?.results ?? []}
        isLoading={list.isLoading}
        isError={list.isError}
        error={list.error}
        onRetry={() => list.refetch()}
        skeletonRows={1}
        emptyMessage={t(status === "ISSUED" ? "captureDue.empty_issued" : "captureDue.empty_captured")}
        keyExtractor={(w) => w.id}
        renderRow={(w) => (
          <>
            <td className="px-3 py-2 text-sm whitespace-nowrap">
              <Link href={`/souls/${w.soul}`} className="tap underline underline-offset-2 text-[oklch(var(--color-ink))]">{w.soul_name}</Link>
            </td>
            <td className="px-3 py-2 text-sm whitespace-nowrap"><DomainEnum namespace="souls.capture.escort" value={w.escort} /></td>
            <td className="px-3 py-2 text-sm whitespace-nowrap">{w.city_god_name || <MissingValue kind="unrecorded" />}</td>
            <td className="px-3 py-2 text-sm whitespace-nowrap font-mono tabular-nums">{formatListDate((status === "CAPTURED" && w.captured_at) || w.issued_at, locale)}</td>
          </>
        )}
      />
      {count > PAGE_SIZE && <Pagination page={page} totalPages={Math.ceil(count / PAGE_SIZE)} count={count} onPageChange={setPage} />}
    </section>
  );
}

function CaptureDueContent() {
  const { t, locale } = useI18n();
  usePlaque({ hall: useHall(t("plaque.office.trials")) });
  const { hasPermission } = usePermissions();
  const canIssue = hasPermission("capture.issue");
  const [issuing, setIssuing] = useState<CaptureDueSoul | null>(null);
  const list = useQuery({ queryKey: soulKeys.captureDue(), queryFn: () => captureWarrantsApi.due().then((r) => r.data) });
  const rows = list.data?.results ?? [];
  // 页头写后端的总数:列表最多 200 行,行数不是待发的数。

  const columns: DataTableColumn[] = [
    { key: "soul", header: t("captureDue.soul"), pinned: true },
    { key: "origin", header: t("captureDue.origin") },
    { key: "fated", header: t("captureDue.fated") },
    { key: "escort", header: t("captureDue.escort") },
    ...(canIssue ? [{ key: "issue", header: t("captureDue.issue"), srOnlyHeader: true }] : []),
  ];

  return (
    <PageShell
      variant="full"
      title={
        <>
          {t("captureDue.title")}
          <MenuGloss path="/judgment/capture-due" />
        </>
      }
      subtitle={
        <span className="text-sm text-[oklch(var(--color-ink-muted))]">
          <span className="font-mono tabular-nums" data-testid="capture-due-count">{list.data?.count ?? 0}</span> · {t("captureDue.scope")}
        </span>
      }
    >
      <DataTable<CaptureDueSoul>
        caption={t("captureDue.title")}
        columns={columns}
        data={rows}
        isLoading={list.isLoading}
        isError={list.isError}
        error={list.error}
        onRetry={() => list.refetch()}
        skeletonRows={3}
        emptyMessage={t("captureDue.empty")}
        keyExtractor={(s) => s.id}
        renderRow={(s) => {
          const over = daysOverdue(s.fated_death_date);
          return (
            <>
              <td className="px-3 py-2 text-sm whitespace-nowrap">
                <Link href={`/souls/${s.id}`} className="tap underline underline-offset-2 text-[oklch(var(--color-ink))]">{s.name}</Link>
              </td>
              <td className="px-3 py-2 text-sm whitespace-nowrap">{s.origin_location || <MissingValue kind="unrecorded" />}</td>
              <td className="px-3 py-2 text-sm whitespace-nowrap font-mono tabular-nums" data-testid={`capture-due-fated-${s.id}`}>
                {formatListDate(s.fated_death_date, locale)}
                {over > 0 && (
                  <span className="ml-1 max-sm:ml-0 max-sm:block font-sans text-[oklch(var(--color-danger))]"><span className="max-sm:hidden">· </span>{t("souls.capture.overdue", { n: String(over) })}</span>
                )}
              </td>
              <td className="px-3 py-2 text-sm whitespace-nowrap"><DomainEnum namespace="souls.capture.escort" value={s.suggested_escort} /></td>
              {canIssue && (
                <td className="px-3 py-2 text-right">
                  <Button type="button" variant="secondary" size="sm" data-testid={`capture-due-issue-${s.id}`} onClick={() => setIssuing(s)}>
                    {t("captureDue.issue")}
                  </Button>
                </td>
              )}
            </>
          );
        }}
      />
      <OpenWarrants status="ISSUED" />
      <OpenWarrants status="CAPTURED" />
      {issuing && (
        <Drawer isOpen onClose={() => setIssuing(null)} title={`${t("souls.capture.title")} · ${issuing.name}`}>
          <div className="p-4">
            <p className="text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.capture.due_on", { date: formatListDate(issuing.fated_death_date, locale) ?? "" })}</p>
            <CaptureIssueStep soul={issuing} suggested={issuing.suggested_escort} onIssued={() => setIssuing(null)} />
          </div>
        </Drawer>
      )}
    </PageShell>
  );
}

export default function CaptureDuePage() {
  return (
    <RequirePermission permissions="capture.read" fallback={<PermissionDenied permission="capture.read" />}>
      <CaptureDueContent />
    </RequirePermission>
  );
}
