"use client";

import type { SystemStatus } from "@soulledger/core/api/scheduler";
import { useSystemStatus } from "@soulledger/core/hooks/useScheduler";
import { useI18n } from "@/src/contexts/I18nContext";
import { Meter } from "@/src/components/ui/Meter";
import { QueryError } from "@/src/components/ui/PageError";
import { ListSkeleton } from "@/components/ui/skeleton";
import { MONO, MUTED, SUBTLE, Section, count } from "@/src/components/assist-admin/parts";

const QUEUE_LABELS: Record<string, string> = {
  celery: "scheduler.system.queue_celery",
  outbound: "scheduler.system.queue_outbound",
  batch: "scheduler.system.queue_batch",
};
const SERVICE_LABELS: Record<NonNullable<SystemStatus["outbound"]>[number]["service"], string> = {
  expo: "scheduler.system.service_expo",
  gotenberg: "scheduler.system.service_gotenberg",
  matrix: "scheduler.system.service_matrix",
  webhook: "scheduler.system.service_webhook",
  ops_alert: "scheduler.system.service_ops_alert",
  assistant: "scheduler.system.service_assistant",
  embedding: "scheduler.system.service_embedding",
  price_list: "scheduler.system.service_price_list",
  smtp: "scheduler.system.service_smtp",
};
const mb = (bytes: number) => count(Math.round(bytes / 1024 / 1024));

/** 定时任务 · 系统状态 (SYSTEM_ADMIN). The same numbers and thresholds as the alerts
 *  (backend/apps/scheduler/system_status.py); a source that did not answer says so and never reads as 0. */
export function SystemStatusPanel() {
  const { t } = useI18n();
  const status = useSystemStatus();
  if (status.isLoading) return <ListSkeleton count={4} />;
  if (!status.data) return <QueryError onRetry={() => status.refetch()} error={status.error} />;
  return (
    <div data-testid="system-status">
      <p className={SUBTLE}>{t("scheduler.system.refresh_note")}</p>
      <div className="grid gap-x-12 lg:grid-cols-2">
        <Waiting status={status.data} />
        <Memory status={status.data} />
      </div>
      <Outbound status={status.data} />
      <Requests status={status.data} />
    </div>
  );
}

function Over() {
  const { t } = useI18n();
  return <span className="ml-2 font-sans text-xs text-[oklch(var(--color-danger))]">{t("scheduler.system.over")}</span>;
}

function Waiting({ status }: { status: SystemStatus }) {
  const { t } = useI18n();
  const rows = [
    ...(status.queues ?? []).map((q) => ({
      key: q.name,
      label: QUEUE_LABELS[q.name] ? t(QUEUE_LABELS[q.name]) : q.name,
      n: q.waiting,
      over: q.waiting >= status.thresholds.queue_waiting,
    })),
    { key: "webhooks", label: t("scheduler.system.webhooks"), n: status.webhooks_pending, over: false },
    { key: "pushes", label: t("scheduler.system.pushes"), n: status.pushes_unsent, over: false },
    { key: "overdue", label: t("scheduler.system.overdue"), n: status.overdue_jobs, over: status.overdue_jobs > 0 },
  ];
  return (
    <Section title={t("scheduler.system.queues")} id="system-waiting">
      {status.queues === null && <p role="alert" className="mb-2 text-sm">{t("scheduler.system.no_answer")}</p>}
      <dl className="text-sm">
        {rows.map((row) => (
          <div key={row.key} data-row={row.key} className="flex items-baseline justify-between gap-4 py-1">
            <dt className={`min-w-0 ${MUTED}`}>{row.label}</dt>
            <dd className={`shrink-0 ${MONO}`}>
              {t("scheduler.system.waiting", { count: count(row.n) })}
              {row.over && <Over />}
            </dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

function Memory({ status }: { status: SystemStatus }) {
  const { t } = useI18n();
  const redis = status.redis;
  const over = (redis?.percent ?? 0) >= status.thresholds.redis_percent;
  return (
    <Section title={t("scheduler.system.redis")} id="system-redis">
      {redis === null ? (
        <p role="alert" className="text-sm">{t("scheduler.system.no_answer")}</p>
      ) : (
        <>
          <p className={`text-sm ${MONO}`}>
            {redis.percent === null
              ? t("scheduler.system.redis_unlimited", { used: mb(redis.used) })
              : t("scheduler.system.redis_used", { used: mb(redis.used), limit: mb(redis.limit) })}
            {over && <Over />}
          </p>
          {redis.percent !== null && <Meter ratio={redis.percent / 100} alarm className="mt-2 block h-2 w-full" />}
        </>
      )}
    </Section>
  );
}

function Outbound({ status }: { status: SystemStatus }) {
  const { t } = useI18n();
  return (
    <Section title={t("scheduler.system.outbound")} id="system-outbound">
      {status.outbound === null ? (
        <p role="alert" className="text-sm">{t("scheduler.system.no_answer")}</p>
      ) : (
        <dl className="gap-x-12 text-sm lg:columns-2">
          {status.outbound.map((row) => (
            <div key={row.service} data-row={row.service} className="flex break-inside-avoid items-baseline justify-between gap-4 py-1">
              <dt className={`min-w-0 ${MUTED}`}>{t(SERVICE_LABELS[row.service])}</dt>
              <dd className={`shrink-0 ${MONO}`}>
                {t("scheduler.system.outbound_counts", { calls: count(row.calls), failures: count(row.failures) })}
                {row.over && <Over />}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Section>
  );
}

function Requests({ status }: { status: SystemStatus }) {
  const { t, formatDateTime } = useI18n();
  const hours = status.requests;
  if (hours === null) {
    return (
      <Section title={t("scheduler.system.requests")} id="system-requests">
        <p role="alert" className="text-sm">{t("scheduler.system.no_answer")}</p>
      </Section>
    );
  }
  const sum = (key: "total" | "errors" | "slow") => hours.reduce((n, h) => n + h[key], 0);
  const most = Math.max(1, ...hours.map((h) => h.total));
  return (
    <Section title={t("scheduler.system.requests")} id="system-requests">
      <p className="text-sm">
        {t("scheduler.system.requests_sum", {
          total: count(sum("total")), errors: count(sum("errors")), slow: count(sum("slow")), ms: String(status.thresholds.slow_ms),
        })}
      </p>
      {/* The sentence above says the totals; the bars only show when. */}
      <div aria-hidden="true" className="mt-3 flex h-24 items-end gap-px border-b border-[oklch(var(--color-line))]">
        {hours.map((h) => (
          <div
            key={h.hour}
            data-hour={h.hour}
            title={`${formatDateTime(h.hour)} · ${t("scheduler.system.total")} ${count(h.total)} · ${t("scheduler.system.errors")} ${count(h.errors)} · ${t("scheduler.system.slow")} ${count(h.slow)}`}
            className="flex h-full min-w-0 flex-1 flex-col justify-end"
          >
            <span className="bg-[oklch(var(--color-danger))]" style={{ height: `${(100 * h.errors) / most}%` }} />
            <span className="bg-[oklch(var(--color-ink-muted))]" style={{ height: `${(100 * (h.total - h.errors)) / most}%` }} />
          </div>
        ))}
      </div>
      <div aria-hidden="true" className={`mt-1 flex justify-between ${SUBTLE} ${MONO}`}>
        <span>{formatDateTime(hours[0].hour)}</span>
        <span>{formatDateTime(hours[hours.length - 1].hour)}</span>
      </div>
    </Section>
  );
}
