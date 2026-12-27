"use client";

import { fieldControl } from "@/src/components/ui/Field";
import { cn } from "@/lib/utils";

/**
 * 列表筛选的日期起止:两个定宽的 `<input type="date">` 中间一道短线(2026-12-28)。此前各页各写一对,
 * 在 flex 里被拉成整行、半行宽。`max` / `min` 互相卡住,起不会晚于止。
 */
export function DateRange({
  from,
  to,
  onChange,
  fromLabel,
  toLabel,
  testId,
  suffix = "",
}: {
  from: string;
  to: string;
  onChange: (_from: string, _to: string) => void;
  /** 读屏名,也是悬停提示。 */
  fromLabel: string;
  toLabel: string;
  /** `<testId>-from` / `<testId>-to`,再接 `suffix`(同一页窄屏那一份)。 */
  testId: string;
  suffix?: string;
}) {
  const input = cn(fieldControl({ size: "md" }), "w-36 min-w-0 shrink");
  return (
    <span className="flex shrink-0 items-center gap-2">
      <input
        type="date"
        data-testid={`${testId}-from${suffix}`}
        aria-label={fromLabel}
        title={fromLabel}
        value={from}
        max={to || undefined}
        onChange={(e) => onChange(e.target.value, to)}
        className={input}
      />
      <span aria-hidden="true" className="text-sm text-[oklch(var(--color-ink-muted))]">–</span>
      <input
        type="date"
        data-testid={`${testId}-to${suffix}`}
        aria-label={toLabel}
        title={toLabel}
        value={to}
        min={from || undefined}
        onChange={(e) => onChange(from, e.target.value)}
        className={input}
      />
    </span>
  );
}
