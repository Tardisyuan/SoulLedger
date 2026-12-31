"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDebouncedValue } from "@soulledger/core/hooks/useDebouncedValue";
import { useTenant } from "@/src/contexts/TenantContext";
import { formatListDate } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { deathSyncApi, PAGE_SIZE, type DeathRegistration } from "@soulledger/core/api";
import { DataTable } from "@/components/ui/data-table";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { DomainEnum, IdentifierChip, MissingValue } from "@/src/components/ui/DomainValue";
import { Button } from "@/src/components/ui/Button";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { DateRange } from "@/src/components/ui/DateRange";
import { PageShell } from "@/src/components/ui/PageShell";
import { type BadgeTone } from "@/src/components/ui/Badge";
import { StatusBadge } from "@/src/components/ui/StatusBadge";
import { FilterRow, FilterChipSelect } from "@/src/components/ui/FilterChip";
import { DeathSyncTabs } from "@/src/components/death-sync/DeathSyncTabs";
import { ExportCsvButton } from "@/src/components/ExportCsvButton";
import { fieldControl } from "@/src/components/ui/Field";
import { cn } from "@/lib/utils";
import { RequireAdmin } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";

/**
 * Sync status → badge tone. 规范 v1:徽章无底色,颜色之外配一枚字形(`StatusBadge`)。
 *
 * 这张表此前是 `--color-status-*` 反馈令牌的直写表,登记在
 * `src/__tests__/statusTokenLayering.test.ts` 里「记下而未修」—— 理由是「移走的论据
 * 弱,但不是没有」。改成 tone 就是那条登记等的修法:tone 表本来就是反馈层,
 * PENDING / PROCESSED / FAILED 说的正是一次同步操作的结果。登记条目随之删除。
 */
const STATUS_TONES: Record<string, BadgeTone> = {
  // 规范 v3:还没处理不是风险,中性;FAILED 是错误。ACCEPTED / PARTIAL 已从后端删去(2026-10-29),DUPLICATE 随后(2026-11-01):从没有行写过它们。
  PENDING: "neutral",
  PROCESSED: "success",
  FAILED: "error",
};

const STATUSES = Object.keys(STATUS_TONES);

/**
 * Only INTERNAL_ERROR is retried (user decision 2026-10-16), and NO_CITY_GOD (2026-10-29: once the hall has a
 * default city god the same registration goes through): SOUL_NOT_FOUND,
 * SOUL_NOT_ALIVE, INVALID_TRANSITION, VALIDATION_ERROR are answers about the
 * data, and running them again gives the same answer. Same three checks the
 * server makes before answering 409 (`DeathSyncService.retry_failed`, `RETRYABLE_ERRORS`).
 */
const RETRYABLE_ERRORS = ["INTERNAL_ERROR", "NO_CITY_GOD"];
const canRetry = (reg: DeathRegistration) =>
  reg.status === "FAILED" && RETRYABLE_ERRORS.includes(reg.error_code) && reg.retry_count < reg.max_retries;

/**
 * 失败行的下一步(review-2026-11-01 Web 5):此前只写原因,不说该做什么、去哪做。
 * 不能重试的几类是「数据的答案」,原样重发也不行 —— 幂等键仍被占着,来源系统要改正并换一个键;
 * 能重试的写明先做什么再点「重试」。链接只指本站里真能处理这件事的那一页。
 */
const NEXT_LINKS: Record<string, (reg: DeathRegistration) => { href: string; label: string } | null> = {
  SOUL_NOT_FOUND: () => ({ href: "/souls", label: "death_sync.next.link_roster" }),
  SOUL_AMBIGUOUS: () => ({ href: "/souls", label: "death_sync.next.link_roster" }),
  SOUL_NOT_ALIVE: (reg) => (reg.soul ? { href: `/souls/${reg.soul}`, label: "death_sync.next.link_soul" } : null),
  INVALID_TRANSITION: (reg) => (reg.soul ? { href: `/souls/${reg.soul}`, label: "death_sync.next.link_soul" } : null),
  NO_CITY_GOD: () => ({ href: "/city-gods", label: "death_sync.next.link_city_gods" }),
};

/** 失败原因本身由 `death_sync.error.<码>` 写;服务端的英文原文只在它说得更多时才给(哪几项不合格式、内部错误),并写明是原文。 */
const DETAILED_ERRORS = ["VALIDATION_ERROR", "INTERNAL_ERROR"];
const DETAIL_FIELDS = ["soul_lookup", "death_date", "death_location", "cause_of_death", "source_reference", "contact_email", "contact_phone"];

function FailureDetail({ reg }: { reg: DeathRegistration }) {
  const { t } = useI18n();
  if (!reg.error_message || !DETAILED_ERRORS.includes(reg.error_code)) return null;
  const fields = reg.error_code === "VALIDATION_ERROR" ? DETAIL_FIELDS.filter((f) => reg.error_message.includes(`${f}: `)) : [];
  return (
    <div className="text-[oklch(var(--color-ink-muted))]">
      {fields.length > 0 && (
        <p>{t("death_sync.detail.fields", { fields: fields.map((f) => t(`death_sync.detail.field.${f}`)).join("、") })}</p>
      )}
      <p>{t("death_sync.detail.original", { text: reg.error_message })}</p>
    </div>
  );
}

/** 来源系统能认的编号:它自己的来源编号,没有就是它给的幂等键。土地公登记的、和服务器代生成的键(`death_sync/services.py`、
 *  `views.py`)外面没人认得,不写。 */
const GENERATED_KEY = /^(batch_|[0-9a-f-]{36}_[0-9a-f]{64}$)/;
const externalReference = (reg: DeathRegistration) =>
  reg.source_reference_id || (reg.source_system === "TUDI" || GENERATED_KEY.test(reg.idempotency_key) ? "" : reg.idempotency_key);

function FailureNextStep({ reg }: { reg: DeathRegistration }) {
  const { t } = useI18n();
  const key = `death_sync.next.${reg.error_code}`;
  const exhausted = RETRYABLE_ERRORS.includes(reg.error_code) && reg.retry_count >= reg.max_retries;
  const text = exhausted ? t("death_sync.next.retry_exhausted") : t(key);
  const link = NEXT_LINKS[reg.error_code]?.(reg) ?? null;
  return (
    <p data-testid="death-sync-next" className="text-[oklch(var(--color-ink))]">
      <span aria-hidden="true">→ </span>
      {text === key ? t("death_sync.next.unknown") : text}
      {link && (
        <>
          {" "}
          <Link href={link.href} className="underline text-[oklch(var(--color-accent-ink))]">
            {t(link.label)}
          </Link>
        </>
      )}
    </p>
  );
}

export default function DeathSyncPage() {
  // useSearchParams needs a Suspense boundary or the route opts out of static
  // rendering (Next.js App Router) — same as app/judgment/queue/page.tsx.
  // 页级门(rbac-web L-1):死亡登记读接口是 IsAdmin。
  return (
    <RequireAdmin fallback={<PermissionDenied />}>
      <Suspense fallback={null}>
        <DeathSyncRoute />
      </Suspense>
    </RequireAdmin>
  );
}

function DeathSyncRoute() {
  const { t, locale } = useI18n();
  const hall = useHall(t("plaque.office.records"));
  usePlaque({ hall });
  const { user } = useTenant();
  const router = useRouter();
  const pathname = usePathname();
  // The status filter lives in the URL, so the dashboard's 「死亡同步异常」 cell
  // can link straight to `?status=FAILED` and the filter survives a reload.
  const status = useSearchParams().get("status") ?? "";

  // Page in the key and on the wire — `DeathRegistrationReadViewSet` is a DRF
  // ReadOnlyModelViewSet and paginates at PAGE_SIZE; this read one page and
  // offered no way to the rest (FL-09). Same shape as `app/dispatch/page.tsx`.
  const [page, setPage] = useState(1);
  // 其余筛选(审计 2026-10-17 第 12 条,`DeathRegistrationFilter`):灵魂姓名 / 来源编号 / 幂等键、收到的日期起止。
  // 只属于这一次到访,不进 URL;导出带同一组(加上状态)。
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const debouncedSearch = useDebouncedValue(search.trim());
  const filterParams: Record<string, string> = {};
  if (status) filterParams.status = status;
  if (debouncedSearch) filterParams.search = debouncedSearch;
  if (from) filterParams.received_after = from;
  if (to) filterParams.received_before = to;
  const isFiltered = Object.keys(filterParams).length > 0;
  const changeFilter = (apply: () => void) => {
    apply();
    setPage(1);
  };
  const { data, isLoading, isError, error: listError, refetch } = useQuery({
    queryKey: ["death-sync", "registrations", page, filterParams],
    queryFn: async () => (await deathSyncApi.registrations({ page: String(page), ...filterParams })).data,
    enabled: !!user,
    // Pushed: death-sync events invalidate ["death-sync"].
    staleTime: 0,
    placeholderData: (previous) => previous,
  });
  const registrations = data?.results ?? [];
  // A server-side count, not the length of one page.
  const summary = useQuery({
    queryKey: ["death-sync", "summary"],
    queryFn: async () => (await deathSyncApi.summary()).data,
    enabled: !!user,
    staleTime: 0,
  });

  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [retrying, setRetrying] = useState<DeathRegistration | null>(null);
  const retry = useMutation({
    mutationFn: (id: string) => deathSyncApi.retry(id),
    onSuccess: ({ data: row }) => {
      if (row.status === "PROCESSED") showToast(t("death_sync.retry.done"), "success");
      else showToast(t("death_sync.retry.still_failed", { reason: t(`death_sync.error.${row.error_code}`) }), "error");
    },
    // 409 = the row changed under us (another click, another admin, or the
    // limit); the refetch below shows what it is now.
    onError: () => showToast(t("death_sync.retry.refused"), "error"),
    onSettled: () => {
      setRetrying(null);
      void queryClient.invalidateQueries({ queryKey: ["death-sync"] });
    },
  });

  const setStatus = (next: string) => {
    setPage(1);
    router.replace(next ? `${pathname}?status=${encodeURIComponent(next)}` : pathname);
  };

  return (
    <PageShell
      variant="full"
      title={
        <>
          {t("death_sync.title")}
          <MenuGloss path="/death-sync" />
        </>
      }
      subtitle={t("death_sync.subtitle")}
      tabs={<DeathSyncTabs />}
      actions={
        <ExportCsvButton
          fetchCsv={() => deathSyncApi.exportCsv(filterParams)}
          page={t("death_sync.title")}
          hall={hall}
          count={data?.count}
        />
      }
      filters={
        <FilterRow
          active={[status, from || to].filter(Boolean).length}
          search={
            <input
              type="text"
              data-testid="death-sync-search"
              placeholder={t("death_sync.filter.search")}
              aria-label={t("death_sync.filter.search")}
              value={search}
              onChange={(e) => changeFilter(() => setSearch(e.target.value))}
              className={cn(fieldControl({ size: "md" }), "flex-1 min-w-[200px]")}
            />
          }
        >
          <FilterChipSelect
            label={t("death_sync.status_label")}
            value={status}
            options={[
              { value: "", label: t("filter.all") },
              ...STATUSES.map((s) => ({ value: s, label: t(`death_sync.status.${s}`) })),
            ]}
            clearLabel={t("filter.clear_one", { name: t("death_sync.status_label") })}
            onChange={setStatus}
          />
          <DateRange
            testId="death-sync"
            from={from}
            to={to}
            fromLabel={t("death_sync.filter.from")}
            toLabel={t("death_sync.filter.to")}
            onChange={(start, end) => changeFilter(() => { setFrom(start); setTo(end); })}
          />
          {summary.data && summary.data.anomaly_count > 0 && (
            <button
              type="button"
              data-testid="death-sync-anomalies"
              onClick={() => setStatus(summary.data.anomaly_status)}
              className="shrink-0 text-sm text-[oklch(var(--color-danger))] underline"
            >
              <span aria-hidden="true">! </span>
              {t("death_sync.anomaly_count", { count: String(summary.data.anomaly_count) })}
            </button>
          )}
        </FilterRow>
      }
    >
        {/* 账页表格(规范 v1 §2)。没有详情路由,所以不是整行链接。
            失败与空仍分开:DataTable 的失败行是「! 加载失败」+ 重试。 */}
        <DataTable<DeathRegistration>
          caption={t("death_sync.registrations")}
          columns={[
            { key: "source", header: t("death_sync.source_system") },
            { key: "requested", header: t("death_sync.requested") },
            { key: "duration", header: t("death_sync.duration"), align: "right" },
            { key: "status", header: t("death_sync.status_label") },
            { key: "actions", header: t("common.row_actions"), align: "right", srOnlyHeader: true },
          ]}
          data={registrations}
          isLoading={isLoading}
          isError={isError}
          error={listError}
          onRetry={() => refetch()}
          emptyMessage={t("death_sync.no_registrations")}
          /* 空状态给一条出路(补足 C15):按状态筛空了,就给「清除筛选」。 */
          isFiltered={isFiltered}
          onClearFilters={() => {
            changeFilter(() => {
              setSearch("");
              setFrom("");
              setTo("");
            });
            setStatus("");
          }}
          keyExtractor={(reg) => String(reg.id)}
          renderRow={(reg) => (
            <>
              <td className="px-3 py-2 whitespace-nowrap">
                <p className="font-medium text-[oklch(var(--color-ink))]">{reg.source_system === "TUDI" ? t("earthGods.title") : reg.source_system}</p>
                {externalReference(reg) && <p className="text-xs text-[oklch(var(--color-ink-subtle))]">
                  {/* IdentifierChip, not dead text. This one is a genuine
                      exception to clauses 1-2 and is registered as such in
                      IDENTIFIER_POLICY_EXCEPTIONS — an external system's
                      reference IS the content of a sync row. Clause 3 is
                      not waivable though: a reference you cannot paste back
                      into the source system is a decoration, not a trace. */}
                  {t("death_sync.reference")}:{" "}
                  <IdentifierChip
                    id={externalReference(reg)}
                    variant="inline"
                  />
                </p>}
                {(reg.error_code || reg.error_message) && (
                  <div className="max-w-80 whitespace-normal text-xs">
                    {/* 补足 C15:出错是冷玫红「✕ 原因」。原因是译名,原码在 title 里;
                        服务端的原文只在说得更多时另起一行(`FailureDetail`)。 */}
                    <p className="text-[oklch(var(--color-danger))]">
                      <span aria-hidden="true">✕ </span>
                      <DomainEnum namespace="death_sync.error" value={reg.error_code} />
                    </p>
                    <FailureDetail reg={reg} />
                    {reg.status === "FAILED" && <FailureNextStep reg={reg} />}
                  </div>
                )}
                {reg.retry_count > 0 && (
                  <p className="text-xs text-[oklch(var(--color-ink-subtle))]">
                    {t("death_sync.retry.count", { count: String(reg.retry_count), max: String(reg.max_retries) })}
                  </p>
                )}
              </td>
              <td className="px-3 py-2 font-mono text-xs whitespace-nowrap text-[oklch(var(--color-ink-muted))]">
                {formatListDate(reg.request_timestamp, locale)}
              </td>
              <td className="px-3 py-2 text-right font-mono text-xs tabular-nums text-[oklch(var(--color-ink-muted))]">
                {/* `!= null`,不是真值判断:`processing_duration_ms` 是 `number | null`,
                    0 ms 是一个值,照常显示;只有 null 才是「未记录」。 */}
                {reg.processing_duration_ms != null ? `${reg.processing_duration_ms}ms` : <MissingValue kind="unrecorded" />}
              </td>
              <td className="px-3 py-2 whitespace-nowrap">
                <StatusBadge namespace="death_sync.status" value={reg.status} tone={STATUS_TONES[reg.status] ?? "neutral"} />
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                {canRetry(reg) && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setRetrying(reg)}>
                    {t("death_sync.retry.action")}
                  </Button>
                )}
              </td>
            </>
          )}
          page={page}
          totalPages={Math.max(1, Math.ceil((data?.count ?? 0) / PAGE_SIZE))}
          totalCount={data?.count ?? 0}
          onPageChange={setPage}
        />
        <ConfirmDialog
          isOpen={retrying !== null}
          title={t("death_sync.retry.confirm_title")}
          message={t("death_sync.retry.confirm_message")}
          confirmText={t("death_sync.retry.action")}
          confirmLoading={retry.isPending}
          onConfirm={() => retrying && retry.mutate(retrying.id)}
          onCancel={() => setRetrying(null)}
        />
    </PageShell>
  );
}
