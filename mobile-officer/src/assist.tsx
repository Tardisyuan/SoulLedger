/**
 * 「问一问」 (Design batch 39, O-13a–c): an entry at the right of every tab's top bar, opening a
 * bottom sheet. The console's assistant (`/assist/`, the officer token), answered in one piece.
 *
 * The conversation lives in the shell (`useOfficerAssist`), not in the sheet or a tab: switching
 * tabs, closing the sheet and opening it again keep it (「会话跟着弹层走」). The sheet's children
 * unmount when it closes, so nothing that must survive is kept inside it.
 *
 * NEVER A SILENT RESUME. The server continues "the same page within 30 minutes" when a question
 * carries no conversation; the App always says which: the id it holds, or `new: true`. A
 * conversation opened from history keeps the page it was asked on — the server reads the context
 * from the conversation, not from the tab the officer is on now.
 */
import {
  isOfficerEmptyAnswer,
  officerAssistApi,
  officerAssistErrorCode,
  type OfficerAssistConversation,
  type OfficerAssistScreen,
} from "@soulledger/core/api/officer-assist";
import { officerAssistSuggestions } from "@soulledger/core/config/officerAssistSuggestions";
import { hhmm, mmdd } from "@soulledger/core/domain/dates";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { useCallback, useEffect, useState } from "react";
import { AccessibilityInfo, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";

import { RowOut, useLeavingRows, type ShownRow } from "@soulledger/mobile-ui/src/leavingRows";
import { ActionButton, type TabKey } from "./kit";
import { useSession } from "./session";
import { Button, HeadMark, HeadTexture, Icon, Input, Loader, Notice, OneLine, SectionLabel, Sheet, Txt, markFits, radius, space, useI18n, useTheme, Press, useSubmit, GONE_OPACITY } from "./shared";

/**
 * Each tab as a page the backend knows (`OFFICER_SCREENS`). 待办 → `workflow`: its first and main
 * group is workflow approval nodes (审批节点), and the web's 待我审批 lives on the workflow page;
 * the suggestion table's workflow pair ("待我审批的有几件？") is what the to-do list is for.
 */
export const TAB_SCREEN: Record<TabKey, OfficerAssistScreen> = {
  todo: "workflow",
  queue: "judgment",
  search: "souls",
  notices: "notifications",
  me: "profile",
};

/**
 * The web pages a conversation can have been asked on, by the web sidebar's own keys (`frontend/src/lib/menuI18n.ts`),
 * so a conversation from the desk reads 「审批流程」 there and here alike (Design 第四十批 第四节 7). Pages without a
 * sidebar entry (欢迎页, 关于, 管理 …) have none.
 */
export const WEB_PAGE_KEYS: Partial<Record<OfficerAssistScreen, string>> = {
  dashboard: "breadcrumb.menu.dashboard",
  souls: "breadcrumb.menu.souls",
  events: "nav.soul_events",
  judgment: "breadcrumb.menu.judgment",
  corpus: "breadcrumb.menu.corpus",
  "cross-judgments": "breadcrumb.menu.cross_judgments",
  ledger: "breadcrumb.menu.ledger",
  disposition: "breadcrumb.menu.disposition",
  workflow: "breadcrumb.menu.workflow",
  dispatch: "breadcrumb.menu.dispatch",
  "death-sync": "breadcrumb.menu.death_sync",
  realms: "breadcrumb.menu.realms",
  actors: "breadcrumb.menu.actors",
  social: "breadcrumb.menu.social",
  users: "breadcrumb.menu.users",
  permissions: "breadcrumb.menu.permissions",
  menus: "breadcrumb.menu.menus",
  audit: "breadcrumb.menu.audit",
  tenants: "breadcrumb.menu.tenants",
  organizations: "breadcrumb.menu.organizations",
  scheduler: "breadcrumb.menu.scheduler",
  "soul-credentials": "breadcrumb.menu.soul_credentials",
  "rebirth-applications": "breadcrumb.menu.rebirth_applications",
  "soul-inbox": "breadcrumb.menu.soul_inbox",
  "sentence-requests": "breadcrumb.menu.sentence_requests",
  moderation: "breadcrumb.menu.moderation",
  "recycle-bin": "breadcrumb.menu.recycle_bin",
};

/**
 * A conversation's page. The five pages the App's own tabs ask on keep the tab names (待办 / 审判 / 查询 / 通知 / 我的);
 * any other page was the desk's and keeps the desk's name; 「其他页」 only when even that is missing.
 * (A conversation does not record which client asked, so a desk conversation on one of those five pages reads
 * as the tab -- the two cannot be told apart.)
 */
export function pageNameOf(screen: OfficerAssistScreen, t: (key: string) => string, hall?: string | null): string {
  const tab = (Object.keys(TAB_SCREEN) as TabKey[]).find((k) => TAB_SCREEN[k] === screen);
  if (tab) return t(`officer_app.tabs.${tab}`);
  const web = WEB_PAGE_KEYS[screen];
  // 「受刑请求」 in 地府, 「去处请求」 elsewhere (v4 batch 12 §1), as the desk's sidebar reads it for the officer's hall.
  return web ? t(civKey(t, web, hall)) : t("officer_assist.page_other");
}

function usePageName() {
  const { t } = useI18n();
  const { state } = useSession();
  const hall = state.status === "signedIn" ? state.user.tenant?.code : null;
  return (screen: OfficerAssistScreen) => pageNameOf(screen, t, hall);
}

interface Line {
  role: "user" | "assistant";
  text: string;
}

interface Thread {
  id: string | null;
  /** The page it was first asked on; null until then (a new one asks with the current tab's). */
  screen: OfficerAssistScreen | null;
  lines: Line[];
  /** Opened from history: the strip and 「接着问…」 come from it. */
  resumed: OfficerAssistConversation | null;
}

const EMPTY: Thread = { id: null, screen: null, lines: [], resumed: null };

const isToday = (iso: string) => new Date(iso).toDateString() === new Date().toDateString();

export function useOfficerAssist() {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"chat" | "history">("chat");
  const [thread, setThread] = useState<Thread>(EMPTY);
  const [draft, setDraft] = useState("");
  const { busy, run } = useSubmit();
  const [failure, setFailure] = useState<string | null>(null);
  return { open, setOpen, view, setView, thread, setThread, draft, setDraft, busy, run, failure, setFailure };
}
export type OfficerAssist = ReturnType<typeof useOfficerAssist>;

/** The tab's top bar: its name, and 「问一问」 at the right (O-13a). No floating button: it would cover the lists' bottom bars. */
/**
 * `onSearch`: the magnifier (第三十批 二.7) -- 审判's title reads 「案卷台」 and its search sits behind this, not in a
 * box on the page. The assist label keeps the tab's name.
 */
export function TabHead({ tab, onAsk, onSearch }: { tab: TabKey; onAsk: () => void; onSearch?: () => void }) {
  const { t } = useI18n();
  const theme = useTheme();
  const { state } = useSession();
  const { width } = useWindowDimensions();
  const name = t(`officer_app.tabs.${tab}`);
  // Every tab is a first-level page: its head has the paper texture (第四十六批第四节). 案卷台 is the big-title head and
  // alone has the head mark, left of the buttons (24 + their width + 16), only while the title ends 24 short of it.
  const desk = tab === "queue";
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [fit, setFit] = useState<Record<"title" | "end" | "mark", number | undefined>>({ title: undefined, end: undefined, mark: undefined });
  const measure = (key: keyof typeof fit) => (value: number) => setFit((p) => (p[key] === value ? p : { ...p, [key]: value }));
  const markRight = HEAD_GUTTER + (fit.end ?? 0) + 16;
  const markShown = fit.title !== undefined && fit.end !== undefined && fit.mark !== undefined && markFits(HEAD_GUTTER + fit.title, width - markRight - fit.mark);
  return (
    <View
      testID="tab-head"
      onLayout={(e) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
      style={[styles.head, desk && styles.deskHead, { borderBottomColor: theme.hair }]}
    >
      <HeadTexture testID="tab-head-texture" width={box.width} height={box.height} />
      {desk ? (
        <HeadMark
          names={state.status === "signedIn" ? state.user.tenant?.hall_names : undefined}
          right={markRight}
          hidden={!markShown}
          onLayout={(e) => measure("mark")(e.nativeEvent.layout.width)}
        />
      ) : null}
      <Txt
        variant={desk ? "display" : "title"}
        numberOfLines={1}
        onTextLayout={(e) => measure("title")(Math.max(0, ...e.nativeEvent.lines.map((l) => l.width)))}
        style={styles.grow}
      >
        {desk ? t("officer_app.desk.title") : name}
      </Txt>
      <View testID="tab-head-end" onLayout={(e) => measure("end")(e.nativeEvent.layout.width)} style={styles.headEnd}>
        {onSearch ? (
          <Press testID="desk-search" accessibilityRole="button" accessibilityLabel={t("officer_app.desk.search")} onPress={onSearch} style={styles.headButton}>
            <Icon name="search" size={18} color={theme.ink} />
          </Press>
        ) : null}
        <Pressable
          testID="assist-entry"
          accessibilityRole="button"
          accessibilityLabel={t("officer_app.assist.entry_label", { page: name })}
          onPress={onAsk}
          style={({ pressed }) => [styles.entry, { borderColor: theme.inkSubtle, backgroundColor: pressed ? theme.hair : "transparent" }]}
        >
          <Txt variant="nav" accessibilityElementsHidden importantForAccessibility="no">
            ?
          </Txt>
          <Txt variant="nav">{t("officer_app.assist.entry")}</Txt>
        </Pressable>
      </View>
    </View>
  );
}

export function AssistSheet({ assist, tab }: { assist: OfficerAssist; tab: TabKey }) {
  const { t } = useI18n();
  const theme = useTheme();
  const { setOpen } = assist;
  const close = useCallback(() => setOpen(false), [setOpen]);
  return (
    <Sheet open={assist.open} onClose={close} edge={theme.hair} closeLabel={t("officer_assist.close")}>
      <View testID="assist-sheet" style={{ paddingBottom: space[5] }}>
        {assist.view === "history" ? <History assist={assist} /> : <Chat assist={assist} tab={tab} onClose={close} />}
      </View>
    </Sheet>
  );
}

function HeadButton({ label, onPress, testID, accessibilityLabel, disabled }: { label: string; onPress: () => void; testID: string; accessibilityLabel?: string; disabled?: boolean }) {
  return (
    <Press testID={testID} accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress} style={[styles.headButton, disabled && { opacity: GONE_OPACITY }]}>
      <Txt variant="nav">{label}</Txt>
    </Press>
  );
}

function Chat({ assist, tab, onClose }: { assist: OfficerAssist; tab: TabKey; onClose: () => void }) {
  const { t, locale } = useI18n();
  const theme = useTheme();
  const pageName = usePageName();
  const { state } = useSession();
  const role = state.status === "signedIn" ? state.user.role : "VIEWER";
  const { height } = useWindowDimensions();
  const { thread, setThread, draft, setDraft, busy, run, failure, setFailure } = assist;
  const screen = thread.screen ?? TAB_SCREEN[tab];
  const resumed = thread.resumed;
  const startNew = () => {
    setThread(EMPTY);
    setFailure(null);
    setDraft("");
  };

  const send = (raw: string) => {
    const question = raw.trim();
    if (!question) return;
    void run(() => {
      setFailure(null);
      return officerAssistApi
        .ask({ question, screen, ...(thread.id ? { conversation_id: thread.id } : { new: true }) })
        .then((answer) => {
          const reply = answer.answer.content;
          setThread((th) => ({
            ...th,
            id: answer.conversation_id,
            screen,
            lines: [...th.lines, { role: "user", text: question }, { role: "assistant", text: reply }],
          }));
          setDraft("");
          // A screen reader is told the answer has landed (the desk's 「已回答」).
          AccessibilityInfo.announceForAccessibility(t("officer_assist.answered"));
        })
        .catch((e: unknown) => {
          // The question stays in the box: "你的问题还在".
          setDraft(question);
          const code = officerAssistErrorCode(e);
          // Deleted meanwhile (here or on the desk): the retry starts a new conversation, said so by `new`.
          if (code === "not_found") setThread((th) => ({ ...th, id: null, resumed: null }));
          setFailure(
            code === "rate_limited"
              ? t("officer_assist.limited_later")
              : code === "assistant_not_configured"
                ? t("officer_assist.not_configured_title")
                : code === "assistant_turned_off"
                  ? t("officer_assist.turned_off_title")
                  : code === "assistant_cap_reached"
                    ? t("officer_assist.cap_reached_title")
                    : t("officer_assist.unanswered")
          );
        });
    });
  };

  const suggestions = officerAssistSuggestions(role, screen, locale);
  // `disabled={busy}` in the head: an answer lands in the thread that is open, so none is swapped while one is on its way.
  return (
    <View>
      <View style={[styles.sheetHead, { borderBottomColor: theme.hair }]}>
        {resumed ? <HeadButton testID="assist-back-history" disabled={busy} label="‹" accessibilityLabel={t("officer_assist.history_title")} onPress={() => assist.setView("history")} /> : null}
        <Txt variant="section" style={styles.grow}>
          {t("officer_assist.title")}
          {resumed ? null : (
            <Txt variant="caption" tone="muted">
              {`  ${t("officer_assist.read_only")}`}
            </Txt>
          )}
        </Txt>
        {thread.lines.length > 0 ? <HeadButton testID="assist-new" disabled={busy} label={t("officer_assist.new")} onPress={startNew} /> : null}
        {resumed ? null : <HeadButton testID="assist-history" disabled={busy} label={t("officer_assist.history")} onPress={() => assist.setView("history")} />}
        <HeadButton testID="assist-close" label="×" accessibilityLabel={t("officer_assist.close")} onPress={onClose} />
      </View>
      {resumed && !isToday(resumed.last_active_at) ? (
        <View testID="assist-resumed" accessibilityRole="text" style={[styles.strip, { backgroundColor: theme.s2 }]}>
          <Txt variant="caption" tone="muted">
            {t("officer_app.assist.resumed", { date: mmdd(new Date(resumed.last_active_at)), page: pageName(resumed.screen) })}
          </Txt>
        </View>
      ) : null}
      <ScrollView style={{ maxHeight: height * 0.55 }} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {thread.lines.length === 0 ? (
          <View testID="assist-suggestions" style={{ gap: space[3] }}>
            <Txt variant="caption" tone="muted">
              {t("officer_assist.suggest_intro", { page: t(`officer_app.tabs.${tab}`) })}
            </Txt>
            {suggestions.map((q, i) => (
              <Pressable
                key={q}
                testID={`assist-suggestion-${i}`}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => send(q)}
                style={({ pressed }) => [styles.suggestion, { borderColor: theme.inkSubtle, backgroundColor: pressed ? theme.hair : "transparent" }]}
              >
                <Txt variant="bodyLg">{q}</Txt>
              </Pressable>
            ))}
            <Txt variant="caption" tone="subtle">
              {t("officer_assist.suggest_hint")}
            </Txt>
          </View>
        ) : (
          <>
            {thread.lines.map((line, i) => (
              <View key={i} testID={`ask-${line.role}`} style={{ gap: space[1] }}>
                <Txt variant="caption" tone="muted">
                  {line.role === "user" ? "›" : "◇"}
                </Txt>
                <Txt variant="bodyLg">{line.role === "assistant" && isOfficerEmptyAnswer(line.text) ? t("officer_assist.cannot_answer") : line.text}</Txt>
              </View>
            ))}
            <Txt variant="caption" tone="subtle">
              {t("officer_assist.footnote")}
            </Txt>
          </>
        )}
        {failure ? <Notice tone="neg" testID="ask-failure">{failure}</Notice> : null}
      </ScrollView>
      <View style={styles.composer}>
        {/* The sheet's title already says 问一问: the field's label is for screen readers only (Design 第四十批 第四节 1). */}
        <Input
          testID="ask-input"
          label={t("officer_assist.title")}
          labelHidden
          placeholder={t(resumed ? "officer_app.assist.continue_placeholder" : "officer_assist.placeholder")}
          value={draft}
          onChangeText={setDraft}
          multiline
        />
        <Button testID="ask-send" title={t("officer_assist.send")} busy={busy} onPress={() => send(draft)} />
      </View>
    </View>
  );
}

type ListState = { status: "loading" | "error" } | { status: "done"; rows: OfficerAssistConversation[] };

function History({ assist }: { assist: OfficerAssist }) {
  const { t } = useI18n();
  const theme = useTheme();
  const pageName = usePageName();
  const { height } = useWindowDimensions();
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [doomed, setDoomed] = useState<OfficerAssistConversation | null>(null);
  const { busy: deleting, run } = useSubmit();
  const [notice, setNotice] = useState<"delete_failed" | "open_failed" | null>(null);

  // The first fetch starts from the initial "loading" state; a retry sets it again before fetching.
  const fetchList = useCallback(() => {
    officerAssistApi.conversations().then(
      (rows) => setList({ status: "done", rows }),
      () => setList({ status: "error" })
    );
  }, []);
  const load = useCallback(() => {
    setList({ status: "loading" });
    fetchList();
  }, [fetchList]);
  useEffect(fetchList, [fetchList]);

  const back = () => assist.setView("chat");
  const startNew = () => {
    assist.setThread(EMPTY);
    assist.setFailure(null);
    assist.setDraft("");
    back();
  };

  /**
   * Read again on open: the messages as they are now, and a conversation deleted elsewhere is 「没能打开」, not a stale copy.
   * A gone one leaves only its own row; the rest of the list on screen stays as it was (cq-apps 2026-10-30 #7).
   * ponytail: the read is still the whole list — the server has no GET for one conversation (its detail view is DELETE only).
   */
  const openOne = (id: string) => {
    setNotice(null);
    officerAssistApi.conversations().then(
      (rows) => {
        const found = rows.find((c) => c.id === id);
        if (!found) {
          setNotice("open_failed");
          setList((l) => (l.status === "done" ? { status: "done", rows: l.rows.filter((c) => c.id !== id) } : l));
          return;
        }
        assist.setThread({
          id: found.id,
          screen: found.screen,
          lines: found.messages.map((m) => ({ role: m.role === "user" ? "user" : "assistant", text: m.content })),
          resumed: found,
        });
        assist.setFailure(null);
        assist.setDraft("");
        back();
      },
      () => setNotice("open_failed")
    );
  };

  const confirmDelete = () => {
    if (!doomed) return;
    const id = doomed.id;
    void run(() => {
      setNotice(null);
      return officerAssistApi
        .deleteConversation(id)
        .then(
          () => {
            if (assist.thread.id === id) assist.setThread(EMPTY);
            setList((l) => (l.status === "done" ? { status: "done", rows: l.rows.filter((c) => c.id !== id) } : l));
          },
          () => setNotice("delete_failed")
        )
        .finally(() => setDoomed(null));
    });
  };

  const shown = useLeavingRows(list.status === "done" ? list.rows : null, (c) => c.id);
  const today = shown.filter(({ item }) => isToday(item.last_active_at));
  const earlier = shown.filter(({ item }) => !isToday(item.last_active_at));
  const row = ({ key, item: c, leaving }: ShownRow<OfficerAssistConversation>) => {
    const at = new Date(c.last_active_at);
    const when = isToday(c.last_active_at) ? t("officer_app.assist.time_today", { time: hhmm(at) }) : `${mmdd(at)} ${hhmm(at)}`;
    return (
      <RowOut key={key} leaving={leaving}>
      <View testID={`assist-row-${c.id}`} style={[styles.historyRow, { borderBottomColor: theme.hair }]}>
        <Press accessibilityRole="button" onPress={() => openOne(c.id)} style={[styles.grow, { gap: space[1], paddingVertical: space[3] }]}>
          <OneLine variant="caption" tone="muted" onPress={() => openOne(c.id)}>{`${pageName(c.screen)} · ${when}`}</OneLine>
          <Txt variant="body" numberOfLines={2}>
            {c.first_question}
          </Txt>
        </Press>
        <Press testID={`assist-delete-${c.id}`} accessibilityRole="button" accessibilityLabel={t("officer_assist.delete_label")} onPress={() => setDoomed(c)} style={styles.headButton}>
          <Txt variant="nav" tone="muted">
            ×
          </Txt>
        </Press>
      </View>
      </RowOut>
    );
  };

  return (
    <View>
      <View style={[styles.sheetHead, { borderBottomColor: theme.hair }]}>
        <HeadButton testID="assist-back" label="‹" accessibilityLabel={t("officer_assist.back_label")} onPress={back} />
        <Txt variant="section" style={styles.grow}>
          {t("officer_assist.history_title")}
        </Txt>
        <HeadButton testID="assist-new" label={t("officer_assist.new")} onPress={startNew} />
      </View>
      {doomed ? (
        // In the sheet, not a second modal over it (a modal over a sheet is unreliable).
        <View testID="assist-delete-confirm" accessibilityViewIsModal style={[styles.body, { borderTopWidth: 2, borderTopColor: theme.negStrong }]}>
          <Txt variant="section">{t("officer_assist.delete_title")}</Txt>
          <Txt variant="body" tone="muted">
            {t("officer_assist.delete_body", { page: pageName(doomed.screen) })}
          </Txt>
          <View style={{ flexDirection: "row", gap: space[3] }}>
            <ActionButton testID="assist-delete-cancel" kind="outline" title={t("soul_app.common.cancel")} onPress={() => setDoomed(null)} />
            <ActionButton testID="assist-delete-ok" kind="ink" busy={deleting} title={t("officer_assist.delete_confirm")} onPress={confirmDelete} />
          </View>
        </View>
      ) : (
        <ScrollView style={{ maxHeight: height * 0.6 }} contentContainerStyle={styles.body}>
          <Txt variant="caption" tone="subtle">
            {t("officer_assist.retention")}
          </Txt>
          {notice ? <Notice tone="neg" testID={`assist-${notice}`}>{t(notice === "open_failed" ? "officer_app.assist.open_failed" : "officer_assist.delete_failed")}</Notice> : null}
          {list.status === "loading" ? (
            <Loader />
          ) : list.status === "error" ? (
            <Notice tone="neg" testID="assist-history-failed" onRetry={load}>
              {t("officer_assist.history_failed")}
            </Notice>
          ) : shown.length === 0 ? (
            <Txt testID="assist-history-empty" variant="body" tone="muted">
              {t("officer_assist.history_empty")}
            </Txt>
          ) : (
            <>
              {today.length > 0 ? (
                <View testID="assist-group-today">
                  <SectionLabel>{t("officer_assist.today")}</SectionLabel>
                  {today.map(row)}
                </View>
              ) : null}
              {earlier.length > 0 ? (
                <View testID="assist-group-earlier">
                  <SectionLabel>{t("officer_app.assist.group_earlier")}</SectionLabel>
                  {earlier.map(row)}
                </View>
              ) : null}
              <Txt testID="assist-history-end" variant="caption" tone="subtle">
                {t("officer_assist.history_end")}
              </Txt>
            </>
          )}
        </ScrollView>
      )}
    </View>
  );
}

/** The head row's side padding (`space[5]`); the head mark's right is measured from it. */
const HEAD_GUTTER = space[5];

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  head: { flexDirection: "row", alignItems: "center", gap: space[3], paddingHorizontal: HEAD_GUTTER, paddingVertical: space[2], borderBottomWidth: 1 },
  // 案卷台's big-title head (Design 第四十六批第六节): 96 high, the title and the buttons on its foot, the mark above them.
  deskHead: { minHeight: 96, alignItems: "flex-end", overflow: "hidden" },
  headEnd: { flexDirection: "row", alignItems: "center", gap: space[3] },
  entry: { flexDirection: "row", alignItems: "center", gap: space[1], minHeight: 44, paddingHorizontal: space[3], borderWidth: 1, borderRadius: radius.control },
  sheetHead: { flexDirection: "row", alignItems: "center", gap: space[1], paddingHorizontal: space[3], minHeight: 52, borderBottomWidth: 1 },
  headButton: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: space[2] },
  strip: { paddingHorizontal: space[5], paddingVertical: space[2] },
  body: { paddingHorizontal: space[5], paddingTop: space[4], paddingBottom: space[3], gap: space[4] },
  suggestion: { minHeight: 52, justifyContent: "center", paddingHorizontal: space[4], paddingVertical: space[3], borderWidth: 1, borderRadius: radius.control },
  composer: { paddingHorizontal: space[5], gap: space[3] },
  historyRow: { flexDirection: "row", alignItems: "center", gap: space[2], borderBottomWidth: 1 },
});
