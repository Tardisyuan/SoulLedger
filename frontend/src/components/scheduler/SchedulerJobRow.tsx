"use client";

import { useCallback } from "react";
import type { ScheduledJob } from "@soulledger/core/api";
import { joinCron, presetFromCron } from "@soulledger/core/domain/cron";
import { useI18n } from "@/src/contexts/I18nContext";
import { Badge } from "@/src/components/ui/Badge";
import { Button } from "@/src/components/ui/Button";
import { Switch } from "@/src/components/ui/Switch";
import { DomainEnum, MissingValue } from "@/src/components/ui/DomainValue";
import { durationParts, jobCron, runStatusBadgeClass, runStatusGlyph } from "./schedulerView";
import { pad2, formatListDate } from "@soulledger/core/domain/dates";

export const JOB_DESCRIPTION_NAMESPACE = "scheduler.jobs";

/**
 * `description_key` arrives as a full bundle path (`scheduler.jobs.x`). Split
 * so `<DomainEnum>` resolves it: a known key renders its copy, an unknown one
 * renders "unrecognized" with the raw key in `title` — never swallowed, never
 * the dotted path as text.
 */
export function jobDescriptionMember(job: ScheduledJob): string {
  const prefix = `${JOB_DESCRIPTION_NAMESPACE}.`;
  return job.description_key.startsWith(prefix) ? job.description_key.slice(prefix.length) : job.description_key;
}

export function useJobName() {
  const { t } = useI18n();
  // Stable per `t`: the page's realtime subscription lists it as a dependency.
  return useCallback(
    (job: ScheduledJob) => {
      const key = job.description_key;
      const translated = key ? t(key) : key;
      // Used where a string is needed (dialog titles). Falls back to the task
      // name, which is what an operator would grep for, never to the dotted key.
      return translated && translated !== key ? translated : job.task_name;
    },
    [t]
  );
}

/** The one grid of a group, md and up. The header and every row are subgrids of it: the `auto` action column is as wide
 *  as the widest row's buttons, so a header that sized its own tracks (an empty last cell) stood off its columns. */
export const JOB_GRID = "lg:grid lg:grid-cols-[minmax(0,2.2fr)_minmax(0,1.6fr)_minmax(0,1.4fr)_minmax(0,1.2fr)_auto] lg:gap-x-4";
export const JOB_ROW_GRID = "lg:col-span-full lg:grid lg:grid-cols-subgrid lg:items-center";

interface Props {
  job: ScheduledJob;
  canManage: boolean;
  /** Only SYSTEM_ADMIN may switch a critical task off or change its schedule; switching it back on is any manager's. */
  isSystemAdmin: boolean;
  onToggle: (job: ScheduledJob) => void;
  onRun: (job: ScheduledJob) => void;
  onEdit: (job: ScheduledJob) => void;
  onShowRuns: (job: ScheduledJob) => void;
  togglePending: boolean;
}

/**
 * One job. A card below `md` (label above each value, stacked) and a grid row
 * from `md` up (labels become the shared column header). No table: a table
 * cannot become a card at 393px without either horizontal scroll or a second
 * copy of the markup.
 */
export function SchedulerJobRow({ job, canManage, isSystemAdmin, onToggle, onRun, onEdit, onShowRuns, togglePending }: Props) {
  const { t, formatDateTime, locale } = useI18n();
  const cron = jobCron(job);
  const preset = cron ? presetFromCron(cron) : null;
  const readable =
    preset === null
      ? null
      : preset.kind === "every_n_minutes"
        ? t("scheduler.readable.every_n_minutes", { interval: String(preset.interval) })
        : preset.kind === "hourly"
          ? t("scheduler.readable.hourly", { minute: pad2(preset.minute) })
          : preset.kind === "daily"
            ? t("scheduler.readable.daily", { time: `${pad2(preset.hour)}:${pad2(preset.minute)}` })
            : preset.kind === "weekly"
              ? t("scheduler.readable.weekly", {
                  weekday: t(`scheduler.editor.weekdays.${preset.weekday}`),
                  time: `${pad2(preset.hour)}:${pad2(preset.minute)}`,
                })
              : t("scheduler.editor.presets.custom");
  const jobName = useJobName();
  const reserved = job.critical && !isSystemAdmin;
  const last = job.last_run;
  const lastDuration = last?.duration_ms == null ? null : durationParts(last.duration_ms);
  const label = "lg:hidden text-2xs uppercase text-[oklch(var(--color-ink-subtle))]";

  return (
    // A disabled job is not dimmed: opacity 0.75 took its text under WCAG AA (ink-muted 3.8:1 light, faint 3.9:1 dark,
    // rendered-contrast.spec). The ○ 停用 tag below says it.
    <li
      className={`px-1 py-3 lg:px-4 lg:py-2 max-lg:grid max-lg:grid-cols-3 max-lg:gap-x-3 max-lg:gap-y-2 border-b border-[oklch(var(--color-rule))] ${JOB_ROW_GRID}`}
      data-job-id={job.id}
    >
      <div className="min-w-0 space-y-1 max-lg:col-span-full">
        <h3 className="text-sm font-medium text-[oklch(var(--color-ink))] break-words">
          <DomainEnum namespace={JOB_DESCRIPTION_NAMESPACE} value={jobDescriptionMember(job)} />
        </h3>
        <p className="font-mono text-xs text-[oklch(var(--color-ink-subtle))] break-all" title={job.periodic_task_name}>
          {job.periodic_task_name}
        </p>
        <div className="flex flex-wrap gap-1">
          {!job.enabled && <Badge tone="neutral" glyph="○">{t("scheduler.flags.disabled")}</Badge>}
          {canManage && reserved && <Badge tone="neutral" glyph="·">{t("scheduler.flags.critical")}</Badge>}
          {job.overdue && (
            <Badge
              tone="warning"
              glyph="◐"
              title={job.expected_at ? t("scheduler.flags.overdue_detail", { time: formatDateTime(job.expected_at) }) : undefined}
            >
              {t("scheduler.flags.overdue")}
            </Badge>
          )}
          {job.consecutive_failures > 0 && (
            <Badge tone="error" glyph="!">{t("scheduler.flags.failures", { count: String(job.consecutive_failures) })}</Badge>
          )}
        </div>
      </div>

      <div className="min-w-0">
        <p className={label}>{t("scheduler.fields.schedule")}</p>
        <p className="text-sm text-[oklch(var(--color-ink))]">{readable ?? <MissingValue kind="unrecorded" />}</p>
        <p className="font-mono text-xs text-[oklch(var(--color-ink-muted))] break-words">
          {cron ? joinCron(cron) : null} · <span className="max-lg:inline-block" title={t("scheduler.fields.timezone")}>{job.timezone}</span>
        </p>
      </div>

      <div className="min-w-0">
        <p className={label}>{t("scheduler.fields.last_run")}</p>
        {last ? (
          <>
            <RunStatusBadge status={last.status} />
            <p className="font-mono text-xs text-[oklch(var(--color-ink-muted))]">
              {formatListDate(last.started_at ?? last.queued_at, locale)}
              {lastDuration && ` · ${t(lastDuration.key, { value: lastDuration.value })}`}
            </p>
          </>
        ) : (
          <MissingValue kind="unrecorded" reason={t("scheduler.flags.never_run")} />
        )}
      </div>

      <div className="min-w-0">
        <p className={label}>{t("scheduler.fields.next_run")}</p>
        <p className="font-mono text-xs text-[oklch(var(--color-ink))]">
          {job.next_run_at ? (
            formatListDate(job.next_run_at, locale)
          ) : (
            <MissingValue kind={job.enabled ? "unrecorded" : "inapplicable"} reason={job.enabled ? undefined : t("scheduler.flags.not_scheduled")} />
          )}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 max-lg:col-span-full lg:justify-end">
        {canManage && (
          <Switch
            checked={job.enabled}
            label={t("scheduler.actions.toggle", { job: jobName(job) })}
            disabled={togglePending || (reserved && job.enabled)}
            onChange={() => onToggle(job)}
          />
        )}
        {canManage && (
          <Button type="button" size="sm" variant="secondary" onClick={() => onRun(job)}>
            {t("scheduler.actions.run_now")}
          </Button>
        )}
        {canManage && (
          <Button type="button" size="sm" variant="ghost" disabled={reserved} onClick={() => onEdit(job)}>
            {t("scheduler.actions.edit")}
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={() => onShowRuns(job)}>
          {t("scheduler.actions.runs")}
        </Button>
      </div>
    </li>
  );
}

/** A run's status as a badge: glyph + translated text, raw member in `title` (spec v3: never colour alone). */
export function RunStatusBadge({ status }: { status: string }) {
  return (
    <span className={runStatusBadgeClass(status)} data-run-status-badge={status}>
      <span aria-hidden="true">{runStatusGlyph(status)}</span>
      <DomainEnum namespace="scheduler.status" value={status} />
    </span>
  );
}
