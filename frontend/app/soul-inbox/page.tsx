"use client";

import { Suspense, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useKeyLabel } from "@/src/lib/platformKeys";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { runTopLine } from "@/lib/topLine";
import { RefreshCw } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { judgmentApi, type Statute } from "@soulledger/core/api";
import { responseCode, responseStatus } from "@soulledger/core/api/client";
import { useDebouncedValue } from "@soulledger/core/hooks/useDebouncedValue";
import { newReplyTxn, renderTemplate, soulInboxApi, type InboxConversation, type InboxFolder, type InboxListParams, type InboxMessage } from "@soulledger/core/api/soul-inbox";
import { getLocale } from "@soulledger/core/platform";
import { STATUTE_CACHE, soulInboxKeys, statuteKeys } from "@soulledger/core/query_keys";
import { mediaUrl } from "@soulledger/core/domain/postMedia";
import {
  draftNeedsSave,
  groupLetters,
  inboxReplyGate,
  lastSoulLetterAt,
  letterImageBox,
  letterState,
  letterWait,
  replyReady,
  type LetterFacts,
  type LetterGroup,
} from "@soulledger/core/domain/letters";
import { formatListDate, hhmm } from "@soulledger/core/domain/dates";
import {
  useInboxArchive,
  useInboxAssign,
  useInboxConversations,
  useInboxDraft,
  useInboxFolders,
  useInboxMarkRead,
  useInboxMessages,
  useInboxReply,
  useInboxSaveDraft,
  useInboxTemplates,
} from "@soulledger/core/hooks/useSoulInbox";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { useToast } from "@/src/contexts/ToastContext";
import { usePermissions } from "@/src/hooks/usePermissions";
import { useTenant } from "@/src/contexts/TenantContext";
import { citationOf } from "@soulledger/core/config/statuteCitation";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { Badge } from "@/src/components/ui/Badge";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError } from "@/src/components/ui/PageError";
import { Pagination } from "@/src/components/ui/Pagination";
import { ListSkeleton } from "@/components/ui/skeleton";
import { MediaViewer } from "@/src/components/social/PostMedia";
import { TemplateManager } from "./TemplateManager";
import { AssignDialog } from "./AssignDialog";
import { ROW_HOVER, ROW_SELECTED } from "@/components/ui/data-table";
import { SoulCode } from "@/src/components/soul-accounts/SoulCode";
import { fieldControl } from "@/src/components/ui/Field";
import { cn } from "@/lib/utils";

/** 灵魂 App「帮助与反馈」来的信带的类别(backend `FEEDBACK_TAGS`)。列表上显示「反馈 · 类别」,直到有人回复;不认识的码不显示。 */
const FEEDBACK_TAGS = ["account", "record", "app", "other"] as const;

/*
 * 殿司收件箱:灵魂写给**当前所在**殿司的信(backend/apps/chat/views.py `OfficerInboxViewSet`)。
 * 读要 `soul_inbox.read`(整页),回复另要 `soul_inbox.reply`(没有就不给回复框、草稿与模板)。
 * 回复以殿司名义发出,事件里带上回复人;正文在 Synapse,不在我们的库里,也不进审计。
 * 已关闭的会话(灵魂已转世)只读:不能回复,也不能存草稿。
 *
 * 版式是设计稿 C · 09 的三栏:文件夹 · 信件列表 · 线程;< 1024 px 时文件夹收成列表头的
 * 下拉,线程排在列表下方。
 *
 * 文件夹是**服务端**切的(`folder=`,backend/apps/chat/inbox.py),计数来自 `folders/`,与列表
 * 同一个过滤 —— 所以计数就是翻到底的条数,不是「这一页里有几封」:
 *   全部来信(未归档)· 待回复(最后一封是灵魂写的、未关闭;最早在上)· 已回复 · 草稿 · 归档;
 *   往来中 / 已关闭;按殿。
 * 「谁最后说话」由后端三处维护(灵魂经后端发、官员回复、Synapse 回调),不是页面猜的。
 * 未读、归档、草稿是**这位官员自己的**:同僚读过、归档过、写过草稿,都不改变你看到的。
 *
 * 未读 = 灵魂有一封你读过之后才来的信:行首 6 px 强调色方块 + 名字加粗;打开线程即标已读。
 * 草稿存在我们的库里(不进 Synapse、不进审计),失焦时与停止输入 1 秒后各存一次,
 * 重开页面从服务端恢复;回复发出后服务端清掉它。模板是殿司共用的,插入时在客户端替换
 * `{{soul_name}}` / `{{hall_name}}`。
 *
 * 分页照全站默认:每页 20(`REST_FRAMEWORK.PAGE_SIZE`)。
 *
 * 「标给同僚」:把一封信交给**本殿司**的另一位官员经办(`assign/`)。信不换殿 —— 会话的殿司是收件人,
 * 灵魂回归原文明后也不变(apps/chat/models.py),2026-09-25 定为不做「换殿」。经办人是殿司共享的,
 * 线程头上人人看得见;被标给的人收到官员通知,「交给我的」文件夹里有它。
 */

const RULE = "border-[oklch(var(--color-rule))]";
const LINE = "border-[oklch(var(--color-line))]";
const MUTED_TEXT = "text-xs text-[oklch(var(--color-ink-subtle))]";
// 区块标签(DESIGN.md):11 px 界面字体,不是等宽 —— 等宽只留给眉题、编号与数字。
const SECTION_HEAD = "text-2xs tracking-wide text-[oklch(var(--color-ink-subtle))]";
const CURRENT = `${ROW_SELECTED} text-[oklch(var(--color-ink))] font-medium`;

/** 文件夹栏的一项:服务端的文件夹,或「全部来信」里按状态 / 按殿收窄。 */
type FolderKey = InboxFolder | "status:open" | "status:closed" | `hall:${number}`;

/** 每页条数 = 后端 `REST_FRAMEWORK.PAGE_SIZE`。 */
const PAGE_SIZE = 20;
/** 停止输入多久之后存草稿。 */
const DRAFT_DEBOUNCE_MS = 1000;

/** 殿司展示名,按界面语言(`hall_names`,backend `Tenant.hall_names`);没有就退回租户名。 */
function hallOf(c: InboxConversation, locale: string): string {
  return c.hall_names?.[locale] || c.tenant_name;
}

function paramsOf(key: FolderKey): InboxListParams {
  if (key === "status:open") return { folder: "all", status: "open" };
  if (key === "status:closed") return { folder: "all", status: "closed" };
  if (key.startsWith("hall:")) return { folder: "all", hall: Number(key.slice(5)) };
  return { folder: key as InboxFolder };
}

/**
 * 回复框 = 审判台的衬线输入框(QuoteInput,`app/judgment/[id]/page.tsx`),加一条:
 * 在行首或空白后打 `/` 开始检索律条,回车把规范引用「〔文献 · 条号〕」写进正文 ——
 * 与语料页「复制引用」同一个括号(core/config/statuteCitation),审判台能把它解回来。
 *
 * 写进的是**文字**:回复正文是纯文本,存在 Synapse,灵魂看到的就是这几个字 —— 没有
 * 结构化的援引可存(那是审判的 `JudgmentCitation`,不是信)。检索走律条接口,要
 * `judgment.read`;没有这条权限,`/` 就只是一个字符,提示也不显示。
 */
function Composer({
  label,
  hint,
  value,
  onChange,
  onSubmit,
  onBlur,
  toolbar,
  inputRef,
  readOnly = false,
}: {
  label: string;
  hint: ReactNode;
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onBlur?: () => void;
  toolbar?: ReactNode;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** 原草稿没取到时锁住(第六十一批 E3):先打的字会盖掉服务端那份。 */
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const { hasPermission } = usePermissions();
  const canCite = hasPermission("judgment.read");
  const id = useId();
  const listId = `${id}-statutes`;
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? ownRef;
  // 触发点:`/` 在正文里的下标。null = 没在检索;按 Esc 关掉的那个 `/` 记在 dismissed 里。
  const [slashAt, setSlashAt] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const query = slashAt === null ? "" : value.slice(slashAt + 1, caret);

  // 停手 300ms 才检索(每个字一请求太多);弹层开合仍跟着原值走。
  const settledQuery = useDebouncedValue(query);
  const search = useQuery({
    queryKey: statuteKeys.search(getLocale(), settledQuery),
    queryFn: () => judgmentApi.statutes({ search: settledQuery }).then((r) => r.data.results ?? []),
    enabled: canCite && slashAt !== null && settledQuery.length > 0,
    ...STATUTE_CACHE,
  });
  const results: Statute[] = (slashAt !== null && query ? search.data : undefined)?.slice(0, 6) ?? [];
  const open = slashAt !== null && query.length > 0;

  const track = (text: string, at: number) => {
    setCaret(at);
    if (!canCite) return;
    const before = text.slice(0, at);
    const i = before.lastIndexOf("/");
    const token = i >= 0 ? before.slice(i + 1) : "";
    const starts = i >= 0 && (i === 0 || /\s/.test(before[i - 1]));
    if (starts && !/\s/.test(token) && token.length <= 30 && i !== dismissed) {
      if (i !== slashAt) setActive(0);
      setSlashAt(i);
    } else {
      setSlashAt(null);
    }
  };

  const insert = (s: Statute) => {
    if (slashAt === null) return;
    const cite = citationOf(s, (c) => t(`judgment.statute_corpus.${c}`));
    const next = value.slice(0, slashAt) + cite + value.slice(caret);
    const at = slashAt + cite.length;
    onChange(next);
    setSlashAt(null);
    setCaret(at);
    requestAnimationFrame(() => ref.current?.setSelectionRange(at, at));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      onSubmit();
      return;
    }
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setDismissed(slashAt);
      setSlashAt(null);
    } else if (results.length > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setActive((a) => (a + (e.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
    } else if (results.length > 0 && (e.key === "Enter" || e.key === "Tab")) {
      e.preventDefault();
      insert(results[Math.min(active, results.length - 1)]);
    }
  };

  return (
    <div className="mt-4 border border-[oklch(var(--color-block))] bg-[oklch(var(--color-surface-1))]">
      <div className={`flex flex-wrap items-center gap-3 px-3 py-2 border-b ${LINE} text-xs text-[oklch(var(--color-ink-muted))]`}>
        <label htmlFor={id} className="font-medium text-[oklch(var(--color-ink))]">
          {label}
        </label>
        {canCite && <span className="font-mono text-[oklch(var(--color-ink-subtle))]">{t("soul_inbox.cite_hint")}</span>}
        {toolbar}
      </div>
      <div className="relative">
        <textarea
          id={id}
          ref={ref}
          maxLength={4000}
          rows={3}
          value={value}
          readOnly={readOnly}
          aria-describedby={`${id}-hint`}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && results.length > 0 ? `${listId}-${Math.min(active, results.length - 1)}` : undefined}
          onChange={(e) => {
            onChange(e.target.value);
            track(e.target.value, e.target.selectionStart);
          }}
          onSelect={(e) => track(e.currentTarget.value, e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onBlur={() => {
            setSlashAt(null);
            onBlur?.();
          }}
          className="block w-full min-h-[84px] px-3 py-2 bg-transparent font-serif text-md font-normal text-[oklch(var(--color-ink))] placeholder:text-[oklch(var(--color-ink-subtle))] resize-y"
        />
        {open && (
          <div className={`absolute left-3 right-3 top-full z-10 overflow-hidden rounded-panel shadow-overlay border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))]`}>
            <p role="status" className="sr-only">
              {results.length > 0 ? t("soul_inbox.cite_results", { n: String(results.length) }) : ""}
            </p>
            {results.length === 0 ? (
              <p className={`px-3 py-2 ${MUTED_TEXT}`}>{search.isFetching ? "…" : t("soul_inbox.cite_empty")}</p>
            ) : (
              <div id={listId} role="listbox" aria-label={t("soul_inbox.cite_label")}>
                {results.map((s, i) => (
                  <div
                    key={s.id}
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={i === active}
                    tabIndex={-1}
                    // mousedown, not click: click lands after the textarea's blur has closed the list.
                    onMouseDown={(e) => {
                      e.preventDefault();
                      insert(s);
                    }}
                    className={`px-3 py-2 border-b ${RULE} cursor-pointer aria-selected:bg-[oklch(var(--color-surface-2))]`}
                  >
                    <span className="font-mono text-xs">{s.code}</span>
                    {s.display_title && <span className="ml-2 text-sm">{s.display_title}</span>}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <div id={`${id}-hint`} className={`px-3 py-2 border-t ${LINE} ${MUTED_TEXT}`}>
        {hint}
      </div>
    </div>
  );
}

/** What grouping reads of a letter (`@soulledger/core/domain/letters`): the hall's replies by officer, the soul's by sender. */
const factsOf = (m: InboxMessage): LetterFacts => ({ ts: m.timestamp, side: m.from_officer ? "hall" : "soul", author: m.sender_name });

/** One letter in its group. A picture is its own letter, fitted into 160×120. */
function Letter({ m, stamp, onOpenImage }: { m: InboxMessage; stamp: boolean; onOpenImage: (id: string) => void }) {
  const { t } = useI18n();
  const [broken, setBroken] = useState(false);
  const box = m.image ? letterImageBox(m.image.width, m.image.height) : null;
  return (
    <li data-event-id={m.event_id}>
      {/* 组里与上一封相隔超过 30 分钟:这一封上方右侧补一个小时间。 */}
      {stamp && <p className={`mb-2 text-right ${TIME}`}>{hhmm(new Date(m.timestamp))}</p>}
      {m.image && box ? (
        // 灵魂来信里的图(2026-10-10):一条消息一张,不带文字;第六十四批起放进 160×120,圆角 6,发丝线边。
        // 地址是服务器签给当前官员的短时路径(取文件时再按码名与殿司查一次);取不到时说一句,不留空白。
        broken ? (
          <p data-letter-image-broken className="text-xs text-[oklch(var(--color-ink-subtle))]">
            {t("social_moderation.review.media_load_failed")}
          </p>
        ) : (
          <button
            type="button"
            data-letter-image=""
            onClick={() => onOpenImage(m.image!.id)}
            style={{ width: box.width, height: box.height }}
            className="block overflow-hidden rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-2))]"
          >
            {/* 裸 <img>,不是 next/image:签名地址、按请求鉴权,不能经图片优化代理转一道。 */}
            <img src={mediaUrl(m.image.url)} alt={t("letters.image_alt")} loading="lazy" onError={() => setBroken(true)} className="h-full w-full object-cover" />
          </button>
        )
      ) : (
        <p className="font-serif text-md whitespace-pre-wrap break-words text-[oklch(var(--color-ink))]">{m.body}</p>
      )}
    </li>
  );
}

const TIME = "text-xs tabular-nums text-[oklch(var(--color-ink-subtle))]";

/**
 * 第六十四批:同一人连写的几封并成一组,一行组头「名字 · 来信/回信 … 时:分」。殿司是这一端的「自己」:回信组放在
 * `surface-2`(card2)面板上,圆角 6、内边距 12、整栏宽;灵魂的来信直接是正文。没回的那组来信左边一道 2px 墨线。
 */
function LetterGroupBlock({ group, soulName, onOpenImage }: { group: LetterGroup<InboxMessage>; soulName: string; onOpenImage: (id: string) => void }) {
  const { t } = useI18n();
  const own = group.side === "hall";
  const first = group.letters[0].item;
  const name = own ? first.sender_name || t("soul_inbox.officer_reply") : first.sender_name || soulName;
  return (
    <section
      data-letter-group={group.side}
      data-open={group.open ? "" : undefined}
      className={`${own ? "rounded-panel bg-[oklch(var(--color-surface-2))] p-3" : ""} ${group.open ? "border-l-2 border-[oklch(var(--color-ink))] pl-3" : ""}`}
    >
      <p className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 truncate" title={name}>
          <span className="font-medium text-[oklch(var(--color-ink))]">{name}</span>
          <span className="text-[oklch(var(--color-ink-muted))]">{` · ${t(`letters.side.${group.side}`)}`}</span>
        </span>
        <time className={TIME}>{hhmm(new Date(group.ts))}</time>
      </p>
      <ol className="mt-4 space-y-4">
        {group.letters.map((l) => (
          <Letter key={l.item.event_id} m={l.item} stamp={l.stamp} onOpenImage={onOpenImage} />
        ))}
      </ol>
    </section>
  );
}

/** 跨天:11 号淡字靠左,右边接一道发丝线。组头的时间只写时:分,日期在这里。 */
function DayDivider({ day }: { day: string }) {
  const { locale } = useI18n();
  const [y, mo, d] = day.split("-").map(Number);
  return (
    <div role="separator" data-letter-day={day} className="flex items-center gap-2 text-2xs text-[oklch(var(--color-ink-subtle))]">
      <span>{formatListDate(new Date(y, mo - 1, d), locale, { time: false })}</span>
      <span aria-hidden="true" className={`flex-1 border-t ${LINE}`} />
    </div>
  );
}

type DraftStatus = { kind: "saving" } | { kind: "saved"; at: string | null } | { kind: "failed" } | null;

/**
 * 我的草稿:进线程时从服务端恢复一次,之后回复框拥有这段文字;失焦与停止输入
 * `DRAFT_DEBOUNCE_MS` 之后各存一次(与服务端那份相同就不存)。恢复之前一个字都不存 ——
 * 否则空白的回复框会先把服务端的草稿清掉。
 */
function useDraft(conversationId: string, enabled: boolean) {
  const draft = useInboxDraft(conversationId, enabled);
  const save = useInboxSaveDraft();
  const [body, setBody] = useState("");
  const [status, setStatus] = useState<DraftStatus>(null);
  // 服务端此刻的那一份;null = 还没恢复。
  const saved = useRef<string | null>(null);

  useEffect(() => {
    if (saved.current !== null || !draft.data) return;
    saved.current = draft.data.draft;
    if (draft.data.draft) {
      setBody((typed) => typed || (draft.data?.draft ?? ""));
      setStatus({ kind: "saved", at: draft.data.draft_saved_at });
    }
  }, [draft.data]);

  const { mutate } = save;
  const persist = useCallback(
    (text: string) => {
      if (!enabled || !draftNeedsSave(saved.current, text)) return;
      setStatus({ kind: "saving" });
      mutate(
        { id: conversationId, body: text },
        {
          onSuccess: (state) => {
            saved.current = state.draft;
            setStatus(state.draft ? { kind: "saved", at: state.draft_saved_at } : null);
          },
          onError: () => setStatus({ kind: "failed" }),
        }
      );
    },
    [conversationId, enabled, mutate]
  );

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => persist(body), DRAFT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [body, enabled, persist]);

  /** 回复发出之后:服务端已清掉它。 */
  const sent = () => {
    saved.current = "";
    setBody("");
    setStatus(null);
  };
  // 第六十一批 E3:原草稿没取到 —— 取到之前不能编辑(否则就要决定留哪一份),草稿状态行说一句并给「重试」。
  const loadFailed = draft.isError && !draft.data;
  const retryLoad = () => void draft.refetch();
  return { body, setBody, status, persist, sent, loadFailed, retryLoad };
}

function Thread({ conversation }: { conversation: InboxConversation }) {
  const { t, locale } = useI18n();
  const k = useKeyLabel();
  const { showToast } = useToast();
  const { hasPermission } = usePermissions();
  const messages = useInboxMessages(conversation.id);
  const reply = useInboxReply();
  const markRead = useInboxMarkRead();
  const archive = useInboxArchive();
  const unassign = useInboxAssign();
  const takeOver = useInboxAssign();
  const { user } = useTenant();
  const [showEarlier, setShowEarlier] = useState(false);
  const [viewing, setViewing] = useState<number | null>(null);
  const [managing, setManaging] = useState(false);
  const [assigning, setAssigning] = useState(false);
  // 灵魂已调往别处(`can_reply: false`,或回信答 409 `not_current_hall`):不再画回复框,说一句为什么。
  const [movedAway, setMovedAway] = useState(false);
  // 能不能回:与官员 App 同一份(`@soulledger/core/domain/letters`);权限码是看信的人的事,在这里相与。
  // 指派给别人的信先「转给我」才能回(用户 2026-11-02,三端一致,后端答 409 `assigned_to_other`)。已归档的也一样。
  const gate = inboxReplyGate(conversation, { userId: user?.id, movedSeen: movedAway });
  const mayReply = hasPermission("soul_inbox.reply");
  const canReply = mayReply && gate !== "closed";
  const replyBlocked = mayReply && gate === "moved";
  const othersAssignee = gate === "others" ? conversation.assignee : null;
  const draft = useDraft(conversation.id, canReply);
  const templates = useInboxTemplates(canReply);
  const input = useRef<HTMLTextAreaElement | null>(null);
  // 接口新的在前;读信从旧到新。
  const rows = [...(messages.data ?? [])].reverse();
  const last = rows.at(-1);
  // 全屏查看翻的是整个线程里灵魂来信的图,从旧到新。
  const gallery = rows.flatMap((r) => (r.image ? [r.image] : []));
  // 第六十四批第三节:底部一行说轮到谁、等了多久(与官员 App 同一份规则)。不用警示色:等多久算久还没有定。
  const state = letterState(gate, last ? factsOf(last).side : undefined);
  const since = state === "awaiting_hall" ? lastSoulLetterAt(rows, factsOf) : undefined;
  const wait = since !== undefined ? letterWait(since, Date.now()) : null;
  // 最近两封之外的收起,点开才出;分组只排出来的那几封。
  const hidden = showEarlier ? 0 : Math.max(0, rows.length - 2);
  const thread = groupLetters(rows.slice(hidden), factsOf, { open: state === "awaiting_hall" });

  // 信读到了才算读过:线程加载成功之后标已读,一次。
  const marked = useRef(false);
  const { mutate: mark } = markRead;
  useEffect(() => {
    if (!messages.isSuccess || !conversation.unread || marked.current) return;
    marked.current = true;
    mark(conversation.id);
  }, [messages.isSuccess, conversation.unread, conversation.id, mark]);

  // 同一段文字重发用同一个事务号:响应丢了再点发送,服务器回第一次的结果,不会发两封(与官员 App 同一条规则)。
  const attempt = useRef<{ body: string; txn: string } | null>(null);
  const submit = () => {
    if (!replyReady(draft.body) || reply.isPending) return;
    if (attempt.current?.body !== draft.body) attempt.current = { body: draft.body, txn: newReplyTxn() };
    reply.mutate(
      { id: conversation.id, body: draft.body, txnId: attempt.current.txn },
      {
        onSuccess: () => {
          attempt.current = null;
          draft.sent();
          showToast(t("soul_inbox.sent"), "success");
        },
        onError: (error) => {
          const code = responseCode(error);
          if (code === "not_current_hall") setMovedAway(true);
          showToast(code ? t(`soul_inbox.errors.${code}`) : t("soul_inbox.failed"), "error");
        },
      }
    );
  };

  const toggleArchive = () =>
    archive.mutate(
      { id: conversation.id, archived: !conversation.archived },
      {
        onSuccess: () =>
          showToast(t(conversation.archived ? "soul_inbox.unarchived_done" : "soul_inbox.archived_done"), "success"),
        onError: () => showToast(t("soul_inbox.failed"), "error"),
      }
    );

  /** 模板在客户端填好占位符,插到光标处(没有光标就接在末尾)。 */
  const insertTemplate = (id: string) => {
    const tpl = templates.data?.find((x) => x.id === id);
    if (!tpl) return;
    const text = renderTemplate(tpl.body, { soul_name: conversation.soul_name, hall_name: hallOf(conversation, locale) });
    const el = input.current;
    const [from, to] = el ? [el.selectionStart, el.selectionEnd] : [draft.body.length, draft.body.length];
    draft.setBody(draft.body.slice(0, from) + text + draft.body.slice(to));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(from + text.length, from + text.length);
    });
  };

  const draftLine =
    draft.status?.kind === "saving"
      ? t("soul_inbox.draft_saving")
      : draft.status?.kind === "failed"
        ? t("soul_inbox.draft_failed")
        : draft.status?.kind === "saved"
          ? t("soul_inbox.draft_saved", { time: draft.status.at ? formatListDate(draft.status.at, locale) ?? "" : "" })
          : null;

  return (
    <section aria-label={t("soul_inbox.thread_label", { name: conversation.soul_name })} data-motion="fade" className="animate-content-in min-w-0 px-4 lg:px-6 pt-4 pb-6">
      <header className="flex flex-wrap items-baseline gap-3 pb-3 border-b border-[oklch(var(--color-block))]">
        <h2 className="font-title text-lg text-[oklch(var(--color-ink))]">{conversation.soul_name}</h2>
        <SoulCode code={conversation.soul_code} className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]" />
        {conversation.closed_at && <Badge tone="neutral">{t("soul_inbox.closed")}</Badge>}
        {conversation.assignee && (
          <span data-testid="thread-assignee" className="font-mono text-2xs text-[oklch(var(--color-ink-muted))]">
            {t("soul_inbox.assign.assignee", { name: conversation.assignee.display_name })}
          </span>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-1">
          {canReply && (
            <Button type="button" variant="ghost" size="sm" onClick={() => setAssigning(true)}>
              {t("soul_inbox.assign.action")}
            </Button>
          )}
          {canReply && conversation.assignee && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              loading={unassign.isPending}
              onClick={() =>
                unassign.mutate(
                  { id: conversation.id, userId: null },
                  {
                    onSuccess: () => showToast(t("soul_inbox.assign.unassigned_done"), "success"),
                    onError: () => showToast(t("soul_inbox.failed"), "error"),
                  }
                )
              }
            >
              {t("soul_inbox.assign.unassign")}
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" loading={archive.isPending} onClick={toggleArchive}>
            {t(conversation.archived ? "soul_inbox.unarchive" : "soul_inbox.archive")}
          </Button>
        </span>
      </header>
      <AssignDialog conversation={assigning ? conversation : null} onClose={() => setAssigning(false)} />
      <MediaViewer media={gallery} index={viewing} onIndex={setViewing} onClose={() => setViewing(null)} />
      {messages.isLoading ? (
        <div className="pt-4">
          <ListSkeleton count={2} />
        </div>
      ) : messages.isError ? (
        <QueryError
          onRetry={() => messages.refetch()}
          error={messages.error}
          // 503:信存在聊天服务那边,页面其余部分是好的 —— 说清是哪一样连不上。
          detail={responseStatus(messages.error) === 503 ? t("soul_inbox.errors.chat_unavailable") : undefined}
        />
      ) : rows.length === 0 ? (
        <EmptyState title={t("soul_inbox.thread_empty")} />
      ) : (
        <>
          {hidden > 0 && (
            <button
              type="button"
              onClick={() => setShowEarlier(true)}
              className={`w-full py-2 border-b ${RULE} text-left text-xs text-[oklch(var(--color-ink-muted))] hover:underline`}
            >
              {t("soul_inbox.earlier", { n: String(hidden) })}
            </button>
          )}
          {/* 一栏从上往下读,正文限 680 宽;组与组之间 24(设计是 20,网页的间距节奏没有 20 这一档)。 */}
          <div data-letter-thread="" className="mt-4 flex max-w-[680px] flex-col gap-6">
            {thread.map((row) =>
              row.kind === "day" ? (
                <DayDivider key={row.key} day={row.day} />
              ) : (
                <LetterGroupBlock
                  key={row.key}
                  group={row}
                  soulName={conversation.soul_name}
                  onOpenImage={(id) => setViewing(Math.max(0, gallery.findIndex((g) => g.id === id)))}
                />
              )
            )}
          </div>
        </>
      )}
      {/* 状态行在操作的正上方。只读(已关闭、灵魂调走)只有一行灰字,不放按钮、不放回复框。 */}
      {state === "awaiting_hall" && wait && (
        <p data-testid="inbox-state" role="status" className="mt-4 max-w-[680px] text-sm font-semibold text-[oklch(var(--color-ink))]">
          {t("letters.state.awaiting_hall", { wait: t(`common.duration.${wait.unit}`, { n: String(wait.n) }) })}
        </p>
      )}
      {state === "awaiting_soul" && (
        <p data-testid="inbox-state" role="status" className="mt-4 max-w-[680px] text-sm text-[oklch(var(--color-ink-muted))]">
          {t("letters.state.awaiting_soul")}
        </p>
      )}
      {state === "closed" && (
        <p data-testid="inbox-closed" role="status" className="mt-4 text-sm text-[oklch(var(--color-ink-muted))]">
          {t("letters.state.closed")}
        </p>
      )}
      {replyBlocked && (
        <p data-testid="inbox-moved-away" role="status" className="mt-4 text-sm text-[oklch(var(--color-ink-muted))]">
          {t("soul_inbox.errors.not_current_hall")}
        </p>
      )}
      {canReply && !replyBlocked && othersAssignee && (
        <div data-testid="inbox-not-yours" className="mt-3 flex flex-wrap items-center gap-3 text-sm text-[oklch(var(--color-ink-muted))]">
          <span>{t("soul_inbox.assign.handled_by", { name: othersAssignee.display_name })}</span>
          {user && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              loading={takeOver.isPending}
              onClick={() =>
                takeOver.mutate(
                  { id: conversation.id, userId: user.id },
                  { onError: () => showToast(t("soul_inbox.failed"), "error") }
                )
              }
            >
              {t("soul_inbox.assign.take_over")}
            </Button>
          )}
        </div>
      )}
      {canReply && !replyBlocked && !othersAssignee && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <Composer
            label={t("soul_inbox.reply_label")}
            hint={
              <span className="flex flex-wrap gap-x-3">
                <span>{t("soul_inbox.reply_hint")}</span>
                {draft.loadFailed ? (
                  /* 状态行(第六十一批 三):↻ + 一句 + 文字按钮「重试」;与「保存失败」同一个位置,不用 neg。 */
                  <span role="status" data-testid="draft-load-failed" className="inline-flex flex-wrap items-center gap-2">
                    <span aria-hidden="true">↻</span>
                    {t("soul_inbox.draft_load_failed")}
                    <button type="button" onClick={draft.retryLoad} className="underline underline-offset-2 text-[oklch(var(--color-ink))]">
                      {t("common.retry")}
                    </button>
                  </span>
                ) : (
                  draftLine && (
                    <span role="status" className={draft.status?.kind === "failed" ? "text-[oklch(var(--color-danger))]" : ""}>
                      {draftLine}
                    </span>
                  )
                )}
              </span>
            }
            value={draft.body}
            onChange={draft.setBody}
            onSubmit={submit}
            onBlur={() => draft.persist(draft.body)}
            inputRef={input}
            readOnly={draft.loadFailed}
            toolbar={
              <span className="ml-auto flex items-center gap-2">
                <label>
                  <span className="sr-only">{t("soul_inbox.template.pick")}</span>
                  <select
                    value=""
                    disabled={draft.loadFailed}
                    onChange={(e) => insertTemplate(e.target.value)}
                    className={`rounded-control h-(--control-h-sm) max-w-[12rem] px-2 border ${LINE} bg-[oklch(var(--color-canvas))] text-xs text-[oklch(var(--color-ink))]`}
                  >
                    <option value="">
                      {templates.data?.length ? t("soul_inbox.template.pick") : t("soul_inbox.template.none")}
                    </option>
                    {templates.data?.map((tpl) => (
                      <option key={tpl.id} value={tpl.id}>
                        {tpl.title}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="button" onClick={() => setManaging(true)} className="text-xs underline-offset-2 hover:underline">
                  {t("soul_inbox.template.manage")}
                </button>
              </span>
            }
          />
          <div className="mt-2 flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => draft.persist(draft.body)} disabled={!draft.body.trim()}>
              {t("soul_inbox.save_draft")}
            </Button>
            <Button type="submit" variant="primary" loading={reply.isPending} disabled={!replyReady(draft.body)}>
              {t("soul_inbox.send")}
              <kbd aria-hidden="true" className="ml-2 font-mono text-2xs">
                {k("⌘⏎")}
              </kbd>
            </Button>
          </div>
        </form>
      )}
      {/* 不放进上面的 <form>:弹层虽挂在 body 下,React 事件仍沿组件树冒泡,模板表单的提交会连带发出回复框里的字。 */}
      {canReply && !replyBlocked && !othersAssignee && <TemplateManager isOpen={managing} onClose={() => setManaging(false)} />}
    </section>
  );
}

function SoulInboxContent() {
  const { t, locale } = useI18n();
  // 页头的殿名,与其余各页同一个写法。
  usePlaque({ hall: useHall() });
  const queryClient = useQueryClient();
  const urlParams = useSearchParams();
  // `?folder=`:首页待办条「待我回的书信 / 未分配的书信」带来的。只认这两个文件夹。
  const [folder, setFolder] = useState<FolderKey>(
    urlParams?.get("folder") === "assigned_to_me" ? "assigned_to_me" : urlParams?.get("folder") === "awaiting_reply" ? "awaiting_reply" : "all"
  );
  const [page, setPage] = useState(1);
  // `?c=<会话 id>`:通知「打开来信」带来的,一进来就打开那一封(收件箱没有逐封的路由)。
  const opening = urlParams?.get("c") || null;
  const [selectedId, setSelectedId] = useState<string | null>(opening);
  const counts = useInboxFolders();
  const list = useInboxConversations({ page, ...paramsOf(folder) });
  const rows = list.data?.results ?? [];
  const count = list.data?.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  const listed = rows.find((r) => r.id === selectedId);
  // 那一封不在当前文件夹的这一页上(归档了、或在后面几页):单取一次。
  const single = useQuery({
    queryKey: [...soulInboxKeys.conversations(), selectedId],
    queryFn: async () => (await soulInboxApi.get(selectedId!)).data,
    enabled: !!selectedId && !!list.data && !listed,
  });
  const selected = listed ?? (single.data?.id === selectedId ? single.data : null);
  const n = counts.data;

  const choose = (key: FolderKey) => {
    setFolder(key);
    setPage(1);
  };

  const folders: { key: FolderKey; label: string; count: number | null }[] = [
    { key: "all", label: t("soul_inbox.folder.all"), count: n?.all ?? null },
    { key: "awaiting_reply", label: t("soul_inbox.folder.awaiting_reply"), count: n?.awaiting_reply ?? null },
    { key: "assigned_to_me", label: t("soul_inbox.folder.assigned_to_me"), count: n?.assigned_to_me ?? null },
    { key: "replied", label: t("soul_inbox.folder.replied"), count: n?.replied ?? null },
    { key: "drafts", label: t("soul_inbox.folder.drafts"), count: n?.drafts ?? null },
    { key: "archived", label: t("soul_inbox.folder.archived"), count: n?.archived ?? null },
  ];
  const statusFolders: typeof folders = [
    { key: "status:open", label: t("soul_inbox.folder.open"), count: n?.open ?? null },
    { key: "status:closed", label: t("soul_inbox.folder.closed"), count: n?.closed ?? null },
  ];
  const hallFolders: typeof folders = (n?.halls ?? []).map((h) => ({
    key: `hall:${h.tenant}` as FolderKey,
    label: h.hall_names[locale] || h.hall_names["zh-Hans"] || String(h.tenant),
    count: h.count,
  }));
  const every = [...folders, ...statusFolders, ...hallFolders];
  const current = every.find((f) => f.key === folder) ?? folders[0];
  // 整个收件箱(含归档)一封都没有:整页空态;否则是「这个文件夹空」。
  const nothingAtAll = n !== undefined && n.all === 0 && n.archived === 0;

  const folderButton = (f: (typeof folders)[number]) => (
    <li key={f.key}>
      <button
        type="button"
        aria-pressed={folder === f.key}
        onClick={() => choose(f.key)}
        className={`w-full flex justify-between items-center px-4 min-h-11 border-b ${RULE} text-left text-sm text-[oklch(var(--color-ink-muted))] ${
          folder === f.key ? CURRENT : ROW_HOVER
        }`}
      >
        <span>{f.label}</span>
        {f.count !== null && <span className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{f.count}</span>}
      </button>
    </li>
  );

  return (
    <PageShell
      variant="page"
      title={t("soul_inbox.title")}
      subtitle={t("soul_inbox.subtitle")}
      actions={
        <Button type="button" variant="secondary" size="sm"
          onClick={() => { runTopLine(); void queryClient.invalidateQueries({ queryKey: soulInboxKeys.all }); }}>
          <RefreshCw aria-hidden="true" className="w-4 h-4 mr-1 inline" />
          {t("soul_inbox.refresh")}
        </Button>
      }
    >
      {list.isLoading && !list.data ? (
        <ListSkeleton count={3} />
      ) : list.isError && !list.data ? (
        <QueryError onRetry={() => list.refetch()} error={list.error} />
      ) : nothingAtAll ? (
        <EmptyState title={t("soul_inbox.empty")} reason={t("soul_inbox.empty_reason")} />
      ) : (
        <div className={`grid border ${LINE} bg-[oklch(var(--color-surface-1))] lg:grid-cols-[170px_300px_minmax(0,1fr)] xl:grid-cols-[170px_360px_minmax(0,1fr)]`}>
          <nav aria-label={t("soul_inbox.folders")} className={`hidden lg:block py-3 border-r ${LINE}`}>
            <ul>{folders.map(folderButton)}</ul>
            <ul className="mt-3">{statusFolders.map(folderButton)}</ul>
            {hallFolders.length > 0 && (
              <>
                <div className={`${SECTION_HEAD} px-4 pt-4 pb-1`}>{t("soul_inbox.by_hall")}</div>
                <ul>{hallFolders.map(folderButton)}</ul>
              </>
            )}
          </nav>

          <div className={`min-w-0 lg:border-r ${LINE}`}>
            <div className="flex items-center gap-2 px-4 py-2 border-b border-[oklch(var(--color-block))]">
              <span className="text-sm font-semibold text-[oklch(var(--color-ink))]">{current.label}</span>
              <span className="font-mono text-xs text-[oklch(var(--color-ink-subtle))]">{count}</span>
              <span className={`hidden lg:inline ml-auto ${SECTION_HEAD}`}>
                {t(folder === "awaiting_reply" ? "soul_inbox.oldest_first" : "soul_inbox.newest_first")}
              </span>
              {/* < 1024 px 的文件夹:收成列表头的下拉。 */}
              <label className="lg:hidden ml-auto">
                <span className="sr-only">{t("soul_inbox.folders")}</span>
                <select
                  value={folder}
                  onChange={(e) => choose(e.target.value as FolderKey)}
                  className={cn(fieldControl({ size: "lg" }), "w-auto")}
                >
                  {every.map((f) => (
                    <option key={f.key} value={f.key}>
                      {f.label}
                      {f.count !== null ? ` ${f.count}` : ""}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {rows.length === 0 ? (
              <p className={`px-4 py-6 ${MUTED_TEXT}`}>{t("soul_inbox.folder_empty")}</p>
            ) : (
              <ul key={folder} data-motion="fade" className="animate-content-in" aria-label={t("soul_inbox.list_label")}>
                {rows.map((r) => (
                  <li key={r.id} className={`border-b ${RULE}`}>
                    <button type="button" data-conversation-id={r.id} data-unread={r.unread || undefined}
                      aria-pressed={r.id === selectedId}
                      onClick={() => setSelectedId(r.id)}
                      className={`w-full flex gap-2 text-left px-4 py-3 max-lg:min-h-11 ${r.id === selectedId ? ROW_SELECTED : ROW_HOVER}`}>
                      {/* 未读:6 px 强调色方块(设计稿 C · 09:方块,不用圆点)。读屏读的是旁边那句。 */}
                      <span aria-hidden="true" className={`mt-[7px] size-1.5 flex-none ${r.unread ? "bg-[oklch(var(--color-accent))]" : ""}`} />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline gap-2">
                          <span className={`text-sm text-[oklch(var(--color-ink))] ${r.unread ? "font-semibold" : "font-normal"}`}>
                            {r.soul_name}
                          </span>
                          {r.unread && <span className="sr-only">{t("soul_inbox.unread")}</span>}
                          <span title={hallOf(r, locale)} className="text-xs text-[oklch(var(--color-ink-subtle))] truncate">{hallOf(r, locale)}</span>
                          <span className="ml-auto shrink-0 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">
                            {r.last_message_at ? formatListDate(r.last_message_at, locale) : t("soul_inbox.no_messages")}
                          </span>
                        </span>
                        <span className="mt-1 flex items-center gap-2">
                          <SoulCode code={r.soul_code} className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]" />
                          {FEEDBACK_TAGS.includes(r.feedback_tag as (typeof FEEDBACK_TAGS)[number]) && (
                            <Badge tone="neutral" data-testid="feedback-tag">
                              {t("soul_inbox.feedback.label", { category: t(`soul_inbox.feedback.tags.${r.feedback_tag}`) })}
                            </Badge>
                          )}
                          {r.has_draft && <span className="font-mono text-2xs text-[oklch(var(--color-ink-muted))]">{t("soul_inbox.folder.drafts")}</span>}
                          {r.closed_at && <Badge tone="neutral">{t("soul_inbox.closed")}</Badge>}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {count > PAGE_SIZE && (
              <div className="px-4 py-2">
                <Pagination page={page} totalPages={totalPages} count={count} onPageChange={setPage} />
              </div>
            )}
          </div>

          <div className={`min-w-0 max-lg:border-t ${LINE} ${selected ? "" : "max-lg:hidden"}`}>
            {selected ? (
              <Thread key={selected.id} conversation={selected} />
            ) : (
              <div className="p-4">
                <EmptyState title={t("soul_inbox.select_hint")} />
              </div>
            )}
          </div>
        </div>
      )}
    </PageShell>
  );
}

export default function SoulInboxPage() {
  return (
    <RequirePermission permissions="soul_inbox.read" fallback={<PermissionDenied />}>
      {/* `useSearchParams` 要在 Suspense 里(静态预渲染时它会挂起)。 */}
      <Suspense fallback={<ListSkeleton count={3} />}>
        <SoulInboxContent />
      </Suspense>
    </RequirePermission>
  );
}
