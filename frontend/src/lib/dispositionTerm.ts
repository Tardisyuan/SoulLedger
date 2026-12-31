import type { Disposition } from "@soulledger/core/api";
import type { HistoricalDate } from "@soulledger/core/domain/dates";
import { daysLeft, historicalDateMs, termFraction } from "@soulledger/core/domain/term";

/** 刑期上限,同后端 `disposition.default_terms.MAX_TERM_YEARS`。 */
export const MAX_TERM_YEARS = 100000;

/** 填了、但不是 `min` 至上限的整数。空白不算错(后端按界域填默认刑期)。 */
export const termYearsInvalid = (years: string, min = 1): boolean =>
  years.trim() !== "" && !(/^\d+$/.test(years.trim()) && Number(years) >= min && Number(years) <= MAX_TERM_YEARS);

/** 超过这个界域默认刑期的十倍,要写理由(同后端 `default_terms.is_long_term`,用户 2027-01-01)。 */
export const isLongTerm = (years: number, defaultYears: number | null | undefined): boolean =>
  !!defaultYears && years > defaultYears * 10;

/**
 * 处置页「执行中」一段的期限条 TermBar 读数。
 *
 * 分段不在这里算了:期满由服务端的每日期满检查写下 `expired_at`,页面按 `?section=` 取三段
 * (`apps/disposition/models.py` 的 `SECTION_FILTERS`)。这里只回答「期限条画到哪」:
 * 起点是 `term_start`,终点是服务端算好的 `term_end`(与期满检查同一个算法)。服务端没给
 * `term_end` 而起点与年限都在时才自己加年限 —— 旧载荷的兜底,不是另一套判定。
 *
 * 过了终点、检查还没跑到的行(检查一天一次)仍排在「执行中」,不在前端把它挪进「期满」:条画满,
 * `overdue` 为真,行末写「期满未释放」,不写「余 0 天 · 服刑中」。
 */
export type TermState =
  | { kind: "eternal" }
  /** 非永恒却没记期限(希腊 FAILED 的正常情形,见 Disposition.sentence_years 的注释)。 */
  | { kind: "no_term" }
  | { kind: "no_start"; years: number }
  | { kind: "running"; start: HistoricalDate; end: HistoricalDate; fraction: number; daysLeft: number; overdue: boolean };

export function termState(
  d: Pick<Disposition, "is_eternal" | "sentence_years" | "term_start" | "term_end">,
  now: number
): TermState {
  if (d.is_eternal) return { kind: "eternal" };
  const years = d.sentence_years;
  if (years === null || years === undefined) return { kind: "no_term" };
  const start = d.term_start;
  if (!start) return { kind: "no_start", years };
  const end: HistoricalDate = d.term_end ?? { ...start, year: start.year + years };
  const from = historicalDateMs(start);
  const to = historicalDateMs(end);
  const left = daysLeft(to, now);
  return {
    kind: "running",
    start,
    end,
    // A zero-length or inverted term has nothing to measure (the soul app hides its bar);
    // this page always draws one, and a term with no length is served.
    fraction: termFraction(from, to, now) ?? 1,
    daysLeft: left,
    overdue: left === 0,
  };
}
