"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { responseCode, responseStatus } from "@soulledger/core/api/client";
import { useDeleteJudgment } from "@soulledger/core/hooks/useJudgments";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { Button } from "@/src/components/ui/Button";
import { ReasonDialog, claimRefusalMessage } from "@/src/components/judgment/JudgmentClaimDialogs";

/** 页头的「删除案子」:只给没有裁决的案子(有裁决的只能归档)。理由必填,写进回收站;删完回到来时的列表。 */
export function DeleteCaseButton({ judgmentId, caseNumber, back }: { judgmentId: string; caseNumber: string; back: string }) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const remove = useDeleteJudgment();
  const refusal = (err: unknown) => {
    if (responseCode(err) === "cross_judgment_open") return t("judgment.delete.cross_open");
    if (responseCode(err) === "not_claimant") return claimRefusalMessage(err, t);
    if (responseStatus(err) === 409) return t("judgment.delete.has_verdict");
    return t("judgment.delete.failed");
  };
  return (
    <>
      <Button type="button" variant="secondary" size="sm" data-testid="desk-delete" onClick={() => setOpen(true)}>
        {t("judgment.delete.action")}
      </Button>
      <ReasonDialog
        isOpen={open}
        title={t("judgment.delete.title", { case: caseNumber })}
        hint={t("judgment.delete.hint")}
        confirmText={t("judgment.delete.action")}
        pending={remove.isPending}
        onCancel={() => setOpen(false)}
        onConfirm={(reason) =>
          remove.mutate(
            { id: judgmentId, reason },
            {
              onSuccess: () => {
                showToast(t("judgment.delete.done"), "success");
                router.push(back);
              },
              onError: (err) => showToast(refusal(err), "error"),
            }
          )
        }
      />
    </>
  );
}
