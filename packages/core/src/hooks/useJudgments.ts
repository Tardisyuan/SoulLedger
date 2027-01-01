"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { judgmentApi } from "../api/index";
import type {
  EvidenceRulingPayload,
  JudgmentDetail,
  JudgmentDraftPayload,
  JudgmentVerdict,
  NegativeConfessionWrite,
} from "../api/judgment";
import type { JudgmentBatchPayload, JudgmentQueueCountsParams } from "../api/index";
import { notify } from "../platform/index";
import { judgmentKeys, recycleBinKeys, soulKeys } from "../query_keys";

/** How often an open claim queue re-asks: another officer's claim sends no event. */
export const CLAIM_POLL_MS = 60_000;

// ── Queries ──────────────────────────────────────────────────────────

/** `enabled: false` sends no request (a caller without `judgment.read` would only get a 403). */
export function useJudgments(params?: Record<string, string>, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: judgmentKeys.list(params),
    queryFn: async () => {
      const res = await judgmentApi.list(params);
      return res.data;
    },
    enabled: options?.enabled ?? true,
    staleTime: 30_000,
  });
}

/** 「据 · 先例」 for one judgment — see `judgmentApi.precedents`. */
export function useJudgmentPrecedents(id: string, limit?: number) {
  return useQuery({
    queryKey: judgmentKeys.precedents(id, limit),
    queryFn: async () => {
      const res = await judgmentApi.precedents(id, limit);
      return res.data;
    },
    enabled: !!id,
    staleTime: 60_000,
  });
}

/** 评议 for one judgment, oldest first — see `judgmentApi.comments`. */
export function useJudgmentComments(id: string) {
  return useQuery({
    queryKey: judgmentKeys.comments(id),
    queryFn: async () => (await judgmentApi.comments(id)).data,
    enabled: !!id,
    staleTime: 30_000,
  });
}

/**
 * Leave a 评议. Refetches the list on success. No toast either way: the form shows a failure in
 * place and keeps what was typed, and the new comment appearing in the list is the confirmation.
 */
export function useAddJudgmentComment(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: string) => judgmentApi.addComment(id, body).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: judgmentKeys.comments(id) }),
  });
}

/** 案卷附件与用量 — see `judgmentApi.attachments`. `enabled: false` for a caller without `judgment.read`. */
export function useCaseAttachments(id: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: judgmentKeys.attachments(id),
    queryFn: () => judgmentApi.attachments(id),
    enabled: !!id && (options?.enabled ?? true),
    staleTime: 15_000,
  });
}

/** 删除一份附件;成功后重取列表。失败(403 已结案 / 非上传人)由调用方在行上写出。 */
export function useDeleteCaseAttachment(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (attachmentId: string) => judgmentApi.deleteAttachment(id, attachmentId),
    onSuccess: () => qc.invalidateQueries({ queryKey: judgmentKeys.attachments(id) }),
  });
}

/** 「戊 · 发落」's options for one candidate verdict — see `judgmentApi.destinations`. */
export function useJudgmentDestinations(id: string, verdict: JudgmentVerdict | null | undefined, failReason?: string) {
  return useQuery({
    queryKey: judgmentKeys.destinations(id, verdict ?? "", failReason),
    queryFn: async () => {
      const res = await (failReason
        ? judgmentApi.destinations(id, verdict as JudgmentVerdict, failReason)
        : judgmentApi.destinations(id, verdict as JudgmentVerdict));
      return res.data;
    },
    enabled: !!id && !!verdict,
    staleTime: 10_000,
  });
}

/** 「上一件」: the pending case just before `at` (`judgment` is null when there is none). */
export function useJudgmentPrevious(at: string | null | undefined, skip: string[] = []) {
  return useQuery({
    queryKey: judgmentKeys.previous(at ?? "", skip),
    queryFn: async () => {
      const res = await judgmentApi.previous({ at: at as string, skip });
      return res.data;
    },
    enabled: !!at,
    // Queue navigation: another officer may have taken the neighbour since.
    staleTime: 0,
  });
}

/** 「下一件」: the pending case just after `after` (`judgment` is null when there is none). */
export function useJudgmentNextAfter(after: string | null | undefined, skip: string[] = []) {
  return useQuery({
    queryKey: judgmentKeys.after(after ?? "", skip),
    queryFn: async () => {
      const res = await judgmentApi.next({ after: after as string, skip });
      return res.data;
    },
    enabled: !!after,
    staleTime: 0,
  });
}

/**
 * The four queue groups' sizes (`GET /judgment/queue-counts/`). Pass the same
 * `court` / `search` the list is filtered by, so the tab badges agree with it.
 */
export function useJudgmentQueueCounts(params?: JudgmentQueueCountsParams) {
  return useQuery({
    queryKey: judgmentKeys.queueCounts(params),
    queryFn: async () => {
      const res = await judgmentApi.queueCounts(params);
      return res.data;
    },
    staleTime: 30_000,
    // Claims are not pushed. Paused while the tab is hidden (`refetchIntervalInBackground` is off by default).
    refetchInterval: CLAIM_POLL_MS,
  });
}

/** The queue's court (殿) filter options (`GET /judgment/courts/`), with pending counts. */
export function useJudgmentCourts() {
  return useQuery({
    queryKey: judgmentKeys.courts(),
    queryFn: async () => (await judgmentApi.courts()).data,
    staleTime: 60_000,
  });
}

/**
 * The reassign picker's list (`GET /judgment/assignable-officers/`): officers these
 * cases may be reassigned to, by the same rule `reassign` checks. Needs `judgment.assign`
 * (by default ADMIN only; MODERATOR held it until 2026-11-07, perm/0035), not `user.manage`.
 */
export function useAssignableOfficers(ids: readonly string[], enabled = true) {
  return useQuery({
    queryKey: judgmentKeys.assignableOfficers(ids),
    queryFn: async () => (await judgmentApi.assignableOfficers(ids)).data,
    enabled: enabled && ids.length > 0,
    staleTime: 60_000,
  });
}

// ── Mutations ────────────────────────────────────────────────────────

/**
 * Rule one ledger record admitted / not admitted in a judgment. Refetches the
 * detail, which carries the rulings and the admitted balance. No toast: the
 * desk shows the ruling in place, and a 409 (`concluded`) or 400 (missing
 * reason) is the caller's to explain.
 */
export function useRuleEvidence(id: string) {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: ({ recordId, data }: { recordId: string; data: EvidenceRulingPayload }) =>
      judgmentApi.ruleEvidence(id, recordId, data).then((res) => res.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: judgmentKeys.detail(id) });
    },
  });
}

/** 42 条否定告白(埃及称心):列表与合计。不称心的案子返回 `applies=false`。 */
export function useNegativeConfessions(id: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: judgmentKeys.negativeConfessions(id),
    queryFn: () => judgmentApi.negativeConfessions(id),
    enabled: !!id && (options?.enabled ?? true),
  });
}

/** 记一条告白;成功后用响应(整张表)替换缓存。拒绝的 `code` 由调用方译。 */
export function useRecordNegativeConfession(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ordinal, data }: { ordinal: number; data: NegativeConfessionWrite }) =>
      judgmentApi.recordNegativeConfession(id, ordinal, data),
    onSuccess: (list) => {
      qc.setQueryData(judgmentKeys.negativeConfessions(id), list);
    },
  });
}

// ── Claim / release / reassign / defer (apps/judgment/claims.py) ─────
//
// No toast here, unlike the two above. A refusal is a 409/403 whose `code`
// (`already_claimed`, `not_claimant`, …; see `JudgmentClaimRefusal`) the queue
// screen has to branch on — "someone else took it" wants a different response
// from "you may not" — and a generic error toast fired from the hook would
// land on top of whatever the screen says. Callers read `error` / `onError`.
//
// Every one invalidates `judgmentKeys.all`: a claim moves a case between
// groups, so the list pages, the counts and the queue cursor are all stale.

function useClaimMutation<V>(fn: (vars: V) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSettled: () => {
      qc.invalidateQueries({ queryKey: judgmentKeys.all });
    },
  });
}

/**
 * Autosave the verdict draft. Writes the saved draft into the cached detail
 * instead of refetching, so the next save sends the new `draft_version` and
 * the page's `notesTouched` guard is the only thing deciding whether the
 * textarea follows. No toast either way: an autosave that toasts on every
 * keystroke pause is noise, and a 409 `draft_conflict` needs the caller to
 * show `current` rather than a generic error.
 */
export function useSaveJudgmentDraft(id: string) {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: (data: JudgmentDraftPayload) => judgmentApi.saveDraft(id, data).then((res) => res.data),
    onSuccess: (draft) => {
      qc.setQueryData<JudgmentDetail>(judgmentKeys.detail(id), (old) => (old ? { ...old, ...draft } : old));
    },
  });
}

export function useClaimJudgment() {
  return useClaimMutation((id: string) => judgmentApi.claim(id));
}

/** A bare id releases your own claim; `{ id, reason }` releases someone else's (`judgment.assign`) and the reason reaches the holder. */
export function useReleaseJudgment() {
  return useClaimMutation((vars: string | { id: string; reason: string }) =>
    typeof vars === "string" ? judgmentApi.release(vars) : judgmentApi.release(vars.id, vars.reason)
  );
}

/** Needs `judgment.assign` (by default ADMIN only; MODERATOR held it until 2026-11-07, perm/0035). */
export function useReassignJudgment() {
  return useClaimMutation(({ id, to }: { id: string; to: number }) => judgmentApi.reassign(id, to));
}

/** 再审第三次起:判官提请(理由必填)。 */
export function useRequestRehearing() {
  return useClaimMutation(({ id, reason }: { id: string; reason: string }) => judgmentApi.requestRehearing(id, reason));
}

/** 同意或驳回再审的提请(`judgment.assign`)。 */
export function useDecideRehearing() {
  return useClaimMutation(({ id, approve, reason }: { id: string; approve: boolean; reason?: string }) =>
    judgmentApi.decideRehearing(id, approve, reason)
  );
}

export function useDeferJudgment() {
  return useClaimMutation(({ id, reason }: { id: string; reason: string }) => judgmentApi.defer(id, reason));
}

export function useUndeferJudgment() {
  return useClaimMutation((id: string) => judgmentApi.undefer(id));
}

/** Up to 100 ids, all or nothing: a refusal names the case that rolled it back. */
export function useBatchJudgments() {
  return useClaimMutation((payload: JudgmentBatchPayload) => judgmentApi.batch(payload));
}

/** 撤案:没有裁决的案子移入回收站,理由必填(后端 `reason_required`)。成败的提示由页面给(拒绝码有好几种)。
 */
export function useDeleteJudgment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => judgmentApi.delete(id, reason),
    onSuccess: (_, { id }) => {
      // The page is still mounted while it leaves: asking for anything of this case again is a 404.
      qc.invalidateQueries({ queryKey: judgmentKeys.all, predicate: (q) => !JSON.stringify(q.queryKey).includes(id) });
      qc.invalidateQueries({ queryKey: soulKeys.all });
      qc.invalidateQueries({ queryKey: recycleBinKeys.all });
    },
  });
}

export function useArchiveJudgment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason?: string }) => judgmentApi.archive(id, reason).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: judgmentKeys.all });
      notify("records.archive.done", "success");
    },
    onError: () => notify("records.archive.failed", "error"),
  });
}

export function useUnarchiveJudgment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => judgmentApi.unarchive(id).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: judgmentKeys.all });
      notify("records.archive.unarchived", "success");
    },
    onError: () => notify("records.archive.failed", "error"),
  });
}
