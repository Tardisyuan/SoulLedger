"use client";

import { useQuery } from "@tanstack/react-query";
import { authApi } from "@soulledger/core/api";
import { loginFailureLabel } from "@soulledger/core/domain/signInLabels";
import { useI18n } from "@/src/contexts/I18nContext";
import { Skeleton } from "@/components/ui/skeleton";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { StatusBadge } from "@/src/components/ui/StatusBadge";

/** 我最近的登录(DECISIONS 5-U6):成功与失败都列,不是自己的一眼认得出。审计日志多数官员打不开,所以在这里。 */
export function RecentLogins() {
  const { t, formatDateTime } = useI18n();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["profile", "logins"],
    queryFn: async () => (await authApi.recentLogins()).data,
  });
  return (
    <div data-testid="recent-logins" className="mt-4 max-w-[720px]">
      <h3 className="text-sm font-medium text-[oklch(var(--color-ink))]">{t("profile.logins.title")}</h3>
      {isLoading ? (
        <Skeleton className="mt-2 h-16 w-full" />
      ) : isError ? (
        <p role="alert" className="mt-2 text-sm text-[oklch(var(--color-danger))]">
          <span aria-hidden="true">✕ </span>
          {t("profile.logins.load_failed")}
        </p>
      ) : !data?.length ? (
        <p className="mt-2 text-sm text-[oklch(var(--color-ink-muted))]">{t("profile.logins.empty")}</p>
      ) : (
        <ul className="mt-2 flex flex-col">
          {data.map((row) => (
            <li key={row.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-[oklch(var(--color-line))] py-2 text-sm">
              <time dateTime={row.timestamp} className="font-mono text-xs text-[oklch(var(--color-ink-muted))]">{formatDateTime(row.timestamp)}</time>
              <StatusBadge namespace="audit.login_log.status" value={row.status} tone={row.status === "FAILED" ? "error" : "success"} />
              {row.failure_reason ? <span className="text-[oklch(var(--color-ink-muted))]">{loginFailureLabel(t, row.failure_reason)}</span> : null}
              <span className="ml-auto font-mono text-xs text-[oklch(var(--color-ink-muted))]" title={row.user_agent}>
                {row.ip_address || <MissingValue kind="unrecorded" />}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
