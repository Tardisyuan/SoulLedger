/** 通知: the same data as the desk's notification centre. Unread is ● and bold, read is ○. */
import { notificationsApi, type Notification } from "@soulledger/core/api/notifications";
import { useCallback, useState } from "react";
import { View } from "react-native";

import { formatWhen } from "../format";
import { RefreshFailed, Row, StateView, viewStateOf } from "../kit";
import { MoreRow, useMoreRows } from "../paged";
import { useCachedRemote, useOnBump } from "../readCache";
import { isDenied, landingGoneKey, noticeIsDeskOnly, noticeLanding, type Landing } from "../rules";
import { useSession } from "../session";
import { Screen, SmallButton, space, useI18n, useToast } from "../shared";

/**
 * `onRead`: a mark reached the server, or the list was pulled -- the shell asks for the unread count again (the tab bar's ●).
 * `gone`: notices whose item turned out to be gone (O-c) -- greyed, and they no longer open anything.
 */
export function NoticesTab({ onRead, onLand, gone, version }: { onRead?: () => void; onLand?: (landing: Landing) => void; gone?: ReadonlySet<string>; version?: number }) {
  const { t } = useI18n();
  const { state } = useSession();
  const role = state.status === "signedIn" ? state.user.role : "";
  const load = useCallback(() => notificationsApi.list().then((r) => r.data), []);
  const { data: firstPage, error, loading, reload, cached } = useCachedRemote("list:notices", load);
  useOnBump(version, reload); // the shell's bump: reloaded in place
  const fetchPage = useCallback((page: number) => notificationsApi.list({ page: String(page) }).then((r) => r.data), []);
  const { rows: data, more, moreState } = useMoreRows(firstPage, fetchPage);
  // Marking is local first (the row turns ○ at once). A failure puts the row(s) back as they were and says so, with
  // 重试 (Design v4 第六十一批 E1) -- only telling would leave the screen wrong.
  const [read, setRead] = useState<ReadonlySet<number>>(new Set());
  // Rows a failed mark put back to unread: their ● fades back in (第六十三批 二 e, E1) rather than jumping back.
  const [back, setBack] = useState<ReadonlySet<number>>(new Set());
  const toast = useToast();
  const view = viewStateOf({ data, error }, (rows) => rows.length === 0, isDenied);
  const isUnread = (n: Notification) => !n.is_read && !read.has(n.id);

  const markOne = (n: Notification) => {
    setRead((prev) => new Set(prev).add(n.id));
    notificationsApi.markRead(n.id).then(
      () => onRead?.(),
      () => {
        setRead((prev) => {
          const next = new Set(prev);
          next.delete(n.id);
          return next;
        });
        setBack((prev) => new Set(prev).add(n.id));
        toast(t("notifications.mark_read_error"), "info", "notice-read", { label: t("common.retry"), onPress: () => markOne(n) });
      }
    );
  };
  const open = (n: Notification) => {
    if (isUnread(n)) markOne(n);
    // Read or not, a row that names an item opens it -- the same landing as a tapped push.
    const landing = noticeLanding(n);
    if (landing) onLand?.(landing);
  };
  const markAll = () => {
    const before = read;
    setRead(new Set((data ?? []).map((n) => n.id)));
    notificationsApi.markAllRead().then(
      () => onRead?.(),
      () => {
        // Every row back to what it was before the local mark.
        setRead(before);
        setBack(new Set((data ?? []).filter((n) => !n.is_read && !before.has(n.id)).map((n) => n.id)));
        toast(t("notifications.mark_all_error"), "info", "notice-read", { label: t("common.retry"), onPress: markAll });
      }
    );
  };

  return (
    <Screen
      testID="tab-notices-screen"
      edges={["left", "right"]}
      refreshing={loading && data !== null}
      onRefresh={() => {
        onRead?.();
        return reload();
      }}
    >
      {/* No big title (as on 待办): the top bar already says 通知. 全部已读 stays, right-aligned. */}
      {/* Not over a kept copy: it would mark notices the officer has not been shown. */}
      {!cached && data?.some(isUnread) ? (
        <View style={{ paddingHorizontal: space[5], paddingTop: space[3], flexDirection: "row", justifyContent: "flex-end" }}>
          <SmallButton testID="notices-mark-all" title={t("notifications.mark_all_read")} onPress={markAll} />
        </View>
      ) : null}
      <RefreshFailed data={data} error={error} onRetry={reload} />
      {view ? (
        <StateView
          state={view}
          onRetry={reload}
          role={role}
          area={t("officer_app.areas.notices")}
          error={error}
          emptyTitle={t("officer_app.notices.empty_title")}
          emptyBody={t("officer_app.notices.empty_body")}
        />
      ) : (
        data!.map((n) => (
          <Row
            key={n.id}
            testID={`notice-${n.id}`}
            glyph={isUnread(n) ? "●" : "○"}
            glyphLabel={isUnread(n) ? t("soul_inbox.unread") : undefined}
            glyphFadeIn={isUnread(n) && back.has(n.id)}
            strong={isUnread(n)}
            minHeight={88}
            title={n.title}
            lines={[...(n.message ? [n.message] : []), { one: formatWhen(n.created_at) }, ...(noticeIsDeskOnly(n) ? [{ one: t("officer_app.notices.on_desk") }] : [])]}
            gone={!!gone?.has(landingGoneKey(noticeLanding(n)) ?? "")}
            onPress={() => open(n)}
          />
        ))
      )}
      <MoreRow more={more} state={moreState} />
    </Screen>
  );
}
