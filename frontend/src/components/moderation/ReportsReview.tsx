"use client";

import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  ContentKind,
  ModeratedComment,
  ModeratedPost,
  ModerationReason,
  ModerationReasonInput,
  ModerationReport,
  SensitiveWord,
} from "@soulledger/core/api/social-moderation";
import {
  useModeratedContent,
  useModeratedItem,
  useModerateContent,
  useModerationReports,
  useResolveReport,
  useSensitiveWords,
} from "@soulledger/core/hooks/useSocialModeration";
import { formatListDate } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { Button } from "@/src/components/ui/Button";
import { Badge } from "@/src/components/ui/Badge";
import { StatusBadge } from "@/src/components/ui/StatusBadge";
import { DomainEnum } from "@/src/components/ui/DomainValue";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError, firstError } from "@/src/components/ui/PageError";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { fieldControl } from "@/src/components/ui/Field";
import { ListSkeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { REACTIONS } from "@/src/components/social/ReactionBar";
import { MediaGrid } from "./MediaGrid";
import { AiScoreTag, AiScreenBar, byRiskOrder, useAiScreen } from "@/src/components/ai/ModerationPreScreen";
import {
  CommentCounts,
  MODERATION_REASONS,
  MODERATION_TONES,
  MUTE_DAYS,
  REASON_NOTE_MAX,
  isTyping,
  useFailureToast,
} from "./shared";
import { ROW_HOVER, ROW_SELECTED } from "@/components/ui/data-table";

/**
 * 举报区 = C 组 08「朋友圈审阅」的版式:左列表、右详情。
 *
 * ONE QUEUE, TWO SOURCES. The canvas's list holds both what souls reported and
 * what the word list held back (「规则命中」), because to the officer they are
 * the same job — look, then let it through or hide it. So the list is the open
 * reports plus the posts and comments awaiting an officer: PENDING ones, and
 * ones the word list hid by itself. A pending item that is ALSO
 * reported is one row, not two: the report carries it, and 放行 both dismisses
 * the report and approves the content, or it would come straight back as a
 * rule hit. An auto-hidden item is let through with `restore`, and hiding it
 * confirms the word list's decision.
 *
 * A / H / W are the canvas's keys. W (警告作者) is the report resolution WARN:
 * the content stays as it is, the report is dismissed and the reason goes to
 * the author — so, like H, it refuses an empty reason on the page. It needs a
 * report to resolve: a rule hit nobody reported has no W. 删除 and 禁言 are not
 * on the canvas but are what the queue could already do, so they stay as the
 * quieter second row.
 *
 * H and 删除 need a reason picked from a preset list (2026-10-16): it is pushed
 * to the author — the label in their language, or with 其他 the sentence the
 * officer writes in the field that appears. The textarea stays the officer's
 * note (required for W only); it is recorded, not pushed.
 */

type PendingRow = ModeratedPost | ModeratedComment;

/** `sensitive_word:<词>` → 词 (backend/apps/social/moderation.py::AUTO_REASON_PREFIX); anything else → null. */
const SENSITIVE_WORD_PREFIX = "sensitive_word:";
function heldForWord(row: PendingRow): string | null {
  const reason = row.moderation_reason ?? "";
  return reason.startsWith(SENSITIVE_WORD_PREFIX) ? reason.slice(SENSITIVE_WORD_PREFIX.length) : null;
}

/**
 * Every listed word the text contains, the one that held it first. Same match as
 * the backend's screening (lower-cased substring, `moderation.py::hits_sensitive_word`).
 *
 * ponytail: reads the first page of the word list only (`useSensitiveWords(1)`);
 * a word past it is still named (it is in `moderation_reason`) but not counted
 * or highlighted. Page through, or add a `word` filter to the endpoint, if lists grow past a page.
 */
export function wordHits(text: string, held: string, words: readonly string[]): string[] {
  const lower = text.toLowerCase();
  const others = words.filter((w) => w && w !== held && lower.includes(w));
  return [held, ...others];
}

/** The text with every hit marked: warning tint and a 2 px warning underline — the corpus search's mark, recoloured. */
function MarkWords({ text, words }: { text: string; words: readonly string[] }) {
  const lower = text.toLowerCase();
  const spans: [number, number][] = [];
  for (const w of words) {
    for (let at = w ? lower.indexOf(w) : -1; at !== -1; at = lower.indexOf(w, at + 1)) spans.push([at, at + w.length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const parts: ReactNode[] = [];
  let from = 0;
  for (const [start, end] of spans) {
    if (start < from) continue; // overlapping hits: the first one wins
    parts.push(text.slice(from, start));
    parts.push(
      <mark
        key={start}
        data-word-hit=""
        className="bg-[oklch(var(--color-warning-tint))] text-inherit shadow-[inset_0_-2px_0_oklch(var(--color-warning))]"
      >
        {text.slice(start, end)}
      </mark>
    );
    from = end;
  }
  parts.push(text.slice(from));
  return <>{parts.map((p, i) => <Fragment key={i}>{p}</Fragment>)}</>;
}

interface ReviewItem {
  key: string;
  report: ModerationReport | null;
  /** The PENDING row this item carries, when the word list held it back. */
  pending: { kind: ContentKind; row: PendingRow } | null;
  /** The content the item is about, for the full-text fetch. Null: a report on a user. */
  target: { kind: ContentKind; id: string } | null;
  author: string;
  time: string;
  excerpt: string;
  /** Images on the post (C-08's 「图 N」); null for a comment or a user. */
  mediaCount: number | null;
}

function buildItems(reports: ModerationReport[], posts: PendingRow[], comments: PendingRow[]): ReviewItem[] {
  const pendingById = new Map<string, { kind: ContentKind; row: PendingRow }>();
  posts.forEach((row) => pendingById.set(row.id, { kind: "posts", row }));
  comments.forEach((row) => pendingById.set(row.id, { kind: "comments", row }));

  const items: ReviewItem[] = reports.map((r) => {
    const target = r.post ? { kind: "posts" as const, id: r.post } : r.comment ? { kind: "comments" as const, id: r.comment } : null;
    const pending = target ? pendingById.get(target.id) ?? null : null;
    if (target) pendingById.delete(target.id);
    return {
      key: `report:${r.id}`,
      report: r,
      pending,
      target,
      author: r.target_user?.display_name ?? "",
      time: r.last_reported_at,
      excerpt: r.content_excerpt,
      mediaCount: r.target_type === "POST" ? r.media_count : null,
    };
  });
  for (const [id, p] of pendingById) {
    items.push({
      key: `${p.kind}:${id}`,
      report: null,
      pending: p,
      target: { kind: p.kind, id },
      author: p.row.author?.display_name ?? "",
      time: p.row.create_time,
      excerpt: p.row.content,
      mediaCount: "media_count" in p.row ? p.row.media_count : null,
    });
  }
  return items.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

function Initial({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-8 w-8 flex-none items-center justify-center bg-[oklch(var(--color-surface-3))] text-sm font-medium text-[oklch(var(--color-ink))]"
    >
      {Array.from(name)[0] ?? "?"}
    </span>
  );
}

export function ReportsReview() {
  const { t, locale, formatDateTime } = useI18n();
  const { showToast } = useToast();
  const fail = useFailureToast();
  const { user } = useTenant();
  const wordList = useSensitiveWords(1);
  const listed: SensitiveWord[] = wordList.data?.results ?? [];
  /** The words a held row's text contains, the holding one first; null when no word held it. */
  const hitsOf = (row: PendingRow): string[] | null => {
    const word = heldForWord(row);
    return word ? wordHits(row.content ?? "", word, listed.map((w) => w.word)) : null;
  };
  /** 「因敏感词「…」待审」, with 「等 N 个」 when the text holds more than one; the generic label when no word is named. */
  const ruleHit = (row: PendingRow) => {
    const hits = hitsOf(row);
    if (row.moderation_status === "HIDDEN") return t("social_moderation.review.auto_hidden", { word: hits?.[0] ?? "" });
    if (!hits) return t("social_moderation.review.rule_hit");
    return hits.length > 1
      ? t("social_moderation.review.held_for_words", { word: hits[0], n: String(hits.length) })
      : t("social_moderation.review.held_for_word", { word: hits[0] });
  };
  const reports = useModerationReports({});
  const posts = useModeratedContent("posts", {});
  const comments = useModeratedContent("comments", {});
  const resolve = useResolveReport();
  const moderate = useModerateContent();

  const items = useMemo(
    () =>
      buildItems(
        reports.data?.results ?? [],
        (posts.data?.results ?? []) as PendingRow[],
        (comments.data?.results ?? []) as PendingRow[]
      ),
    [reports.data, posts.data, comments.data]
  );
  // AI 预筛(src/components/ai/ModerationPreScreen.tsx):只排序,不改任何一条的状态。
  const screenRows = useMemo(
    () => [...(posts.data?.results ?? []), ...(comments.data?.results ?? [])] as Parameters<typeof useAiScreen>[0],
    [posts.data, comments.data]
  );
  const screen = useAiScreen(screenRows);
  const riskOf = (it: ReviewItem) => (it.target ? screen.scores[it.target.id] : undefined);
  const shown = screen.byRisk ? byRiskOrder(items, (it) => riskOf(it)?.score) : items;

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState(false);
  const [modReason, setModReason] = useState<ModerationReason | "">("");
  const [otherNote, setOtherNote] = useState("");
  const [modReasonError, setModReasonError] = useState<"code" | "note" | null>(null);
  const [muteDays, setMuteDays] = useState(7);
  const [deleting, setDeleting] = useState(false);
  // review-2026-11-01 Web 7:单键 A 不再直接放行、禁言不再一点即生效 —— 两者都先问一句。
  // 「放行」按钮本身仍是一次点击(按钮是看着点的);只有不看就会误触的单键要确认。
  const [confirming, setConfirming] = useState<"approve" | "mute" | null>(null);
  const [busy, setBusy] = useState(false);

  // A handled item leaves the queue; the selection then falls to the first
  // item rather than to nothing, so the next one is already on screen.
  const index = Math.max(0, items.findIndex((i) => i.key === selectedKey));
  const selected = items[index] ?? null;

  const clearModReason = () => {
    setModReason("");
    setOtherNote("");
    setModReasonError(null);
  };

  const select = (key: string) => {
    setSelectedKey(key);
    setReason("");
    setReasonError(false);
    clearModReason();
  };

  const item = useModeratedItem(selected?.target?.kind ?? "posts", selected?.target && !selected.pending ? selected.target.id : null);
  const full = selected?.pending?.row ?? item.data ?? null;

  const run = async (steps: (() => Promise<unknown>)[]) => {
    setBusy(true);
    try {
      for (const step of steps) await step();
      showToast(t("social_moderation.done"), "success");
      setReason("");
      setReasonError(false);
      clearModReason();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
      setDeleting(false);
    }
  };

  // The server refuses to approve one's own held content (`self_moderation`, moderation.py::moderate_content).
  const ownPending = Boolean(selected?.pending && user && selected.pending.row.author?.user_id === user.id);
  const canApprove = Boolean(selected) && !ownPending;

  const approve = () => {
    if (!selected || busy || !canApprove) return;
    const note = reason.trim() || undefined;
    const steps: (() => Promise<unknown>)[] = [];
    if (selected.report) steps.push(() => resolve.mutateAsync({ id: selected.report!.id, resolution: "DISMISS", note }));
    if (selected.pending) {
      const { kind, row } = selected.pending;
      steps.push(() => moderate.mutateAsync({ kind, id: row.id, action: row.moderation_status === "HIDDEN" ? "restore" : "approve", reason: note }));
    }
    void run(steps);
  };

  const canHide = Boolean(selected?.target);
  /** The picked reason for H / 删除, or null after flagging what is missing. */
  const pickedReason = (): ModerationReasonInput | null => {
    if (!modReason) {
      setModReasonError("code");
      document.getElementById("review-mod-reason")?.focus();
      return null;
    }
    if (modReason !== "OTHER") return { reason_code: modReason };
    const note = otherNote.trim();
    if (!note) {
      setModReasonError("note");
      document.getElementById("review-mod-other")?.focus();
      return null;
    }
    return { reason_code: "OTHER", reason_note: note };
  };

  const hide = () => {
    if (!selected || busy || !canHide) return;
    const why = pickedReason();
    if (!why) return;
    const note = reason.trim() || undefined;
    if (selected.report) {
      void run([() => resolve.mutateAsync({ id: selected.report!.id, resolution: "HIDE", note, why })]);
    } else if (selected.pending) {
      const { kind, row } = selected.pending;
      void run([() => moderate.mutateAsync({ kind, id: row.id, action: "hide", reason: note, why })]);
    }
  };

  const warn = () => {
    if (!selected?.report || busy) return;
    const note = reason.trim();
    if (!note) {
      setReasonError(true);
      document.getElementById("review-reason")?.focus();
      return;
    }
    void run([() => resolve.mutateAsync({ id: selected.report!.id, resolution: "WARN", note })]);
  };

  const askDelete = () => {
    if (pickedReason()) setDeleting(true);
  };

  const remove = () => {
    if (!selected) return;
    const why = pickedReason();
    if (!why) {
      setDeleting(false);
      return;
    }
    const note = reason.trim() || undefined;
    if (selected.report) void run([() => resolve.mutateAsync({ id: selected.report!.id, resolution: "DELETE", note, why })]);
    else if (selected.pending) {
      const { kind, row } = selected.pending;
      void run([() => moderate.mutateAsync({ kind, id: row.id, action: "delete", reason: note, why })]);
    }
  };

  const mute = () => {
    if (!selected?.report || busy) return;
    void run([
      () => resolve.mutateAsync({ id: selected.report!.id, resolution: "MUTE", note: reason.trim() || undefined, muteDays }),
    ]);
  };

  // J / K / A / H / W — ignored while typing, with a modifier, or under a dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || deleting || confirming) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      const key = e.key.toLowerCase();
      if (key === "j" || key === "k") {
        const next = items[index + (key === "j" ? 1 : -1)];
        if (next) {
          e.preventDefault();
          select(next.key);
        }
      } else if (key === "a") {
        e.preventDefault();
        if (canApprove && !busy) setConfirming("approve");
      } else if (key === "h") {
        e.preventDefault();
        hide();
      } else if (key === "w" && selected?.report) {
        e.preventDefault();
        warn();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const loading = reports.isLoading || posts.isLoading || comments.isLoading;
  const failed = (reports.isError && !reports.data) || (posts.isError && !posts.data) || (comments.isError && !comments.data);

  if (loading) return <ListSkeleton count={3} />;
  if (failed)
    return (
      <QueryError
        error={firstError(reports, posts, comments)}
        onRetry={() => {
          void reports.refetch();
          void posts.refetch();
          void comments.refetch();
        }}
      />
    );
  if (items.length === 0)
    return <EmptyState title={t("social_moderation.empty.review")} reason={t("social_moderation.empty.review_reason")} />;

  return (
    <>
    <AiScreenBar screen={screen} />
    <div className="grid grid-cols-1 border-t border-[oklch(var(--color-block))] md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] xl:grid-cols-[minmax(0,440px)_minmax(0,1fr)]">
      <ul aria-label={t("social_moderation.review.list_label")} className="md:border-r border-[oklch(var(--color-rule))]">
        {shown.map((it) => {
          const on = it.key === selected?.key;
          const reportCount = it.report?.report_count ?? 0;
          return (
            <li key={it.key} data-review-key={it.key} className="border-b border-[oklch(var(--color-rule))]">
              <button
                type="button"
                aria-current={on ? "true" : undefined}
                onClick={() => select(it.key)}
                className={cn(
                  "flex w-full gap-3 px-4 py-3 text-left",
                  on ? ROW_SELECTED : ROW_HOVER
                )}
              >
                <Initial name={it.author} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-baseline gap-2">
                    <b className="font-medium text-[oklch(var(--color-ink))]">{it.author}</b>
                    <span className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{formatListDate(it.time, locale)}</span>
                  </span>
                  <span title={it.excerpt} className="mt-1 block truncate font-serif text-sm text-[oklch(var(--color-ink))]">{it.excerpt}</span>
                  <span className="mt-1 flex flex-wrap gap-3 font-mono text-2xs">
                    {Boolean(it.mediaCount) && (
                      <span data-media-count className="text-[oklch(var(--color-ink-subtle))]">
                        {t("social_moderation.review.media_n", { n: String(it.mediaCount) })}
                      </span>
                    )}
                    {/* 被举报不是系统出错:冷玫红只给出错(规范 v2)。有举报时 ink + 加粗。 */}
                    <span className={reportCount > 0 ? "font-semibold text-[oklch(var(--color-ink))]" : "text-[oklch(var(--color-ink-subtle))]"}>
                      {t("social_moderation.review.report_n", { n: String(reportCount) })}
                    </span>
                    {it.pending && (
                      <span className="text-[oklch(var(--color-warning))]">{ruleHit(it.pending.row)}</span>
                    )}
                    <AiScoreTag score={riskOf(it)} />
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {selected && (
        <section aria-label={t("social_moderation.review.detail_label")} key={selected.key} data-review-detail={selected.key} data-motion="fade" className="animate-content-in min-w-0 px-4 py-4 md:px-6">
          <div className="flex items-start gap-3">
            <Initial name={selected.author} />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-[oklch(var(--color-ink))]">{selected.author}</div>
              <div className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">
                {selected.report ? <DomainEnum namespace="social_moderation.target_type" value={selected.report.target_type} /> : t(`social_moderation.kind.${selected.pending!.kind}`)}
                {" · "}
                {formatListDate(full?.create_time ?? selected.time, locale)}
                {full && "edited_at" in full && full.edited_at && (
                  <>
                    {" · "}
                    <span data-edited="">{t("social.edited_at", { time: formatDateTime(full.edited_at) })}</span>
                  </>
                )}
              </div>
            </div>
            {(full?.moderation_status || selected.report?.content_status) && (
              <StatusBadge
                namespace="social_moderation.moderation_status"
                value={full?.moderation_status ?? selected.report?.content_status}
                tone={MODERATION_TONES[full?.moderation_status ?? selected.report?.content_status ?? ""] ?? "neutral"}
              />
            )}
          </div>

          {selected.target ? (
            <p className="mt-4 max-w-[72ch] whitespace-pre-wrap break-words font-serif text-md text-[oklch(var(--color-ink))]">
              {selected.pending && hitsOf(selected.pending.row) ? (
                <MarkWords text={full?.content ?? selected.excerpt} words={hitsOf(selected.pending.row) as string[]} />
              ) : (
                full?.content ?? selected.excerpt
              )}
            </p>
          ) : (
            <p className="mt-4 text-sm text-[oklch(var(--color-ink-muted))]">{t("social_moderation.review.user_target_note")}</p>
          )}
          {full && "media" in full && <MediaGrid media={full.media} />}

          {/*
            反应用文字,不用表情(C-08):「喜 N · 念 N · …」,字与灵魂端表态按钮同一套
            (`REACTIONS`, `soul_app.circle.react.*`);为 0 的不画(2026-09-26 产品定)。
            画布上的「转 N」不画:朋友圈没有转发模型,没有这个数可显示。
          */}
          {full && "comment_count" in full && <CommentCounts post={full} />}
          {full && "comment_count" in full && (() => {
            const counts = [
              ...REACTIONS.map((r) => ({ key: r.type, label: t(r.key), n: full.reaction_counts[r.type] })),
            ].filter((c) => c.n > 0);
            if (!counts.length) return null;
            return (
              <div className="mt-3 flex flex-wrap gap-2 text-xs text-[oklch(var(--color-ink-muted))]" data-reaction-counts>
                {counts.map((c, i) => (
                  <span key={c.key} className="contents">
                    {i > 0 && <span aria-hidden="true">·</span>}
                    <span>
                      {c.label} <span className="font-mono">{c.n}</span>
                    </span>
                  </span>
                ))}
              </div>
            );
          })()}

          {selected.report && (
            <>
              <h2 className="mt-6 border-b border-[oklch(var(--color-block))] pb-1 text-2xs uppercase tracking-label text-[oklch(var(--color-ink-subtle))]">
                {t("social_moderation.review.report_n", { n: String(selected.report.report_count) })}
              </h2>
              <ul>
                {selected.report.entries.map((e, i) => (
                  <li key={i} className="flex items-baseline justify-between gap-3 border-b border-[oklch(var(--color-rule))] py-2 text-sm">
                    <span className="min-w-0">
                      <DomainEnum namespace="social_moderation.reason" value={e.reason} />
                      {e.detail && <span className="text-[oklch(var(--color-ink-muted))]"> — {e.detail}</span>}
                      {e.reporter && (
                        <span className="text-[oklch(var(--color-ink-subtle))]">
                          {" · "}
                          {t("social_moderation.review.from", { name: e.reporter.display_name })}
                        </span>
                      )}
                    </span>
                    <span className="flex-none font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{formatListDate(e.created_at, locale)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {selected.pending && (
            <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <Badge tone="warning" glyph="◐">{ruleHit(selected.pending.row)}</Badge>
              {(() => {
                // 第三类 F 组 2.4:徽章旁等宽写出这个词的类别与命中后动作(词表里查得到时)。
                const held = heldForWord(selected.pending.row);
                const entry = listed.find((w) => w.word === held);
                return entry ? (
                  <span data-word-meta="" className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">
                    {t("social_moderation.words.col_category")}{" "}
                    <DomainEnum namespace="social_moderation.word_category" value={entry.category || "NONE"} />
                    {" · "}
                    {t("social_moderation.words.col_action")}{" "}
                    <DomainEnum namespace="social_moderation.word_action" value={entry.action} />
                  </span>
                ) : null;
              })()}
            </p>
          )}

          <div className="mt-6 border-t border-[oklch(var(--color-block))] pt-3">
            {canHide && (
              <div className="mb-3">
                <label htmlFor="review-mod-reason" className="block text-xs text-[oklch(var(--color-ink-muted))]">
                  {t("social_moderation.review.mod_reason_label")}
                </label>
                <select
                  id="review-mod-reason"
                  value={modReason}
                  aria-invalid={modReasonError === "code" || undefined}
                  aria-describedby={modReasonError ? "review-mod-reason-error" : undefined}
                  onChange={(e) => {
                    setModReason(e.target.value as ModerationReason);
                    setModReasonError(null);
                  }}
                  className={cn(fieldControl({ size: "md", invalid: modReasonError === "code" }), "mt-1 w-full sm:w-auto")}
                >
                  <option value="" disabled>
                    {t("social_moderation.review.mod_reason_placeholder")}
                  </option>
                  {MODERATION_REASONS.map((code) => (
                    <option key={code} value={code}>
                      {t(`social_moderation.reason.${code}`)}
                    </option>
                  ))}
                </select>
                {modReason === "OTHER" && (
                  <>
                    <label htmlFor="review-mod-other" className="mt-2 block text-xs text-[oklch(var(--color-ink-muted))]">
                      {t("social_moderation.review.other_note_label")}
                    </label>
                    <input
                      id="review-mod-other"
                      type="text"
                      maxLength={REASON_NOTE_MAX}
                      value={otherNote}
                      aria-invalid={modReasonError === "note" || undefined}
                      aria-describedby={modReasonError ? "review-mod-reason-error" : undefined}
                      onChange={(e) => {
                        setOtherNote(e.target.value);
                        if (e.target.value.trim()) setModReasonError(null);
                      }}
                      className={cn(fieldControl({ size: "md", invalid: modReasonError === "note" }), "mt-1 w-full")}
                    />
                  </>
                )}
                {modReasonError && (
                  <p id="review-mod-reason-error" role="alert" className="mt-1 text-xs text-[oklch(var(--color-danger))]">
                    <span aria-hidden="true">! </span>
                    {t(
                      modReasonError === "code"
                        ? "social_moderation.review.mod_reason_required"
                        : "social_moderation.review.other_note_required"
                    )}
                  </p>
                )}
              </div>
            )}
            <label htmlFor="review-reason" className="block text-xs text-[oklch(var(--color-ink-muted))]">
              {t(selected.report ? "social_moderation.review.reason_label" : "social_moderation.review.reason_label_plain")}
            </label>
            <textarea
              id="review-reason"
              rows={2}
              value={reason}
              aria-invalid={reasonError || undefined}
              aria-describedby={reasonError ? "review-reason-error" : undefined}
              onChange={(e) => {
                setReason(e.target.value);
                if (e.target.value.trim()) setReasonError(false);
              }}
              className={cn(fieldControl({ size: "md", invalid: reasonError }), "mt-1 h-auto w-full py-2")}
            />
            {reasonError && (
              <p id="review-reason-error" role="alert" className="mt-1 text-xs text-[oklch(var(--color-danger))]">
                <span aria-hidden="true">! </span>
                {t("social_moderation.review.reason_required")}
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={approve}
                disabled={busy || !canApprove}
                aria-keyshortcuts={canApprove ? "A" : undefined}
                aria-describedby={ownPending ? "review-own-hint" : undefined}
              >
                {t("social_moderation.review.approve")}
                <kbd className="ml-2 font-mono text-2xs">A</kbd>
              </Button>
              {canHide && (
                <Button type="button" variant="warning" size="sm" onClick={hide} disabled={busy} aria-keyshortcuts="H">
                  {t("social_moderation.actions.hide")}
                  <kbd className="ml-2 font-mono text-2xs">H</kbd>
                </Button>
              )}
              {selected.report && (
                <Button type="button" variant="secondary" size="sm" onClick={warn} disabled={busy} aria-keyshortcuts="W">
                  {t("social_moderation.review.warn")}
                  <kbd className="ml-2 font-mono text-2xs">W</kbd>
                </Button>
              )}
              <span className="flex-1" />
              {canHide && (
                <Button type="button" variant="ghost" size="sm" onClick={askDelete} disabled={busy}>
                  {t("social_moderation.actions.delete")}
                </Button>
              )}
              {selected.report && (
                <span className="flex items-center gap-1">
                  <select
                    aria-label={t("social_moderation.mute_days")}
                    value={String(muteDays)}
                    onChange={(e) => setMuteDays(Number(e.target.value))}
                    className={cn(fieldControl({ size: "sm" }), "w-auto")}
                  >
                    {MUTE_DAYS.map((n) => (
                      <option key={n} value={n}>
                        {t("social_moderation.mute_days_option", { n: String(n) })}
                      </option>
                    ))}
                  </select>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming("mute")} disabled={busy}>
                    {t("social_moderation.actions.mute")}
                  </Button>
                </span>
              )}
            </div>
            {ownPending && (
              <p id="review-own-hint" className="mt-2 text-xs text-[oklch(var(--color-ink-muted))]">
                {t("social_moderation.errors.self_moderation")}
              </p>
            )}
            {/* Only the keys this item answers to: W needs a report, H a target, A someone else's content. */}
            <p data-shortcuts="" className="max-md:hidden mt-2 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">
              {[
                t("social_moderation.review.shortcut_move"),
                canApprove && `A ${t("social_moderation.review.approve")}`,
                canHide && `H ${t("social_moderation.actions.hide")}`,
                selected.report && `W ${t("social_moderation.review.warn")}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
        </section>
      )}

      <ConfirmDialog
        isOpen={confirming !== null}
        variant={confirming === "mute" ? "warning" : "info"}
        title={
          confirming === "mute"
            ? t("social_moderation.confirm_mute_title", { name: selected?.author ?? "", n: String(muteDays) })
            : t("social_moderation.confirm_approve_title")
        }
        message={t(confirming === "mute" ? "social_moderation.confirm_mute_body" : "social_moderation.confirm_approve_body")}
        confirmText={t(confirming === "mute" ? "social_moderation.actions.mute" : "social_moderation.review.approve")}
        confirmLoading={busy}
        onConfirm={() => {
          const what = confirming;
          setConfirming(null);
          if (what === "mute") mute();
          else if (what === "approve") approve();
        }}
        onCancel={() => setConfirming(null)}
      />

      {/* 官员删除进全局回收站(DELETED_BY_OFFICER,30 天内可恢复)—— 可撤回,警示按钮(橙)。 */}
      <ConfirmDialog
        isOpen={deleting}
        variant="warning"
        title={t("social_moderation.confirm_delete_title")}
        message={t("social_moderation.confirm_delete_body")}
        confirmText={t("social_moderation.actions.delete")}
        confirmLoading={busy}
        onConfirm={remove}
        onCancel={() => setDeleting(false)}
      />
    </div>
    </>
  );
}
