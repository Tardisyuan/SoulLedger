import { api } from "./client";
import type { components } from "./generated/schema";
import type { PaginatedResponse } from "./users";

/**
 * `/api/v1/scheduler/` — backend/apps/scheduler/{views,serializers}.py.
 *
 * The unions are spelled out rather than aliased from the generated schema;
 * `frontend/src/__tests__/enumsMatchTheSchema.test.ts` explains why and holds
 * each one equal to its schema component.
 */

export type TaskRunStatus = "PENDING" | "RUNNING" | "SUCCESS" | "FAILURE" | "RETRY" | "SKIPPED" | "LOST";

export type TaskRunTrigger = "SCHEDULE" | "MANUAL";

export type ScheduledJobScope = "TENANT" | "GLOBAL";

type Schemas = components["schemas"];

/** The run's two enums, as this module's unions (see the note above). */
type RunEnums = { readonly status: TaskRunStatus; readonly trigger: TaskRunTrigger };

/** TaskRunSummarySerializer — the `last_run` on a job row. */
export type TaskRunSummary = Omit<Schemas["TaskRunSummary"], keyof RunEnums> & RunEnums;

/** ScheduledJobSerializer. One row per (job, tenant); `tenant` null = GLOBAL. */
export type ScheduledJob = Omit<Schemas["ScheduledJob"], "scope" | "last_run"> & {
  readonly scope: ScheduledJobScope;
  readonly last_run: TaskRunSummary | null;
  /** 只有系统管理员能停用或改调度(403 `critical_job`):处置期满、审批超时、名额分配等。 */
  readonly critical: boolean;
};

/** TaskRunSerializer. `error` is truncated server-side (≤4000 chars, traceback tail); `tenant_code` /
 *  `tenant_display_name` are null for a global run. */
export type TaskRun = Omit<Schemas["TaskRun"], keyof RunEnums> & RunEnums;

/** PATCH body: any subset. There is no PUT. 400 is `{cron: [...]}` or `{timezone: [...]}`. */
export type ScheduledJobUpdate = Schemas["PatchedScheduledJobUpdate"];

export type RebuildResult = Schemas["RebuildResult"];

/** SystemStatusSerializer. null = that source did not answer. */
export type SystemStatus = Schemas["SystemStatus"];

export interface TaskRunFilters {
  job?: number;
  /** One status, or a comma list: `"FAILURE,LOST"`. */
  status?: string;
  tenant?: number;
  task_name?: string;
  trigger?: string;
  /** ISO datetimes, inclusive, on `queued_at`. */
  queued_after?: string;
  queued_before?: string;
  /** Case-insensitive match on task_name or error text. */
  search?: string;
  page?: number;
}

export const schedulerApi = {
  /** Not paginated: a bare array. */
  jobs: () => api.get<ScheduledJob[]>("/scheduler/jobs/"),
  updateJob: (id: number, data: ScheduledJobUpdate) => api.patch<ScheduledJob>(`/scheduler/jobs/${id}/`, data),
  /** 202 with a PENDING/MANUAL run; 409 while a run holds the lock; 503 when enqueue failed. */
  runJob: (id: number) => api.post<TaskRun>(`/scheduler/jobs/${id}/run/`),
  /** SYSTEM_ADMIN only (403 `system_admin_only` otherwise). */
  rebuild: () => api.post<RebuildResult>("/scheduler/jobs/rebuild/"),
  /** SYSTEM_ADMIN only, as `rebuild`. */
  systemStatus: () => api.get<SystemStatus>("/scheduler/jobs/system-status/"),
  runs: (params: TaskRunFilters) => api.get<PaginatedResponse<TaskRun>>("/scheduler/runs/", { params }),
};
