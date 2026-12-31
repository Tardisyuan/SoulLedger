/**
 * 滑卡审判的规则(v4 S09 / S10,Design 第三~六批),不含界面:哪一边被天平挡住、「不过」的理由怎么选、
 * 选到什么程度「不过 · 落印」才可点、发给 `conclude/` 的是什么、判语预览写哪一句。
 *
 * 理由的代码与后端 `backend/apps/judgment/fail_reasons.py` 同一套(文字在 `reject_reason.*`):
 * - 地府:一个罪目或 OTHER;欧洲:恰好一项;希腊:先选文书,再在这套里多选,另加必选的可医 / 不可医;
 * - 埃及:不能选,理由由天平与 42 条否定告白列出(发 `fail_reasons` 或一句话都会被拒,所以这里也没有「其他」)。
 * 希腊判 PASSED 也要选文书(`greek_account_required`)。
 */
import type { ConcludeJudgmentPayload, GreekAccount, GreekCurability, JudgmentDetail } from "@soulledger/core/api/judgment";
import type { Locale } from "@soulledger/core/config/locale";
import { isDuatBarred, isHeldUntilFatedDate } from "@soulledger/core/domain/dates";
import { offenceCourt } from "@soulledger/core/domain/diyuCase";

type T = (key: string, vars?: Record<string, string>) => string;
export type Side = "left" | "right";

export const OTHER = "OTHER";
/**
 * 地府手机上先列的 4 条。定稿要按这位官员的使用频率排(第六批 ⑧),后端还没有这个数;
 * 没有记录时定稿用的就是这 4 条。ponytail: 固定顺序,有了按官员统计罪目的接口再换。
 */
export const CN_TOP = ["TRADE_FRAUD", "DEFYING_ELDERS", "SEIZING_PROPERTY", "MURDER"] as const;
export const EU_REASONS = ["MORTAL_SIN", "DENIED_IMMORTALITY", "NEUTRAL"] as const;
export const GR_ACCOUNTS: readonly GreekAccount[] = ["GORGIAS", "REPUBLIC"];
export const GR_REASONS: Record<GreekAccount, readonly string[]> = {
  GORGIAS: ["PERJURY", "INJUSTICE"],
  REPUBLIC: ["MANY_DEATHS", "BETRAYAL", "ENSLAVEMENT"],
};
/** 否认灵魂不灭落第 6 圈(第六批 ④;后端 disposition/services.py)。 */
export const DENIED_IMMORTALITY_CIRCLE = 6;
/** 左右滑过这个比例的宽度才算数(第三批「过 35% 宽度」)。 */
export const SWIPE_FRACTION = 0.35;
/** 被天平挡住的方向只拖得出这么远(第六批)。 */
export const BLOCKED_DRAG = 14;

export interface RejectChoice {
  reasons: string[];
  note: string;
  account: "" | GreekAccount;
  curability: "" | GreekCurability;
}
export const NO_CHOICE: RejectChoice = { reasons: [], note: "", account: "", curability: "" };

/** 埃及:天平判了通过就挡左滑(不过),判了不过就挡右滑(通过);别的文明、还没称出结果的都不挡。 */
export function blockedSide(j: Pick<JudgmentDetail, "civilization" | "admitted_balance">): Side | null {
  if (j.civilization !== "EGYPTIAN") return null;
  const weighed = j.admitted_balance?.weighing?.weighed_verdict;
  return weighed === "PASSED" ? "left" : weighed === "FAILED" ? "right" : null;
}

/** 点一项:地府、欧洲只能一项(换掉);希腊可多选(再点取消)。换文书时清掉另一套的理由。 */
export function toggleReason(civ: string, c: RejectChoice, code: string): RejectChoice {
  if (civ !== "GREEK") return { ...c, reasons: c.reasons[0] === code ? [] : [code] };
  return { ...c, reasons: c.reasons.includes(code) ? c.reasons.filter((r) => r !== code) : [...c.reasons, code] };
}

export function chooseAccount(c: RejectChoice, account: GreekAccount): RejectChoice {
  return account === c.account ? c : { ...c, account, reasons: c.reasons.filter((r) => r === OTHER) };
}

/** 「不过 · 落印」可点了吗(没选全时是灰的,S10)。 */
export function rejectReady(civ: string, c: RejectChoice): boolean {
  if (civ === "EGYPTIAN") return true;
  const otherOk = !c.reasons.includes(OTHER) || c.note.trim() !== "";
  if (civ === "GREEK") return !!c.account && !!c.curability && c.reasons.length > 0 && otherOk;
  return c.reasons.length === 1 && otherOk;
}

export function failPayload(civ: string, c: RejectChoice): ConcludeJudgmentPayload {
  if (civ === "EGYPTIAN") return { verdict: "FAILED" };
  return {
    verdict: "FAILED",
    fail_reasons: c.reasons,
    fail_reason_note: c.reasons.includes(OTHER) ? c.note.trim() : "",
    ...(civ === "GREEK" ? { greek_account: c.account, greek_curability: c.curability } : {}),
  };
}

export function passPayload(civ: string, account: "" | GreekAccount = ""): ConcludeJudgmentPayload {
  return civ === "GREEK" ? { verdict: "PASSED", greek_account: account } : { verdict: "PASSED" };
}

/**
 * 卷宗「判」抽屉(Design 第三十批 八.6)选的是哪一个判决 —— 与网页审判台同样四个(用户 2026-11-13;网页
 * `app/judgment/[id]/page.tsx` 的 `VERDICTS`,后端 `ConcludeSerializer.verdict`),去处由服务端按规则选(同滑卡审判)。
 * `PASSED` 只等希腊的文书,`FAILED` 等理由选全(`rejectReady`);`PURGATORY` / `RETRY` 不带文书与理由
 * (后端 `fail_reasons.check`:文书只在希腊的通过 / 不过上必选,理由只随不过)。
 */
export const SEAL_VERDICTS = ["PASSED", "FAILED", "PURGATORY", "RETRY"] as const;
export type SealVerdict = (typeof SEAL_VERDICTS)[number];
export interface SealChoice {
  verdict: SealVerdict | null;
  /** 希腊判通过时的文书。 */
  account: "" | GreekAccount;
  /** 判不过的理由。 */
  reject: RejectChoice;
  /** 判词(`notes`),必填:空着服务端答 400 `note_required`(用户 2026-12-31)。 */
  notes: string;
}
/** 判词最长几个字。 */
export const NOTES_MAX = 2000;
export const NO_SEAL: SealChoice = { verdict: null, account: "", reject: NO_CHOICE, notes: "" };

/** 「按住落印」可按了吗。 */
export function sealReady(civ: string, c: SealChoice): boolean {
  if (!c.notes.trim()) return false;
  if (c.verdict === "PASSED") return civ !== "GREEK" || !!c.account;
  if (c.verdict === "FAILED") return rejectReady(civ, c.reject);
  return c.verdict !== null;
}

/** 这个裁决此刻为什么落不了(服务端按结案那一条规则算好的 `barred_verdicts`):译文键或 null。 */
export function barredBy(j: Pick<JudgmentDetail, "barred_verdicts">, verdict: SealVerdict): string | null {
  const code = j.barred_verdicts?.[verdict];
  return code ? `sentence_plan.errors.${code}` : null;
}

/** 落印后还能不能走申诉:埃及、希腊的判决与「通过」都不能(用户 2027-01-01)。 */
export const appealable = (civ: string, verdict: SealVerdict | null): boolean =>
  civ !== "EGYPTIAN" && civ !== "GREEK" && verdict !== "PASSED";

/**
 * 「通过」为什么不能选(网页 `passedBarredBy` 的一半):罪目是五逆(400 `five_heinous_must_fail`)。另一半(埃及有「不实」
 * 告白,400 `untruthful_confession`)手机上不预先置灰:服务端拒收,抽屉写出它回的那句。返回译文键或 null。
 */
export function passBarredBy(j: { offence?: string | null }): string | null {
  return j.offence === "FIVE_HEINOUS" ? "judgment.detail.passed_barred_five_heinous" : null;
}

/** 发给 `conclude/` 的:各判决自己的那一份,加判词。 */
export function sealPayload(civ: string, c: SealChoice): ConcludeJudgmentPayload {
  const base =
    c.verdict === "FAILED" ? failPayload(civ, c.reject) : c.verdict === "PASSED" ? passPayload(civ, c.account) : { verdict: c.verdict ?? "" };
  return { ...base, notes: c.notes.trim() };
}

const HAN = ["〇", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
/** 殿号:中文写汉字(「四殿」「第四殿」,定稿如此),别的语言写数字。 */
export function courtNumeral(n: number, locale: Locale): string {
  return locale === "zh-Hans" && n >= 0 && n <= 10 ? HAN[n] : String(n);
}

/** 判语预览(`verdict_doc.*.verdict.*`);说不出去处的(地府「其他」、欧洲中立者以外、希腊未选标记)为 null。 */
export function previewOf(t: T, civ: string, c: RejectChoice, locale: Locale): string | null {
  const first = c.reasons[0];
  if (civ === "EGYPTIAN") return t("verdict_doc.eg.verdict.fail");
  if (civ === "CHINESE") {
    if (first === "FIVE_HEINOUS") return t("verdict_doc.cn.verdict.five_heinous");
    const court = offenceCourt(first);
    return court ? t("verdict_doc.cn.verdict.fail", { offence: t(`judgment.offences.${first}`), n: courtNumeral(court, locale) }) : null;
  }
  // 欧洲:中立者与否认灵魂不灭各有一句现成的判语。大罪的圈号要等选殿算出来;
  // 否认灵魂不灭不借「有未悔的大罪」那一句 —— 那会说一件理由没说的事。
  if (civ === "EUROPEAN") {
    if (first === "NEUTRAL") return t("verdict_doc.eu.verdict.antinferno");
    return first === "DENIED_IMMORTALITY" ? t("verdict_doc.eu.verdict.heresy") : null;
  }
  if (civ === "GREEK" && c.curability) {
    const mark = c.curability === "INCURABLE" ? "incurable" : "curable";
    if (c.account === "GORGIAS") return t(`verdict_doc.gr.verdict.${mark}`);
    if (c.account === "REPUBLIC") return t(mark === "incurable" ? "verdict_doc.gr_er.verdict.incurable" : "verdict_doc.gr_er.verdict.unjust");
  }
  return null;
}

const DAY = 86_400;
/** 卡片上的「已等 n 天」:从可认领起算,没有就从立案起算。 */
export function waitedDays(j: { claimable_since?: string | null; created_at: string }, now = Date.now()): number {
  const since = Date.parse(j.claimable_since ?? j.created_at);
  return Number.isNaN(since) ? 0 : Math.max(0, Math.floor((now - since) / (DAY * 1000)));
}

/** 还在候审:还到不了可认领的那天(枉死城候至阳寿、埃及入殿前、城隍未解送 …),期限还没开始。
 * 异端审判未裁(`heresy_trial_open`)只挡落印,不算候审:照样能认领,期限照走。 */
export function heldBeforeClaim(j: { conclude_refusal?: string | null; held_until?: string | null; duat_stage?: string | null }): boolean {
  return (!!j.conclude_refusal && j.conclude_refusal !== "heresy_trial_open") || isHeldUntilFatedDate(j) || isDuatBarred(j);
}

/**
 * 期限一格(`queue.deadline.*`):不计 / n 日 / 超 n 日。待定中停表,仍照剩下的写。
 * 候审中的写「候审中 · 不计期限」:服务端从可认领那天起算(`claimable_since` = `held_until`),
 * 候至 2056 年的案子按剩下的写就是「10956 日」(安卓真机 2026-11-06)。
 */
export function deadlineText(
  t: T,
  j: { deadline_remaining_seconds?: number | null; conclude_refusal?: string | null; held_until?: string | null; duat_stage?: string | null }
): string {
  if (heldBeforeClaim(j)) return t("queue.deadline.held");
  const s = j.deadline_remaining_seconds;
  if (s == null) return t("queue.deadline.none");
  if (s < 0) return t("queue.deadline.over", { n: String(Math.ceil(-s / DAY)) });
  return t("queue.deadline.days", { n: String(Math.ceil(s / DAY)) });
}
