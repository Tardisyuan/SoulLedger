"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  handoverApi,
  handoverProblemsOf,
  officerRefusalOf,
  usersApi,
  type HandoverOfficer,
  type HandoverPreview,
  type HandoverResult,
  type User,
} from "@soulledger/core/api";
import { userKeys } from "@soulledger/core/query_keys";
import { useI18n } from "@/src/contexts/I18nContext";
import { BaseModal } from "@/src/components/ui/Modal";
import { Button } from "@/src/components/ui/Button";
import { SelectField } from "@/src/components/ui/Field";
import { showToast } from "@/src/components/ui/Toast";

/** 预览里一共有几件会动:申诉退回待复核的那几件也算(它们换了复核人,只是清空);等他批的受刑请求不移交,不算。 */
export function previewTotal(p: Omit<HandoverPreview, "problems" | "letters_kept" | "sentence_requests">): number {
  return p.judgments + p.appeals + p.appeals_returned_to_pool + p.city_gods.length + p.letters;
}

const name = (u: { display_name?: string; username?: string }) => u.display_name || u.username || "";

/**
 * 「移交在途案件」(第五十四批 H-1 ~ H-4):对话框。选好交出人与接手人就自动预览(没有「预览」按钮),
 * 任一人改了,旧预览丢掉重新取。预览四类各占一行、0 也写;回到待复核池的申诉写在申诉那一行下面;
 * 有 `problems`(或提交时真收到 409)= 少见的真阻断,danger 框、接手人描红、提交置灰;全 0 = `empty`、提交置灰。
 * 提交按钮写总件数。结果写实际件数:比预览少才有 `result_fewer`,有申诉回池才有 `result_pool`。
 * 操作人不持 soul_inbox.reply 时后端只移交其余三类,`letters_kept` 封书信留在交出人名下:预览与结果各说一句。
 *
 * 等交出人批的受刑请求(`sentence_requests`)也不移交:他停用、调离或不再有审判权后由本殿能改派案子的人批,预览说一句。
 *
 * 不带 `from`:从审判队列进来(持 judgment.assign 的殿主,rbac-web M-7),交出人也在下拉里选。
 * 人选来自 `GET /judgment/handover/officers/`(judgment.assign,本殿在职官员),不是 `users/`(ADMIN + user.manage)。
 *
 * `deactivate`:从「停用」进来(手上有事的官员,后端不带接手人就 409)。交出人锁定,提交走
 * `usersApi.deactivate(from, to)` —— 交接与停用在后端同一个事务里;成功后关掉对话框并提示一句。
 *
 * `changeRole`:从改角色进来(新角色办不了手上的事,后端同样 409),提交是「带接手人再改一次」,也是一个事务。
 */
export function OfficerHandoverDialog({ from, onClose, deactivate = false, changeRole }: {
  from?: User;
  onClose: () => void;
  deactivate?: boolean;
  changeRole?: (handoverTo: number) => Promise<unknown>;
}) {
  // 「移交 + 另一件事」的两种:文案各一套,别的都一样。
  const also = changeRole ? "role" : deactivate ? "deactivate" : null;
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [fromId, setFromId] = useState<number | null>(from?.id ?? null);
  const [toId, setToId] = useState<number | null>(null);
  const [result, setResult] = useState<{ done: HandoverResult; planned: number; to: string } | null>(null);
  const [blocked, setBlocked] = useState<HandoverPreview["problems"] | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);

  // 那一殿的在职官员(后端按殿、在职、非灵魂筛好)。全局 ADMIN 从用户页进来时按交出人的殿问;殿内的人问本殿。
  const officersQuery = useQuery({
    queryKey: [...userKeys.all, "handover-officers", from?.tenant?.id ?? null],
    queryFn: async () => (await handoverApi.officers(from?.tenant?.id)).data,
  });
  const officers: HandoverOfficer[] = officersQuery.data ?? [];
  const source = officers.find((u) => u.id === fromId) ?? (from && fromId === from.id ? from : undefined);
  const target = officers.find((u) => u.id === toId);

  const previewQuery = useQuery({
    queryKey: ["officer-handover-preview", fromId, toId],
    queryFn: async () => (await handoverApi.preview(fromId as number, toId as number)).data,
    enabled: fromId !== null && toId !== null && fromId !== toId,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const preview = previewQuery.data;
  const previewCode = previewQuery.isError ? officerRefusalOf(previewQuery.error)?.code : undefined;
  const problems = blocked ?? preview?.problems ?? [];
  const total = preview ? previewTotal(preview) : 0;

  const commit = useMutation({
    mutationFn: async () =>
      also
        ? (await (changeRole ? changeRole(toId as number) : usersApi.deactivate(String(fromId), toId as number)), null)
        : (await handoverApi.commit(fromId as number, toId as number)).data,
    onSuccess: (done) => {
      void queryClient.invalidateQueries({ queryKey: userKeys.all });
      if (done === null) {
        showToast(t(also === "role" ? "officerHandover.role_toast" : "officerHandover.deactivated_toast", { name: source ? name(source) : "" }), "success");
        onClose();
        return;
      }
      setResult({ done, planned: total, to: target ? name(target) : "" });
    },
    onError: (error) => {
      const list = handoverProblemsOf(error);
      if (list) setBlocked(list);
      else setErrorCode(officerRefusalOf(error)?.code ?? "unknown");
    },
  });

  const pick = (setter: (id: number | null) => void) => (e: React.ChangeEvent<HTMLSelectElement>) => {
    setter(e.target.value ? Number(e.target.value) : null);
    setBlocked(null);
    setErrorCode(null);
  };
  const options = (skip: number | null) => [
    { value: "", label: t("officerHandover.pick") },
    ...officers.filter((u) => u.id !== skip).map((u) => ({ value: String(u.id), label: name(u) })),
  ];

  const box = "border px-3 py-2 text-sm";
  const row = (label: string, value: string | number, extra?: React.ReactNode) => (
    <li className="flex flex-col gap-0.5 border-t border-[oklch(var(--color-line))] py-2 first:border-t-0">
      <div className="flex justify-between gap-3">
        <span>{label}</span>
        <span className="font-mono">{value}</span>
      </div>
      {extra}
    </li>
  );
  const subNote = "text-xs text-[oklch(var(--color-ink-muted))]";

  const errorKey = errorCode ?? previewCode;
  const errorText = errorKey
    ? ["same_officer", "invalid_target", "not_found", "last_hall_admin"].includes(errorKey)
      ? t(`officerHandover.error.${errorKey}`)
      : t("common.error")
    : previewQuery.isError
      ? t("common.error")
      : null;

  if (result) {
    const { done } = result;
    const actual = done.judgments + done.appeals + done.appeals_returned_to_pool + done.city_gods + done.letters;
    return (
      <BaseModal
        isOpen
        onClose={onClose}
        title={t("officerHandover.result_title", { name: result.to })}
        footer={
          <div className="flex justify-end">
            <Button type="button" variant="primary" onClick={onClose}>
              {t("common.close")}
            </Button>
          </div>
        }
      >
        <div role="status" className="flex flex-col gap-2 text-sm text-[oklch(var(--color-ink))]" data-testid="handover-result">
          <p className="font-mono">
            {t("officerHandover.result_counts", {
              judgments: String(done.judgments),
              appeals: String(done.appeals + done.appeals_returned_to_pool),
              city_gods: String(done.city_gods),
              letters: String(done.letters),
            })}
          </p>
          {done.appeals_returned_to_pool > 0 && (
            <p>{t("officerHandover.result_pool", { n: String(done.appeals_returned_to_pool) })}</p>
          )}
          {(done.letters_kept ?? 0) > 0 && (
            <p data-testid="handover-result-letters-kept">
              {t("officerHandover.result_letters_kept", { n: String(done.letters_kept) })}
            </p>
          )}
          {actual < result.planned && <p className={subNote}>{t("officerHandover.result_fewer")}</p>}
          <p className={subNote}>{t("officerHandover.result_notified", { name: result.to })}</p>
        </div>
      </BaseModal>
    );
  }

  // 停用 / 改角色时 0 件也能提交(预览之后都办完了,就只是停用 / 改角色)。
  const canSubmit = preview !== undefined && (total > 0 || also !== null) && problems.length === 0 && !commit.isPending;

  return (
    <BaseModal
      isOpen
      onClose={() => !commit.isPending && onClose()}
      title={t("officerHandover.title")}
      dismissOnOutsideClick={false}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={commit.isPending}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            data-testid="handover-submit"
            disabled={!canSubmit}
            loading={commit.isPending}
            onClick={() => commit.mutate()}
          >
            {commit.isPending
              ? t("officerHandover.submitting")
              : t(also === "role" ? "officerHandover.submit_and_role_n" : also ? "officerHandover.submit_and_deactivate_n" : "officerHandover.submit_n", { n: String(total) })}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        {also && (
          <p role="alert" className="text-sm text-[oklch(var(--color-ink))]" data-testid={`handover-${also}-prompt`}>
            <span aria-hidden="true">! </span>
            {t(also === "role" ? "officerHandover.role_prompt" : "officerHandover.deactivate_prompt", { name: source ? name(source) : "" })}
          </p>
        )}
        <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("officerHandover.intro")}</p>
        <SelectField
          label={t("officerHandover.from")}
          value={fromId === null ? "" : String(fromId)}
          disabled={also !== null}
          onChange={pick(setFromId)}
          options={[
            ...(from && !officers.some((u) => u.id === from.id) ? [{ value: String(from.id), label: name(from) }] : []),
            ...options(toId).slice(from ? 1 : 0),
          ]}
        />
        <SelectField
          label={t("officerHandover.to")}
          value={toId === null ? "" : String(toId)}
          onChange={pick(setToId)}
          error={problems.length > 0 ? t("officerHandover.blocked_title") : undefined}
          options={options(fromId)}
        />

        {problems.length > 0 && target && (
          <div role="alert" className={`${box} border-[oklch(var(--color-danger))] text-[oklch(var(--color-danger))]`} data-testid="handover-blocked">
            <p className="font-medium">
              <span aria-hidden="true">! </span>
              {t("officerHandover.blocked_title")}
            </p>
            <ul className="mt-1 list-none p-0">
              {problems.map((p) => (
                <li key={p}>{t(`officerHandover.problem.${p}`, { name: name(target) })}</li>
              ))}
            </ul>
          </div>
        )}
        {errorText && (
          <p role="alert" className="text-sm text-[oklch(var(--color-danger))]">
            <span aria-hidden="true">! </span>
            {errorText}
          </p>
        )}

        {previewQuery.isFetching && <p role="status" className={subNote}>{t("common.loading")}</p>}
        {/* 操作人不持 soul_inbox.reply(第 22 条):书信不移交、留在交出人名下 —— 0 件时也要说,不然「没有可移交的」读起来像没有书信。 */}
        {preview && !previewQuery.isFetching && (preview.letters_kept ?? 0) > 0 && (
          <p className="text-sm text-[oklch(var(--color-ink))]" data-testid="handover-letters-kept">
            <span aria-hidden="true">! </span>
            {t("officerHandover.letters_kept", { n: String(preview.letters_kept), name: source ? name(source) : "" })}
          </p>
        )}
        {preview && !previewQuery.isFetching && (preview.sentence_requests ?? 0) > 0 && (
          <p className="text-sm text-[oklch(var(--color-ink))]" data-testid="handover-sentence-requests">
            <span aria-hidden="true">! </span>
            {t("officerHandover.sentence_requests", { n: String(preview.sentence_requests), name: source ? name(source) : "" })}
          </p>
        )}
        {preview && !previewQuery.isFetching && total === 0 && problems.length === 0 && (
          <p role="status" className="text-sm" data-testid="handover-empty">
            {t("officerHandover.empty", { name: source ? name(source) : "" })}
          </p>
        )}
        {preview && !previewQuery.isFetching && total > 0 && (
          <>
            <ul className="m-0 list-none border border-[oklch(var(--color-line))] px-3 text-sm" data-testid="handover-preview">
              {row(t("officerHandover.row_judgments"), preview.judgments)}
              {row(
                t("officerHandover.row_appeals"),
                preview.appeals + preview.appeals_returned_to_pool,
                preview.appeals_returned_to_pool > 0 ? (
                  <p className={subNote} data-testid="handover-pool">
                    {t("officerHandover.returned_to_pool", { n: String(preview.appeals_returned_to_pool) })}
                  </p>
                ) : null,
              )}
              {row(
                t("officerHandover.row_city_gods"),
                preview.city_gods.length,
                preview.city_gods.length > 0 ? (
                  <p className={subNote}>{t("officerHandover.row_city_gods_names", { names: preview.city_gods.join("、") })}</p>
                ) : null,
              )}
              {row(t("officerHandover.row_letters"), preview.letters)}
            </ul>
            <p className={subNote}>{t("officerHandover.may_shrink")}</p>
          </>
        )}
      </div>
    </BaseModal>
  );
}
