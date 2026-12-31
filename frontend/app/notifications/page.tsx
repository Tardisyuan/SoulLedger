"use client";

import { Suspense, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Bell, FileText, Scale, Settings, AlertCircle, ArrowRightLeft, RefreshCw, TrendingUp, User,
  type LucideIcon
} from "lucide-react";
import { notificationKeys } from "@soulledger/core/query_keys";
import { responseStatus } from "@soulledger/core/api/client";
import { localDateString } from "@soulledger/core/domain/dates";
import { notificationsApi, PAGE_SIZE, type Notification } from "@soulledger/core/api";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { useWebSocket } from "@/src/contexts/WebSocketContext";
import { Skeleton } from "@/components/ui/skeleton";
import { PageShell } from "@/src/components/ui/PageShell";
import { Badge } from "@/src/components/ui/Badge";
import { Button, buttonVariants } from "@/src/components/ui/Button";
import { DomainEnum } from "@/src/components/ui/DomainValue";
import { usePermissions } from "@/src/hooks/usePermissions";
import Link from "next/link";
import { Pagination } from "@/src/components/ui/Pagination";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError } from "@/src/components/ui/PageError";
import { TAB_BASE, TAB_ON, TAB_OFF } from "@/src/lib/tabClasses";
import { cn } from "@/lib/utils";
import { useRememberedFilters } from "@/src/lib/rememberedFilters";
import { ROW_HOVER } from "@/components/ui/data-table";
import { NotificationBatchBar, NOTIFICATION_BATCH_MAX } from "@/src/components/notifications/NotificationBatchBar";
import { OpenLinkedNotification, NotificationTargetLink } from "@/src/components/notifications/NotificationTarget";

type FilterType = "all" | "unread";
type NotificationPage = { count: number; results: Notification[] };

/** 「只看未读」记在本浏览器;回到「全部」就把记的删掉。 */
const NOTIFICATIONS_FILTERS_KEY = "soulledger.notifications.filters";

/**
 * Notifications under their local calendar day, days in first-seen order (the
 * API returns newest first, so that is newest day first). A Map rather than
 * "start a new group when the day changes": an out-of-order row joins its day
 * instead of opening a second header for the same date. Only `created_at` is
 * read — no field the notifications API does not already send.
 */
function groupByDay(items: Notification[], formatDay: (_iso: string) => string) {
  const days = new Map<string, { key: string; label: string; items: Notification[] }>();
  for (const item of items) {
    const d = new Date(item.created_at);
    const key = Number.isNaN(d.getTime())
      ? "unknown"
      : localDateString(d);
    const day = days.get(key) ?? { key, label: formatDay(item.created_at), items: [] };
    day.items.push(item);
    days.set(key, day);
  }
  return [...days.values()];
}

/*
 * The three tab constants used to be declared here, and this page was the only
 * one of six strips that had named them at all — which is how the drift was
 * found: it also reordered the active/inactive strings while naming them
 * (`border-… text-…` against the five inline copies' `text-… border-…`). They
 * now live in `src/lib/tabClasses.ts`, together with the reading of `Button`
 * that kept these hand-rolled `<button>`s hand-rolled.
 *
 * What stays a fact about THIS page: PageShell owns where the strip sits
 * (`tabs` slot: below the header, above the filters, deliberately not sticky);
 * the page owns only which of the two states each button is in.
 */

export default function NotificationsPage() {
  const { t, formatDateTime, formatDate: formatDay } = useI18n();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  // 推送连着时不轮询:新通知经 WS 到达,eventHandlers.ts 失效 `notificationKeys.all`。断了才每 30 秒拉一次。
  const { isConnected: pushed } = useWebSocket();
  const { hasPermission } = usePermissions();
  // User management is ADMIN only (`user.manage`); a realm lead's notice says to ask one instead.
  const canManageUsers = hasPermission("user.manage");
  const [filter, setFilterState] = useState<FilterType>("all");
  const [page, setPage] = useState(1);
  const setFilter = (next: FilterType) => {
    setFilterState(next);
    setPage(1);
  };
  useRememberedFilters(NOTIFICATIONS_FILTERS_KEY, ["filter"] as const, { filter: filter === "all" ? "" : filter }, (saved) => {
    if (saved.filter === "unread") setFilter("unread");
  });
  // 勾选属于一次查询:和筛选、页码一起存,换了就当场读成空(同 `useSoulSelection`,不靠 effect)。
  const view = `${filter}:${page}`;
  const [selection, setSelection] = useState<{ key: string; ids: Set<string> }>({ key: view, ids: new Set() });
  if (selection.key !== view) setSelection({ key: view, ids: new Set() });
  const selectedIds = selection.key === view ? selection.ids : new Set<string>();
  const select = (ids: Set<string>) => setSelection({ key: view, ids });
  const toggleOne = (id: string, checked: boolean) => {
    const next = new Set(selectedIds);
    if (!checked) next.delete(id);
    else if (next.size < NOTIFICATION_BATCH_MAX) next.add(id);
    select(next);
  };

  const params: Record<string, string> | undefined =
    filter === "all" && page === 1
      ? undefined
      : { ...(filter === "unread" ? { is_read: "false" } : {}), ...(page > 1 ? { page: String(page) } : {}) };
  const { data, isLoading, isError, error: listError, refetch } = useQuery({
    // `notificationKeys.list(...)`, not a hand-written `["notifications", filter]`.
    // The literal happened to prefix-match what eventHandlers.ts invalidates
    // (`notificationKeys.all` === `["notifications"]`), so pushes did reach this
    // page — by coincidence of a string, not because the two agreed on a key.
    // Meanwhile eventInvalidationReachesCache.test.ts asserted that
    // `notificationKeys.list()` gets invalidated, and nothing read that entry:
    // the row was green and vacuous, the same shape the `soul detail` row had
    // before fa81139.
    queryKey: notificationKeys.list(params),
    queryFn: async (): Promise<NotificationPage> => {
      const res = await notificationsApi.list(params);
      return { count: res.data.count, results: res.data.results };
    },
    refetchInterval: pushed ? false : 30000,
    // Polled and pushed; the global 30s default would skip the refetch on mount.
    staleTime: 0,
  });

  const notifications = data?.results ?? [];
  const total = data?.count ?? 0;
  const totalPages = Math.ceil(total / PAGE_SIZE);
  // 删掉最后一页的最后几条之后,这一页不在了(接口答 404):回到前一页。
  if (isError && page > 1 && responseStatus(listError) === 404) setPage(page - 1);

  // 未读总数:和右上角铃铛同一份缓存、同一个 `count`(此前从这一页的 20 条里数)。
  const { data: unread } = useQuery({
    queryKey: notificationKeys.unreadCount,
    queryFn: async () => {
      const res = await notificationsApi.list({ is_read: "false" });
      return { count: res.data.count, results: res.data.results };
    },
    staleTime: 30000,
  });
  const unreadCount = unread?.count ?? 0;

  // Both mutations below invalidate `unreadCount` explicitly, and that is not a
  // redundant line: `unreadCount` sits OUTSIDE `notificationKeys.all` on purpose
  // (see query_keys.ts — so an ordinary list refetch does not also refetch the
  // badge), which means `all` does not prefix-match it. These two writes are the
  // exception the split was not designed for: they are precisely the writes that
  // change the unread total.
  //
  // Nothing else would have refetched it. The badge sets `staleTime: 30_000`
  // with no `refetchInterval`, `refetchOnWindowFocus` is off globally
  // (QueryProvider), and the backend's `mark_read` / `mark_all_read` publish no
  // event — so the WS path in eventHandlers.ts, the only other place that
  // invalidates this key, never fires for them. The masthead count simply stayed
  // wrong.
  const invalidateNotifications = () => {
    queryClient.invalidateQueries({ queryKey: notificationKeys.all });
    queryClient.invalidateQueries({ queryKey: notificationKeys.unreadCount });
  };

  // 乐观:点下去这一行当场变已读(按钮随之消失),失败放回原样并提示,完了再以服务端为准。
  const markReadMutation = useMutation({
    mutationFn: (id: string) => notificationsApi.markRead(id),
    onMutate: async (id: string) => {
      await queryClient.cancelQueries({ queryKey: notificationKeys.all });
      const before = queryClient.getQueriesData<NotificationPage>({ queryKey: notificationKeys.all });
      for (const [key, old] of before) {
        if (Array.isArray(old?.results)) {
          queryClient.setQueryData(key, {
            ...old,
            results: old.results.map((n) => (String(n.id) === id ? { ...n, is_read: true } : n)),
          });
        }
      }
      return { before };
    },
    onError: (_error, _id, ctx) => {
      for (const [key, old] of ctx?.before ?? []) queryClient.setQueryData(key, old);
      showToast(t("notifications.mark_read_error") || "Failed to mark as read", "error");
    },
    onSettled: () => {
      invalidateNotifications();
    },
  });

  const markAllReadMutation = useMutation({
    mutationFn: () => notificationsApi.markAllRead(),
    // The count comes from the response, not from `unreadCount`: that one is a cached reading and may be
    // behind; the server returns `{ marked_read: N }` for exactly this.
    onSuccess: (res) => {
      invalidateNotifications();
      showToast(
        t("notifications.mark_all_success", { count: String(res.data.marked_read) }),
        "success"
      );
    },
    onError: () => showToast(t("notifications.mark_all_error") || "Failed to mark all as read", "error"),
  });

  const handleMarkRead = (id: string | number) => {
    markReadMutation.mutate(String(id));
  };

  const handleMarkAllRead = () => {
    markAllReadMutation.mutate();
  };

  const getNotificationIcon = (type: string): LucideIcon => {
    switch (type) {
      case "WORKFLOW_ASSIGNED":
        return FileText;
      case "JUDGMENT_COMPLETED":
        return Scale;
      case "APPEAL_REQUIRED":
        return AlertCircle;
      case "REINCARNATION_COMPLETE":
        return RefreshCw;
      case "KARMIC_UPDATE":
        return TrendingUp;
      case "ROLE_ASSIGNED":
      case "ACCOUNT_CHANGED":
        return User;
      case "DISPATCH_PROPOSED":
      case "DISPATCH_APPROVED":
      case "DISPATCH_REJECTED":
      case "DISPATCH_CANCELLED":
        return ArrowRightLeft;
      default:
        return Bell;
    }
  };

  // 日期写在组头上,行里只写时分。
  const formatTime = (value: string) => formatDateTime(value, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

  const allSelected = notifications.length > 0 && notifications.every((n) => selectedIds.has(String(n.id)));
  const toggleAll = (checked: boolean) =>
    select(new Set(checked ? notifications.slice(0, NOTIFICATION_BATCH_MAX).map((n) => String(n.id)) : []));

  return (
    <>
    <Suspense fallback={null}>
      <OpenLinkedNotification />
    </Suspense>
    <PageShell
      variant="prose"
      /* 只有字:v3 的页面 <h1> 不带图标(其余各页都是)。原先这里是一枚铃铛加右上角的未读数角标
         —— 未读数仍在「未读」那一枚上,同一个数不必写两遍。 */
      title={t("notifications.title")}
      actions={
        <div className="flex items-center gap-2">
          {unreadCount > 0 ? (
            // 次要按钮,不是主按钮:规范 v2 的主按钮(匾色实底)只给落判这一类决定(补足 B10)。
            <Button
              type="button"
              variant="secondary"
              loading={markAllReadMutation.isPending}
              onClick={handleMarkAllRead}
            >
              {markAllReadMutation.isPending ? t("notifications.loading") : t("notifications.mark_all_read")}
            </Button>
          ) : null}
          {/* 齿轮:直接跳到个人中心「通知」那一节(Design 第二十八批 W3),不开弹层。 */}
          <Link
            href="/profile#notifications"
            aria-label={t("profile.notifications.settings")}
            title={t("profile.notifications.settings")}
            className={cn(buttonVariants({ variant: "secondary" }), "w-(--control-h-md) px-0")}
          >
            <Settings aria-hidden="true" className="size-4" />
          </Link>
        </div>
      }
      tabs={
        <>
          <button
            type="button"
            // `aria-pressed`, not `role="tab"`. These are not a real tablist —
            // they do not own a `tabpanel`, arrow keys do not move between them,
            // and claiming the role without that contract is the defect this
            // repo already has three instances of. What they ARE is a set of
            // toggles where exactly one is on, and `aria-pressed` says that
            // truthfully. Before this the selected one differed only by border
            // and text COLOUR, so a screen-reader user heard two identical
            // buttons and could not tell which view was showing.
            // `src/components/ui/FilterChip.tsx`'s `FilterChipToggle` already does this.
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
            className={`${TAB_BASE} ${filter === "all" ? TAB_ON : TAB_OFF}`}
          >
            {t("notifications.all")}
          </button>
          <button
            type="button"
            aria-pressed={filter === "unread"}
            onClick={() => setFilter("unread")}
            className={`${TAB_BASE} flex items-center gap-2 ${filter === "unread" ? TAB_ON : TAB_OFF}`}
          >
            {t("notifications.unread")}
            {unreadCount > 0 && (
              <Badge tone="accent">
                {unreadCount}
              </Badge>
            )}
          </button>
        </>
      }
      isLoading={isLoading}
      skeleton={
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="px-3 py-3 border-b border-[oklch(var(--color-rule))] space-y-3">
              <div className="flex items-start gap-3">
                <Skeleton className="h-8 w-8" />
                <div className="flex-1 space-y-2">
                  <div className="flex justify-between">
                    <Skeleton className="h-4 w-1/3" />
                    <Skeleton className="h-4 w-20" />
                  </div>
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
              </div>
            </div>
          ))}
        </div>
      }
      // A failed request used to fall through to the empty state. This page
      // even destructured `error` from useQuery and never read it.
      isEmpty={isError || notifications.length === 0}
      empty={
        /* The only complete empty state in the repo before this pass — a 48px
           Bell over a centred reason. It is not being downgraded to a bare
           `<p>`: the icon's job (say "this region is deliberately empty, not
           broken") passes to EmptyState's 24×2 `--civ-mark` rule, the reason
           keeps its own line at text-sm, and the third element the old one
           never had — a way out — goes in the `action` slot. An empty UNREAD
           list is the case where a way out exists and means something, so the
           action is offered there and withheld on `all`, where "show
           everything" is already what you are looking at. */
        isError ? (
          <QueryError onRetry={() => refetch()} error={listError} />
        ) : (
          <EmptyState
            title={t("notifications.title")}
            reason={t("notifications.empty")}
            action={
              filter === "unread" ? (
                <Button type="button" variant="secondary" size="sm" onClick={() => setFilter("all")}>
                  {t("notifications.all")}
                </Button>
              ) : undefined
            }
          />
        )
      }
    >
      {/* 账页(规范 v1 §2):不装框、不铺底,条与条之间是行线;按天分组,
          组头是一行 32 px 的等宽日期,下接区块边界线(第三类 A 审判队列的组头)。
          未读 = 行首 6 px 强调色方块 + 标题 600(第三类 C 收件箱的 `dot` / `nst`),
          不再是一圈淡蓝边框 —— 方块之外还有字重,不只靠颜色。 */}
      <label className="flex h-(--control-h-sm) w-fit items-center gap-2 px-3 text-xs text-[oklch(var(--color-ink-muted))] cursor-pointer">
        <input
          type="checkbox"
          checked={allSelected}
          onChange={(e) => toggleAll(e.target.checked)}
          className="h-3.5 w-3.5 accent-[oklch(var(--color-accent))]"
        />
        {t("notifications.select_all")}
      </label>
      {groupByDay(notifications, formatDay).map((day) => (
        <section key={day.key} aria-label={day.label} data-notification-day={day.key} className="mt-3 first:mt-0">
          <div
            aria-hidden="true"
            className="flex h-(--control-h-sm) items-center justify-between border-b border-[oklch(var(--color-block))] px-3 font-mono text-xs"
          >
            <span className="font-semibold text-[oklch(var(--color-ink))]">
              {day.label}{" "}
              <span className="font-normal text-[oklch(var(--color-ink-subtle))]">· {day.items.length}</span>
            </span>
          </div>
          {day.items.map((notification) => (
          <div
            key={notification.id}
            data-unread={notification.is_read ? undefined : ""}
            className={`min-h-(--table-row-h) px-3 py-3 border-b border-[oklch(var(--color-rule))] transition-colors ${ROW_HOVER}`}
          >
            <div className="flex items-start gap-3">
              <label className="tap mt-2 inline-flex shrink-0">
                <input
                  type="checkbox"
                  data-notification-select=""
                  checked={selectedIds.has(String(notification.id))}
                  onChange={(e) => toggleOne(String(notification.id), e.target.checked)}
                  aria-label={t("notifications.select_row", { title: notification.title })}
                  className="h-3.5 w-3.5 pointer-coarse:h-5 pointer-coarse:w-5 accent-[oklch(var(--color-accent))]"
                />
              </label>
              {/* Unread mark: a 6 px square, not a dot. Drawn on every row
                  (transparent when read) so read and unread titles line up. */}
              <span
                aria-hidden="true"
                data-unread-mark={notification.is_read ? undefined : ""}
                className={cn(
                  "mt-[7px] h-1.5 w-1.5 shrink-0",
                  notification.is_read ? "bg-transparent" : "bg-[oklch(var(--color-accent))]"
                )}
              />
              {/* Icon */}
              {(() => {
                const IconComponent = getNotificationIcon(notification.notification_type ?? "");
                return (
                  <div className="w-10 h-10 flex items-center justify-center shrink-0">
                    <IconComponent aria-hidden="true" className="w-5 h-5 text-[oklch(var(--color-ink-muted))]" />
                  </div>
                );
              })()}

              {/* Content */}
              <div className="flex-1 min-w-0">
                <div className="flex items-start justify-between gap-2">
                  <h2
                    className={cn(
                      "min-w-0 break-words text-sm font-medium",
                      notification.is_read
                        ? "text-[oklch(var(--color-ink-muted))]"
                        : "font-semibold text-[oklch(var(--color-ink))]"
                    )}
                  >
                    {notification.title}
                  </h2>
                  <span className="text-xs font-mono text-[oklch(var(--color-ink-subtle))] shrink-0">
                    {formatTime(notification.created_at)}
                  </span>
                </div>
                <p
                  className={`mt-1 break-words text-sm ${
                    notification.is_read ? "text-[oklch(var(--color-ink-subtle))]" : "text-[oklch(var(--color-ink-muted))]"
                  }`}
                >
                  {notification.message}
                </p>

                {/* 重设密码求助(第三类 F 组 2.6):等宽一行「殿 · 角色 · 近 24 小时第 N 次」,
                    然后「去用户页」(只给能管用户的人)与「不是本人 · 忽略」(= 标为已读)。 */}
                {notification.request_context && (
                  <>
                    <p data-testid="request-context" className="mt-1 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">
                      {notification.request_context.hall ? `${notification.request_context.hall} · ` : ""}
                      <DomainEnum namespace="users.roles" value={notification.request_context.role} />
                      {" · "}
                      {t("notifications.help_count_24h", { n: String(notification.request_context.count_24h) })}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {canManageUsers && (
                        <Link
                          href={`/users?username=${encodeURIComponent(notification.request_context.username)}`}
                          className={buttonVariants({ variant: "secondary", size: "sm" })}
                        >
                          {t("notifications.help_open_users")}
                        </Link>
                      )}
                      {!notification.is_read && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          loading={markReadMutation.isPending && markReadMutation.variables === String(notification.id)}
                          onClick={() => handleMarkRead(notification.id)}
                        >
                          {t("notifications.help_ignore")}
                        </Button>
                      )}
                    </div>
                  </>
                )}

                {/* 「打开 …」:改派请求、调度、审批、联审、受刑计划、来信……去哪一页只在 NotificationTarget 里决定。 */}
                <NotificationTargetLink notification={notification} />

                {/* Actions */}
                {!notification.is_read && !notification.request_context && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="mt-2"
                    /* This row's own pending state, not the mutation's.
                       `markReadMutation` is one object shared by every row, so
                       a bare `isPending` put a spinner on EVERY unread
                       notification's button the moment any one of them was
                       clicked — which reads as the page-header "mark all read"
                       having fired, and that one is not reversible. */
                    loading={
                      markReadMutation.isPending &&
                      markReadMutation.variables === String(notification.id)
                    }
                    onClick={() => handleMarkRead(notification.id)}
                  >
                    {t("notifications.mark_read")}
                  </Button>
                )}
              </div>
            </div>
          </div>
          ))}
        </section>
      ))}
      <NotificationBatchBar ids={[...selectedIds]} onClear={() => select(new Set())} onDone={invalidateNotifications} />
      {totalPages > 1 && <Pagination page={page} totalPages={totalPages} count={total} onPageChange={setPage} />}
    </PageShell>
    </>
  );
}
