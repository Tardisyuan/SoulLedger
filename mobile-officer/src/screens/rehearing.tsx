/**
 * 第三次起的再审要殿管理员同意(用户 2027-01-01),网页 `components/judgment/Rehearing.tsx` 在 App 上的那一半:
 * 谁提请、何时、理由;持 `judgment.assign` 的人在这里同意或驳回(驳回要写理由),答复之后只剩一句结果。
 * 提请在底部 ⋯ 里(`judgmentActions.tsx`)。答复是决定,走 `confirmedDecision`。
 */
import type { Judgment, JudgmentDetail } from "@soulledger/core/api/judgment";
import { useState } from "react";
import { View } from "react-native";

import { answerRehearing } from "../decisions";
import { confirmedDecision, decisionFailureKind, notConfirmedKey } from "../deviceCheck";
import { formatWhen } from "../format";
import { ActionButton } from "../kit";
import { Txt, space, useI18n, useToast, useSubmit } from "../shared";
import { ReasonSheet } from "./judgmentActions";

export function RehearingBlock({
  data,
  rehearing,
  canDecide,
  held,
  onChanged,
}: {
  data: Judgment;
  rehearing: NonNullable<JudgmentDetail["rehearing"]>;
  canDecide: boolean;
  /** 离线,或屏上是本机存的旧内容:不能答复。 */
  held: boolean;
  onChanged: () => unknown;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const [refusing, setRefusing] = useState(false);
  const { busy, run } = useSubmit();

  if (rehearing.state !== "PENDING") {
    return (
      <Txt variant="bodyLg" testID="judgment-rehearing">
        {rehearing.state === "APPROVED" ? t("judgment.rehearing.approved") : t("judgment.rehearing.refused", { reason: rehearing.decision_note })}
      </Txt>
    );
  }
  const answer = (approve: boolean, reason?: string) => {
    return run(async () => {
      await confirmedDecision(t("officer_app.biometric.prompt"), () => answerRehearing(data.id, approve, reason));
      toast(t("judgment.rehearing.decided"), "success");
      setRefusing(false);
      await onChanged(); // 新状态到之前不再收点击
      return true as const;
    });
  };
  const approve = () =>
    void answer(true).catch((e: unknown) => {
      toast(t(notConfirmedKey(e) ?? "officer_app.state.error_title"), decisionFailureKind(e));
      onChanged(); // 别人可能已经答复了:重取
    });
  return (
    <View testID="judgment-rehearing" style={{ gap: space[2] }}>
      <Txt variant="bodyLg">
        {`◐ ${t("judgment.rehearing.waiting", { name: rehearing.requested_by_name ?? "", time: formatWhen(rehearing.requested_at) })}`}
      </Txt>
      <Txt variant="body">{t("officer_app.dispatch_status.reason", { reason: rehearing.reason })}</Txt>
      {canDecide ? (
        <View style={{ flexDirection: "row", gap: space[3] }}>
          <ActionButton testID="rehearing-refuse" kind="ink-outline" disabled={held || busy} title={t("judgment.rehearing.refuse")} onPress={() => setRefusing(true)} />
          <ActionButton testID="rehearing-approve" kind="primary" busy={busy} disabled={held} title={t("judgment.rehearing.approve")} onPress={approve} style={{ flex: 1 }} />
        </View>
      ) : null}
      <ReasonSheet
        open={refusing}
        testID="judgment-rehearing-sheet"
        title={t("judgment.rehearing.refuse")}
        label={t("judgment.rehearing.refuse_reason")}
        confirm={t("judgment.rehearing.refuse")}
        data={data}
        onClose={() => setRefusing(false)}
        onSubmit={(reason) => answer(false, reason.trim())}
      />
    </View>
  );
}
