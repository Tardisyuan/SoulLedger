"use client";

import { useState } from "react";
import Link from "next/link";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { reincarnationApi, type Reincarnation } from "@soulledger/core/api";
import { PAGE_SIZE } from "@soulledger/core/api/client";
import { formatSoulCode } from "@soulledger/core/domain/soulCode";
import { formatListDate } from "@soulledger/core/domain/dates";
import { tenantLabel } from "@/src/lib/domainNames";
import { useI18n } from "@/src/contexts/I18nContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { hasRebirth } from "@/src/lib/hasRebirth";
import { hasSixPaths } from "@soulledger/core/domain/sixPaths";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { cn } from "@/lib/utils";
import { DataTable, ROW_LINK } from "@/components/ui/data-table";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { DomainEnum, MissingValue } from "@/src/components/ui/DomainValue";
import { fieldControl } from "@/src/components/ui/Field";
import { FilterChipSelect } from "@/src/components/ui/FilterChip";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { SIX_PATHS } from "@/src/components/souls/RebirthFormSelect";
import { rebirthAnchor } from "@/src/components/souls/detail/SoulLedgerSections";
import { RebirthQuotaStrip } from "@/src/components/souls/RebirthQuota";
import { CivEmblem } from "@/src/components/brand/CivEmblem";
import { mapSkinOf } from "@/src/lib/underworldMap";
import { rebirthFormNamespace } from "@/src/lib/domainNames";

/*
 * 转生登记簿(第四十批 W-c):全殿的转生记录,时间倒序(`Reincarnation.Meta.ordering`)。
 *
 * 筛选只做后端已有的(`ReincarnationViewSet.filterset_fields`):转生形态 `rebirth_form` 是**精确匹配**,
 * 所以这里是单选,不是 Design 的多选;第几世 `cycle_count` 单值。
 * 「第几世」写「第 n → n+1 世」:`cycle_count` 是这次转生**离开**的那一世(第一次转生为 1)。
 * 「上一世服刑界域」是记录上的 `target_realm`(处置所在界域),写译名,没有译名才写代码。从前跨文明转生的那几行
 * 另写投生到哪殿(`to_hall`;转生只在本文明,2027-01-01)。
 * 点一行进灵魂详情,锚点 `#reincarnation-<id>` 滚到这一次转生并高亮(`SoulLedgerSections`)。
 *
 * v4 第八批第 7 条(Design):
 * - 欧洲、埃及没有转世(`hasRebirth`):侧栏与底栏本来就没有这个入口(`hideTheWheel`,前端按文明滤菜单);
 *   直接打开链接时看到一页说明(`rebirths.not_applicable.*`),不发请求。
 * - 希腊:六道只属于地府。希腊进这一页不按六道筛、不列「形态」一栏;配额条只有它自己的一格
 *   (自择一生,2027-01-01)。
 */

/** 欧洲、埃及直接打开 /rebirths:这里的路在处置之后结束。题字上面是这个文明的主视觉(v4 第八批第 7 条)。 */
function NoRebirthHere({ civilization }: { civilization: string }) {
  const { t } = useI18n();
  const skin = mapSkinOf(civilization);
  usePlaque({ hall: useHall(t("plaque.office.trials")) });
  return (
    <PageShell variant="page" title={t("rebirths.title")}>
      <div data-testid="rebirths-not-applicable" className="mx-auto max-w-md py-12 text-center">
        {skin && <CivEmblem civ={skin} size={160} className="mx-auto mb-6 block" />}
        <p className="font-title text-xl text-[oklch(var(--color-ink))]">
          {t("rebirths.not_applicable.title", { civ: t(`souls.civilizations.${civilization}`) })}
        </p>
        <p className="mt-3 text-sm text-[oklch(var(--color-ink-muted))]">{t("rebirths.not_applicable.body")}</p>
        <Link
          href="/dashboard"
          className="mt-4 inline-flex h-9 items-center border border-[oklch(var(--color-line-strong))] px-4 text-sm text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]"
        >
          {t("rebirths.not_applicable.back")}
        </Link>
      </div>
    </PageShell>
  );
}

/** 「已批准、待办转世」(2026-12-30):转世没有别的待办入口。最早批准的在前,只列第一页,总数写在标题旁。 */
function AwaitingRebirths() {
  const { t, locale } = useI18n();
  const { data } = useQuery({
    queryKey: ["reincarnations", "awaiting"],
    queryFn: () => reincarnationApi.awaiting().then((res) => res.data),
  });
  if (!data?.count) return null;
  return (
    <section aria-labelledby="rebirths-awaiting" data-testid="rebirths-awaiting" className="mb-6">
      <h2 id="rebirths-awaiting" className="border-b border-[oklch(var(--color-block))] pb-1 text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">
        {t("rebirths.awaiting.title")} <span className="tabular-nums">{data.count}</span>
      </h2>
      <ul>
        {data.results.map((r) => (
          <li key={r.id} className="flex min-h-(--table-row-h) flex-wrap items-center gap-x-4 gap-y-1 border-b border-[oklch(var(--color-rule))] px-3 py-1 text-sm">
            <Link href={`/souls/${r.soul}`} className="font-medium text-[oklch(var(--color-ink))] hover:underline underline-offset-2">
              {r.soul_name || <MissingValue kind="unrecorded" />}
            </Link>
            {r.civilization === "CHINESE" && (
              <span>{t("reincarnation.desired_form", { form: t(`reincarnation.forms.${r.desired_form}`) })}</span>
            )}
            {r.proposed_form && (
              <span data-testid="awaiting-consent">{t("reincarnation.propose.waiting", { form: t(`reincarnation.forms.${r.proposed_form}`) })}</span>
            )}
            {r.needs_soup && (
              <span data-testid="awaiting-soup" className="text-[oklch(var(--color-ink-muted))]">
                {t("mengpoSoup.title")}: {r.soup_taken_at ? t("mengpoSoup.taken", { time: formatListDate(r.soup_taken_at, locale) ?? "" }) : t("mengpoSoup.not_taken")}
              </span>
            )}
            {r.seat_held_until && (
              <span data-testid="awaiting-seat" className="font-medium text-[oklch(var(--color-ink))]">
                {t(new Date(r.seat_held_until) < new Date() ? "rebirths.awaiting.seat_overdue" : "rebirths.awaiting.seat", { date: formatListDate(r.seat_held_until, locale) ?? "" })}
              </span>
            )}
            {r.decided_at && (
              <span className="ml-auto font-mono text-xs tabular-nums text-[oklch(var(--color-ink-muted))]">
                {t("rebirths.awaiting.approved_on", { date: formatListDate(r.decided_at, locale) ?? "" })}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function RebirthsContent({ sixPaths, civilization }: { sixPaths: boolean; civilization?: string }) {
  const { t, locale } = useI18n();
  usePlaque({ hall: useHall(t("plaque.office.trials")) });
  const [page, setPage] = useState(1);
  const [form, setForm] = useState("");
  const [life, setLife] = useState("");
  const change = (apply: () => void) => {
    apply();
    setPage(1);
  };

  const params: Record<string, string> = { page: String(page) };
  if (form && sixPaths) params.rebirth_form = form;
  if (/^[1-9]\d*$/.test(life)) params.cycle_count = life;
  const isFiltered = Object.keys(params).length > 1;
  const { data, isLoading, isError, error: listError, refetch, isPlaceholderData } = useQuery({
    queryKey: ["reincarnations", "register", params],
    queryFn: () => reincarnationApi.list(params).then((res) => res.data),
    placeholderData: keepPreviousData,
  });
  const rows = data?.results ?? [];
  const count = data?.count ?? 0;

  return (
    <PageShell
      variant="full"
      title={
        <>
          {t("rebirths.title")}
          <MenuGloss path="/rebirths" />
        </>
      }
      subtitle={data ? t("rebirths.total", { n: String(count) }) : undefined}
      filters={
        <>
          {sixPaths ? (
            <FilterChipSelect
              label={t("rebirths.col_form")}
              value={form}
              options={[
                { value: "", label: t("rebirths.all_forms") },
                // 六道之外(OTHER)不是第七道,但旧记录里有 —— 筛得出它们(配额条同样有这一格)。
                ...[...SIX_PATHS, "OTHER"].map((f) => ({ value: f, label: t(`reincarnation.forms.${f}`) })),
              ]}
              clearLabel={t("filter.clear_one", { name: t("rebirths.col_form") })}
              onChange={(v) => change(() => setForm(v))}
            />
          ) : null}
          <input
            type="number"
            min={1}
            inputMode="numeric"
            data-testid="rebirths-life"
            aria-label={t("rebirths.col_life")}
            placeholder={t("rebirths.col_life")}
            value={life}
            onChange={(e) => change(() => setLife(e.target.value))}
            className={cn(fieldControl({ size: "md" }), "w-32")}
          />
          {isFiltered && (
            <Button type="button" variant="ghost" size="sm" onClick={() => change(() => { setForm(""); setLife(""); })}>
              {t("filter.clear_all")}
            </Button>
          )}
        </>
      }
    >
      <AwaitingRebirths />
      {/* 本月配额(第五十一批 Q-2):表格上方一行,本殿的每道一格。 */}
      <RebirthQuotaStrip civilization={civilization} />
      <DataTable<Reincarnation>
        linkedRows
        phone="tablet"
        caption={t("rebirths.title")}
        columns={[
          { key: "soul", header: t("rebirths.col_soul") },
          { key: "life", header: t("rebirths.col_life") },
          ...(sixPaths ? [{ key: "form", header: t("rebirths.col_form") }] : []),
          { key: "to", header: t("rebirths.col_to") },
          { key: "time", header: `${t("rebirths.col_time")} ↓`, align: "right" },
        ]}
        data={rows}
        isLoading={isLoading}
        isError={isError}
        error={listError}
        onRetry={() => refetch()}
        isRefreshing={isPlaceholderData}
        isFiltered={isFiltered}
        emptyMessage={t("rebirths.empty")}
        keyExtractor={(r) => r.id}
        renderRow={(r) => (
          <>
            <td className="px-3 py-2 whitespace-nowrap">
              <Link href={`/souls/${r.soul}#${rebirthAnchor(r.id)}`} className={`${ROW_LINK} font-medium text-[oklch(var(--color-ink))]`}>
                {r.soul_name || <MissingValue kind="unrecorded" />}
              </Link>
              {r.soul_code && (
                <span className="ml-2 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{formatSoulCode(r.soul_code)}</span>
              )}
            </td>
            <td className="px-3 py-2 whitespace-nowrap tabular-nums">
              {t("rebirths.life_value", { from: String(r.cycle_count), to: String(r.cycle_count + 1) })}
            </td>
            {sixPaths ? (
              <td className="px-3 py-2 whitespace-nowrap">
                {/* 全局视图混着各文明:按这一行登记殿的文明选词(希腊的 OTHER 是「自择一生」,第十二批 SH 2)。 */}
                <DomainEnum namespace={rebirthFormNamespace(t, r.civilization, r.rebirth_form)} value={r.rebirth_form} />
              </td>
            ) : null}
            <td className="px-3 py-2 whitespace-nowrap font-mono text-xs text-[oklch(var(--color-ink-muted))]">
              {r.target_realm_name || r.target_realm || <MissingValue kind="unrecorded" />}
              {r.to_hall && (
                <span className="ml-2">{t("rebirths.to_hall", { hall: tenantLabel(t, r.to_hall, locale) ?? r.to_hall.code })}</span>
              )}
            </td>
            <td className="px-3 py-2 whitespace-nowrap text-right font-mono text-xs tabular-nums">
              {formatListDate(r.reincarnated_at, locale)}
            </td>
          </>
        )}
        page={page}
        totalPages={Math.max(1, Math.ceil(count / PAGE_SIZE))}
        totalCount={count}
        onPageChange={setPage}
      />
    </PageShell>
  );
}

export default function RebirthsPage() {
  const { user } = useTenant();
  const civilization = user?.tenant?.civilization;
  if (civilization && !hasRebirth(civilization)) return <NoRebirthHere civilization={civilization} />;
  return (
    <RequirePermission permissions="reincarnation.read" fallback={<PermissionDenied permission="reincarnation.read" />}>
      {/* One rule for the hall's view (core sixPaths.ts). The hall-less global view keeps the paths: how it shows
          mixed civilizations is the user's call (wording review 2026-11-06, SH 需拍板 2). */}
      <RebirthsContent sixPaths={civilization ? hasSixPaths(civilization) : true} civilization={civilization} />
    </RequirePermission>
  );
}
