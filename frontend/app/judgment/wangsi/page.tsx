"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { officerAppApi, type TodoItem } from "@soulledger/core/api/officer-app";
import { PAGE_SIZE } from "@soulledger/core/api/client";
import { judgmentApi, type Judgment } from "@soulledger/core/api/judgment";
import { judgmentKeys, todoKeys } from "@soulledger/core/query_keys";
import { formatIsoDay, formatListDate } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { Segmented } from "@/src/components/ui/Segmented";
import { usePermissions } from "@/src/hooks/usePermissions";
import { PageShell } from "@/src/components/ui/PageShell";
import { DomainEnum } from "@/src/components/ui/DomainValue";
import { DataTable, ROW_LINK, type DataTableColumn } from "@/components/ui/data-table";

/*
 * 枉死申诉(2026-11-16,官员端 App「待我处理 · 枉死申诉」在网页上的那一张表;Design 未画,沿用城隍初审队列的版式)。
 * 数据就是 App 读的那一组:`/officer-app/todo/?kind=wangsi&offset=…`(我名下城隍的枉死案子里待审 FILED 的,先申诉的在前,
 * 一页 10 条 —— 服务端 `LIST_LIMIT`),殿管理员不在任何城隍名下时这一张是空的。另两张(用户 2026-12-31):在押名册与
 * 已审记录,读审判列表的 `wangsi` 筛选,范围是本殿的审判。
 * 审核不在这页:每行到审判页,枉死城块里的「属实 / 不属实」照旧(`DiyuCaseFields`)。
 */

const PAGE = 10;
const SUBTLE = "text-[oklch(var(--color-ink-subtle))]";

type Tab = "pending" | "held" | "reviewed";
const HINTS: Record<Tab, string> = {
  pending: "judgment.wangsi.queue_hint",
  held: "judgment.wangsi.held_hint",
  reviewed: "judgment.wangsi.reviewed_hint",
};

function WangsiContent() {
  const { t } = useI18n();
  usePlaque({ hall: useHall(t("plaque.office.trials")) });
  const { hasPermission } = usePermissions();
  const [tab, setTab] = useState<Tab>("pending");
  // 后两张表读 `/judgment/`(`judgment.read`);没有这个权限的只有待审一张,不画标签。
  const tabs: Tab[] = hasPermission("judgment.read") ? ["pending", "held", "reviewed"] : ["pending"];

  return (
    <PageShell variant="full" title={t("judgment.wangsi.queue_title")} subtitle={t(HINTS[tab])}>
      {tabs.length > 1 && (
        <Segmented
          label={t("judgment.wangsi.queue_title")}
          value={tab}
          options={tabs.map((value) => ({ value, label: t(`judgment.wangsi.tab_${value}`) }))}
          onChange={(v) => setTab(v as Tab)}
          fill="narrow"
          className="mb-4"
          data-testid="wangsi-tabs"
        />
      )}
      {tab === "pending" ? <PendingTable /> : <RecordsTable key={tab} tab={tab} />}
    </PageShell>
  );
}

/** 在押名册(先到期的在前)与已审记录(新审的在前):`GET /judgment/?wangsi=held|reviewed`,范围同审判列表。 */
function RecordsTable({ tab }: { tab: "held" | "reviewed" }) {
  const { t, locale } = useI18n();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: [...judgmentKeys.all, "wangsi", tab, page],
    queryFn: () => judgmentApi.list({ wangsi: tab, page: String(page) }).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
  const count = list.data?.count ?? 0;
  const held = tab === "held";
  return (
    <DataTable<Judgment>
      linkedRows
      caption={t(`judgment.wangsi.tab_${tab}`)}
      columns={[
        { key: "soul", header: t("judgment.soul_name"), pinned: true },
        { key: "city_god", header: t("cityGods.title") },
        { key: "level", header: t("judgment.wangsi.level") },
        { key: "status", header: t("judgment.wangsi.grievance") },
        { key: "day", header: t(held ? "judgment.wangsi.held_until_col" : "judgment.wangsi.decided_at") },
      ]}
      data={list.data?.results ?? []}
      isLoading={list.isLoading}
      isError={list.isError}
      error={list.error}
      onRetry={() => list.refetch()}
      isRefreshing={list.isPlaceholderData}
      skeletonRows={3}
      emptyMessage={t(`judgment.wangsi.${tab}_empty`)}
      keyExtractor={(j) => j.id}
      renderRow={(j) => (
        <>
          <td className="px-3 py-2 text-sm">
            <Link href={`/judgment/${j.id}`} className={ROW_LINK} data-testid={`wangsi-row-${j.id}`}>
              {j.soul_name}
            </Link>
          </td>
          <td className="px-3 py-2 text-sm whitespace-nowrap">{j.city_god_name}</td>
          <td className="px-3 py-2 text-sm whitespace-nowrap">
            <Level value={j.grievance_level} />
          </td>
          <td className="px-3 py-2 text-sm whitespace-nowrap">
            {j.grievance_status ? <DomainEnum namespace="judgment.grievance_statuses" value={j.grievance_status} /> : <span className={SUBTLE}>{t("judgment.wangsi.not_filed")}</span>}
          </td>
          <td className={`px-3 py-2 font-mono text-xs whitespace-nowrap ${SUBTLE}`}>
            {held ? formatIsoDay(j.held_until, locale) : formatListDate(j.grievance_decided_at, locale)}
          </td>
        </>
      )}
      page={page}
      totalPages={Math.max(1, Math.ceil(count / PAGE_SIZE))}
      totalCount={count}
      onPageChange={setPage}
    />
  );
}

function Level({ value }: { value?: string }) {
  const { t } = useI18n();
  return value ? <DomainEnum namespace="judgment.grievance_levels" value={value} /> : <span className={SUBTLE}>{t("judgment.wangsi.unset")}</span>;
}

function PendingTable() {
  const { t, locale } = useI18n();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: [...todoKeys.item("wangsi-list"), page],
    queryFn: () => officerAppApi.todoGroup("wangsi", (page - 1) * PAGE).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
  const rows = list.data?.items ?? [];
  const count = list.data?.count ?? 0;

  const columns: DataTableColumn[] = [
    { key: "soul", header: t("judgment.soul_name"), pinned: true },
    { key: "city_god", header: t("cityGods.title") },
    { key: "level", header: t("judgment.wangsi.level") },
    { key: "filed", header: t("judgment.wangsi.filed_at") },
  ];

  return (
    <DataTable<TodoItem>
      linkedRows
      caption={t("judgment.wangsi.queue_title")}
      columns={columns}
      data={rows}
      isLoading={list.isLoading}
      isError={list.isError}
      error={list.error}
      onRetry={() => list.refetch()}
      isRefreshing={list.isPlaceholderData}
      skeletonRows={3}
      emptyMessage={t("judgment.wangsi.error.no_grievance_filed")}
      keyExtractor={(r) => r.id}
      renderRow={(r) => (
        <>
          <td className="px-3 py-2 text-sm">
            <Link href={`/judgment/${r.target.id}`} className={ROW_LINK} data-testid={`wangsi-row-${r.id}`}>
              {r.title}
            </Link>
          </td>
          <td className="px-3 py-2 text-sm whitespace-nowrap">{r.city_god_name}</td>
          <td className="px-3 py-2 text-sm whitespace-nowrap">
            <Level value={r.grievance_level} />
          </td>
          <td className={`px-3 py-2 font-mono text-xs whitespace-nowrap ${SUBTLE}`}>{formatListDate(r.created_at, locale)}</td>
        </>
      )}
      page={page}
      totalPages={Math.max(1, Math.ceil(count / PAGE))}
      totalCount={count}
      onPageChange={setPage}
    />
  );
}

export default function WangsiGrievancesPage() {
  return (
    <RequirePermission permissions="wangsi.execute" fallback={<PermissionDenied permission="wangsi.execute" />}>
      <WangsiContent />
    </RequirePermission>
  );
}
