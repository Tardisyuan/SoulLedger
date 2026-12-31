/**
 * Historical dates, as the backend's `HistoricalDateField` sends them.
 *
 * SPLIT OUT OF `frontend/lib/utils.ts`, which held these beside `cn()` — a
 * `tailwind-merge` wrapper carrying a forty-line note about the eight-step type
 * scale. Two unrelated things sharing a file because both were "utils": one is
 * a Tailwind class-name resolver that only means something in a browser, the
 * other is how this product writes down a date. `lib/api/souls.ts` and
 * `lib/api/ledger.ts` imported `HistoricalDate` from it, so the API contract
 * had a type-only dependency on the CSS layer. `cn()` stays in the frontend;
 * this comes here.
 */
import { BCP47_FOR_LOCALE, DEFAULT_LOCALE, isLocale, type Locale } from "../config/locale";

export interface HistoricalDate {
  year: number;
  month: number | null;
  day: number | null;
}

/**
 * Month names, written out per locale instead of asked of `Intl`.
 *
 * THE TWO DEFECTS THIS TABLE REPLACES. The line was
 * `new Date(2000, month - 1).toLocaleString("en", { month: "long" })`.
 *
 *   1. The locale was the literal `"en"`, in a package whose `DEFAULT_LOCALE`
 *      is `zh-Hans` and which ships three bundles. A Chinese-locale user read
 *      `1066 CE · March 15`. Nothing asserted the month name — that string was
 *      unexamined, not pinned.
 *   2. `toLocaleString` is only required to honour the options bag where the
 *      runtime has ICU data. On a React Native Android build without full ICU
 *      it ignores `{ month: "long" }` and returns the whole date, so the same
 *      line renders `1066 CE · Wed Mar 01 2000 15`. This package is consumed by
 *      React Native (see the `lib` note in tsconfig.json), so that is a real
 *      target, not a hypothetical one.
 *
 * A table has neither failure mode: twelve strings per locale, no runtime data
 * to be missing, and adding a fourth locale to `Locale` makes this a type error
 * rather than a silent fallback.
 */
const MONTH_NAMES_EN = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/**
 * `egy` used to reuse the English names until Design batch 60 (2026-10-29) gave `Abed 1` … `Abed 12`.
 *
 * `messages/egy.json` carries no month names — it is an English base with the
 * Egyptian terminology substituted in, which is the same reason
 * `config/locale.ts` maps `egy` to `en` for `<html lang>` and `I18nContext`
 * maps it to `en` for `Intl`. Written as an entry here so that the day a real
 * civil-calendar month list (Thoth, Phaophi, …) is decided, there is one place
 * holding the decision instead of a `?? MONTH_NAMES_EN` nobody can find.
 */
const MONTH_NAMES: Record<Locale, readonly string[]> = {
  // 数字月名(`3月`)而不是汉字月名(`三月`),而这是一个被问过并保留的决定,
  // 不是没想过。语言包里**根本没有月份名** —— 45 个键里 41 个不在任何包里,
  // 见 `6bdfe87` —— 所以这里没有文案决定可依,只能从别处的惯例推。
  //
  // 依的是应用自己的惯例:`I18nContext` 的 formatDate 走 `Intl`,而 `Intl` 对
  // zh-Hans 出的是 `1970年1月1日`。历史日期若写成 `三月十五日`,同一个屏幕上
  // 就会有两种中文日期风格,而分歧的理由(一个是历史日期、一个是系统时间戳)
  // 对读者不可见。
  //
  // 想改成汉字的话,`config/civilizationSigil.ts` 已经有 `toHanNumeral`,
  // 改动是这一行加 MONTH_DAY 的 zh-Hans 分支;但那时应当连 formatDate 一起改,
  // 否则只是把不一致挪了个位置。
  "zh-Hans": ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
  en: MONTH_NAMES_EN,
  // Design 第六十批(2026-10-29):`Abed` + 数字,同中文「3月」的结构。不用埃及历月名(Thoth 约从公历 9 月中起),
  // 免得读者以为日期换了历法 —— 日期本身仍是公历。
  egy: ["Abed 1", "Abed 2", "Abed 3", "Abed 4", "Abed 5", "Abed 6", "Abed 7", "Abed 8", "Abed 9", "Abed 10", "Abed 11", "Abed 12"],
};

/**
 * How a month and a day join, per locale. Not a shared `${month} ${day}`:
 * `3月 15` is not how a date is written in Chinese, and half-localising the
 * month while leaving the English spacing would trade one wrong string for
 * another.
 */
const MONTH_DAY: Record<Locale, (monthName: string, day: number) => string> = {
  "zh-Hans": (monthName, day) => `${monthName}${day}日`,
  en: (monthName, day) => `${monthName} ${day}`,
  egy: (monthName, day) => `${monthName} Hru ${day}`,
};

/**
 * Format a HistoricalDate for display.
 * Shows year with BCE/CE suffix, month/day only when present.
 *
 * `locale` defaults to `DEFAULT_LOCALE`, not to English: a call site that
 * passes nothing gets the package's own default, which is the whole point of
 * the argument existing. `packages/core` cannot read a React context, so the
 * locale has to arrive from the caller — every production call site is inside
 * a component with `useI18n()` in scope and passes the real one.
 *
 * @example
 * formatHistoricalDate({ year: -44, month: 3, day: 15 }, "en") // "44 BCE · March 15"
 * formatHistoricalDate({ year: -44, month: 3, day: 15 }) // "前44年3月15日"
 * formatHistoricalDate({ year: 1066, month: null, day: null }) // "1066年"
 */
export function formatHistoricalDate(
  date: HistoricalDate | null | undefined,
  requested: Locale = DEFAULT_LOCALE
): string | null {
  if (!date) return null;
  // The type says Locale, but values reach here untyped (a persisted cookie, a test's mocked
  // `useI18n()` saying "zh"): an unknown one indexed MONTH_NAMES to `undefined` and threw.
  const locale: Locale = isLocale(requested) ? requested : DEFAULT_LOCALE;

  const { year, month, day } = date;

  // Format year with BCE/CE suffix
  let yearStr: string;
  if (locale === "zh-Hans") {
    // 用户 2026-10-29:中文公元写「2026年」、公元前写「前44年」,不再带 CE / BCE(英文不动)。
    yearStr = year <= 0 ? `前${Math.abs(year)}年` : `${year}年`;
  } else if (locale === "egy") {
    // Design 第六十批:公元不加词(同中文);公元前写 `Tepy Er Kristos`(在基督之前,同受洗那组「生于基督之前」)。
    // 年份前不加 `Renpet`:`Renpet 1066` 在词表里读作「1066 年的时长」。
    yearStr = year <= 0 ? `${Math.abs(year)} Tepy Er Kristos` : `${year}`;
  } else if (year <= 0) {
    // BCE: year -1 is "1 BCE", year -44 is "44 BCE"
    yearStr = `${Math.abs(year)} BCE`;
  } else {
    yearStr = `${year} CE`;
  }

  // Add month if present
  if (month !== null) {
    // 中文「2026年11月22日」一气写完(用户 2026-12-29);英文、埃及文照旧隔一个「 · 」。
    const joint = locale === "zh-Hans" ? "" : " · ";
    // A month outside 1-12 is a malformed payload, not a date: fall back to the
    // year alone rather than printing `undefined`. The old `new Date(2000, 12)`
    // silently rolled over into the next January.
    const monthName = MONTH_NAMES[locale][month - 1];
    if (monthName === undefined) return yearStr;
    if (day !== null) {
      return `${yearStr}${joint}${MONTH_DAY[locale](monthName, day)}`;
    }
    return `${yearStr}${joint}${monthName}`;
  }

  // Just year
  return yearStr;
}

/**
 * An ISO calendar day (`YYYY-MM-DD`, the shape `Judgment.held_until` comes in) in the same words as
 * `formatHistoricalDate` — 「2027年12月1日」, not the raw string. Anything else comes back as given.
 */
export function formatIsoDay(iso: string | null | undefined, locale: Locale = DEFAULT_LOCALE): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
  return m ? (formatHistoricalDate({ year: +m[1], month: +m[2], day: +m[3] }, locale) ?? "") : (iso ?? "");
}

/**
 * A server timestamp as both apps print it in mono: `YYYY-MM-DD HH:mm`, in the device's own time zone.
 * Null for nothing or an unparseable value. One copy (cq-apps 2026-10-30 #3): it was the soul app's
 * `formatStamp` and the officer app's `formatWhen`, line for line.
 */
export function formatStamp(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${localDateString(d)} ${hhmm(d)}`;
}

/**
 * Held in 枉死城 right now (第五十一批): the judgment is untimely and its fated date is still ahead. The same
 * rule as the server's claim guard (`held_until > localdate()`), so a held row never offers a claim the server
 * would refuse. Here rather than beside `judgmentApi` so screens whose tests stub that module keep the real rule.
 */
export function isHeldUntilFatedDate(j: { held_until?: string | null }, now: Date = new Date()): boolean {
  return !!j.held_until && j.held_until > localDateString(now);
}

/**
 * 埃及的案子到不了两真之殿(review P2-9,docs/01 §4.2):无名者不入冥界、葬仪不当走不完旅程。永远候着,
 * 服务端拒绝认领与结案(409 `duat_unfinished`),所以界面不放「认领」。
 */
export function isDuatBarred(j: { duat_stage?: string | null }): boolean {
  return j.duat_stage === "NAMELESS" || j.duat_stage === "IMPROPER_BURIAL";
}

/** 此刻该写的入殿前情形:木乃伊 70 天过了就不再写(库里的 EMBALMING 没有到期任务去清);没有是空串。 */
export function duatStageNow<S extends string>(j: { duat_stage?: S | null; held_until?: string | null }): S | "" {
  return j.duat_stage === "EMBALMING" && !isHeldUntilFatedDate(j) ? "" : (j.duat_stage ?? "");
}

/** `YYYY-MM-DD` in the user's own time zone (`toISOString` would give the UTC day). */
export function localDateString(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/*
 * The backend's calendar is UTC (`backend/config/settings.py` `TIME_ZONE = "UTC"`; month quotas start at
 * `timezone.localtime()`'s month, which is UTC). A filter or a title that must agree with what the server
 * counts uses these, never the device's local fields (audit 2026-11-26 §2.2: four copies, two of them
 * mixing a local `setDate` with a UTC `toISOString` day in one computation).
 */
const DAY_MS = 86_400_000;

/** `YYYY-MM` of `now` in UTC: the month the backend is counting. */
export function utcMonth(now: Date = new Date()): string {
  return `${now.getUTCFullYear()}-${pad2(now.getUTCMonth() + 1)}`;
}

/** `YYYY-MM-DD`: the UTC day `days` × 24 h before `now`. */
export function utcDaysAgo(days: number, now: Date | number = new Date()): string {
  return new Date(+now - days * DAY_MS).toISOString().slice(0, 10);
}

/** The 全部 · 7 天 · 30 天 date filter of the audit and soul-event lists. */
export type DatePreset = "" | "7d" | "30d";

/** `start_date` of a {@link DatePreset}: 7 or 30 days back from now (UTC day); "" for 全部. */
export function datePresetStart(preset: DatePreset, now: Date = new Date()): string {
  return preset ? utcDaysAgo(preset === "7d" ? 7 : 30, now) : "";
}

/**
 * Two-digit zero padding, and the two clock pieces both apps print (refactor audit 2026-11-08 P4: these
 * were copied into eight files). All read the device's local fields, never UTC.
 */
export const pad2 = (n: number): string => String(n).padStart(2, "0");
/** `HH:mm`, device time. */
export const hhmm = (d: Date): string => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
/** `MM-DD`, device time. */
export const mmdd = (d: Date): string => `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/**
 * 列表里的日期(第三十批「卷宗」第 1 步,Design v4 第三十批回复第三节「日期」):当年的省年份、不写秒;跨年的写全年。
 * zh-Hans「10月28日 14:05」/「2025年10月28日 14:05」,en「Oct 28, 14:05」/「Oct 28, 2025, 14:05」;
 * `time: false` 只写日子。显示用 sans + tabular-nums、不换行 —— 那是调用处的类(`whitespace-nowrap tabular-nums`)。
 * 「当年」按设备本地时间判断(与 `localDateString` 同一个钟)。读不出的值返回 null,由调用处画 MissingValue。
 *
 * ponytail: 走 `Intl`,所以只给网页用;React Native 没有完整 ICU 时 `month: "short"` 可能被忽略(见上面月名表的
 * 第 2 条),App 要用时先换成表驱动。
 */
export function formatListDate(
  value: Date | string | number | null | undefined,
  locale: Locale = DEFAULT_LOCALE,
  { time = true, now = new Date() }: { time?: boolean; now?: Date } = {},
): string | null {
  if (value === null || value === undefined || value === "") return null;
  // 只有日期的值(`2026-12-01`)是日历上的一天,没有时刻:按本地零点读(`new Date` 会当成 UTC,西半球印成前一天),也不写时分。
  const day = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = value instanceof Date ? value : new Date(day ? `${value}T00:00` : value);
  if (!Number.isFinite(date.getTime())) return null;
  // `Intl` 写公元前的年份不带纪元:「前202年」会印成「202年」。
  if (date.getFullYear() <= 0) {
    return formatHistoricalDate({ year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() }, locale) ?? "";
  }
  const options: Intl.DateTimeFormatOptions = {
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
    ...(time && !day ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : {}),
  };
  return new Intl.DateTimeFormat(BCP47_FOR_LOCALE[isLocale(locale) ? locale : DEFAULT_LOCALE], options).format(date);
}

/**
 * 「数据截至」后面的那段时间(规范 v3 A4):同一天只写时分,不是同一天写「月-日 时:分」,
 * 跨年补年份。「同一天」「跨年」按用户所在时区的日历算(和 `formatDateTime` 一致);
 * 时分由调用方的 `formatTime`(当前语言)排。接口没给时间、或给的不是时间,返回 null ——
 * 调用方整句不写,不放占位。网页的 `dashboard.data_as_of` 与灵魂端的 `soul_app.stale.line`
 * (Design v4 第六十一批 E6:「同一个格式化器」)都读这一个;此前它只在 frontend/src/lib/formatAsOf.ts。
 */
export function formatAsOf(
  asOf: string | null | undefined,
  now: Date,
  formatTime: (value: Date, options?: Intl.DateTimeFormatOptions) => string,
): string | null {
  if (!asOf) return null;
  const at = new Date(asOf);
  if (Number.isNaN(at.getTime())) return null;

  const time = formatTime(at, { hour: "2-digit", minute: "2-digit" });
  if (at.getFullYear() !== now.getFullYear()) {
    return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${time}`;
  }
  if (at.getMonth() !== now.getMonth() || at.getDate() !== now.getDate()) {
    return `${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${time}`;
  }
  return time;
}
