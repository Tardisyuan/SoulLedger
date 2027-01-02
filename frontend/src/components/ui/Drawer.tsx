"use client";

import type { ReactNode, RefObject } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { useI18n } from "@/src/contexts/I18nContext";
import { overlayMotion } from "@/src/lib/overlayMotion";

/**
 * 规范 v1 §2「抽屉 · 右侧 480 px · 不离开列表看详情」。
 *
 * The same Base UI `Dialog` the Modal is built on, so focus trapping, Escape,
 * scroll lock and focus return come from the primitive rather than from code
 * here. What this adds is the shape (a 480 px right panel, a 1px ink edge and no shadow (规范 v2),
 * block line under the header) and the J / K step between list rows.
 *
 * Focus return: Base UI returns focus to the element that had it on open. With
 * J / K the drawer is no longer showing the row that opened it, so callers pass
 * `finalFocus` to send focus back to the row the drawer is showing on close.
 */
interface DrawerProps {
  isOpen: boolean;
  onClose: () => void;
  title: ReactNode;
  /** Small mono hint at the header's right, e.g. "J / K 上下条 · Esc". */
  hint?: ReactNode;
  /** J — next row. Omitted (or undefined at the last row) means J does nothing. */
  onNext?: () => void;
  /** K — previous row. */
  onPrev?: () => void;
  /** Error bar under the header (spec: 错误时在抽屉头下出错误条). */
  error?: ReactNode;
  finalFocus?: RefObject<HTMLElement | null> | (() => HTMLElement | null);
  /** 钉在抽屉底部、不随内容滚走的一条(确认 / 取消)。改派层(v3 `.reassign-layer`)用。 */
  footer?: ReactNode;
  /**
   * `panel`(默认):右侧 480,手机上整屏。`layer`:v3 `.reassign-layer` —— 桌面右侧 390,
   * 手机(< 640)从底部升起、高 78%。两者的时长都是 v3 的开 240 / 关 180。
   */
  variant?: "panel" | "layer";
  children: ReactNode;
}

const POPUP_SHAPE = {
  panel:
    "inset-y-0 right-0 w-full sm:w-[480px] border-l data-ending-style:translate-x-3 data-starting-style:translate-x-3",
  layer:
    "inset-x-0 bottom-0 h-[78%] max-sm:rounded-t-panel border-t sm:inset-x-auto sm:inset-y-0 sm:right-0 sm:h-auto sm:w-[390px] sm:border-t-0 sm:border-l data-ending-style:translate-y-3 data-starting-style:translate-y-3 sm:data-ending-style:translate-y-0 sm:data-starting-style:translate-y-0 sm:data-ending-style:translate-x-3 sm:data-starting-style:translate-x-3",
} as const;

/** J / K only when the keystroke is not text entry. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

export function Drawer({ isOpen, onClose, title, hint, onNext, onPrev, error, finalFocus, footer, variant = "panel", children }: DrawerProps) {
  const { t } = useI18n();
  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop ref={overlayMotion} data-motion="fade"
          className="fixed inset-0 z-drawer bg-[oklch(var(--color-scrim)/var(--scrim-alpha))] transition-opacity duration-base ease-enter data-ending-style:duration-close data-ending-style:ease-exit data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup
          ref={overlayMotion}
          data-motion="fade"
          finalFocus={finalFocus}
          onKeyDown={(e) => {
            if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
            const key = e.key.toLowerCase();
            if (key === "j" && onNext) { e.preventDefault(); onNext(); }
            else if (key === "k" && onPrev) { e.preventDefault(); onPrev(); }
          }}
          data-variant={variant}
          className={`fixed z-drawer flex flex-col shadow-overlay bg-[oklch(var(--color-surface-1))] border-[oklch(var(--color-line))] transition-[opacity,translate] duration-base ease-enter data-ending-style:duration-close data-ending-style:ease-exit data-ending-style:opacity-0 data-starting-style:opacity-0 ${POPUP_SHAPE[variant]}`}
        >
          <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-2 border-b border-[oklch(var(--color-block))]">
            <Dialog.Title className="min-w-0 break-words text-lg text-[oklch(var(--color-ink))]">{title}</Dialog.Title>
            <span className="flex items-center gap-3 shrink-0">
              {hint && <span className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{hint}</span>}
              <Dialog.Close
                /* v3 层头的关闭键 44 × 44(`.reassign-layer header>button`)。 */
                className="inline-flex size-(--control-h-sm) items-center justify-center font-mono text-2xs text-[oklch(var(--color-ink-subtle))] hover:text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]"
                aria-label={t("common.close")}
              >
                Esc
              </Dialog.Close>
            </span>
          </div>
          {error && (
            <div
              role="alert"
              className="shrink-0 px-4 py-2 text-sm bg-[oklch(var(--color-danger-tint))] text-[oklch(var(--color-danger-on-tint))] border-b border-[oklch(var(--color-danger))]"
            >
              <span aria-hidden="true">✕ </span>
              {error}
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">{children}</div>
          {footer && <div className="shrink-0 px-4 py-3 border-t border-[oklch(var(--color-line))]">{footer}</div>}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
