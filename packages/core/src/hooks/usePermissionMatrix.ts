"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  permApi,
  type MatrixChange,
  type MatrixChangesResult,
  type PermissionImportDocument,
  type RoleCopyPayload,
  type RoleDeleteRefusal,
} from "../api/index";
import { permKeys } from "../query_keys";

/**
 * The permissions page's server calls (backend/apps/perm/matrix.py).
 *
 * A matrix save invalidates the grants of every role a *saved* cell belongs
 * to, and the role list (versions and `permission_count` moved). Roles whose
 * cells were all refused or failed are left alone: their server state did not
 * change, and refetching them would only discard the operator's unsaved ticks
 * in the page's local state for nothing.
 */

/**
 * The role table. One key for every screen that reads it (permissions page, the users page and its
 * dialogs, the menu form), so a role created / renamed / deleted on the permissions page refreshes
 * them all — the users screens used to read it under a second key nothing invalidated.
 * Names are what most screens want, so ten minutes; the permissions page shows the member counts, which user
 * edits move, and passes a shorter `staleTime`.
 */
export function useRoles(options: { enabled?: boolean; staleTime?: number } = {}) {
  return useQuery({
    queryKey: permKeys.roles,
    queryFn: async () => (await permApi.roles.list()).data,
    staleTime: 10 * 60_000,
    gcTime: 30 * 60_000,
    ...options,
  });
}

/** `"ROLE:permission_id"` — how the page addresses a matrix cell. */
export function matrixCellKey(role: string, permissionId: number): string {
  return `${role}:${permissionId}`;
}

export interface MatrixSaveSummary {
  saved: number;
  failed: number;
  refused: number;
  unchanged: number;
  /** Cells that did not reach the table (refused or failed), for highlighting. */
  notSaved: Set<string>;
  /** Roles with at least one saved cell. */
  rolesChanged: string[];
}

/** 「已存 2 项，失败 1 项」 and where the failures are, from one response. */
export function summarizeMatrixSave(result: MatrixChangesResult): MatrixSaveSummary {
  const notSaved = new Set<string>();
  const rolesChanged = new Set<string>();
  for (const r of result.results) {
    if (r.status === "refused" || r.status === "failed") notSaved.add(matrixCellKey(r.role, r.permission_id));
    if (r.status === "saved") rolesChanged.add(r.role);
  }
  return {
    saved: result.saved,
    failed: result.failed,
    refused: result.refused,
    unchanged: result.unchanged,
    notSaved,
    rolesChanged: [...rolesChanged].sort(),
  };
}

export function useApplyMatrixChanges() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: {
      changes: MatrixChange[];
      expectedVersions?: Record<string, number>;
      acknowledgeConflicts?: boolean;
    }) =>
      (
        await (vars.acknowledgeConflicts
          ? permApi.applyChanges(vars.changes, vars.expectedVersions, true)
          : permApi.applyChanges(vars.changes, vars.expectedVersions))
      ).data,
    onSuccess: (result) => {
      const { rolesChanged } = summarizeMatrixSave(result);
      if (rolesChanged.length === 0) return;
      queryClient.invalidateQueries({ queryKey: permKeys.roles });
      // One query holds every role's grants, so a save refetches it once, not once per changed role.
      queryClient.invalidateQueries({ queryKey: permKeys.allRolePermissions });
    },
  });
}

/** Read-only, but on demand (before a save), so a mutation rather than a query. */
export function useMatrixImpact() {
  return useMutation({
    mutationFn: async (changes: MatrixChange[]) => (await permApi.impact(changes)).data,
  });
}

export function useCopyRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { sourceId: number; data: RoleCopyPayload }) =>
      (await permApi.roles.copy(vars.sourceId, vars.data)).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: permKeys.roles }),
  });
}

/**
 * The typed refusal of a failed delete, or null when the error is something
 * else (network, 404, 403). A refusal is 400 with a `code`.
 */
export function roleDeleteRefusal(error: unknown): RoleDeleteRefusal | null {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  const data = response?.data as Partial<RoleDeleteRefusal> | undefined;
  if (response?.status !== 400 || !data || typeof data.code !== "string" || (data.code as string) === "invalid") return null;
  return data as RoleDeleteRefusal;
}

export function useDeleteRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: number) => {
      await permApi.roles.delete(id);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: permKeys.roles }),
  });
}

/** 导出全部权限配置:拿到 JSON blob,存成文件由调用方(平台层)负责。 */
export function useExportPermissionConfig() {
  return useMutation({
    mutationFn: async () => (await permApi.exportConfig()).data,
  });
}

/**
 * 导入权限配置(`overwrite` 默认 false = 只合并)。`dryRun` 为真时是预演:后端回滚,
 * 什么都没变,所以不失效缓存。真导入改了权限定义、角色与授权,三组缓存一并失效。
 */
export function useImportPermissionConfig() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      document,
      dryRun,
      overwrite = false,
    }: {
      document: PermissionImportDocument;
      dryRun: boolean;
      overwrite?: boolean;
    }) => (await permApi.importConfig(document, dryRun, overwrite)).data,
    onSuccess: (_data, { dryRun }) => {
      if (dryRun) return;
      queryClient.invalidateQueries({ queryKey: permKeys.permissions });
      queryClient.invalidateQueries({ queryKey: permKeys.roles });
      queryClient.invalidateQueries({ queryKey: permKeys.allRolePermissions });
    },
  });
}
