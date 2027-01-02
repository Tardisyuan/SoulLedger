/**
 * The signed-in shell: the identity band, the standing two-step-verification banner (when owed),
 * the doors 审 / 册 / 我 over the five pages (only those the officer's codes reach; kit.tsx `DOOR_PAGES`), and one detail screen over them. Each tab's top bar has 「问一问」; its conversation is
 * held here, above the tabs, so a tab switch or closing the sheet does not lose it (assist.tsx).
 *
 * Navigation is a state, not a navigator: five tabs and one level of detail do not need a stack,
 * and a push landing is just "set the detail". A detail reached by a push remembers its item; going
 * back to the list washes that row for 2 s (kit.tsx `Highlight`; none under reduce-motion).
 *
 * 第五十八批 M1: a tab cross-fades in (240); a detail, 我的's sub-screens and 滑卡 slide in from the right (240);
 * leaving by the iOS edge swipe the screen follows the finger off (kit.tsx `PageEnter`, `EdgeBack`).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { notificationsApi } from "@soulledger/core/api/notifications";
import { BackHandler, Keyboard, StyleSheet, View } from "react-native";

import { AssistSheet, TabHead, useOfficerAssist } from "./assist";
import { BioAsk } from "./bioLogin";
import { EdgeBack, IdentityBand, PageEnter, PageOver, PageSwitch, StandingBanner, TabBar, visibleTabs, type TabKey } from "./kit";
import { isRetiredResetLink, officerLinks, resetLinks, type ResetLink } from "./links";
import { OfflineBanner } from "./offlineBanner";
import { listenForArrivals, listenForLandings, registerDevice } from "./push";
import { listIsFresh } from "./readCache";
import { writeCount } from "./remembered";
import { goneKey, hallLabel, type Landing } from "./rules";
import { Detail, type DetailTarget } from "./screens/detail";
import { ChangePasswordScreen, DisplayNameScreen } from "./screens/account";
import { DevicesScreen } from "./screens/devices";
import { NotifyScreen } from "./screens/notify";
import { StatsScreen } from "./screens/stats";
import { SwipeScreen } from "./screens/swipe";
import { MeTab, type AccountScreen } from "./screens/me";
import { SignOutButton } from "./screens/signOut";
import { MfaScreen } from "./screens/mfa";
import { NoticesTab } from "./screens/notices";
import { QueueTab } from "./screens/queue";
import { ResetPasswordScreen } from "./screens/reset";
import { SearchTab } from "./screens/search";
import { TodoTab, type ItemRef } from "./screens/todo";
import type { TodoKind } from "@soulledger/core/api/officer-app";
import { needsMfaSetup, useSession } from "./session";
import { motion, onForeground, useI18n, useTheme } from "./shared";

/** A row of the list a detail was opened from: what it opens, and the name the row shows. */
type SequenceRow = { target: DetailTarget; name?: string };

/** The read-cache key (or its start) of each tab's list; the tabs without one always count as due. */
const TAB_LIST: Partial<Record<TabKey, string>> = { todo: "list:todo", queue: "list:queue:", notices: "list:notices" };

export function Shell({ onResetDone }: { onResetDone?: () => void } = {}) {
  const { t } = useI18n();
  const theme = useTheme();
  const { state, signOut } = useSession();
  // A reset link opened while signed in. Its form is drawn over the shell (nothing under it is lost on close);
  // while the recovery codes are on screen unconfirmed it waits, like every other thing that would move the officer away.
  const [resetLink, setResetLink] = useState<ResetLink | null>(null);
  // 审 opens on 案卷台 (第三十批 九.3: a judge's first page); an officer without it gets the first page there is.
  const [tab, setTab] = useState<TabKey>("queue");
  // 城隍初审中 / 转生申请 open 待办 on that kind for that visit only (user 2026-11-13): the saved filter stays; any other way into 待办 clears this.
  const [todoOnce, setTodoOnce] = useState<TodoKind[] | null>(null);
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  // 我的's two sub-screens, drawn over the tabs like a detail (not a tab, so no tab-bar entry).
  const [account, setAccount] = useState<AccountScreen | null>(null);
  // 滑卡审判(v4 S09),从审判的「我手上」打开,画在标签之上,同 `account`。
  const [swipe, setSwipe] = useState(false);
  const [locked, setLocked] = useState(false);
  // Bumped whenever a list should ask again: after a detail closes, after a push (tapped or arrived), back in the foreground.
  const [version, setVersion] = useState(0);
  // The writes the lists have been asked again since.
  const askedWrites = useRef(writeCount());
  const bump = useCallback(() => {
    askedWrites.current = writeCount();
    setVersion((v) => v + 1);
  }, []);
  // A detail closed: nothing to ask when nothing was written and the list under it was fetched a moment ago.
  const bumpIfDue = useCallback(() => {
    const list = TAB_LIST[tab];
    if (askedWrites.current !== writeCount() || !list || !listIsFresh(list)) bump();
  }, [tab, bump]);
  // After `setVersion`: declared above it, the compiler read the setter as used before declaration and then could
  // not keep `land` / `close` memoized either (react-hooks/preserve-manual-memoization, 2026-11-06).
  const closeSwipe = useCallback(() => {
    setSwipe(false);
    bump();
  }, [bump]);
  const [landed, setLanded] = useState<ItemRef | null>(null);
  const [highlight, setHighlight] = useState<ItemRef | null>(null);
  const [unread, setUnread] = useState(false);
  // The rows shown in the list the detail was opened from, in order (案卷台: all of them; 待办: the item's group).
  // 「第 1 / 7 件」 in the detail's bar on 案卷台 (第三十批 二.6), and 「下一件」 after a decision (convenience audit D1).
  // Each with the name its row shows, for 「下一件」's 「{name} · 还剩 {n} 件」 (第五十批 C1).
  const [sequence, setSequence] = useState<SequenceRow[] | null>(null);
  // 查询's last search, kept above the tab for the same reason.
  const [searchQuery, setSearchQuery] = useState("");
  const assist = useOfficerAssist();
  // O-c: the tab a detail was opened from (a notice lands on 待办 / 审判 / 查询, but 「回到…」 means 通知), and the
  // rows whose detail turned out to be gone -- greyed in the lists until the app restarts.
  const [origin, setOrigin] = useState<TabKey>("todo");
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const markGone = useCallback((key: string) => setGone((prev) => (prev.has(key) ? prev : new Set(prev).add(key))), []);

  const land = useCallback((landing: Landing, from?: TabKey) => {
    setSwipe(false);
    setSequence(null);
    setOrigin(from ?? (landing.judgment ? "queue" : landing.soul ? "search" : "todo"));
    if (landing.judgment || landing.soul) {
      setTab(landing.judgment ? "queue" : "search");
      setDetail(landing.judgment ? { type: "judgment", id: landing.judgment } : { type: "soul", id: landing.soul! });
      return;
    }
    setTodoOnce(null);
    setTab("todo");
    bump();
    if (landing.item) {
      setLanded(landing.item);
      setDetail({ type: "todo", ...landing.item });
    }
  }, [bump]);

  useEffect(() => {
    // Idempotent on the server; does nothing without the system permission (asked in 我的, never here).
    void registerDevice();
    return listenForLandings(land);
  }, [land]);

  // The lists ask again when the app comes back from the background and when a push arrives while it is open:
  // the same bump a closed detail gives them. 待办 / 审判 / 通知 reload on `version` in place -- no remount, so the
  // scroll position and the pages fetched with 「加载更多」 stay (opt-apps2 N1; paged.tsx refreshes those pages).
  useEffect(() => {
    const stop = listenForArrivals(bump);
    const off = onForeground(bump);
    return () => {
      stop();
      off();
    };
  }, [bump]);

  // 通知's ● is the server's unread count, not what the tab has loaded: asked at start and on every bump
  // (push, foreground, a detail closed, a notice marked read). A count that fails keeps the mark it had.
  const countUnread = useCallback(() => {
    notificationsApi
      .list({ is_read: "false" })
      .then((r) => setUnread((r.data.count ?? r.data.results.length) > 0))
      .catch(() => {});
  }, []);
  useEffect(() => countUnread(), [version, countUnread]);

  useEffect(
    // A link held while signed out (or before this mounted) arrives here first. Same landing as a push.
    () =>
      officerLinks.subscribe((link) => {
        // 案件 / 灵魂 (D6): the same landing as a notice naming one.
        if (link.judgment || link.soul) return land({ tab: "todo", judgment: link.judgment, soul: link.soul });
        setSwipe(false);
        bump();
        setTodoOnce(null);
        if (link.item) {
          setTab("todo");
          setOrigin("todo");
          setLanded(link.item);
          setDetail({ type: "todo", ...link.item });
        } else {
          setDetail(null);
          setTab(link.tab);
        }
      }),
    [land, bump]
  );

  useEffect(
    () =>
      resetLinks.subscribe((link) => {
        if (!isRetiredResetLink(link)) setResetLink(link);
      }),
    []
  );

  const close = useCallback(() => {
    setDetail(null);
    setSequence(null);
    bumpIfDue();
    if (landed) {
      setHighlight(landed);
      setLanded(null);
    }
  }, [landed, bumpIfDue]);

  useEffect(() => {
    if (!detail) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      close();
      return true;
    });
    return () => sub.remove();
  }, [detail, close]);

  useEffect(() => {
    if (!highlight) return;
    const id = setTimeout(() => setHighlight(null), motion.highlight);
    return () => clearTimeout(id);
  }, [highlight]);

  // A keyboard left up by the tab under a detail (查询's box) would cover the detail's lower half.
  const covered = !!detail;
  useEffect(() => {
    if (covered) Keyboard.dismiss();
  }, [covered]);

  if (state.status !== "signedIn") return null;
  const { user } = state;
  // The password must be changed first: nothing but that screen (and signing out) until it is.
  if (user.password_change_required) {
    return (
      <View testID="shell" style={{ flex: 1, backgroundColor: theme.s0 }}>
        <IdentityBand hall={hallLabel(t, user.tenant) ?? t("officer_app.name")} name={user.display_name || user.username} />
        <ChangePasswordScreen required onBack={() => {}} />
      </View>
    );
  }
  // The role requires two-step verification and it is off: the server answers 403 `mfa_setup_required` to
  // everything else, so only the setup screen (and signing out from it) until it is on.
  if (user.mfa_setup_required) {
    return (
      <View testID="shell" style={{ flex: 1, backgroundColor: theme.s0 }}>
        <IdentityBand hall={hallLabel(t, user.tenant) ?? t("officer_app.name")} name={user.display_name || user.username} />
        <StandingBanner testID="mfa-setup-required">{t("profile.mfa_must_setup")}</StandingBanner>
        <MfaScreen onBack={() => {}} onLocked={setLocked} />
        <View style={{ padding: 16 }}>
          <SignOutButton testID="mfa-hold-signout" kind="outline" />
        </View>
      </View>
    );
  }

  // Only the tabs this officer's codes reach (kit.tsx `TAB_CODES`); a tab asked for that is not among them (the
  // starting 待办 of a 访客, a link, a landing) shows the first one there is -- 通知 and 我的 are always there.
  const tabs = visibleTabs(user.permissions);
  const current = tabs.includes(tab) ? tab : tabs[0];
  const at = detail && sequence ? sequence.findIndex((s) => goneKey(s.target) === goneKey(detail)) : -1;
  const next = at >= 0 && at + 1 < sequence!.length ? sequence![at + 1] : null;
  // Rows left after this one, the next included.
  const left = at >= 0 ? sequence!.length - at - 1 : 0;
  // A one-visit filter only applies while 待办 is the current tab; every other way into 待办 clears it (above).
  const todoFilterOnce = current === "todo" ? todoOnce : null;
  // What fills the page, as `PageEnter`'s key: a change plays its entrance once (M1). A detail is drawn over the tab it
  // was opened from, which stays mounted (and keeps its scroll) under it: back shows the list where it was, the iOS edge
  // swipe shows it behind the page, and nothing fades in (ux-motion-mobile S1).
  // 我的's sub-screens and 滑卡 are drawn over the page too, but the tab under them is mounted again on the way back: it
  // asks for its data again.
  const shown = swipe ? "swipe" : account ? `account:${account}` : null;
  const over = !shown && detail ? detail : null;
  // A door in the bar or a page in the switch under the top bar: either way the officer moves to that page.
  const go = (next: TabKey) => {
    if (locked) return; // the recovery codes are on screen and not yet confirmed saved
    setDetail(null);
    setAccount(null);
    setSwipe(false);
    setTodoOnce(null);
    setTab(next);
  };

  return (
    <View testID="shell" style={{ flex: 1, backgroundColor: theme.s0 }}>
      <IdentityBand hall={hallLabel(t, user.tenant) ?? t("officer_app.name")} name={user.display_name || user.username} />
      {needsMfaSetup(user) ? (
        <StandingBanner testID="mfa-banner" action={{ label: t("mfa.banner.action"), onPress: () => { setDetail(null); setTab("me"); setAccount("mfa"); } }}>
          {t("mfa.banner.text")}
        </StandingBanner>
      ) : null}
      <OfflineBanner />
      <View style={{ flex: 1 }}>
        {/* Under a page drawn over it the tab is still there but hidden from a screen reader; that page is opaque and takes
            the touches. Its head stays too, so nothing under the page moves while it slides off. */}
        <View style={{ flex: 1 }} importantForAccessibility={shown || over ? "no-hide-descendants" : "auto"} accessibilityElementsHidden={!!(shown || over)}>
        <TabHead
          tab={current}
          onSearch={current === "queue" && tabs.includes("search") ? () => setTab("search") : undefined}
          onAsk={() => {
            assist.setView("chat");
            assist.setOpen(true);
          }}
        />
        <PageSwitch current={current} tabs={tabs} unread={unread} onSelect={go} />
        <PageEnter key={current} slide={false}>
        {shown ? null : current === "todo" ? (
          <TodoTab key={todoFilterOnce ? "once" : "saved"} initialFilter={todoFilterOnce ?? undefined} version={version} highlight={highlight} gone={gone} onOpen={(item, rows) => { setOrigin("todo"); setSequence(rows?.map(({ name, ...r }) => ({ target: { type: "todo" as const, ...r }, name })) ?? null); setDetail({ type: "todo", kind: item.kind, id: item.id }); }} />
        ) : current === "queue" ? (
          <QueueTab
            version={version}
            gone={gone}
            onSwipe={() => setSwipe(true)}
            // 城隍初审中 (第三十批): 待办 filtered to 城隍初审, this visit only -- the saved filter is not touched.
            onOpenCityGod={tabs.includes("todo") ? () => { setTodoOnce(["city_god"]); setTab("todo"); } : undefined}
            // 转生申请 (第三十批 十二.2, the seventh source): 待办 filtered to 转生申请, the same one-visit way.
            onOpenRebirth={tabs.includes("todo") ? () => { setTodoOnce(["rebirth"]); setTab("todo"); } : undefined}
            onOpen={(id, ids, names) => { setOrigin("queue"); setSequence(ids.map((i, n) => ({ target: { type: "judgment" as const, id: i }, name: names?.[n] }))); setDetail({ type: "judgment", id }); }} />
        ) : current === "search" ? (
          <SearchTab
            initialQuery={searchQuery}
            onSearch={setSearchQuery}
            focus={!over}
            onOpenSoul={(id) => { setOrigin("search"); setDetail({ type: "soul", id }); }}
            onOpenJudgment={(id) => { setOrigin("search"); setDetail({ type: "judgment", id }); }}
          />
        ) : current === "notices" ? (
          <NoticesTab version={version} gone={gone} onRead={countUnread} onLand={(landing) => land(landing, "notices")} />
        ) : (
          <MeTab onOpen={setAccount} />
        )}
        </PageEnter>
        </View>
        <PageOver>
        {shown ? (
          <PageEnter key={shown} slide>
          {swipe ? (
          // No edge swipe here: the cards themselves are dragged sideways.
          <SwipeScreen onBack={closeSwipe} />
        ) : account ? (
          // 我的's sub-screens take the iOS back swipe like a detail (kit.tsx `EdgeBack`; a detail has its own, which
          // pops its layers first). Not while the recovery codes wait to be confirmed saved.
          <EdgeBack onBack={locked ? undefined : () => setAccount(null)}>
          {account === "mfa" ? (
          <MfaScreen onBack={() => setAccount(null)} onLocked={setLocked} />
        ) : account === "password" ? (
          <ChangePasswordScreen onBack={() => setAccount(null)} />
        ) : account === "name" ? (
          <DisplayNameScreen onBack={() => setAccount(null)} />
        ) : account === "devices" ? (
          <DevicesScreen onBack={() => setAccount(null)} />
        ) : account === "stats" ? (
          <StatsScreen onBack={() => setAccount(null)} onOpenQueue={() => { setAccount(null); setTab("queue"); }} />
        ) : account === "notify" ? (
          <NotifyScreen onBack={() => setAccount(null)} />
        ) : null}
          </EdgeBack>
        ) : null}
          </PageEnter>
        ) : over ? (
            <PageEnter key={`detail:${goneKey(over)}`} slide>
              <Detail
                // A new target is a new screen: 「下一件」 must not carry the last one's stack, sheets or decision.
                key={goneKey(over)}
                target={over}
                from={t(`officer_app.tabs.${origin}`)}
                {...(origin === "queue" && at >= 0
                  ? { backLabel: t("officer_app.desk.title"), position: t("officer_app.desk.position", { n: String(at + 1), total: String(sequence!.length) }) }
                  : {})}
                // Offered after a decision, never taken for the officer (D1: a link opens a page, it does not decide).
                next={next ? { name: next.name ?? "", left, onNext: () => { setDetail(next.target); bumpIfDue(); } } : undefined}
                last={at >= 0 && !next}
                // 返回 goes back to the page the detail was opened from: a notice lands on a case under 审判 / 待办, and
                // 返回 used to stay there instead of the 通知 list (simulator 2026-11-21).
                onBack={() => {
                  close();
                  setTab(origin);
                }}
                onLeave={() => {
                  close();
                  setTab(origin);
                }}
                onSettled={bump}
                onGone={markGone}
              />
            </PageEnter>
        ) : null}
        </PageOver>
      </View>
      <TabBar
        current={current}
        tabs={tabs}
        unread={unread}
        onSelect={go}
      />
      <AssistSheet assist={assist} tab={current} />
      <BioAsk username={user.username} />
      {resetLink && !locked ? (
        <View testID="reset-overlay" style={StyleSheet.absoluteFill}>
          <ResetPasswordScreen
            credential={resetLink}
            onClose={() => setResetLink(null)}
            onDone={() => {
              // The reset signed every device out, this one included, as of its next request; end it here and now.
              setResetLink(null);
              onResetDone?.();
              // Like a 401, not like 「退出登录」: unsent replies and drafts wait for the same officer (user, 2026-11-01).
              signOut({ keepUnsent: true });
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
