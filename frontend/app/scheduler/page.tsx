"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { runTopLine } from "@/lib/topLine";
import { ChevronDown, RefreshCw } from "lucide-react";
import type { ScheduledJob } from "@soulledger/core/api";
import { responseCode } from "@soulledger/core/api/client";
import { schedulerKeys } from "@soulledger/core/query_keys";
import {
  classifySchedulerError,
  useRebuildSchedules,
  useRunScheduledJob,
  useScheduledJobs,
  useUpdateScheduledJob,
} from "@soulledger/core/hooks/useScheduler";
import { tenantLabel } from "@/src/lib/domainNames";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { useToast } from "@/src/contexts/ToastContext";
import { useWebSocket } from "@/src/contexts/WebSocketContext";
import type { SchedulerEventPayload } from "@/lib/events/event_registry";
import { usePermissions } from "@/src/hooks/usePermissions";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { Collapse } from "@/src/components/ui/Collapse";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { FilterChipToggle } from "@/src/components/ui/FilterChip";
import { QueryError } from "@/src/components/ui/PageError";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { ListSkeleton } from "@/components/ui/skeleton";
import { JOB_GRID, JOB_ROW_GRID, SchedulerJobRow, useJobName } from "@/src/components/scheduler/SchedulerJobRow";
import { ScheduleEditorModal } from "@/src/components/scheduler/ScheduleEditorModal";
import { TaskRunsDrawer } from "@/src/components/scheduler/TaskRunsDrawer";
import { SystemStatusPanel } from "@/src/components/scheduler/SystemStatusPanel";
import { RunHistoryPanel } from "@/src/components/scheduler/RunHistoryPanel";
import { TAB_BASE, TAB_OFF, TAB_ON } from "@/src/lib/tabClasses";
import { useRememberedFilters } from "@/src/lib/rememberedFilters";
import { JOB_FILTERS, groupJobs, matchesFilter, type JobFilter } from "@/src/components/scheduler/schedulerView";

const SCHEDULER_FILTERS_KEY = "soulledger.scheduler.filters";

function SchedulerPageContent() {
  const { t } = useI18n();
  usePlaque({ hall: useHall(t("plaque.office.rules")) });
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const { isConnected, subscribe } = useWebSocket();
  // Codenames, not role names: `scheduler.manage` can be granted to any role
  // in the permission matrix. `isSystemAdmin` is only for rebuild, which the backend
  // refuses to anyone but SYSTEM_ADMIN (views.py `rebuild`; a civilization ADMIN too, stage 1A) — a hall-bound ADMIN got the button and a 403 (P-07).
  const { hasPermission, isAdmin, isSystemAdmin } = usePermissions();
  const canManage = hasPermission("scheduler.manage");
  const jobName = useJobName();

  const jobs = useScheduledJobs({ realtimeConnected: isConnected });
  const update = useUpdateScheduledJob();
  const run = useRunScheduledJob();
  const rebuild = useRebuildSchedules();

  const query = useSearchParams();
  const [tab, setTab] = useState<"jobs" | "history" | "system">(isSystemAdmin && query.get("tab") === "system" ? "system" : "jobs");
  const [filter, setFilter] = useState<JobFilter>("all");
  // 筛选签记在本浏览器;「全部」就是没有记。所在的页签(任务 / 历史)不记。
  useRememberedFilters(SCHEDULER_FILTERS_KEY, ["filter"] as const, { filter: filter === "all" ? "" : filter }, (saved) => {
    if (saved.filter && (JOB_FILTERS as readonly string[]).includes(saved.filter)) setFilter(saved.filter as JobFilter);
  });
  /** 人点过的组:开还是收。没点过的走缺省:电脑全展开;手机只展开第一组(四十行全展开有十八屏长)。 */
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<ScheduledJob | null>(null);
  const [confirmRun, setConfirmRun] = useState<ScheduledJob | null>(null);
  const [runsFor, setRunsFor] = useState<ScheduledJob | null>(null);
  const [confirmRebuild, setConfirmRebuild] = useState(false);

  const all = useMemo(() => jobs.data ?? [], [jobs.data]);
  const groups = useMemo(() => groupJobs(all.filter((job) => matchesFilter(job, filter))), [all, filter]);
  // 故障通知点进来(`?job=`):直接打开那条任务的执行记录。只在数据第一次到时看一次,关掉不会再弹。
  const linkedJob = query.get("job");
  const [opened, setOpened] = useState(false);
  if (linkedJob && !opened && jobs.data) {
    setOpened(true);
    setRunsFor(jobs.data.find((job) => String(job.id) === linkedJob) ?? null);
  }

  // One toast per run that reaches FAILURE or LOST, while this page is open
  // (user decision 2026-09-20). Every other status stays refresh-only — the
  // registry's `handleSchedulerEvent` does the refresh, silently, everywhere.
  // Off RUN_UPDATED rather than the SCHEDULER_RUN_FAILED EventType: GLOBAL
  // runs never emit the latter, and the ADMINs watching this page own them.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.domain !== "scheduler" || event.event !== "SCHEDULER_RUN_UPDATED") return;
        const payload = event as SchedulerEventPayload;
        const status = payload.status;
        if (status !== "FAILURE" && status !== "LOST") return;
        const row = queryClient.getQueryData<ScheduledJob[]>(schedulerKeys.jobs)?.find((j) => j.id === payload.job_id);
        const job = row ? jobName(row) : (payload.task_name ?? "");
        showToast(t(status === "LOST" ? "scheduler.realtime.run_lost" : "scheduler.realtime.run_failed", { job }), "error");
      }),
    [subscribe, queryClient, jobName, showToast, t]
  );

  const toggle = (job: ScheduledJob) =>
    update.mutate(
      { id: job.id, data: { enabled: !job.enabled } },
      {
        onSuccess: (row) => showToast(row.enabled ? t("scheduler.toggle.enabled") : t("scheduler.toggle.disabled"), "success"),
        onError: (error) =>
          showToast(t(responseCode(error) === "critical_job" ? "scheduler.toggle.critical" : "scheduler.toggle.failed"), "error"),
      }
    );

  const runNow = async (job: ScheduledJob) => {
    try {
      await run.mutateAsync(job.id);
      showToast(t("scheduler.run.queued"), "success");
    } catch (error) {
      const failure = classifySchedulerError(error);
      if (failure.kind === "locked") {
        showToast(t("scheduler.run.locked"), "error");
        // The lock means a run exists that this page may not be showing yet.
        void queryClient.invalidateQueries({ queryKey: schedulerKeys.all });
      } else if (failure.kind === "enqueue_failed") {
        showToast(t("scheduler.run.enqueue_failed"), "error");
      } else {
        showToast(t("scheduler.run.failed"), "error");
      }
    } finally {
      setConfirmRun(null);
    }
  };

  const doRebuild = async () => {
    try {
      const stats = await rebuild.mutateAsync();
      showToast(
        t("scheduler.rebuild_done", {
          created: String(stats.created),
          updated: String(stats.updated),
          removed: String(stats.removed),
          legacy_removed: String(stats.legacy_removed),
        }),
        "success"
      );
    } catch {
      showToast(t("scheduler.rebuild_failed"), "error");
    } finally {
      setConfirmRebuild(false);
    }
  };

  const title = (
    <>
      {t("scheduler.title")}
      <MenuGloss path="/scheduler" />
    </>
  );

  const actions = (
    <div className="flex flex-wrap gap-2">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => { runTopLine(); void queryClient.invalidateQueries({ queryKey: schedulerKeys.all }); }}
        aria-busy={jobs.isFetching}
      >
        <RefreshCw aria-hidden="true" className="w-4 h-4 mr-1 inline" />
        {t("scheduler.refresh")}
      </Button>
      {isSystemAdmin && canManage && (
        <Button type="button" variant="warning" size="sm" onClick={() => setConfirmRebuild(true)}>
          {t("scheduler.rebuild")}
        </Button>
      )}
    </div>
  );

  // aria-pressed, not role="tab": see the note on the same bar in app/notifications/page.tsx.
  const tabs = (
    <>
      {(isSystemAdmin ? (["jobs", "history", "system"] as const) : (["jobs", "history"] as const)).map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={tab === value}
          onClick={() => setTab(value)}
          className={`${TAB_BASE} ${tab === value ? TAB_ON : TAB_OFF}`}
        >
          {t(`scheduler.tabs.${value}`)}
        </button>
      ))}
    </>
  );

  const filters = (
    <div role="group" aria-label={t("scheduler.filters.label")} className="flex shrink-0 gap-2 [&>*]:shrink-0">
      {/* 筛选签(规范 v1 §2)。单选:按下一枚即换成它,再按一下回到「全部」。 */}
      {JOB_FILTERS.map((value) => (
        <FilterChipToggle
          key={value}
          pressed={filter === value}
          onPressedChange={(pressed) => setFilter(pressed ? value : "all")}
        >
          {t(`scheduler.filters.${value}`)}
        </FilterChipToggle>
      ))}
    </div>
  );

  // Three states that must not read alike: the request failed, nothing is
  // registered, and the filter hides everything. A failed poll AFTER data
  // arrived keeps the rows — `isError` alone would blank a working page for
  // one dropped request.
  const failed = jobs.isError && !jobs.data;
  const empty = failed ? (
    <QueryError onRetry={() => jobs.refetch()} error={jobs.error} />
  ) : all.length === 0 ? (
    <EmptyState title={t("scheduler.empty.no_jobs")} reason={t("scheduler.empty.no_jobs_reason")} />
  ) : (
    <EmptyState
      title={t("scheduler.empty.no_match")}
      action={
        <Button type="button" size="sm" variant="secondary" onClick={() => setFilter("all")}>
          {t("scheduler.filters.all")}
        </Button>
      }
    />
  );

  // 组只在数据到了之后才画,那时一定在浏览器里。
  const narrow = typeof window !== "undefined" && !!window.matchMedia?.("(max-width: 767px)")?.matches;

  return (
    <PageShell
      variant="full"
      title={title}
      subtitle={canManage ? t("scheduler.subtitle") : `${t("scheduler.subtitle")} · ${t("scheduler.manage_hint")}`}
      actions={actions}
      tabs={tabs}
      filters={tab === "jobs" ? filters : undefined}
      isLoading={jobs.isLoading}
      skeleton={<ListSkeleton count={4} />}
      isEmpty={tab === "jobs" && (failed || groups.length === 0)}
      empty={empty}
    >
      {tab === "system" ? (
        <SystemStatusPanel />
      ) : tab === "history" ? (
        <RunHistoryPanel jobs={all} jobName={jobName} showTenant={isAdmin} realtimeConnected={isConnected} />
      ) : (
        <div className="space-y-6">
          {groups.map((group, i) => {
            const open = chosen[group.key] ?? (i === 0 || !narrow);
            const bodyId = `scheduler-group-${group.key.replace(/[^\w-]/g, "_")}`;
            return (
              <section
                key={group.key}
                className="border-t border-[oklch(var(--color-block))]"
                data-group={group.key}
              >
                {/* 节首吸顶(Design 第三批):收起时节首不动,下面的节往上收。 */}
                <h2 className="sticky top-(--below-band) z-sticky bg-[oklch(var(--color-canvas))] text-2xs uppercase text-[oklch(var(--color-ink-muted))]">
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={bodyId}
                    onClick={() => setChosen((current) => ({ ...current, [group.key]: !open }))}
                    className="flex w-full items-center justify-between gap-2 px-3 py-3 pointer-coarse:min-h-11 text-left hover:bg-[oklch(var(--color-surface-2))] transition-colors"
                  >
                    <span className="min-w-0 break-words">
                      {group.tenantCode === null ? t("scheduler.groups.global") : tenantLabel(t, { code: group.tenantCode })}
                      {" · "}
                      {t("scheduler.groups.count", { count: String(group.jobs.length) })}
                    </span>
                    <ChevronDown aria-hidden="true" className={`w-4 h-4 shrink-0 transition-transform duration-fast ease-standard ${open ? "" : "-rotate-90"}`} />
                  </button>
                </h2>
                <Collapse open={open} id={bodyId} rows={group.jobs.length}>
                  <div className={JOB_GRID}>
                    <div
                      aria-hidden="true"
                      className={`hidden px-4 py-2 font-mono text-2xs text-[oklch(var(--color-ink-subtle))] border-b border-[oklch(var(--color-block))] ${JOB_ROW_GRID}`}
                    >
                      <span />
                      <span>{t("scheduler.fields.schedule")}</span>
                      <span>{t("scheduler.fields.last_run")}</span>
                      <span>{t("scheduler.fields.next_run")}</span>
                      <span />
                    </div>
                    <ul className="lg:col-span-full lg:grid lg:grid-cols-subgrid">
                      {group.jobs.map((job) => (
                        <SchedulerJobRow
                          key={job.id}
                          job={job}
                          canManage={canManage}
                          isSystemAdmin={isSystemAdmin}
                          togglePending={update.isPending && update.variables?.id === job.id}
                          onToggle={toggle}
                          onRun={setConfirmRun}
                          onEdit={setEditing}
                          onShowRuns={setRunsFor}
                        />
                      ))}
                    </ul>
                  </div>
                </Collapse>
              </section>
            );
          })}
        </div>
      )}

      {editing && <ScheduleEditorModal key={editing.id} job={editing} jobName={jobName(editing)} onClose={() => setEditing(null)} />}

      {runsFor && (
        <TaskRunsDrawer job={runsFor} jobName={jobName(runsFor)} realtimeConnected={isConnected} onClose={() => setRunsFor(null)} />
      )}

      <ConfirmDialog
        isOpen={confirmRun !== null}
        title={t("scheduler.run.confirm_title")}
        message={confirmRun ? t("scheduler.run.confirm_message", { job: jobName(confirmRun) }) : ""}
        confirmText={t("scheduler.actions.run_now")}
        variant="info"
        confirmLoading={run.isPending}
        onCancel={() => setConfirmRun(null)}
        onConfirm={() => confirmRun && void runNow(confirmRun)}
      />

      <ConfirmDialog
        isOpen={confirmRebuild}
        title={t("scheduler.rebuild_confirm_title")}
        message={t("scheduler.rebuild_confirm_message")}
        confirmText={t("scheduler.rebuild")}
        variant="warning"
        confirmLoading={rebuild.isPending}
        onCancel={() => setConfirmRebuild(false)}
        onConfirm={() => void doRebuild()}
      />
    </PageShell>
  );
}

export default function SchedulerPage() {
  return (
    <RequirePermission permissions="scheduler.read" fallback={<PermissionDenied />}>
      {/* `?job=`: useSearchParams needs a Suspense boundary under the App Router build. */}
      <Suspense fallback={null}>
        <SchedulerPageContent />
      </Suspense>
    </RequirePermission>
  );
}
