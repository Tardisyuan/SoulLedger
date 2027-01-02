"use client";

import { useSyncExternalStore } from "react";
import { civilHour, type HourCiv } from "@soulledger/core/domain/civilHours";
import { useI18n } from "@/src/contexts/I18nContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { civSkinOf } from "@/src/lib/civSkin";
import { pad2 } from "@soulledger/core/domain/dates";

/**
 * 顶栏右侧的时辰标签(规范 v4 第七批 S01)。同批的「舒适 / 紧凑」2027-01-03 撤掉(用户):两档差别太小。
 */

// ── 时辰 ────────────────────────────────────────────────────────────────

const subscribeMinute = (onTick: () => void) => {
  // 对齐到整分:第一次在下一分开始时跳,之后每 60 秒。
  let interval = 0;
  const timeout = window.setTimeout(() => {
    onTick();
    interval = window.setInterval(onTick, 60_000);
  }, 60_000 - (Date.now() % 60_000));
  return () => {
    window.clearTimeout(timeout);
    window.clearInterval(interval);
  };
};
/** 分钟数作快照:同一分钟内值不变,React 不重渲染。服务端没有「此刻」,给 null(不画,免得水合不一致)。 */
const useMinute = () =>
  useSyncExternalStore(
    subscribeMinute,
    () => Math.floor(Date.now() / 60_000),
    () => null,
  );


/**
 * 「未时 · 14:40」(`hours.format`):按**观看者**的时区(浏览器的本地钟点),换算在 core 的 `civilHour`。
 * 没有文明(中性皮)不画。< 1280 不画:那以下顶栏只放得下面包屑与几个图标(问一问推开时右侧还要让出 420)。放不下时截断(min-w-0 truncate),不把顶栏撑宽。
 */
export function HoursChip() {
  const { t } = useI18n();
  const civ = civSkinOf(useTenant().user?.tenant?.code ?? null);
  const minute = useMinute();
  if (minute === null || civ === "neutral") return null;
  const now = new Date(minute * 60_000);
  const hour = civilHour(civ as HourCiv, now);
  const text = t("hours.format", { name: t(hour.key, hour.params), time: `${pad2(now.getHours())}:${pad2(now.getMinutes())}` });
  return (
    <span data-testid="shell-hours" title={text} className="hidden min-w-0 truncate whitespace-nowrap font-mono text-xs text-[oklch(var(--color-ink-muted))] min-[1280px]:block">
      <time dateTime={`${pad2(now.getHours())}:${pad2(now.getMinutes())}`}>{text}</time>
    </span>
  );
}
