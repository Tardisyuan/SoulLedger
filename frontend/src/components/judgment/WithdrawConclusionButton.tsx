"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { judgmentApi } from "@soulledger/core/api";
import { judgmentKeys, soulKeys } from "@soulledger/core/query_keys";
import { responseCode } from "@soulledger/core/api/client";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { Button } from "@/src/components/ui/Button";
import { BaseModal } from "@/src/components/ui/Modal";
import { TextAreaField } from "@/src/components/ui/Field";

const REFUSALS = [
  "not_withdrawable", "not_your_seal", "no_pending_flow", "cross_judgment_merged", "approval_started", "cannot_withdraw",
] as const;

/**
 * 「撤回落印」(2026-11-14):原审落印后、第一位审批人动手之前,落印的判官收回这一印
 * (`POST /judgment/{id}/withdraw-conclusion/`)。审批流程取消、发落作废,另开一件由他认领的新案,成功后去新案。
 * 理由必填(服务端 400 `reason_required`),记在时间线上。误标的早夭(`earlyDeath`)也从这里撤,新案回队列。
 * 调用方只在 `can_withdraw` 时画它。拒绝码走译文,别的码一句通用错误。
 */
export function WithdrawConclusionButton({ judgmentId, earlyDeath = false }: { judgmentId: string; earlyDeath?: boolean }) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const label = t(earlyDeath ? "judgment.withdraw_conclusion.button_early_death" : "judgment.withdraw_conclusion.button");
  const withdraw = useMutation({
    mutationFn: async () => (await judgmentApi.withdrawConclusion(judgmentId, reason.trim())).data,
    onSuccess: (retrial) => {
      void queryClient.invalidateQueries({ queryKey: judgmentKeys.all });
      void queryClient.invalidateQueries({ queryKey: soulKeys.all });
      showToast(t("judgment.withdraw_conclusion.done", { case_number: retrial.case_number }), "success");
      router.push(`/judgment/${retrial.id}`);
    },
    onError: (error) => {
      const code = responseCode(error);
      showToast(
        code && (REFUSALS as readonly string[]).includes(code)
          ? t(`judgment.withdraw_conclusion.refusal.${code}`)
          : t("common.error"),
        "error",
      );
    },
    onSettled: () => setAsking(false),
  });
  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        data-testid="withdraw-conclusion"
        title={earlyDeath ? undefined : t("judgment.withdraw_conclusion.hint")}
        loading={withdraw.isPending}
        disabled={withdraw.isPending}
        onClick={() => setAsking(true)}
      >
        {label}
      </Button>
      <BaseModal
        isOpen={asking}
        onClose={() => !withdraw.isPending && setAsking(false)}
        title={label}
        footer={
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setAsking(false)} disabled={withdraw.isPending}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" form="withdraw-conclusion-form" variant="warning" loading={withdraw.isPending}>
              {label}
            </Button>
          </div>
        }
      >
        <form
          id="withdraw-conclusion-form"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (reason.trim()) withdraw.mutate();
            else setMissing(true);
          }}
        >
          <p className="text-sm text-[oklch(var(--color-ink))]">
            {t(earlyDeath ? "judgment.withdraw_conclusion.confirm_early_death" : "judgment.withdraw_conclusion.confirm")}
          </p>
          <TextAreaField
            modEnterSubmits={false}
            label={t("judgment.withdraw_conclusion.reason")}
            required
            rows={3}
            error={missing ? t("judgment.withdraw_conclusion.reason_required") : null}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setMissing(false);
            }}
            disabled={withdraw.isPending}
          />
        </form>
      </BaseModal>
    </>
  );
}
