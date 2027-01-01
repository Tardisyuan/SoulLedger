/**
 * The route guard IS the navigator's shape: each session status mounts a
 * different set of screens, so a screen that is not mounted cannot be reached
 * by any navigate() call, deep link or back gesture. In particular, while the
 * server says the password must change, the only screen that exists is the
 * change-password one.
 *
 * The theme is decided here too: neutral until a soul is signed in, then that
 * soul's civilization; light or dark follows the system.
 */
import { createBottomTabNavigator, type BottomTabScreenProps } from "@react-navigation/bottom-tabs";
import {
  DarkTheme,
  DefaultTheme,
  NavigationContainer,
  type ParamListBase,
  createNavigationContainerRef,
  type Theme as NavTheme,
} from "@react-navigation/native";
import { createNativeStackNavigator, type NativeStackScreenProps } from "@react-navigation/native-stack";
import { platform } from "@soulledger/core/platform";
import * as Notifications from "expo-notifications";
import type { MeProfile } from "@soulledger/core/api/soul";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useColorScheme } from "react-native";

import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";

import { AssistProvider, useAssist } from "./assist";
import { AssistPanel } from "./assistPanel";
import { ChatProvider, useChatStatus } from "./chat";
import { ColdStart } from "./coldStart";
import { AppHeader, PlaqueHeader, TabBar } from "./chrome";
import { ToastProvider } from "@soulledger/mobile-ui/src/feedback";
import { LogoutProvider } from "./logout";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { soulLinks } from "./links";
import { navigationHeld, useNavigationHeld } from "./navLock";
import { NetworkProvider } from "@soulledger/mobile-ui/src/network";
import { takeRestoredSession, useSession } from "./session";
import { useResidence } from "./residence";
import { hasRebirth } from "./rules";
import { preLoginTheme, themeFor, type ColorScheme } from "@soulledger/mobile-ui/src/theme";
import { Block, Screen, ScreenError, Skeleton, ThemeContext, useReducedMotion, useReducedMotionDurations } from "@soulledger/mobile-ui/src/ui";
import { Welcome, useArrival, welcomeFrom } from "./welcome";
import {
  ApplicationDetailScreen,
  ApplicationsScreen,
  NewApplicationScreen,
} from "./screens/applications";
import { SeatRoomScreen } from "./screens/seatRoom";
import type { AppStackParams } from "./navTypes";
import { ChangePasswordScreen, LoginScreen, type LoginParams } from "./screens/auth";
import { ForgotPasswordScreen } from "./screens/forgotPassword";
import { MfaLostScreen, type LoginMfaParams } from "./screens/loginMfa";
import { BioAsk } from "./screens/bio";
import { NotifySettingsHint, setBioSettled } from "./screens/notifyHint";
import { FeedbackScreen } from "./screens/writeToHall";
import { JudgmentAppealScreen } from "./screens/appeals";
import { WangsiGrievanceScreen } from "./screens/wangsi";
import { NotificationPrimerScreen, SettingsScreen } from "./screens/settings";
import { PRIMER_SEEN_KEY, easProjectId, landOn, landingOf, permission, registerDevice, syncPushLocale, type Landing } from "./push";
import { listenForTaps } from "@soulledger/mobile-ui/src/pushCore";
import { NotificationHistoryScreen } from "./screens/notificationHistory";
import { AppLock } from "./appLock";
import { appLockOn } from "./deviceLogin";
import { MyLifeScreen } from "./screens/life";
import { SentenceScreen } from "./screens/sentence";
import { CircleScreen, ComposePostScreen, PostScreen } from "./screens/circle";
import { CircleInboxScreen, useUnreadInteractions } from "./screens/circleInbox";
import { ContactEmailScreen } from "./screens/contactEmail";
import { CircleSearchScreen, FollowListScreen, MyCircleScreen, ReportScreen, SoulProfileScreen } from "./screens/circlePeople";
import { ConversationScreen } from "./screens/conversation";
import { ANDROID, FindSoulScreen, LettersScreen } from "./screens/letters";

type RootParams = AppStackParams & LoginMfaParams & { Login: LoginParams; ForgotPassword: undefined; ChangePassword: undefined; ScanCode: undefined };
const Stack = createNativeStackNavigator<RootParams>();
const Tabs = createBottomTabNavigator();

/** Lets a test read which routes are mounted — the guard is the set of route names, not what is on screen. */
export const navigationRef = createNavigationContainerRef<RootParams>();

/**
 * The rebirth tab. `landed` (set by `landOn` for a tapped cooldown-decision push) washes the
 * shortening block once; the param is cleared after the fade so coming back later does not repeat it.
 */
function ApplicationsTab({ route, navigation }: BottomTabScreenProps<ParamListBase, "Applications">) {
  const landed = (route.params as { landed?: boolean } | undefined)?.landed;
  useEffect(() => {
    if (!landed) return;
    const timer = setTimeout(() => navigation.setParams({ landed: undefined }), 1500);
    return () => clearTimeout(timer);
  }, [landed, navigation]);
  return <ApplicationsScreen landed={landed} />;
}

function MainTabs() {
  const { t } = useI18n();
  // Only the two facts the bar shows (chat.tsx `ChatStatus`): a new letter or an outbox tick does not re-render the tabs.
  const chat = useChatStatus();
  // v3 MotionSpec 底部标签: the content cross-fades over `motion.tabFade`, the bar does not move; reduce motion keeps
  // only the `motion.reduced` fade (`tabFade` is in REDUCED_FADES) — the duration changes, never to `animation: "none"`. The OS answers reduce motion after this first renders, and
  // flipping "fade" → "none" turns the tabs' screen container (react-native-screens, iOS) into a different
  // native component, remounting every tab: the life tab's three requests went out twice.
  const { tabFade } = useReducedMotionDurations();
  const { unread } = chat;
  // v4: 欧洲 and 埃及 do not rebirth, so they have no 转生 tab (three tabs). By the HOME civilization, as the
  // road is: a soul residing in Egypt is still 中国's to rebirth (residence.ts). The server's `can_apply` still decides.
  const rebirth = hasRebirth(useResidence().home);
  return (
    <Tabs.Navigator
      tabBar={(props) => <TabBar {...props} />}
      screenOptions={({ route, navigation }) => ({
        animation: "fade",
        transitionSpec: { animation: "timing", config: { duration: tabFade } },
        // v2 补足 B11 / C15: every tab's root wears the full plaque; its actions sit where the account icon was.
        header: () =>
          route.name === "Letters" ? (
            // Chat handoff 1e: iOS "new" is a framed plus in the bar; Android has the FAB, and search here.
            <PlaqueHeader
              title={t(TAB_TITLES[route.name])}
              assist="letters"
              action={[
                {
                  icon: ANDROID ? "search" : "plus",
                  framed: !ANDROID,
                  label: t("soul_app.chat.new"),
                  testID: "chat-new",
                  onPress: () => navigation.navigate("FindSoul"),
                },
                { icon: "person", label: t("soul_app.settings.title"), testID: "letters-account", onPress: () => navigation.navigate("Settings") },
              ]}
            />
          ) : route.name === "Circle" ? (
            <CircleBar navigate={(name) => navigation.navigate(name)} />
          ) : (
            <PlaqueHeader
              title={t(TAB_TITLES[route.name])}
              assist={route.name === "Applications" ? "applications" : "life"}
              onAccount={() => navigation.navigate("Settings")}
            />
          ),
      })}
    >
      {/* Four tabs (朋友圈 handoff 1a): 本世 / 转生 / 书信 / 朋友圈 — three where there is no rebirth (v4). 前世 is the life tab's last section. */}
      {/* The life tab draws its own header (it compacts as the page scrolls), so no navigator header. */}
      <Tabs.Screen name="Life" component={MyLifeScreen} options={{ title: t("soul_app.tabs.life"), headerShown: false }} />
      {/* The tab is a signpost, the screen title the full name (chat handoff 1a): four two-character labels fit 98pt. */}
      {rebirth ? <Tabs.Screen name="Applications" component={ApplicationsTab} options={{ title: t("soul_app.tabs.rebirth") }} /> : null}
      {/* Not deployed here: no tab at all, rather than one that opens onto "not available" (1b). */}
      {chat.availability === "not_configured" ? null : (
        <Tabs.Screen
          name="Letters"
          component={LettersScreen}
          options={{ title: t("soul_app.chat.tab"), tabBarBadge: unread ? t("soul_app.chat.unread") : undefined }}
        />
      )}
      <Tabs.Screen name="Circle" component={CircleScreen} options={{ title: t("soul_app.circle.tab") }} />
    </Tabs.Navigator>
  );
}

/**
 * 朋友圈's bar (1a): find people and my page. 第四十批 S-a: 「互动」 at the right end, with the unread count — read
 * again each time the tab is shown. No room for a fifth control (iOS holds the title centred with 44 per action on
 * each side: at 393 four already leave it 41), so 设置 is on 我的's bar, one tap on from here.
 */
function CircleBar({ navigate }: { navigate: (name: "CircleSearch" | "MyCircle" | "CircleInbox") => void }) {
  const { t } = useI18n();
  const unread = useUnreadInteractions();
  return (
    <PlaqueHeader
      title={t(TAB_TITLES.Circle)}
      assist="circle"
      action={[
        { icon: "search", label: t("soul_app.circle.search.title"), testID: "circle-search-open", onPress: () => navigate("CircleSearch") },
        // A word, not the person icon: that icon opens 设置 on every other bar (review 2026-11-01).
        { icon: "person", text: t("soul_app.circle.me.short"), label: t("soul_app.circle.me.title"), testID: "circle-me", onPress: () => navigate("MyCircle") },
        {
          icon: "circle",
          text: t("soul_app.social.inbox"),
          label: unread ? `${t("soul_app.social.inbox")} ${unread}` : t("soul_app.social.inbox"),
          badge: unread ?? undefined,
          testID: "circle-inbox-open",
          onPress: () => navigate("CircleInbox"),
        },
      ]}
    />
  );
}

/** Each tab's screen title — the full name, even where the tab label is shortened. */
const TAB_TITLES: Record<string, string> = {
  Life: "soul_app.tabs.life",
  Applications: "soul_app.tabs.applications",
  Letters: "soul_app.chat.title",
  Circle: "soul_app.circle.tab",
};

/** Success goes back to sign-in carrying a notice and the soul code the reset answered (S2) — never into a session. */
function ForgotPassword({ navigation }: NativeStackScreenProps<RootParams, "ForgotPassword">) {
  return (
    <ForgotPasswordScreen
      onDone={(soulCode) =>
        navigation.popTo("Login", { passwordReset: true, ...(soulCode ? { scanned: soulCode, at: Date.now() } : {}) })
      }
      onCancel={() => navigation.popTo("Login")}
    />
  );
}

function Detail({ route }: NativeStackScreenProps<AppStackParams, "ApplicationDetail">) {
  return <ApplicationDetailScreen id={route.params.id} landed={route.params.landed} />;
}

/**
 * Screens opened rarely (opt-apps2 S4) are required on first visit, not at start: scan (the camera's native
 * module), data export, sign-in history, about, help and two-step verification. Their modules have no top-level
 * effect but `StyleSheet.create` and constants, so loading late changes nothing but when. Metro caches the
 * module, so each `require` after the first is a lookup.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const lazyScreens = {
  scan: () => (require("./screens/scan") as typeof import("./screens/scan")).ScanScreen,
  about: () => (require("./screens/about") as typeof import("./screens/about")).AboutScreen,
  mfa: () => (require("./screens/mfa") as typeof import("./screens/mfa")).MfaScreen,
  signIns: () => (require("./screens/signIns") as typeof import("./screens/signIns")).SignInsScreen,
  dataExport: () => (require("./screens/dataExport") as typeof import("./screens/dataExport")).DataExportScreen,
  chatBlocks: () => (require("./screens/chatBlocks") as typeof import("./screens/chatBlocks")).ChatBlocksScreen,
};

function Help({ route }: NativeStackScreenProps<AppStackParams, "Help">) {
  const { HelpScreen } = require("./screens/help") as typeof import("./screens/help");
  return <HelpScreen only={route.params?.only} />;
}
/* eslint-enable @typescript-eslint/no-require-imports */

function Conversation({ route }: NativeStackScreenProps<AppStackParams, "Conversation">) {
  return <ConversationScreen id={route.params.id} landed={route.params.landed} />;
}

function Sentence({ route }: NativeStackScreenProps<AppStackParams, "Sentence">) {
  return <SentenceScreen landing={route.params?.landing} />;
}

function CirclePost({ route }: NativeStackScreenProps<AppStackParams, "CirclePost">) {
  return <PostScreen id={route.params.id} comment={route.params.comment} />;
}

function SoulProfile({ route }: NativeStackScreenProps<AppStackParams, "SoulProfile">) {
  return <SoulProfileScreen userId={route.params.userId} />;
}

function CircleFollows({ route }: NativeStackScreenProps<AppStackParams, "CircleFollows">) {
  return <FollowListScreen relation={route.params.relation} />;
}

function CircleReport({ route }: NativeStackScreenProps<AppStackParams, "CircleReport">) {
  return <ReportScreen target={route.params.target} id={route.params.id} preview={route.params.preview} />;
}

/** 「问一问」 above the navigator, so a drawer closed mid-answer still gets its answer. */
function AssistRoot({ profile, signedIn, ready, children }: { profile: MeProfile | null; signedIn: boolean; ready: number; children: ReactNode }) {
  const chat = useChatStatus();
  const openLetters = useCallback(() => navigationRef.navigate("Tabs", { screen: "Letters" }), []);
  return (
    <AssistProvider profile={profile} onOpenLetters={chat.availability === "not_configured" ? null : openLetters}>
      {children}
      <LinkBridge signedIn={signedIn} ready={ready} />
      <AssistPanel />
    </AssistProvider>
  );
}

/**
 * The push glue that needs the navigator: taps (while running, and the one that
 * cold-started the app) become a landing, held until a soul is signed in and
 * the navigator is ready — so a tap that meets the login screen still lands
 * after sign-in. Signed in: register the device (cold start and sign-in alike),
 * follow token changes, keep the push language, and offer the primer once.
 */
function PushBridge({ signedIn, ready }: { signedIn: boolean; ready: number }) {
  const pending = useRef<Landing | null>(null);
  const [arrived, setArrived] = useState(0);
  // Recovery codes on screen (两步验证 step ③): a tapped notification waits until they are saved.
  const held = useNavigationHeld();

  useEffect(
    // The "last response" outlives this component (a retryBoot remounts it): a tap is landed once, never
    // again — or it lands a later session on an old record. listenForTaps keeps both guards.
    () =>
      listenForTaps((data) => {
        pending.current = landingOf(data);
        setArrived((n) => n + 1);
      }),
    []
  );

  useEffect(() => {
    if (!signedIn) return;
    let alive = true;
    void syncPushLocale();
    void registerDevice().then(async () => {
      const offer =
        alive &&
        !pending.current &&
        easProjectId() !== null &&
        !platform().persistent.get(PRIMER_SEEN_KEY) &&
        (await permission()) === "undetermined";
      // Not over the recovery codes (两步验证 step ③): leaving that page loses them.
      if (offer && navigationRef.isReady() && !navigationHeld()) navigationRef.navigate("NotificationPrimer");
    });
    const sub = Notifications.addPushTokenListener(() => void registerDevice());
    return () => {
      alive = false;
      sub.remove();
    };
  }, [signedIn]);

  useEffect(() => {
    const landing = pending.current;
    if (!landing || !signedIn || !ready || held || !navigationRef.isReady()) return;
    pending.current = null;
    landOn(navigationRef.navigate, landing);
  }, [arrived, signedIn, ready, held]);

  return null;
}

/**
 * 语音与桌面快捷方式的链接(soulledger://life 等):只打开页面。未登录时链接留在收件箱,
 * 登录且导航器就绪后才落地 —— 与 PushBridge 同一条规矩。信箱不可用时「书信」落到本世。
 */
function LinkBridge({ signedIn, ready }: { signedIn: boolean; ready: number }) {
  const assist = useAssist();
  const chat = useChatStatus();
  const open = assist?.open;
  const setDraft = assist?.setDraft;
  const lettersOff = chat.availability === "not_configured";
  // No 转生 tab (欧洲 / 埃及, v4): the voice / shortcut links to it land on 本世, as 书信 does when letters are off.
  const rebirthOff = !hasRebirth(useResidence().home);
  // Not subscribed while the recovery codes are on screen: the inbox keeps the link, and it lands on release.
  const held = useNavigationHeld();
  useEffect(() => {
    // `ready` counts this mount's onReady. isReady() alone is not enough: when a launcher shortcut makes
    // Android recreate the activity, the root remounts and the module-level ref still reports the old
    // container until the new one is up -- navigate() then throws "navigation object hasn't been initialized".
    if (!signedIn || !ready || held || !navigationRef.isReady()) return;
    return soulLinks.subscribe((link) => {
      if (link.page === "assist" || link.page === "ask") {
        landOn(navigationRef.navigate, { screen: "Life" });
        open?.("life");
        // 问一问 with the question typed in, not sent: the soul reads it and presses send.
        if (link.question) setDraft?.(link.question);
      } else if (link.page === "letters" && !lettersOff) navigationRef.navigate("Tabs", { screen: "Letters" });
      else if (link.page === "circle") navigationRef.navigate("Tabs", { screen: "Circle" });
      else if (link.page === "sentence") navigationRef.navigate("Sentence");
      else if (link.page === "export") navigationRef.navigate("DataExport");
      else if (link.page === "help") navigationRef.navigate("Help");
      else if (link.page === "settings") navigationRef.navigate("Settings");
      else if (link.page === "notifications") navigationRef.navigate("NotificationHistory");
      else if (link.page === "applications" && !rebirthOff) navigationRef.navigate("Tabs", { screen: "Applications" });
      else if (link.page === "post" && link.id) navigationRef.navigate("CirclePost", { id: link.id });
      else if (link.page === "conversation" && link.id && !lettersOff) navigationRef.navigate("Conversation", { id: link.id });
      // `cooldown` goes through `landOn`, which passes `landed`: the shortening block is washed once.
      else landOn(navigationRef.navigate, { screen: link.page === "cooldown" && !rebirthOff ? "Applications" : "Life" });
    });
  }, [signedIn, ready, held, open, setDraft, lettersOff, rebirthOff]);
  return null;
}

/**
 * The welcome and the 「下次用面容登录？」 sheet share the first home page, and the welcome goes first: the sheet is
 * held back while a welcome is due for this soul × civilization and has not ended (played, skipped, or had nothing
 * left to show). Not due at all (not the first time): the sheet is asked at once. The 「锁屏上看不到进度」 hint
 * (Android 12-, notifications off) comes last: held until the face / finger question is settled.
 */
function SignedInOverlays({ profile, scheme, signedInHere }: { profile: MeProfile; scheme: ColorScheme; signedInHere: boolean }) {
  const key = `${profile.soul_code}:${profile.civilization}`;
  const [settled, setSettled] = useState<string | null>(null);
  const onSettled = useCallback(() => setSettled(key), [key]);
  // Read once here, not in AppLock: the welcome must be held from its first render, before AppLock's effects run.
  const [coldLock] = useState(() => takeRestoredSession() && appLockOn());
  const [locked, setLocked] = useState(coldLock);
  // 第六十二批 §二.4: a sign-in with no welcome due brings the 本世 page in over 320, not a cut. A session restored at
  // launch has the cold start for that.
  useArrival(signedInHere && welcomeFrom(profile) === null);
  return (
    <>
      <Welcome profile={profile} scheme={scheme} onSettled={onSettled} held={locked} />
      <AppLock coldStart={coldLock} onLocked={setLocked} />
      <BioAsk soulCode={profile.soul_code} welcomePending={welcomeFrom(profile) !== null && settled !== key} onSettled={setBioSettled} />
      <NotifySettingsHint />
    </>
  );
}

export function RootNavigator() {
  // Reduce motion: every stack push / pop (and the scan page's rise) cross-fades instead of sliding. Only the
  // per-screen `animation` prop changes, as the tabs only change a duration (MainTabs): no container is swapped.
  const reduced = useReducedMotion();
  const { t } = useI18n();
  const { state, retryBoot, signOut } = useSession();
  // The sign-in page was on screen in this process: the next signed-in tree arrived by signing in.
  const [signedInHere, setSignedInHere] = useState(false);
  if (state.status === "signedOut" && !signedInHere) setSignedInHere(true);
  const [ready, setReady] = useState(0);
  // No scheme reads as light, as the cold start, the error boundary, the version gate and the officer app do.
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const theme = state.status === "signedIn" ? themeFor(state.profile.civilization, scheme) : preLoginTheme(scheme);
  // `theme` is one object per (civ, scheme) (theme.ts), so this is too: NavigationContainer redraws on a new theme.
  const navTheme = useMemo<NavTheme>(() => {
    const base = theme.scheme === "light" ? DefaultTheme : DarkTheme;
    return { ...base, colors: { ...base.colors, primary: theme.ink, background: theme.s0, card: theme.s0, text: theme.ink, border: theme.hair } };
  }, [theme]);

  let body;
  switch (state.status) {
    case "booting":
      body = (
        <Screen scroll={false} edges={["top", "left", "right", "bottom"]}>
          <Block last>
            <Skeleton lines={5} testID="booting" />
          </Block>
        </Screen>
      );
      break;
    case "unreachable":
      body = (
        <Screen scroll={false} edges={["top", "left", "right", "bottom"]}>
          <ScreenError error={state.error} onRetry={retryBoot} />
        </Screen>
      );
      break;
    default: {
      let screens;
      if (state.status === "signedOut") {
        screens = (
          <>
            <Stack.Screen name="Login" component={LoginScreen} options={{ headerShown: false }} />
            <Stack.Screen
              name="ForgotPassword"
              component={ForgotPassword}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.app_name")} onBack={navigation.goBack} serif />,
              })}
            />
            {/* 手机和恢复码都没有了: draws its own bar. Reached from the sign-in second step (hall and code come as params). */}
            <Stack.Screen name="MfaLost" component={MfaLostScreen} options={{ headerShown: false }} />
            <Stack.Screen name="ScanCode" getComponent={lazyScreens.scan} options={{ headerShown: false, animation: reduced ? "fade" : "slide_from_bottom" }} />
            {/* 登录遇到问题: the help page with only 登录与账号 -- reached from the sign-in page, signed out. */}
            <Stack.Screen
              name="Help"
              component={Help}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.help.title")} onBack={navigation.goBack} />,
              })}
            />
          </>
        );
      } else if (state.status === "mustChangePassword") {
        screens = (
          <Stack.Screen
            name="ChangePassword"
            component={ChangePasswordScreen}
            options={{ header: () => <AppHeader title={t("soul_app.change_password.title")} /> }}
          />
        );
      } else {
        screens = (
          <>
            <Stack.Screen name="Tabs" component={MainTabs} options={{ headerShown: false }} />
            <Stack.Screen
              name="NewApplication"
              component={NewApplicationScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.applications.new")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="SeatRoom"
              component={SeatRoomScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.seat.room_title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="JudgmentAppeal"
              component={JudgmentAppealScreen}
              options={({ navigation, route }) => ({
                header: () => (
                  <AppHeader
                    title={t(route.params?.escalate ? "appeals.escalate_title" : "appeals.file_title")}
                    onBack={navigation.goBack}
                  />
                ),
              })}
            />
            <Stack.Screen
              name="WangsiGrievance"
              component={WangsiGrievanceScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.wangsi.file_title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="Settings"
              component={SettingsScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.settings.title")} onBack={navigation.goBack} assist="settings" />,
              })}
            />
            <Stack.Screen
              name="AccountPassword"
              component={ChangePasswordScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("profile.change_password")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="About"
              getComponent={lazyScreens.about}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("about.title")} onBack={navigation.goBack} />,
              })}
            />
            {/* 两步验证: the wizard draws its own bar (✕ and 1 / 3); the management page draws the app's. */}
            <Stack.Screen name="Mfa" getComponent={lazyScreens.mfa} options={{ headerShown: false }} />
            <Stack.Screen
              name="SignIns"
              getComponent={lazyScreens.signIns}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.security.history")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="ChatBlocks"
              getComponent={lazyScreens.chatBlocks}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.chat.blocks.title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="DataExport"
              getComponent={lazyScreens.dataExport}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.export.title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="Help"
              component={Help}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.help.title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="Feedback"
              component={FeedbackScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.help.write")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="NotificationHistory"
              component={NotificationHistoryScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.history.title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen name="NotificationPrimer" component={NotificationPrimerScreen} options={{ headerShown: false }} />
            <Stack.Screen name="Conversation" component={Conversation} options={{ headerShown: false }} />
            <Stack.Screen
              name="FindSoul"
              component={FindSoulScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.chat.find.title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="ComposePost"
              component={ComposePostScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.circle.compose.title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="CirclePost"
              component={CirclePost}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.circle.post.title")} onBack={navigation.goBack} />,
              })}
            />
            {/* These draw their own title bar: a name, a count, or the "⋯" that depends on what loaded. */}
            <Stack.Screen name="SoulProfile" component={SoulProfile} options={{ headerShown: false }} />
            <Stack.Screen name="CircleFollows" component={CircleFollows} options={{ headerShown: false }} />
            <Stack.Screen name="CircleReport" component={CircleReport} options={{ headerShown: false }} />
            <Stack.Screen
              name="MyCircle"
              component={MyCircleScreen}
              options={({ navigation }) => ({
                header: () => (
                  <AppHeader
                    title={t("soul_app.circle.me.title")}
                    onBack={navigation.goBack}
                    action={{ icon: "person", label: t("soul_app.settings.title"), testID: "my-circle-settings", onPress: () => navigation.navigate("Settings") }}
                  />
                ),
              })}
            />
            <Stack.Screen
              name="CircleInbox"
              component={CircleInboxScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.social.inbox_title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="ContactEmail"
              component={ContactEmailScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.settings.email")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="CircleSearch"
              component={CircleSearchScreen}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.circle.search.title")} onBack={navigation.goBack} />,
              })}
            />
            <Stack.Screen
              name="Sentence"
              component={Sentence}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.sentence.section_title")} onBack={navigation.goBack} assist="sentence" />,
              })}
            />
            <Stack.Screen
              name="ApplicationDetail"
              component={Detail}
              options={({ navigation }) => ({
                header: () => <AppHeader title={t("soul_app.detail.title")} onBack={navigation.goBack} />,
              })}
            />
          </>
        );
      }
      body = (
        <ChatProvider account={state.status === "signedIn" ? state.profile.soul_code : null}>
          <AssistRoot profile={state.status === "signedIn" ? state.profile : null} signedIn={state.status === "signedIn"} ready={ready}>
            <NavigationContainer ref={navigationRef} theme={navTheme} onReady={() => setReady((n) => n + 1)}>
              <Stack.Navigator screenOptions={{ animation: reduced ? "fade" : "default" }}>{screens}</Stack.Navigator>
            </NavigationContainer>
          </AssistRoot>
          <PushBridge signedIn={state.status === "signedIn"} ready={ready} />
          {/* 文明气质 1b: over everything, the first time this soul enters its current civilization. */}
          {/* 第二十批 §一.4: 「下次用面容登录？」, once, with the password the soul has just typed -- after the welcome. */}
          {state.status === "signedIn" ? <SignedInOverlays profile={state.profile} scheme={scheme} signedInHere={signedInHere} /> : null}
        </ChatProvider>
      );
    }
  }

  return (
    <ThemeContext.Provider value={theme}>
      <ToastProvider>
        {/* Inside the theme: a sheet renders in this provider's host, so it sees only the contexts above it. */}
        <BottomSheetModalProvider>
          <LogoutProvider onConfirm={signOut}>
            {/* Offline: a bar above every screen, pushing it down; gone when the network is back. */}
            <NetworkProvider>{body}</NetworkProvider>
          </LogoutProvider>
        </BottomSheetModalProvider>
        {/* 补足 C18: over everything, once per process. */}
        <ColdStart session={state} />
      </ToastProvider>
    </ThemeContext.Provider>
  );
}
