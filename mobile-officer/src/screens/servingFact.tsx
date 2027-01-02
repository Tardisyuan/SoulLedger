/**
 * 灵魂详情身份页的「服刑」一行(Design 第五十九批 M-2 / M-2b):
 *  - 服刑中:「服刑中 · 至 日期」,不画按钮(置灰的也不画);
 *  - 期满日已到(`can_release`,与每日期满检查同一条判定):「刑期已满 · 日期」+「期满释放」,点了先出底部确认
 *    (`disposition.release_*`,ink 实底),确认后 `POST disposition/<id>/release/`。按钮只给持 `disposition.execute` 的人(同网页);
 *  - 刑期用的是这扇门的默认年数时,副行「默认 N 年」(下判本身不上手机)。
 * 读的是这个灵魂「执行中」那一段的处置(`section=executing`),要 `disposition.read`;没有就整行不画。
 */
import { answered } from "@soulledger/core/api/errors";
import { dispositionApi, releaseRefusalOf, type Disposition } from "@soulledger/core/api/disposition";
import { formatHistoricalDate } from "@soulledger/core/domain/dates";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { useCallback, useState } from "react";
import { View } from "react-native";

import { confirmedDecision, notConfirmedKey, useBioWord } from "../deviceCheck";
import { ActionButton } from "../kit";
import { useCan, useSession } from "../session";
import { Sheet, Txt, space, useI18n, useOnline, useRemote, useTheme, useToast, useSubmit } from "../shared";

/** 正在服的那一份:已执行、未期满、不是永久、有期满日。 */
export function servingOf(rows: readonly Disposition[]): Disposition | null {
  return rows.find((d) => d.is_executed && !d.expired_at && !d.is_eternal && !!d.term_end) ?? null;
}

/** 刑期就是默认年数时那一句的年数;不是默认时 null。 */
export function defaultTermOf(d: Pick<Disposition, "sentence_years" | "default_term_years">): number | null {
  return d.default_term_years != null && d.sentence_years === d.default_term_years ? d.default_term_years : null;
}

export function ServingFact({ soulId }: { soulId: string }) {
  const canRead = useCan("disposition.read");
  return canRead ? <Serving soulId={soulId} /> : null;
}

function Serving({ soulId }: { soulId: string }) {
  const { t } = useI18n();
  const theme = useTheme();
  const toast = useToast();
  const bio = useBioWord();
  const canRelease = useCan("disposition.execute");
  const { state } = useSession();
  const hall = state.status === "signedIn" ? state.user.tenant?.code : null;
  // 没网时不释放(同审判台的认领 / 改派):按钮置灰,原因写在下面。
  const { offline } = useOnline();
  const load = useCallback(
    () => Promise.resolve().then(() => dispositionApi.list({ soul: soulId, section: "executing" })).then((r) => servingOf(r.data.results)),
    [soulId]
  );
  const { data: d, reload } = useRemote(load);
  const [confirming, setConfirming] = useState(false);
  const { busy, run } = useSubmit();
  if (!d) return null;
  const date = formatHistoricalDate(d.term_end ?? null) ?? "";
  const due = !!d.can_release;
  const years = defaultTermOf(d);
  const release = () => {
    void run(() =>
      confirmedDecision(t("officer_app.biometric.prompt"), () => dispositionApi.release(d.id))
        .then(() => {
          toast(t("disposition.release_success"), "success");
          setConfirming(false);
          return reload(); // 新状态到之前「释放」不再收点击
        })
        .catch((e: unknown) => {
          const unconfirmed = notConfirmedKey(e);
          if (unconfirmed) {
            // Nothing was sent: the sheet stays, so another tap tries the check again.
            toast(t(unconfirmed, { bio: bio.start }), "failure");
            return;
          }
          if (!answered(e)) {
            // No answer at all (o13b: the check passed, nothing reached the server). Not 释放失败: say 网络错误 and
            // keep the sheet, so one more tap tries again; a release that did land answers that tap with not_serving.
            toast(t("officer_app.confirm.reasons.network"), "failure");
            return;
          }
          const code = releaseRefusalOf(e);
          // 认不出的失败说「释放失败」,不说「执行处置失败」(那是另一个动作)。
          toast(t(`disposition.release_error.${code ?? "generic"}`), "failure");
          setConfirming(false);
          void reload();
        })
    );
  };
  return (
    <View testID="soul-serving" style={{ width: "100%", gap: space[1] }}>
      <Txt variant="caption" tone="muted">{t("soul_app.sentence.term")}</Txt>
      <Txt variant="body" testID="soul-serving-line">
        {due ? t("officer_app.soul.term_due", { date }) : t("disposition.serving_until", { date })}
      </Txt>
      {years != null ? <Txt variant="caption" tone="muted" testID="soul-serving-default">{t("officer_app.soul.term_default", { n: String(years) })}</Txt> : null}
      {due && canRelease && !d.is_archived ? (
        <>
          <ActionButton
            testID="soul-release"
            kind="primary"
            busy={busy}
            disabled={offline}
            accessibilityHint={offline ? t("officer_app.offline.no_decide") : undefined}
            title={t("disposition.release")}
            onPress={() => setConfirming(true)}
            style={{ marginTop: space[2], minHeight: 48 }}
          />
          {offline ? <Txt variant="caption" tone="muted" testID="soul-release-offline">{t("officer_app.offline.no_decide")}</Txt> : null}
        </>
      ) : null}
      <Sheet open={confirming} onClose={() => setConfirming(false)} edge={theme.hair} closeLabel={t("soul_app.common.cancel")}>
        <View testID="soul-release-sheet" style={{ padding: space[5], gap: space[4] }}>
          <Txt variant="title">{t("disposition.release_confirm")}</Txt>
          <Txt variant="body">{t(civKey(t, "disposition.release_warning", hall))}</Txt>
          <View style={{ flexDirection: "row", gap: space[3] }}>
            <ActionButton testID="soul-release-cancel" kind="outline" title={t("soul_app.common.cancel")} onPress={() => setConfirming(false)} />
            <ActionButton testID="soul-release-confirm" kind="ink" busy={busy} title={t("disposition.release")} onPress={release} />
          </View>
        </View>
      </Sheet>
    </View>
  );
}
