"use client";

import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { soulsApi, type SoulBatchRecycleRequest, type SoulInput } from "../api/index";
import { duplicateSoulsOf, soulBatchRecycleErrorOf } from "../api/souls";
import { isArchivableConflict, isResidingDeleteRefusal } from "../api/archive";
import { problemErrors } from "../api/problem";
import { responseCode, responseStatus } from "../api/client";
import { notify } from "../platform/index";
import { judgmentKeys, recycleBinKeys, soulKeys, statuteKeys } from "../query_keys";

// ── Souls ───────────────────────────────────────────────────────────

export function useSouls(params?: Record<string, string | number | undefined>) {
  return useQuery({
    queryKey: soulKeys.list(params),
    queryFn: async () => {
      const res = await soulsApi.list(params);
      return res.data;
    },
    // Keep the previous page rendered while the next one loads, so a page
    // turn or a filter change does not flash a skeleton over data that is
    // about to be replaced by more of the same. `useJudgmentQueue` was the
    // only list in the app doing this; every other one blanked.
    placeholderData: (previous) => previous,
    staleTime: 30_000, // 30s — reduce redundant API calls
  });
}

export function useSoul(id: string) {
  return useQuery({
    queryKey: soulKeys.detail(id),
    queryFn: async () => {
      const res = await soulsApi.get(id);
      return res.data;
    },
    enabled: !!id,
    staleTime: 30_000,
  });
}

export function useSoulLedger(id: string) {
  return useQuery({
    queryKey: soulKeys.ledger(id),
    queryFn: async () => {
      const res = await soulsApi.karma(id);
      return res.data;
    },
    enabled: !!id,
    staleTime: 30_000,
  });
}

// ── Mutations ───────────────────────────────────────────────────────

export function useCreateSoul() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: object) => soulsApi.create(data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: soulKeys.all });
      notify("souls.form.create_success", "success");
    },
    onError: (error) => {
      // 字段错误与「已有同名同生日的灵魂」由表单画(`SoulCreateModal`)。
      if (!isFieldValidationError(error) && !duplicateSoulsOf(error)) notify("souls.form.create_error", "error");
    },
  });
}

/** 400 校验问题(带 `errors`)= 后端按字段(或整份)说了哪里不对;表单把它画在字段下,不再弹通用 toast。
 *  状态取 HTTP 的,不取正文的 `status` 成员(`problemOf` 不要求它在)。 */
function isFieldValidationError(error: unknown): boolean {
  return responseStatus(error) === 400 && problemErrors(error).length > 0;
}

/** 功过记录写不进去时后端的稳定码(`apps/judgment/late_records.py`):表单与确认弹层自己说,不弹通用 toast。 */
export const RECORD_REFUSALS: readonly string[] = [
  "late_reason_required", "heart_already_weighed", "admitted_in_concluded_case", "soul_archived",
  "already_decided", "own_request",
];
const isRecordRefusal = (error: unknown): boolean => RECORD_REFUSALS.includes(responseCode(error) ?? "");

/** 功过变了:这个灵魂的账页要重取;落印后的补记会停掉审批、另开新案,审判也要重取。 */
function refreshRecords(qc: QueryClient, soulId: string) {
  qc.invalidateQueries({ queryKey: soulKeys.detail(soulId) });
  qc.invalidateQueries({ queryKey: soulKeys.ledger(soulId) });
  qc.invalidateQueries({ queryKey: judgmentKeys.all });
}

export function useAddSoulRecord() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: object }) =>
      soulsApi.addRecord(id, data),
    onSuccess: (_data, vars) => {
      refreshRecords(qc, vars.id);
    },
    onError: (error) => {
      if (!isFieldValidationError(error) && !isRecordRefusal(error)) notify("souls.detail.failed", "error");
    },
  });
}

/** 改一条已入簿的功过。字段错误交给表单显示(不弹 toast);其余失败弹通用提示。 */
export function useUpdateSoulRecord() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, recordId, data }: { id: string; recordId: string; data: object }) =>
      soulsApi.updateRecord(id, recordId, data),
    onSuccess: (_data, vars) => {
      refreshRecords(qc, vars.id);
    },
    onError: (error) => {
      if (!isFieldValidationError(error) && !isRecordRefusal(error)) notify("souls.detail.failed", "error");
    },
  });
}

/** 确认或不予确认一条超度回向(录的人之外的官员,`judgment.execute`)。不予确认必须带理由。 */
export function useDecideDedication() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, recordId, decision, reason }: { id: string; recordId: string; decision: "CONFIRM" | "REFUSE"; reason?: string }) =>
      soulsApi.decideDedication(id, recordId, decision, reason),
    onSuccess: (_data, vars) => {
      refreshRecords(qc, vars.id);
      notify(vars.decision === "CONFIRM" ? "souls.dedication.confirmed_done" : "souls.dedication.refused_done", "success");
    },
    onError: (error, vars) => {
      // 别人已经处理过:眼前这一行是旧的,重取。
      if (responseCode(error) === "already_decided") refreshRecords(qc, vars.id);
      if (!isRecordRefusal(error)) notify("souls.detail.failed", "error");
    },
  });
}

export function useUpdateSoul() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: Partial<SoulInput> }) =>
      soulsApi.update(id, data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: soulKeys.all });
      notify("souls.form.update_success", "success");
    },
    onError: (error) => {
      // 早夭:按出生日期已满 14 岁或没有出生日期(服务端按殿的今天算),说清楚为什么没存下。
      // 案子已开的灵魂不能再补标(`early_death_after_opening`)。
      const refused = (["not_an_early_death", "early_death_after_opening"] as const).find((code) =>
        problemErrors(error).some((e) => e.code === code));
      notify(refused ? `souls.duat_passage.${refused}` : "souls.detail.error_update", "error");
    },
  });
}

export function useDeleteSoul() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => soulsApi.delete(id, reason),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: soulKeys.all });
      qc.invalidateQueries({ queryKey: recycleBinKeys.all });
      // Its cases went with it, and their citations no longer count.
      qc.invalidateQueries({ queryKey: statuteKeys.all });
      // The delete is soft — the record is in /recycle-bin — and this said
      // nothing at all, so the safety net existed and was undiscoverable.
      // The wording names what the backend did, the way the menus delete
      // confirmation already does ("移至回收站", never "删除").
      notify("souls.detail.delete_to_recycle_bin", "success");
    },
    onError: (error) => {
      // 409 `archivable`: the page turns the confirm into the archive screen; a failure toast beside it would contradict it.
      if (isArchivableConflict(error)) return;
      notify(isResidingDeleteRefusal(error) ? "souls.detail.error_delete_residing" : "souls.detail.error_delete", "error");
    },
  });
}

/** POST /souls/{id}/archive/ — the reason is required and kept in the audit log. */
export function useArchiveSoul() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => soulsApi.archive(id, reason).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: soulKeys.all });
      notify("records.archive.done", "success");
    },
    onError: () => notify("records.archive.failed", "error"),
  });
}

/** POST /souls/{id}/unarchive/ — the banner's 「取消归档」 is the only entry. */
export function useUnarchiveSoul() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => soulsApi.unarchive(id).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: soulKeys.all });
      notify("records.archive.unarchived", "success");
    },
    onError: () => notify("records.archive.failed", "error"),
  });
}

/**
 * POST /souls/batch-recycle/ — several souls to the recycle bin, all or none.
 *
 * On success the soul queries (list, and the details of souls now gone) and
 * the recycle bin are invalidated. On error NOTHING was recycled, so nothing
 * is invalidated; `soulBatchRecycleErrorOf(error)` gives the ids the backend
 * refused (404 `not_found` / 409 `not_deletable`) for the caller to show.
 * The toasts are useDeleteSoul's keys: same action, same words.
 *
 * A refusal the caller can show gets NO toast here: SoulBatchBar keeps its
 * dialog open with the refused names and the reason, and a generic 「删除失败」
 * on top of that said less than the dialog and competed with it. Anything
 * else (network, 500, a body without ids) still toasts — nothing else would
 * say it failed. useDeleteSoul shares the key and is untouched.
 */
export function useBatchRecycleSouls() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: SoulBatchRecycleRequest) => soulsApi.batchRecycle(data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: soulKeys.all });
      qc.invalidateQueries({ queryKey: recycleBinKeys.all });
      qc.invalidateQueries({ queryKey: statuteKeys.all });
      notify("souls.detail.delete_to_recycle_bin", "success");
    },
    onError: (error) => {
      if (soulBatchRecycleErrorOf(error)) return;
      notify("souls.detail.error_delete", "error");
    },
  });
}

/**
 * CSV 导入第一步:只校验、不写库。没有 onSuccess/notify —— 结果是预览表,由对话框自己呈现;
 * 400(整份文件不可用)由调用方用 `soulImportFileErrorOf(error)` 读出。
 */
export function useSoulImportPreview() {
  return useMutation({ mutationFn: (data: FormData) => soulsApi.importPreview(data).then((r) => r.data) });
}

/**
 * CSV 导入第二步:全有或全无地建灵魂。成功后失效 souls 缓存;422(有行出错、一个都没写)
 * 与 400 都留给调用方读,所以这里不报错误提示。
 */
export function useSoulImportCommit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: FormData) => soulsApi.importCommit(data).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: soulKeys.all });
    },
  });
}

/** 补录出身地域第一步:只校验、不写库;400 同导入,由调用方用 `soulImportFileErrorOf(error)` 读出。 */
export function useSoulRegionUpdatePreview() {
  return useMutation({ mutationFn: (data: FormData) => soulsApi.regionUpdatePreview(data).then((r) => r.data) });
}

/** 补录出身地域第二步:写有变化的行、跳过出错的行。失败由对话框自己说(留在第 2 步),这里不报提示。 */
export function useSoulRegionUpdateCommit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: FormData) => soulsApi.regionUpdateCommit(data).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: soulKeys.all });
    },
  });
}

// NOTE: Judgment hooks are in useJudgments.ts, disposition hooks in useDispositions.ts
