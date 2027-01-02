"use client";

import { useRef, useState, type MouseEvent } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { useI18n } from "@/src/contexts/I18nContext";
import { useTheme } from "@/src/contexts/ThemeContext";
import { useMedia } from "./HomePreview";
import { PEEK_FRAMES, PEEK_MS, peekStep } from "./homePreviewFrames";
import { langOf } from "./store";

/**
 * 「先看 30 秒」(Design 第二十七批 §一.6; redone 2027-01-03, user): an overlay, mounted only while open. One large picture at a
 * time, 7 s each: the demo's own screens (`public/demo-peek`, one set per language and theme), each with one sentence on what
 * happens there. It can be paused, stepped and swiped; the last button is the page's primary action. Narrow: full screen,
 * the picture cropped to the part the sentence is about. Focus trap and Escape come from Base UI's dialog.
 */
export function HomePeek({ open, onClose, onStart }: { open: boolean; onClose: () => void; onStart: (from: HTMLElement) => void }) {
  const { t } = useI18n();
  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop data-motion="fade" className="fixed inset-0 z-dialog bg-[oklch(var(--color-scrim)/var(--scrim-alpha))] transition-opacity duration-base ease-enter data-ending-style:duration-close data-ending-style:ease-exit data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Viewport className="fixed inset-0 z-dialog flex items-center justify-center md:p-4">
          <Dialog.Popup data-testid="demo-home-peek" data-motion="fade" className="demo-peek flex w-full flex-col gap-4 p-6 transition-[opacity,translate] duration-base ease-enter data-ending-style:duration-close data-ending-style:ease-exit data-ending-style:opacity-0 data-ending-style:translate-y-3 data-starting-style:opacity-0 data-starting-style:translate-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
                <Dialog.Title className="m-0 font-title text-lg text-[oklch(var(--color-ink))]">{t("demo.home.peek_title")}</Dialog.Title>
                <Dialog.Description className="m-0 text-sm text-[oklch(var(--color-ink-subtle))]">{t("demo.home.peek_sub")}</Dialog.Description>
              </div>
              <Dialog.Close aria-label={t("common.close")} className="flex size-8 shrink-0 items-center justify-center text-lg text-[oklch(var(--color-ink-muted))]">
                ×
              </Dialog.Close>
            </div>
            {open && <PeekFrames onStart={onStart} />}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function PeekFrames({ onStart }: { onStart: (from: HTMLElement) => void }) {
  const { t, locale } = useI18n();
  const { theme } = useTheme();
  const reduced = useMedia("(prefers-reduced-motion: reduce)");
  const [at, setAt] = useState(0);
  const [paused, setPaused] = useState(false);
  const swipe = useRef<number | null>(null);
  const step = (by: number) => setAt((i) => peekStep(i, by));
  const last = at === PEEK_FRAMES.length - 1;
  return (
    <>
      <ol className="m-0 grid list-none grid-cols-4 gap-2 p-0">
        {PEEK_FRAMES.map((frame, i) => (
          <li key={frame} className="min-w-0">
            <button
              type="button"
              aria-current={i === at ? "step" : undefined}
              onClick={() => setAt(i)}
              className="demo-peek-step flex min-h-11 w-full flex-col justify-center gap-2 text-left text-sm"
            >
              <span aria-hidden="true" className="demo-peek-progress">
                <span
                  key={i === at ? "run" : "rest"}
                  className="demo-peek-progress-fill"
                  data-run={i === at && !reduced ? "" : undefined}
                  data-full={i < at || (i === at && reduced) ? "" : undefined}
                  style={{ animationDuration: `${PEEK_MS}ms`, animationPlayState: paused ? "paused" : undefined }}
                  onAnimationEnd={(e) => e.animationName === "demo-peek-progress" && !reduced && step(1)}
                />
              </span>
              <span className="truncate">{t(`demo.home.peek_frames.${frame}`)}</span>
            </button>
          </li>
        ))}
      </ol>
      <div
        className="demo-peek-stage overflow-hidden"
        onPointerDown={(e) => (swipe.current = e.clientX)}
        onPointerUp={(e) => {
          const from = swipe.current;
          swipe.current = null;
          if (from !== null && Math.abs(e.clientX - from) > 40) step(e.clientX < from ? 1 : -1);
        }}
      >
        <div className="demo-peek-track flex" style={{ translate: `${-100 * at}% 0` }}>
          {PEEK_FRAMES.map((frame, i) => (
            <figure key={frame} data-frame={frame} aria-hidden={i !== at} className="m-0 w-full shrink-0">
              <img
                src={`/demo-peek/${frame}-${langOf(locale)}-${theme}.webp`}
                alt=""
                width={1440}
                height={849}
                draggable={false}
                decoding="async"
                className="demo-peek-shot block w-full object-cover"
              />
              <figcaption className="pt-4 font-title text-lg text-balance text-[oklch(var(--color-ink))]">{t(`demo.home.peek_lines.${frame}`)}</figcaption>
            </figure>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {!reduced && (
          <button type="button" disabled={last} onClick={() => setPaused((was) => !was)} className="demo-peek-nav mr-auto h-11 px-3 text-sm disabled:opacity-40">
            {t(paused ? "demo.home.peek_resume" : "demo.home.peek_pause")}
          </button>
        )}
        <button type="button" disabled={at === 0} onClick={() => step(-1)} className="demo-peek-nav h-11 px-3 text-sm disabled:opacity-40">
          ← {t("demo.home.peek_prev")}
        </button>
        <button type="button" disabled={last} onClick={() => step(1)} className="demo-peek-nav h-11 px-3 text-sm disabled:opacity-40">
          {t("demo.home.peek_next")} →
        </button>
        <button
          type="button"
          data-testid="demo-home-peek-done"
          onClick={(e: MouseEvent<HTMLButtonElement>) => onStart(e.currentTarget)}
          className="demo-home-cta inline-flex h-12 items-center gap-2 px-6 text-md max-md:w-full max-md:justify-center"
        >
          {t("demo.home.peek_done")} <span aria-hidden="true">→</span>
        </button>
      </div>
    </>
  );
}
