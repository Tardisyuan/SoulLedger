"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { useQuery } from "@tanstack/react-query";
import {
  isOfficerEmptyAnswer,
  officerAssistApi,
  type OfficerAssistConversation,
  type OfficerAssistScreen,
  type OfficerAssistTracedMessage,
} from "@soulledger/core/api/officer-assist";
import { useI18n } from "@/src/contexts/I18nContext";
import { overlayMotion } from "@/src/lib/overlayMotion";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { officerAssistSuggestions } from "@soulledger/core/config/officerAssistSuggestions";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { useHallCivilization } from "@/src/components/plaque/useHall";
import { StreamingText, WaitingDots } from "./StreamingText";
import { AnswerTrace } from "./AnswerTrace";
import type { OfficerAssist } from "./useOfficerAssist";

/**
 * Canvas 「灵魂簿 官员端 · 问一问」: the header entry (1b) and the panel
 * (1c–1g). ≥ 1024 px the panel is pushed beside the page — a complementary
 * region that takes no focus on its own and locks nothing; below it is a right
 * drawer over a scrim, and then, only then, a modal dialog. The 1024–1279
 * narrower page padding lives on AppLayout's content wrapper.
 *
 * Colours are the console's tokens (ink / line / block / accent), not the
 * canvas's hex values. Nothing here approves, submits or assigns: the panel
 * only reads (1a 四).
 */

/** A page's title, from the page's own namespace; everything else is 「其他页」. */
const PAGE_TITLE: Partial<Record<OfficerAssistScreen, string>> = {
  judgment: "judgment.title",
  workflow: "workflow.title",
  dispatch: "dispatch.title",
  scheduler: "scheduler.title",
  "soul-inbox": "soul_inbox.title",
  "sentence-requests": "sentence_plan.inbox_title",
};

/** The 问 / 答 square: decoration, the text beside it says the same. */
function Seal({ glyph }: { glyph: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-5 w-5 shrink-0 items-center justify-center border border-[oklch(var(--color-accent-ink))] text-2xs text-[oklch(var(--color-accent-ink))]"
    >
      {glyph}
    </span>
  );
}

// The toolbar entry (1b) is `OfficerAssistEntry.tsx`, kept out of this module so the shell can load the panel lazily.

/**
 * The panel runs from the very top of the viewport, pushed or overlaid. (Design E 组 started it below a
 * 28px connection bar fixed across the top; v4 第八批 moved the connection state into the toolbar as a
 * pill, so there is nothing above the panel to clear any more.)
 */
export function OfficerAssistPanel({ assist }: { assist: OfficerAssist }) {
  const { t } = useI18n();
  if (!assist.open) return null;
  const label = t("officer_assist.title");
  const top = "top-0";

  if (assist.pushed) {
    return (
      <aside
        ref={assist.panelRef}
        aria-label={label}
        data-testid="officer-assist-panel"
        data-assist-mode="pushed"
        className={`fixed ${top} bottom-0 right-0 z-masthead flex w-[420px] flex-col border-l border-[oklch(var(--color-line))] bg-[oklch(var(--color-canvas))] shadow-overlay`}
      >
        <PanelBody assist={assist} />
      </aside>
    );
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open, details) => {
        // A5: Esc while an answer is being written stops it; it does not close the drawer.
        if (!open && details.reason === "escape-key" && assist.pending) assist.stop();
        else if (!open) assist.close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop ref={overlayMotion} data-motion="fade" className="fixed inset-0 z-dialog bg-[oklch(var(--color-scrim)/var(--scrim-alpha))] transition-opacity duration-base ease-enter data-ending-style:duration-close data-ending-style:ease-exit data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup
          ref={(node) => {
            assist.panelRef.current = node;
            const leave = overlayMotion(node);
            if (!leave) return;
            return () => {
              assist.panelRef.current = null;
              leave();
            };
          }}
          data-motion="fade"
          aria-label={label}
          aria-modal="true"
          data-testid="officer-assist-panel"
          initialFocus={assist.inputRef}
          finalFocus={assist.entryRef}
          data-assist-mode="overlay"
          className={`fixed ${top} bottom-0 right-0 z-dialog flex w-[min(420px,100vw)] flex-col border-l border-[oklch(var(--color-line))] bg-[oklch(var(--color-canvas))] shadow-overlay transition-[opacity,translate] duration-base ease-enter data-ending-style:duration-close data-ending-style:ease-exit data-ending-style:opacity-0 data-ending-style:translate-x-6 data-starting-style:opacity-0 data-starting-style:translate-x-6`}
        >
          <PanelBody assist={assist} />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function useClock() {
  const { t, formatDateTime } = useI18n();
  const hm = (iso: string) => formatDateTime(iso, { hour: "2-digit", minute: "2-digit" });
  return {
    hm,
    /** 1e: 「今天 10:12」, or 「09-27 16:05」. */
    when: (iso: string) =>
      new Date(iso).toDateString() === new Date().toDateString()
        ? `${t("officer_assist.today")} ${hm(iso)}`
        : formatDateTime(iso, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }),
  };
}

function usePageTitle() {
  const { t } = useI18n();
  // 「受刑请求」 in 地府, 「去处请求」 elsewhere (v4 batch 12 §1), as the sidebar reads it for this hall.
  const hallCiv = useHallCivilization();
  return (screen: OfficerAssistScreen) => {
    const key = PAGE_TITLE[screen];
    return key ? t(civKey(t, key, hallCiv)) : t("officer_assist.page_other");
  };
}

function HeadButton({ onClick, children, label }: { onClick: () => void; children: ReactNode; label?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="h-(--control-h-sm) px-2 text-xs text-[oklch(var(--color-ink-muted))] hover:bg-[oklch(var(--color-surface-2))] hover:text-[oklch(var(--color-ink))]"
    >
      {children}
    </button>
  );
}

function PanelBody({ assist }: { assist: OfficerAssist }) {
  const { t } = useI18n();
  const pageTitle = usePageTitle();
  const history = assist.view === "history";
  const hasThread = assist.thread.messages.length > 0 || assist.pending !== null;
  return (
    <>
      {/* Design E 组: a fixed 48 px head on a 1px ink rule, no pattern band — the band belongs
          to the plaque alone, so this head does not follow the plaque's height. */}
      <div data-testid="officer-assist-head" className="flex h-12 shrink-0 items-center gap-2 border-b border-[oklch(var(--color-ink))] px-3">
        {history ? (
          <HeadButton onClick={() => assist.setView("chat")} label={t("officer_assist.back_label")}>←</HeadButton>
        ) : (
          <Seal glyph="问" />
        )}
        <span className="text-sm text-[oklch(var(--color-ink))]">
          {history ? t("officer_assist.history_title") : t("officer_assist.title")}
        </span>
        {!history ? (
          // v4 S03:标题旁写「关于这一页 · {page}」(`shell.ask.context`);只读的说明挪到输入框下(`shell.ask.scope_note`)。
          <span
            data-testid="officer-assist-context"
            className="min-w-0 flex-1 truncate text-2xs text-[oklch(var(--color-ink-subtle))]"
            title={t("shell.ask.context", { page: pageTitle(assist.screen) })}
          >
            {t("shell.ask.context", { page: pageTitle(assist.screen) })}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {!history ? <HeadButton onClick={() => assist.setView("history")}>{t("officer_assist.history")}</HeadButton> : null}
        {history || hasThread ? <HeadButton onClick={assist.startNew}>{t("officer_assist.new")}</HeadButton> : null}
        <HeadButton onClick={assist.close} label={t("officer_assist.close")}>✕</HeadButton>
      </div>
      <p aria-live="polite" className="sr-only">
        {assist.announce}
      </p>
      {history ? <History assist={assist} /> : <Chat assist={assist} />}
    </>
  );
}

function Notice({ tone = "info", role, children }: { tone?: "info" | "warn"; role?: "alert"; children: ReactNode }) {
  const border = tone === "warn" ? "border-[oklch(var(--color-warning))]" : "border-[oklch(var(--color-line))]";
  return (
    <div role={role} className={`border-l-2 ${border} bg-[oklch(var(--color-surface-1))] px-3 py-2 text-sm text-[oklch(var(--color-ink-muted))]`}>
      {children}
    </div>
  );
}

function Chat({ assist }: { assist: OfficerAssist }) {
  const { t, locale } = useI18n();
  const { hm } = useClock();
  const pageTitle = usePageTitle();
  const scroller = useRef<HTMLDivElement>(null);
  const { thread, pending, failure } = assist;
  // A4: follow new text while the reader is at the bottom; scrolled up, stop and offer 「↓ 最新」.
  const [follow, setFollow] = useState(true);
  const toBottom = () => {
    const node = scroller.current;
    if (node) node.scrollTop = node.scrollHeight;
  };

  useEffect(() => {
    if (follow) toBottom();
  }, [thread.messages.length, pending, failure, follow]);

  if (failure?.kind === "not_configured" || failure?.kind === "turned_off" || failure?.kind === "cap_reached") {
    return (
      <div className="flex-1 overflow-y-auto overscroll-contain p-4">
        <Notice role="alert">
          <p className="mb-1 text-sm text-[oklch(var(--color-ink))]">{t(`officer_assist.${failure.kind}_title`)}</p>
          <p>{t(`officer_assist.${failure.kind}_body`)}</p>
        </Notice>
      </div>
    );
  }

  const empty = thread.messages.length === 0 && pending === null && failure?.kind !== "unanswered";
  const suggestions = officerAssistSuggestions(assist.role, assist.screen, locale);
  const pageName = PAGE_TITLE[assist.screen] ? pageTitle(assist.screen) : t("officer_assist.this_page");

  return (
    <>
      <div
        ref={scroller}
        onScroll={(e) => {
          const n = e.currentTarget;
          setFollow(n.scrollHeight - n.scrollTop - n.clientHeight <= 8);
        }}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4"
      >
        {empty ? (
          <div>
            <p className="mb-2 text-xs text-[oklch(var(--color-ink-subtle))]">
              {t("officer_assist.suggest_intro", { page: pageName })}
            </p>
            <Suggestions items={suggestions} onPick={assist.ask} />
            <p className="mt-3 text-xs text-[oklch(var(--color-ink-subtle))]">{t("officer_assist.suggest_hint")}</p>
          </div>
        ) : null}
        <ol className="flex flex-col gap-4">
          {thread.messages.map((m) => (
            <li key={m.id}>
              {m.role === "user" ? (
                <Question text={m.content} meta={hm(m.created_at)} />
              ) : (
                <Answer message={m} onRetry={m.id === assist.retryable ? assist.retryInterrupted : undefined} />
              )}
            </li>
          ))}
          {pending ? (
            <li>
              <Question text={pending.question} meta={`${hm(pending.at)} · ${t("officer_assist.sent")}`} />
              {pending.text ? (
                <div className="mt-3 border-l border-[oklch(var(--color-block))] pl-3" aria-busy="true" data-testid="officer-assist-streaming">
                  <div className="mb-1 flex items-center gap-2">
                    <Seal glyph="答" />
                  </div>
                  <StreamingText text={pending.text} streaming />
                </div>
              ) : (
                <div className="mt-3 flex items-center gap-2" data-testid="officer-assist-waiting">
                  <Seal glyph="答" />
                  <WaitingDots />
                  <span className="text-sm text-[oklch(var(--color-ink-muted))]" data-testid="officer-assist-waiting-text">
                    {t(pending.slow ? "officer_assist.still_searching" : "officer_assist.waiting")}
                  </span>
                </div>
              )}
            </li>
          ) : null}
          {failure?.kind === "unanswered" ? (
            <li>
              <Question text={failure.question} meta={`${hm(failure.at)} · ${t("officer_assist.unanswered_mark")}`} />
              <div className="mt-3">
                <Notice tone="warn" role="alert">
                  <p>{t(failure.timeout ? "officer_assist.unanswered_timeout" : "officer_assist.unanswered")}</p>
                  <div className="mt-2 flex gap-2">
                    <HeadButton onClick={assist.retry}>{t("officer_assist.retry")}</HeadButton>
                    <HeadButton onClick={assist.edit}>{t("officer_assist.edit")}</HeadButton>
                  </div>
                </Notice>
              </div>
            </li>
          ) : null}
        </ol>
        {failure?.kind === "limited" ? <Limited retryAt={failure.retryAt} /> : null}
        {!follow && pending ? (
          <button
            type="button"
            data-testid="officer-assist-jump"
            onClick={() => {
              setFollow(true);
              toBottom();
            }}
            className="sticky bottom-0 ml-auto block rounded-control border border-[oklch(var(--color-line))] bg-[oklch(var(--color-canvas))] px-2 py-0.5 font-mono text-2xs text-[oklch(var(--color-ink-muted))] hover:text-[oklch(var(--color-ink))]"
          >
            {t("officer_assist.jump_latest")}
          </button>
        ) : null}
      </div>
      <Composer assist={assist} />
    </>
  );
}

function Suggestions({ items, onPick }: { items: readonly string[]; onPick: (q: string) => void }) {
  const list = useRef<HTMLUListElement>(null);
  // 1c: ↑↓ move between suggestions, Enter sends (the button's own Enter).
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const buttons = Array.from(list.current?.querySelectorAll("button") ?? []);
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    buttons[(at + (e.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
  };
  return (
    <ul ref={list} className="border-t border-[oklch(var(--color-line))]">
      {items.map((q) => (
        <li key={q} className="border-b border-[oklch(var(--color-line))]">
          <button
            type="button"
            onClick={() => onPick(q)}
            onKeyDown={onKeyDown}
            className="flex w-full items-center justify-between gap-2 px-2 py-2 text-left text-sm text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]"
          >
            <span>{q}</span>
            <span aria-hidden="true" className="text-[oklch(var(--color-ink-subtle))]">→</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Your question in the serif (1a 四): the one place the panel uses it. */
function Question({ text, meta }: { text: string; meta: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <p className="whitespace-pre-wrap font-serif text-sm text-[oklch(var(--color-ink))]">{text}</p>
      <span className="shrink-0 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{meta}</span>
    </div>
  );
}

/** A6 已停止: small ink3, not a failure. A7 回答中断: warning colour, and 「重试」 on the latest answer only (A9). */
function Answer({ message, onRetry }: { message: OfficerAssistTracedMessage; onRetry?: () => void }) {
  const { t } = useI18n();
  const { hm } = useClock();
  return (
    <div className="border-l border-[oklch(var(--color-block))] pl-3">
      <div className="mb-1 flex items-center gap-2">
        <Seal glyph="答" />
        <span className="flex-1" />
        <span className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{hm(message.created_at)}</span>
      </div>
      <StreamingText text={message.content} streaming={false} />
      {message.interruption === "stopped" ? (
        <p className="mt-1 text-xs text-[oklch(var(--color-ink-subtle))]" data-testid="officer-assist-stopped">
          {t("officer_assist.stopped")}
        </p>
      ) : message.interruption === "interrupted" ? (
        <div
          data-testid="officer-assist-interrupted"
          className="mt-2 flex items-center justify-between gap-2 border border-[oklch(var(--color-warning))] bg-[oklch(var(--color-warning)/0.1)] px-2 py-1 text-xs text-[oklch(var(--color-warning))]"
        >
          <span>
            <span aria-hidden="true">! </span>
            {t("officer_assist.interrupted")}
          </span>
          {onRetry ? <HeadButton onClick={onRetry}>{t("officer_assist.retry")}</HeadButton> : null}
        </div>
      ) : null}
      {isOfficerEmptyAnswer(message.content) ? (
        <div className="mt-2" data-testid="officer-assist-ask-lead">
          <Notice>{t("officer_assist.cannot_answer")}</Notice>
        </div>
      ) : null}
      {message.trace ? <AnswerTrace trace={message.trace} /> : null}
      <p className="mt-2 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{t("officer_assist.footnote")}</p>
    </div>
  );
}

function Limited({ retryAt }: { retryAt: string | null }) {
  const { t } = useI18n();
  const { hm } = useClock();
  return (
    <div className="mt-4">
      <Notice tone="warn" role="alert">
        <p className="mb-1 text-sm text-[oklch(var(--color-ink))]">{t("officer_assist.limited_title")}</p>
        <p>{retryAt ? t("officer_assist.limited_body", { time: hm(retryAt) }) : t("officer_assist.limited_later")}</p>
      </Notice>
    </div>
  );
}

/** A5: the input stays open while an answer is written; the send button turns into 「■ 停止」 in place. */
function Composer({ assist }: { assist: OfficerAssist }) {
  const { t } = useI18n();
  const busy = assist.pending !== null;
  // First open: this module arrived after the open, so the hook's focus request is still waiting for the box.
  const { takePendingFocus } = assist;
  useEffect(() => takePendingFocus(), [takePendingFocus]);
  const send = () => {
    if (!busy) assist.ask(assist.draft);
  };
  return (
    <div className="shrink-0 border-t border-[oklch(var(--color-block))] p-3">
      <div className="flex items-end gap-2 border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] px-2 py-1">
        <textarea
          ref={assist.inputRef}
          rows={2}
          value={assist.draft}
          aria-label={t("officer_assist.placeholder")}
          placeholder={busy ? t("officer_assist.wait_lock") : t("officer_assist.placeholder")}
          onChange={(e) => assist.setDraft(e.target.value)}
          onKeyDown={(e) => {
            // Not while an IME is composing: Enter there picks the characters (zh input).
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          className="min-h-10 flex-1 resize-none bg-transparent text-sm text-[oklch(var(--color-ink))] outline-none placeholder:text-[oklch(var(--color-ink-subtle))]"
        />
        {busy ? (
          <button
            type="button"
            onClick={assist.stop}
            aria-label={t("officer_assist.stop_aria")}
            data-testid="officer-assist-stop"
            className="flex rounded-control h-(--control-h-sm) shrink-0 items-center gap-1 border border-[oklch(var(--color-ink))] px-2 text-xs text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]"
          >
            <span aria-hidden="true">■</span>
            {t("officer_assist.stop")}
          </button>
        ) : (
          <button
            type="button"
            onClick={send}
            disabled={!assist.draft.trim()}
            aria-label={t("officer_assist.send")}
            className="flex size-(--control-h-sm) shrink-0 items-center justify-center text-[oklch(var(--color-ink-muted))] hover:text-[oklch(var(--color-ink))] disabled:text-[oklch(var(--color-disabled-ink))]"
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" />
            </svg>
          </button>
        )}
      </div>
      <p className="mt-2 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">
        {busy ? t("officer_assist.stop_hint") : t("officer_assist.input_hint", { enter: "Enter", shift_enter: "Shift+Enter", esc: "Esc" })}
      </p>
      <p data-testid="officer-assist-scope" className="mt-1 text-2xs text-[oklch(var(--color-ink-subtle))]">
        {t("shell.ask.scope_note")}
      </p>
    </div>
  );
}

function History({ assist }: { assist: OfficerAssist }) {
  const { t } = useI18n();
  const { when } = useClock();
  const pageTitle = usePageTitle();
  const [doomed, setDoomed] = useState<OfficerAssistConversation | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const { data, isError } = useQuery({ queryKey: assist.listKey, queryFn: officerAssistApi.conversations });

  const confirm = async () => {
    if (!doomed) return;
    setDeleting(true);
    setDeleteFailed(false);
    try {
      await assist.remove(doomed.id);
      setDoomed(null);
    } catch {
      setDeleteFailed(true);
      setDoomed(null);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <p className="border-b border-[oklch(var(--color-line))] px-4 py-2 text-xs text-[oklch(var(--color-ink-subtle))]">
        {t("officer_assist.retention")}
      </p>
      {deleteFailed ? (
        <div className="px-4 pt-3">
          <Notice tone="warn" role="alert">{t("officer_assist.delete_failed")}</Notice>
        </div>
      ) : null}
      {isError ? (
        <p role="alert" className="px-4 py-4 text-sm text-[oklch(var(--color-ink-muted))]">{t("officer_assist.history_failed")}</p>
      ) : data && data.length === 0 ? (
        <p className="px-4 py-4 text-sm text-[oklch(var(--color-ink-muted))]">{t("officer_assist.history_empty")}</p>
      ) : (
        <ul>
          {(data ?? []).map((c) => (
            <li key={c.id} className="flex items-stretch border-b border-[oklch(var(--color-line))]">
              <button
                type="button"
                onClick={() => assist.openConversation(c)}
                className="min-w-0 flex-1 px-4 py-2 text-left hover:bg-[oklch(var(--color-surface-2))]"
              >
                <span className="flex items-baseline justify-between gap-2 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">
                  <span>{pageTitle(c.screen)}</span>
                  <span>{when(c.last_active_at)}</span>
                </span>
                <span title={c.first_question} className="mt-0.5 block truncate font-serif text-sm text-[oklch(var(--color-ink))]">
                  {c.first_question}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setDoomed(c)}
                aria-label={t("officer_assist.delete_label")}
                className="flex w-10 shrink-0 items-center justify-center text-[oklch(var(--color-ink-subtle))] hover:text-[oklch(var(--color-danger))]"
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
                  <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9" />
                </svg>
              </button>
            </li>
          ))}
        </ul>
      )}
      {data && data.length > 0 ? (
        <p className="px-4 py-3 text-xs text-[oklch(var(--color-ink-subtle))]">{t("officer_assist.history_end")}</p>
      ) : null}
      <ConfirmDialog
        isOpen={doomed !== null}
        title={t("officer_assist.delete_title")}
        message={doomed ? t("officer_assist.delete_body", { page: pageTitle(doomed.screen) }) : ""}
        confirmText={t("officer_assist.delete_confirm")}
        onConfirm={confirm}
        onCancel={() => setDoomed(null)}
        confirmLoading={deleting}
      />
    </div>
  );
}
