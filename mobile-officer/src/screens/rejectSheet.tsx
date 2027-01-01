/**
 * 「不过」的理由(v4 S10,Design 第五、六批)与希腊判通过时选文书的底页,给滑卡审判(swipe.tsx)用。
 * 选项、校验与发出的内容在 `verdict.ts`;这里只画。
 */
import { judgmentApi, type ConcludeJudgmentPayload, type GreekAccount, type Judgment, type JudgmentDetail } from "@soulledger/core/api/judgment";
import { verdictText } from "@soulledger/core/domain/verdictNames";
import { soulsApi } from "@soulledger/core/api/souls";
import { OFFENCES_BY_COURT, offenceCourt } from "@soulledger/core/domain/diyuCase";
import { useCallback, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ActionButton } from "../kit";
import { Icon, Input, Sheet, Txt, family, radius, space, titleFamily, useI18n, useRemote, useTheme, Press, GONE_OPACITY, typeScale } from "../shared";
import {
  CN_TOP,
  DENIED_IMMORTALITY_CIRCLE,
  EU_REASONS,
  GR_ACCOUNTS,
  GR_REASONS,
  NO_CHOICE,
  OTHER,
  chooseAccount,
  courtNumeral,
  failPayload,
  NOTES_MAX,
  passPayload,
  previewOf,
  rejectReady,
  toggleReason,
  type RejectChoice,
} from "../verdict";

/** 一行可选项:单选画圆点,多选画方框。`aside` 在右边(地府的殿号)。 */
export function Choice({
  testID,
  label,
  on,
  multi,
  disabled,
  aside,
  sub,
  onPress,
}: {
  testID: string;
  label: string;
  on: boolean;
  multi?: boolean;
  disabled?: boolean;
  aside?: string;
  /** 标签下面一行小字(希腊通过:这一篇把灵魂送到哪里)。 */
  sub?: string;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Press
      testID={testID}
      accessibilityRole={multi ? "checkbox" : "radio"}
      accessibilityState={{ checked: on, disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.choice, { borderColor: on ? theme.ink : theme.hair2, backgroundColor: on ? theme.field : "transparent", opacity: disabled ? GONE_OPACITY : 1 }]}
    >
      <View style={[styles.mark, { borderRadius: multi ? radius.control : radius.pill, borderColor: on ? theme.ink : theme.inkSubtle, backgroundColor: on ? theme.ink : "transparent" }]}>
        {on ? <Icon name="check" size={10} color={theme.s0} strokeWidth={2} /> : null}
      </View>
      <View style={{ flex: 1 }}>
        <Txt variant="body" style={{ fontFamily: on ? family.ui[500] : family.ui[400] }}>
          {label}
        </Txt>
        {sub ? (
          <Txt variant="caption" tone="muted">
            {sub}
          </Txt>
        ) : null}
      </View>
      {aside ? (
        <Txt variant="caption" tone="muted">
          {aside}
        </Txt>
      ) : null}
    </Press>
  );
}

/** 「不过」的理由(S10):各文明一套。选不够时「不过 · 落印」是灰的。 */
export function RejectSheet({
  open,
  judgment,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  judgment: JudgmentDetail;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (payload: ConcludeJudgmentPayload) => void;
}) {
  const { t } = useI18n();
  const theme = useTheme();
  const civ = judgment.civilization;
  const [choice, setChoice] = useState<RejectChoice>(NO_CHOICE);
  const [notes, setNotes] = useState(judgment.notes ?? "");
  const ready = rejectReady(civ, choice) && notes.trim() !== "";
  const scope =
    civ === "EUROPEAN" ? t("reject.sheet.eu_scope") : civ === "EGYPTIAN" ? t("reject.sheet.eg_auto") : civ === "GREEK" && choice.account === "REPUBLIC" ? t("map.greece.thousand_year_cycle") : civ === "GREEK" ? t("reject.sheet.gr_scars") : null;

  return (
    <Sheet open={open} onClose={onCancel} edge={theme.hair} closeLabel={t("reject.sheet.cancel")}>
      <View testID="swipe-reject-sheet" style={{ padding: space[5], gap: space[3] }}>
        <Txt variant="label" tone="neg">{t("judgment.verdicts.failed")}</Txt>
        <Txt variant="title">{civ === "EGYPTIAN" ? t("desk.eg.fail") : t("reject.sheet.title")}</Txt>
        <Txt variant="caption" tone="muted">
          {[t("reject.sheet.unstamped", { soul: judgment.soul_name }), scope].filter(Boolean).join(" · ")}
        </Txt>

        <RejectFields open={open} judgment={judgment} choice={choice} onChange={setChoice} />
        <VerdictWords value={notes} onChange={setNotes} />
        <View style={{ flexDirection: "row", gap: space[3] }}>
          <ActionButton testID="reject-cancel" kind="outline" title={t("reject.sheet.cancel")} onPress={onCancel} />
          <ActionButton testID="reject-confirm" kind="ink" busy={busy} disabled={!ready} title={t("reject.sheet.confirm")} onPress={() => onConfirm({ ...failPayload(civ, choice), notes: notes.trim() })} style={{ flex: 1 }} />
        </View>
      </View>
    </Sheet>
  );
}

/**
 * The 「不过」 reasons, one set per civilization, with the 「其他 · 写一句」 box and the verdict preview -- the body of the
 * swipe's reject sheet and of the dossier's 判 drawer (sealSheet.tsx). The caller holds `choice`.
 */
export function RejectFields({ open, judgment, choice, onChange }: { open: boolean; judgment: JudgmentDetail; choice: RejectChoice; onChange: (next: (c: RejectChoice) => RejectChoice) => void }) {
  const { t, locale } = useI18n();
  const theme = useTheme();
  const civ = judgment.civilization;
  const setChoice = onChange;
  const [more, setMore] = useState(false);
  const pick = (code: string) => setChoice((c) => toggleReason(civ, c, code));
  const has = (code: string) => choice.reasons.includes(code);
  const preview = previewOf(t, civ, choice, locale);

  // 欧洲:「否认灵魂不灭」「中立者」只在灵魂登记里写了时可选(否则服务端 `fail_reason_contradicts_record`)。
  const loadSoul = useCallback(() => (open && civ === "EUROPEAN" ? soulsApi.get(judgment.soul).then((r) => r.data) : Promise.resolve(null)), [open, civ, judgment.soul]);
  const soul = useRemote(loadSoul).data;
  // 埃及:列出记为「不实」的否定告白,不能另选。
  const loadDenials = useCallback(() => (open && civ === "EGYPTIAN" ? judgmentApi.negativeConfessions(judgment.id).then((r) => r.items) : Promise.resolve(null)), [open, civ, judgment.id]);
  const untrue = (useRemote(loadDenials).data ?? []).filter((d) => d.truthful === false);

  const otherLabel = civ === "GREEK" && choice.account === "REPUBLIC" ? t("reject_reason.gr_er.other") : t("reject_reason.other");
  const courtName = (code: string) => {
    const court = offenceCourt(code);
    return court ? t("reject_reason.cn.court", { n: courtNumeral(court, locale) }) : undefined;
  };
  const offenceCount = OFFENCES_BY_COURT.reduce((sum, g) => sum + g.offences.length, 0);

  return (
    <>
        {civ === "CHINESE" ? (
          more ? (
            <>
              <Txt variant="label" tone="muted">{t("reject.sheet.by_court")}</Txt>
              {OFFENCES_BY_COURT.map((g) => (
                <View key={g.court} style={{ gap: space[2] }}>
                  <Txt variant="label" tone="muted">{t("reject_reason.cn.court", { n: courtNumeral(g.court, locale) })}</Txt>
                  {g.offences.map((code) => (
                    <Choice key={code} testID={`reject-${code}`} label={t(`judgment.offences.${code}`)} on={has(code)} onPress={() => pick(code)} />
                  ))}
                </View>
              ))}
            </>
          ) : (
            <>
              <Txt variant="label" tone="muted">{t("reject.sheet.cn_top", { n: String(CN_TOP.length) })}</Txt>
              {CN_TOP.map((code) => (
                <Choice key={code} testID={`reject-${code}`} label={t(`judgment.offences.${code}`)} aside={courtName(code)} on={has(code)} onPress={() => pick(code)} />
              ))}
              <Press testID="reject-more" accessibilityRole="button" onPress={() => setMore(true)} style={[styles.choice, { borderColor: theme.hair2 }]}>
                <Txt variant="body" style={{ flex: 1 }}>{t("nav.more")}</Txt>
                <Txt variant="caption" tone="muted">{t("reject.sheet.cn_more_sub", { n: String(offenceCount) })}</Txt>
                <Icon name="chevron" size={12} color={theme.inkMuted} />
              </Press>
            </>
          )
        ) : null}

        {civ === "EUROPEAN" ? (
          <>
            {EU_REASONS.map((code) => (
              <Choice
                key={code}
                testID={`reject-${code}`}
                label={
                  code === "MORTAL_SIN"
                    ? t("reject_reason.eu.mortal_sin")
                    : code === "NEUTRAL"
                      ? t("reject_reason.eu.neutral")
                      : `${t("souls.denied_immortality.label")} ${t("reject.sheet.circle", { n: String(DENIED_IMMORTALITY_CIRCLE) })}`
                }
                disabled={
                  (code === "DENIED_IMMORTALITY" && (!soul?.denied_immortality || !!soul.denial_repented)) ||
                  // The server bars 「通过」 for exactly this fact: an admitted demerit marked mortal, unrepented.
                  (code === "MORTAL_SIN" && judgment.barred_verdicts?.PASSED !== "mortal_sin_unrepented") ||
                  (code === "NEUTRAL" && !soul?.neutral_in_life)}
                on={has(code)}
                onPress={() => pick(code)}
              />
            ))}
            {/* 不列七宗罪:七宗罪对应炼狱七台(docs/03),「不过」是下地狱(用户 2026-11-07)。 */}
          </>
        ) : null}

        {civ === "GREEK" ? (
          <>
            {GR_ACCOUNTS.map((account) => (
              <Choice
                key={account}
                testID={`reject-account-${account}`}
                label={t(account === "GORGIAS" ? "judgment.statute_corpus.GORGIAS" : "judgment.statute_corpus.REPUBLIC_ER")}
                on={choice.account === account}
                onPress={() => setChoice((c) => chooseAccount(c, account))}
              />
            ))}
            {choice.account
              ? GR_REASONS[choice.account].map((code) => (
                  <Choice key={code} testID={`reject-${code}`} multi label={t(greekReasonKey(code))} on={has(code)} onPress={() => pick(code)} />
                ))
              : null}
            {choice.account ? (
              <>
                <Txt variant="label" tone="muted">{`${t("reject_reason.gr.mark")} · ${t("reject.sheet.required")}`}</Txt>
                <View style={{ flexDirection: "row", gap: space[3] }}>
                  {(["CURABLE", "INCURABLE"] as const).map((mark) => (
                    <View key={mark} style={{ flex: 1 }}>
                      <Choice
                        testID={`reject-mark-${mark}`}
                        label={t(mark === "CURABLE" ? "reject_reason.gr.curable" : "reject_reason.gr.incurable")}
                        on={choice.curability === mark}
                        onPress={() => setChoice((c) => ({ ...c, curability: mark }))}
                      />
                    </View>
                  ))}
                </View>
              </>
            ) : null}
          </>
        ) : null}

        {civ === "EGYPTIAN"
          ? untrue.map((d) => (
              <View key={d.ordinal} testID={`reject-denial-${d.ordinal}`} style={[styles.choice, { borderColor: theme.hair2, flexDirection: "column", alignItems: "flex-start" }]}>
                <Txt variant="body">{t("reject_reason.eg.false_confession", { n: String(d.ordinal) })}</Txt>
                <Txt variant="caption" tone="muted">{d.text}</Txt>
              </View>
            ))
          : null}

        {/* 「其他 · 写一句」:地府、欧洲、希腊(选了文书之后)。埃及的理由不能另选,所以没有这一项。 */}
        {civ === "CHINESE" || civ === "EUROPEAN" || (civ === "GREEK" && choice.account) ? (
          <>
            <Choice testID="reject-OTHER" multi={civ === "GREEK"} label={otherLabel} on={has(OTHER)} onPress={() => pick(OTHER)} />
            {has(OTHER) ? (
              <Input
                testID="reject-note"
                label={otherLabel}
                labelHidden
                multiline
                maxLength={500}
                value={choice.note}
                onChangeText={(note) => setChoice((c) => ({ ...c, note }))}
              />
            ) : null}
          </>
        ) : null}

        {preview ? (
          <Txt variant="body" testID="reject-preview" style={{ backgroundColor: theme.s2, padding: space[3] }}>
            {`${t("reject.sheet.preview_label")} · ${preview}`}
          </Txt>
        ) : null}
    </>
  );
}

function greekReasonKey(code: string): string {
  switch (code) {
    case "PERJURY":
      return "reject_reason.gr.perjury";
    case "INJUSTICE":
      return "reject_reason.gr.injustice";
    case "MANY_DEATHS":
      return "reject_reason.gr_er.many_deaths";
    case "BETRAYAL":
      return "reject_reason.gr_er.betrayal";
    default:
      return "reject_reason.gr_er.enslavement";
  }
}

/** 判词,必填(用户 2026-12-31;空着服务端答 400 `note_required`)。没写时框下一句为什么落印是灰的。 */
function VerdictWords({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { t } = useI18n();
  return (
    <>
      <Input testID="swipe-notes" label={t("officer_app.seal.verdict_label")} multiline maxLength={NOTES_MAX} value={value} onChangeText={onChange} />
      {value.trim() ? null : <Txt variant="caption" tone="muted" testID="swipe-note-required">{t("judgment.fail_reason_errors.note_required")}</Txt>}
    </>
  );
}

/**
 * 判通过:写判词(必填),希腊多问一件 —— 判决写进哪一篇(D8;Design 第十一批第 3 条)。右滑过线后不落印,先弹这一页:
 * 两个选项各带一行去处(`judgment.greek_account.*_pass`),一句为什么要选(`.why`),下面是判语预览(第五批定稿)。
 * 刚打开时两项都不选,「通过 · 落印」是灰的 —— 不替官员猜。「放回」或下滑关掉,卡片回原位。
 */
export function PassSheet({
  open,
  judgment,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  judgment: JudgmentDetail;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (payload: ConcludeJudgmentPayload) => void;
}) {
  const { t } = useI18n();
  const theme = useTheme();
  const greek = judgment.civilization === "GREEK";
  const [account, setAccount] = useState<GreekAccount | null>(null);
  const [notes, setNotes] = useState(judgment.notes ?? "");
  const ready = (!greek || !!account) && notes.trim() !== "";
  const preview = account === "GORGIAS" ? t("verdict_doc.gr.verdict.isles") : account === "REPUBLIC" ? t("verdict_doc.gr_er.verdict.just") : null;
  return (
    <Sheet open={open} onClose={onCancel} edge={theme.hair} closeLabel={t("reject.sheet.cancel")}>
      <View testID="swipe-pass-sheet" style={{ padding: space[5], gap: space[3] }}>
        <Txt variant="label" tone="pos">{t("judgment.verdicts.passed")}</Txt>
        <Txt variant="title">{greek ? t("judgment.greek_account_label") : t("officer_app.seal.title", { name: judgment.soul_name })}</Txt>
        {greek ? <Txt variant="body" tone="muted">{t("judgment.greek_account.why")}</Txt> : null}
        {(greek ? GR_ACCOUNTS : []).map((a) => (
          <Choice
            key={a}
            testID={`pass-account-${a}`}
            label={t(a === "GORGIAS" ? "judgment.greek_account.gorgias" : "judgment.greek_account.republic")}
            sub={t(a === "GORGIAS" ? "judgment.greek_account.gorgias_pass" : "judgment.greek_account.republic_pass")}
            on={account === a}
            onPress={() => setAccount(a)}
          />
        ))}
        {preview ? (
          <Txt variant="body" testID="pass-preview" style={{ backgroundColor: theme.s2, padding: space[3] }}>
            {`${t("reject.sheet.preview_label")} · ${preview}`}
          </Txt>
        ) : null}
        <VerdictWords value={notes} onChange={setNotes} />
        <View style={{ flexDirection: "row", gap: space[3] }}>
          <ActionButton testID="pass-cancel" kind="outline" title={t("reject.sheet.cancel")} onPress={onCancel} />
          <ActionButton testID="pass-confirm" kind="primary" busy={busy} disabled={!ready} title={t("judgment.greek_account.confirm_pass")} onPress={() => onConfirm({ ...passPayload(judgment.civilization, account ?? ""), notes: notes.trim() })} style={{ flex: 1 }} />
        </View>
      </View>
    </Sheet>
  );
}

/**
 * 回读底页(偏好「落印前先确认」打开时,`prefs.tsx`):落印之前念一遍人名、案号、判决,没有计时,不自动关闭;按「落印」才发。
 * 第四十六批第一节第 8 条:三行同网页(人名 18 衬线、案号 16 等宽、判决 20 衬线,最大);「返回 / 落印」并排,
 * 落印在右、宽是返回的 1.4 倍、高 52。下滑底页等于返回(`Sheet` 的拖拽关闭走 `onClose`,即 `onCancel`)。
 * 「返回」排在前面,读屏从标题读起,不先落在「落印」上。
 */
export function SealReadbackSheet({
  open,
  judgment,
  verdict,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  judgment: Pick<Judgment, "soul_name" | "case_number" | "civilization">;
  verdict: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const theme = useTheme();
  const name = judgment.soul_name ?? "";
  const verdictLabel = verdict ? verdictText(t, judgment.civilization, verdict) : "";
  const line = (label: string, value: string, testID: string, face: object) => (
    <View style={[readback.line, { borderTopColor: theme.hair }]}>
      <Txt variant="body" tone="muted" style={readback.label}>
        {label}
      </Txt>
      <Txt testID={testID} style={[face, readback.value, { color: theme.ink }]}>
        {value}
      </Txt>
    </View>
  );
  return (
    <Sheet open={open} onClose={onCancel} edge={theme.hair} closeLabel={t("judgment.seal_readback.back")}>
      <View testID="swipe-readback-sheet" style={{ padding: space[5], gap: space[3] }}>
        <Txt variant="title">{t("judgment.seal_readback.title")}</Txt>
        <View>
          {line(t("judgment.seal_readback.soul"), name, "readback-name", { fontFamily: titleFamily(name), ...typeScale.lg })}
          {line(t("judgment.seal_readback.case"), judgment.case_number ?? "", "readback-case", { fontFamily: family.mono[400], ...typeScale.md })}
          {line(t("judgment.seal_readback.verdict"), verdictLabel, "readback-verdict", { fontFamily: titleFamily(verdictLabel), ...typeScale.head })}
        </View>
        <Txt variant="caption" tone="muted">
          {t("judgment.seal_readback.note")}
        </Txt>
        <View style={readback.buttons}>
          <ActionButton testID="readback-cancel" kind="outline" title={t("judgment.seal_readback.back")} onPress={onCancel} style={readback.back} />
          <ActionButton testID="readback-confirm" kind="primary" busy={busy} title={t("caseDesk.dossier.judge.seal")} onPress={onConfirm} style={readback.seal} />
        </View>
      </View>
    </Sheet>
  );
}

/** 第四十六批第一节第 8 条的尺寸:落印宽 1.4 倍(flex 1 : 1.4)、两键高 52。 */
export const READBACK_SEAL_FLEX = 1.4;
export const READBACK_BUTTON_H = 52;
const readback = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "baseline", gap: space[3], paddingVertical: space[3], borderTopWidth: 1 },
  label: { minWidth: 56 },
  value: { flexShrink: 1 },
  buttons: { flexDirection: "row", gap: space[2] },
  back: { flex: 1, minHeight: READBACK_BUTTON_H },
  seal: { flex: READBACK_SEAL_FLEX, minHeight: READBACK_BUTTON_H },
});

const styles = StyleSheet.create({
  choice: { flexDirection: "row", alignItems: "center", gap: space[3], minHeight: 48, paddingHorizontal: space[4], paddingVertical: space[2], borderWidth: 1, borderRadius: radius.control },
  mark: { width: 18, height: 18, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
});
