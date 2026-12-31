"use client";

import { useEffect, useState } from "react";

import { useI18n } from "@/src/contexts/I18nContext";

interface PaginationProps {
  page: number;
  totalPages: number;
  count: number;
  /** There are more than `count` (`PaginatedResponse.count_capped`): shown as "10000+". */
  countCapped?: boolean;
  onPageChange: (page: number) => void;
  showInfo?: boolean;
}

/**
 * Prev/next was the whole control, and at 20 rows a page that is not enough.
 *
 * A tenant with a few thousand souls needs 150+ clicks to reach the tail, one
 * page at a time, with no way to say where it wants to be. First/last are two
 * buttons; the jump box is the one that actually changes the shape of the
 * task.
 *
 * WHY THE JUMP BOX IS NOT IN A FORM. Enter has to commit it, and the obvious
 * way to get that is to wrap it in a `<form>` — but this component is rendered
 * inside page bodies that already contain forms, and a nested form is not legal
 * HTML. So Enter is handled explicitly on the input instead, with
 * `preventDefault` so it cannot reach an enclosing form either. Same reason
 * every button here carries `type="button"`.
 *
 * WHY THE INPUT IS NOT CONTROLLED BY `page`. A controlled value fights the
 * operator mid-type: clearing the box to type "12" would immediately snap it
 * back to the current page. It syncs FROM `page` when the page changes
 * elsewhere, and is otherwise theirs.
 */
export function Pagination({ page, totalPages, count, countCapped, onPageChange, showInfo = true }: PaginationProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(String(page));

  useEffect(() => {
    setDraft(String(page));
  }, [page]);

  if (totalPages <= 1 && !showInfo) return null;

  const commit = () => {
    const parsed = Number.parseInt(draft, 10);
    if (!Number.isFinite(parsed)) {
      setDraft(String(page));
      return;
    }
    // Clamped rather than rejected: "999" on a 7-page list means "the end",
    // and bouncing it back with an error would be pedantry about a number the
    // operator did not have to know.
    const next = Math.min(Math.max(1, parsed), Math.max(1, totalPages));
    setDraft(String(next));
    if (next !== page) onPageChange(next);
  };

  // 规范 v1 §2 分页:方格、等宽 12 px,高按 sm 档(`--control-h-sm`,触屏 44、精确指针 32);悬停 surface-2、按下 surface-3,
  // 禁用用 disabled 墨色(首页的「上一页」)。
  // `whitespace-nowrap`:393 px 下「← 上一页」曾折成三行(箭头、上一、页),整条控件跟着变高。
  const stepButton =
    "rounded-control h-(--control-h-sm) min-w-(--control-h-sm) px-2 whitespace-nowrap font-mono text-xs border border-transparent text-[oklch(var(--color-ink-muted))] hover:bg-[oklch(var(--color-surface-2))] hover:text-[oklch(var(--color-ink))] active:bg-[oklch(var(--color-surface-3))] disabled:text-[oklch(var(--color-disabled-ink))] disabled:pointer-events-none";

  return (
    /* 放不下一行时计数在上、控件在下(`flex-wrap`),不再把计数挤成三行。 */
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 mt-4 px-2">
      {showInfo && (
        <p className="font-mono text-xs text-[oklch(var(--color-ink-subtle))] whitespace-nowrap">
          {t("pagination.info", {
            page: String(page),
            total: String(Math.max(1, totalPages)),
            count: countCapped ? `${count}+` : String(count),
          })}
        </p>
      )}
      <div className="flex items-center gap-2 ml-auto">
        {/* `type="button"` on every one. A <button> inside a <form> defaults to
            `submit`, and these sit in page bodies that do contain forms — a
            page turn would submit whatever form enclosed it. */}
        <button
          type="button"
          onClick={() => onPageChange(1)}
          disabled={page === 1}
          aria-label={t("pagination.first")}
          className={stepButton}
        >
          ⇤
        </button>
        <button
          type="button"
          onClick={() => onPageChange(Math.max(1, page - 1))}
          disabled={page === 1}
          className={stepButton}
        >
          {/* 窄屏只留箭头,文字留给读屏(按钮的可及名称不变)。 */}
          ← <span className="max-sm:sr-only">{t("common.prev")}</span>
        </button>

        {/* Mono + tabular-nums, like every other number in this app, so the
            box does not change width as the page count grows. */}
        <input
          type="text"
          inputMode="numeric"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
          }}
          aria-label={t("pagination.jump")}
          className="rounded-control h-(--control-h-sm) w-14 px-2 font-mono text-xs tabular-nums text-center bg-[oklch(var(--color-surface-1))] border border-[oklch(var(--color-block))] font-semibold text-[oklch(var(--color-ink))]"
        />

        <button
          type="button"
          onClick={() => onPageChange(page + 1)}
          disabled={page >= totalPages}
          className={stepButton}
        >
          <span className="max-sm:sr-only">{t("common.next")}</span> →
        </button>
        <button
          type="button"
          onClick={() => onPageChange(totalPages)}
          disabled={page >= totalPages}
          aria-label={t("pagination.last")}
          className={stepButton}
        >
          ⇥
        </button>
      </div>
    </div>
  );
}
