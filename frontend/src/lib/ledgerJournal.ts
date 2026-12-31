import type { LedgerJournalRow } from "@soulledger/core/api";
import { localMonth } from "@soulledger/core/domain/dates";
import { BCP47_FOR_LOCALE, type Locale } from "@soulledger/core/config/locale";
import { signedNumber } from "@soulledger/core/domain/signedNumber";

/** Pure helpers of the 功过总账 page (app/ledger/page.tsx). */

/** `YYYY-MM` of the current month — the backend cuts months in the hall's time zone. */
export const currentMonth = localMonth;

export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
}

/** `2026-12` as a heading: 「2026年12月」, "December 2026". */
export function formatMonth(month: string, locale: Locale): string {
  const [y, m] = month.split("-").map(Number);
  return new Intl.DateTimeFormat(BCP47_FOR_LOCALE[locale], { year: "numeric", month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, 1)));
}

/** A signed figure: `+1,284`, `−937` (U+2212), a bare `0`. */
export function signed(n: number): string {
  return signedNumber(n, { grouping: true });
}

/**
 * 逐行结余(补足 B10「结余」列):行按时间倒序到来,最新一行之后的余额就是期末,
 * 往下每一行再减去上一行的发生额(功 +、过 −)。只在拿到**整月**的行时成立 —— 页面
 * 因此不分页。
 */
export function runningBalances(rows: LedgerJournalRow[], closing: number | null): (number | null)[] {
  // VIEWER 拿到的 weight / 期末是 null(P-02):从那一行往下都算不出,记 null,不当 0 减。
  const out: (number | null)[] = [];
  let balance = closing;
  for (const r of rows) {
    out.push(balance);
    balance = balance === null || r.weight === null ? null : balance - (r.record_type === "MERIT" ? r.weight : -r.weight);
  }
  return out;
}

