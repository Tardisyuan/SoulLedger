"use client";

import { useState } from "react";
import type { JudgmentDetail } from "@soulledger/core/api/judgment";
import { useDecideRehearing, useRequestRehearing } from "@soulledger/core/hooks/useJudgments";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { Button } from "@/src/components/ui/Button";
import { ReasonDialog, claimRefusalMessage } from "@/src/components/judgment/JudgmentClaimDialogs";

/**
 * 再审第三次起要殿管理员同意(用户 2027-01-01,`apps/judgment/rehearing.py`):认领的判官写理由提请,
 * 持 `judgment.assign` 的人同意或驳回(驳回写理由),同意后判官自己落印。
 */

/** 判决键下面的「提请再审」:理由必填。 */
export function AskRehearingButton({ judgmentId }: { judgmentId: string }) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const ask = useRequestRehearing();
  return (
    <>
      <Button type="button" variant="secondary" size="sm" data-testid="rehearing-ask" onClick={() => setOpen(true)}>
        {t("judgment.rehearing.ask")}
      </Button>
      <ReasonDialog
        isOpen={open}
        title={t("judgment.rehearing.ask")}
        hint={t("judgment.rehearing.reason")}
        confirmText={t("judgment.rehearing.ask")}
        pending={ask.isPending}
        onCancel={() => setOpen(false)}
        onConfirm={(reason) =>
          ask.mutate(
            { id: judgmentId, reason },
            {
              onSuccess: () => {
                setOpen(false);
                showToast(t("judgment.rehearing.sent"), "success");
              },
              onError: (err) => showToast(claimRefusalMessage(err, t), "error"),
            }
          )
        }
      />
    </>
  );
}

/** 页头一行:等殿管理员同意(带理由;能批的人有「同意」「驳回」)、已同意、或被驳回的理由。 */
export function RehearingLine({
  judgmentId,
  rehearing,
  canDecide,
}: {
  judgmentId: string;
  rehearing: NonNullable<JudgmentDetail["rehearing"]>;
  canDecide: boolean;
}) {
  const { t, formatDateTime } = useI18n();
  const { showToast } = useToast();
  const [refusing, setRefusing] = useState(false);
  const decide = useDecideRehearing();
  const send = (approve: boolean, reason?: string) =>
    decide.mutate(
      { id: judgmentId, approve, reason },
      {
        onSuccess: () => {
          setRefusing(false);
          showToast(t("judgment.rehearing.decided"), "success");
        },
        onError: (err) => showToast(claimRefusalMessage(err, t), "error"),
      }
    );

  if (rehearing.state !== "PENDING") {
    return (
      <span data-testid="desk-rehearing" className="basis-full text-[oklch(var(--color-ink))]">
        {rehearing.state === "APPROVED"
          ? t("judgment.rehearing.approved")
          : t("judgment.rehearing.refused", { reason: rehearing.decision_note })}
      </span>
    );
  }
  return (
    <span data-testid="desk-rehearing" className="basis-full text-[oklch(var(--color-ink))]">
      <span aria-hidden="true">◐ </span>
      {t("judgment.rehearing.waiting", { name: rehearing.requested_by_name ?? "", time: formatDateTime(rehearing.requested_at) })}
      <span className="block pl-4 text-[oklch(var(--color-ink-muted))]">
        {t("officer_app.dispatch_status.reason", { reason: rehearing.reason })}
      </span>
      {canDecide && (
        <span className="mt-1 flex gap-2 pl-4">
          <Button type="button" variant="primary" size="sm" loading={decide.isPending} onClick={() => send(true)}>
            {t("judgment.rehearing.approve")}
          </Button>
          <Button type="button" variant="secondary" size="sm" disabled={decide.isPending} onClick={() => setRefusing(true)}>
            {t("judgment.rehearing.refuse")}
          </Button>
          <ReasonDialog
            isOpen={refusing}
            title={t("judgment.rehearing.refuse")}
            hint={t("judgment.rehearing.refuse_reason")}
            confirmText={t("judgment.rehearing.refuse")}
            pending={decide.isPending}
            onCancel={() => setRefusing(false)}
            onConfirm={(reason) => send(false, reason)}
          />
        </span>
      )}
    </span>
  );
}
