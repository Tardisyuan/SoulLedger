/**
 * The session rules end to end: real providers, real navigator, core's real
 * soul client, the mobile platform ports — only the network and the two native
 * stores are doubles.
 */
import { LOCALE_COOKIE } from "@soulledger/core/config/locale";
import { soulHttp } from "@soulledger/core/api/soul";
import { REFRESH_TOKEN_KEY } from "@soulledger/core/platform";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import * as SecureStore from "expo-secure-store";
import { StyleSheet } from "react-native";
import Svg, { Stop } from "react-native-svg";

import { LOGIN_MARK } from "@soulledger/mobile-ui/src/brandMark";
import { RootNavigator, navigationRef } from "../navigation";
import { OUTBOX_KEY } from "../chat";
import { installMobilePlatform, persistentStore, sessionStore } from "@soulledger/mobile-ui/src/platform";
import { PUSH_TOKEN_KEY } from "../push";
import { PENDING_LOGOUT_KEY, SessionProvider } from "../session";
import { NEUTRAL_CIV, v4 } from "@soulledger/mobile-ui/src/theme";
import { renderSoul } from "./harness";
import { PROFILE, ageAnswers, application, heldReply, life, pressTab, stubApi, resetLoginMemory } from "./stubApi";

const secure = (SecureStore as unknown as { __store: Map<string, string> }).__store;

/** The colour of a header light (GlowTop): its first stop. */
const glowOf = (testID: string) =>
  screen.UNSAFE_getAllByType(Svg).find((el) => el.props.testID === testID)!.findAllByType(Stop)[0].props.stopColor;

function renderApp() {
  return renderSoul(
    <SessionProvider>
      <RootNavigator />
    </SessionProvider>
  );
}

beforeEach(async () => {
  installMobilePlatform();
  resetLoginMemory();
  secure.clear();
  sessionStore.remove("soulledger_access");
  await AsyncStorage.clear();
});

async function signIn(mustChange: boolean) {
  fireEvent.changeText(screen.getByTestId("login-soul-code"), "QU33Q9FW5F");
  fireEvent.changeText(screen.getByTestId("login-password"), "initial-pass");
  fireEvent.press(screen.getByTestId("login-submit"));
  if (mustChange) await screen.findByTestId("change-password-submit");
}

describe("login", () => {
  it("stores the refresh token in the secure store and nothing in AsyncStorage", async () => {
    stubApi({
      "/soul-auth/login/": {
        status: 200,
        data: { access: "A", refresh: "R", soul_code: "QU33Q9FW5F", account: { ...PROFILE.account, must_change_password: true } },
      },
    });
    renderApp();
    await signIn(true);
    expect(secure.get(REFRESH_TOKEN_KEY)).toBe("R");
    // Only the remembered number lands in AsyncStorage (S1, 2026-11-15: kept at the first step) — never a token.
    expect(await AsyncStorage.getAllKeys()).toEqual(["soulledger.login.account"]);
    const kept = (await AsyncStorage.getItem("soulledger.login.account")) ?? "";
    expect(kept).toContain("QU33Q9FW5F");
    expect(kept).not.toMatch(/"A"|"R"|access|refresh/);
  });

  it("must_change_password mounts ONLY the change-password screen", async () => {
    stubApi({
      "/soul-auth/login/": {
        status: 200,
        data: { access: "A", refresh: "R", soul_code: "QU33Q9FW5F", account: { ...PROFILE.account, must_change_password: true } },
      },
    });
    renderApp();
    await signIn(true);
    expect(navigationRef.getRootState()?.routeNames).toEqual(["ChangePassword"]);
    expect(screen.queryByText("本世")).toBeNull();
    expect(screen.queryByText("前世")).toBeNull();
    expect(screen.queryByTestId("login-submit")).toBeNull();
  });

  it("after the password change the new token pair replaces the old one and the tabs appear", async () => {
    const calls = stubApi({
      "/soul-auth/login/": {
        status: 200,
        data: { access: "A", refresh: "R", soul_code: "QU33Q9FW5F", account: { ...PROFILE.account, must_change_password: true } },
      },
      "/me/password/": { status: 200, data: { access: "A2", refresh: "R2" } },
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
    });
    renderApp();
    await signIn(true);
    // review 2026-11-01: the initial password was just typed at sign-in; it is carried, not asked for again.
    expect(screen.queryByTestId("old-password")).toBeNull();
    expect(screen.getByTestId("new-password-reveal")).toBeTruthy();
    expect(screen.getByTestId("confirm-password-reveal")).toBeTruthy();
    fireEvent.changeText(screen.getByTestId("new-password"), "a-new-password");
    fireEvent.changeText(screen.getByTestId("confirm-password"), "a-new-password");
    fireEvent.press(screen.getByTestId("change-password-submit"));
    await screen.findByTestId("profile-card");
    expect(secure.get(REFRESH_TOKEN_KEY)).toBe("R2");
    expect(calls.find((c) => c.url === "/me/password/")?.body).toEqual({
      old_password: "initial-pass",
      new_password: "a-new-password",
    });
  });

  // review 2026-11-01: 忘记密码 was a dead end for a soul that never added an email; the first home page asks.
  it.each([
    ["no contact email: the home page asks for one, once", "", true],
    ["a contact email already: nothing is asked", "a***@example.com", false],
  ])("after the forced change, %s", async (_name, email_masked, asked) => {
    stubApi({
      "/soul-auth/login/": {
        status: 200,
        data: { access: "A", refresh: "R", soul_code: "QU33Q9FW5F", account: { ...PROFILE.account, must_change_password: true } },
      },
      "/me/password/": { status: 200, data: { access: "A2", refresh: "R2" } },
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "/me/contact-email/": { status: 200, data: { email_masked, can_change: true, mfa_enabled: false } },
    });
    renderApp();
    await signIn(true);
    fireEvent.changeText(screen.getByTestId("new-password"), "a-new-password");
    fireEvent.changeText(screen.getByTestId("confirm-password"), "a-new-password");
    fireEvent.press(screen.getByTestId("change-password-submit"));
    await screen.findByTestId("profile-card");
    await act(async () => {});
    if (!asked) {
      expect(screen.queryByTestId("email-nudge")).toBeNull();
      return;
    }
    expect(screen.getByTestId("email-nudge")).toHaveTextContent(/忘记密码/);
    fireEvent.press(screen.getByTestId("email-nudge-later"));
    expect(screen.queryByTestId("email-nudge")).toBeNull();
  });

  it("a carried initial password the server refuses brings the field back, with the refusal under it", async () => {
    stubApi({
      "/soul-auth/login/": {
        status: 200,
        data: { access: "A", refresh: "R", soul_code: "QU33Q9FW5F", account: { ...PROFILE.account, must_change_password: true } },
      },
      "/me/password/": { status: 400, data: { code: "invalid_old_password" } },
    });
    renderApp();
    await signIn(true);
    fireEvent.changeText(screen.getByTestId("new-password"), "a-new-password");
    fireEvent.changeText(screen.getByTestId("confirm-password"), "a-new-password");
    fireEvent.press(screen.getByTestId("change-password-submit"));
    expect(await screen.findByTestId("old-password")).toBeTruthy();
    expect(screen.getByText("初始密码不正确")).toBeTruthy();
  });

  it("a cold start into the forced change holds no password: the initial one is asked for", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    sessionStore.set("soulledger_access", "A");
    stubApi({ "/me/": { status: 403, data: { code: "password_change_required" } } });
    renderApp();
    await screen.findByTestId("change-password-submit");
    expect(screen.getByTestId("old-password")).toBeTruthy();
    expect(screen.getByTestId("old-password-reveal")).toBeTruthy();
  });

  it("shows the server's refusal as copy, not as a code", async () => {
    stubApi({ "/soul-auth/login/": { status: 401, data: { detail: "x", code: "initial_password_expired" } } });
    renderApp();
    await signIn(false);
    expect((await screen.findByTestId("login-error")).props.children).toBe("初始密码已过期。绑定了联系邮箱的，可以在登录页点「忘记密码」用邮箱自己重置；否则请到殿司窗口重置");
  });

  it("the login page carries the S-and-L balance mark, not the old ledger emblem (2026-10-03)", async () => {
    renderApp();
    expect(await screen.findByTestId("login-mark", { includeHiddenElements: true })).toBeTruthy();
  });

  it("the login mark sits where the cold start lands its own: LOGIN_MARK wide, LOGIN_MARK.top under the inset (2026-11-21)", async () => {
    renderApp();
    const mark = await screen.findByTestId("login-mark", { includeHiddenElements: true });
    // The cold start reads LOGIN_MARK; the page must draw from it too, or the landing misses by the difference.
    expect(mark.findByType(Svg).props.width).toBe(LOGIN_MARK.size);
    expect(StyleSheet.flatten(screen.getByTestId("login-brand").props.style)).toMatchObject({ paddingTop: LOGIN_MARK.top });
  });
});

describe("a stored session", () => {
  /**
   * The refusal that ends the session is held until the refresh is on the wire, then given inside act().
   * Waiting for the login screen instead failed two ways under load (2026-09-24, 12 busy processes on
   * 4 cores). The first was a findBy past its budget with login-submit already in the tree it printed.
   * The second was findBy passing on the commit that swaps the stacks, with the navigator's follow-up
   * (BaseNavigationContainer, PreventRemoveProvider) landing after it, outside act. act() flushes the
   * answer and all that follows before it returns.
   */
  async function refuseRefresh(calls: { url: string }[], refresh: ReturnType<typeof heldReply>) {
    await waitFor(() => expect(calls.some((c) => c.url === "/soul-auth/refresh/")).toBe(true));
    await act(async () => refresh.answer({ status: 401, data: { code: "token_not_valid" } }));
  }

  it("401 whose refresh the server refuses → back to the login stack, tokens gone", async () => {
    secure.set(REFRESH_TOKEN_KEY, "stale");
    const refresh = heldReply();
    const calls = stubApi({
      "/me/": { status: 401, data: { code: "token_not_valid" } },
      "/soul-auth/refresh/": refresh.reply,
    });
    renderApp();
    await refuseRefresh(calls, refresh);
    expect(screen.getByTestId("login-submit")).toBeOnTheScreen();
    expect(secure.get(REFRESH_TOKEN_KEY) || null).toBeNull();
  });

  it("the life has ended (reborn): the sign-in page says so instead of only appearing", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const refresh = heldReply();
    const calls = stubApi({
      "/me/": { status: 401, data: { code: "account_reincarnated" } },
      "/soul-auth/refresh/": refresh.reply,
    });
    renderApp();
    await waitFor(() => expect(calls.some((c) => c.url === "/soul-auth/refresh/")).toBe(true));
    await act(async () => refresh.answer({ status: 401, data: { code: "account_reincarnated" } }));
    expect(screen.getByTestId("login-submit")).toBeOnTheScreen();
    expect(screen.getByText("你已转生，上一世的账号停用了。请用这一世的初始密码登录。")).toBeOnTheScreen();
  });

  it("a 401 on a LATER request (not the boot /me/) also returns to login — that path is onUnauthorized alone", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    sessionStore.set("soulledger_access", "A"); // a warm session: the boot asks /me/ without rotating first
    const refresh = heldReply();
    const calls = stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 401, data: { code: "token_not_valid" } },
      "/soul-auth/refresh/": refresh.reply,
    });
    renderApp();
    await refuseRefresh(calls, refresh);
    expect(screen.getByTestId("login-submit")).toBeOnTheScreen();
    expect(screen.queryByTestId("profile-card")).not.toBeOnTheScreen();
  });

  it("a session that expires on its own (401) takes the unsent letters off the device too", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    sessionStore.set("soulledger_access", "A");
    const letter = { txnId: "t1", conversationId: "c1", roomId: "!r", body: "枯树那边风大", ts: 1, state: "queued" };
    persistentStore.set(OUTBOX_KEY, JSON.stringify({ owner: PROFILE.soul_code, device: "DEV1", items: [letter] }));
    const refresh = heldReply();
    const calls = stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 401, data: { code: "token_not_valid" } },
      "/soul-auth/refresh/": refresh.reply,
      "/me/chat/conversations/": "offline",
      "/me/chat/session/": "offline",
    });
    renderApp();
    await refuseRefresh(calls, refresh);
    expect(screen.getByTestId("login-submit")).toBeOnTheScreen();
    expect(persistentStore.get(OUTBOX_KEY)).toBeNull();
    expect(await AsyncStorage.getItem(OUTBOX_KEY)).toBeNull();
  });

  it("offline at start-up → a retry screen, and the session is kept", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    stubApi({ "/me/": "offline" });
    renderApp();
    expect((await screen.findByTestId("failure")).props.children).toBe("无法连接服务器，请检查网络后重试");
    expect(screen.queryByTestId("login-submit")).toBeNull();
    expect(secure.get(REFRESH_TOKEN_KEY)).toBe("R");
  });

  // opt-apps2 S1: the access token lives in memory, so a cold start has none; /me/ first was a certain 401.
  it("a cold start rotates the refresh token BEFORE the first /me/ -- one request, no 401", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const calls = stubApi({
      "/soul-auth/refresh/": { status: 200, data: { access: "A9", refresh: "R9" } },
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "GET /me/notification-settings/": { status: 200, data: { locale: "zh-Hans" } },
    });
    renderApp();
    await screen.findByTestId("profile-card");
    const boot = calls.map((c) => c.url).filter((u) => u === "/soul-auth/refresh/" || u === "/me/");
    expect(boot.slice(0, 2)).toEqual(["/soul-auth/refresh/", "/me/"]);
    expect(boot.filter((u) => u === "/soul-auth/refresh/")).toHaveLength(1);
    expect(secure.get(REFRESH_TOKEN_KEY)).toBe("R9");
    expect(sessionStore.get("soulledger_access")).toBe("A9");
  });

  it("a warm start (access token in memory) asks /me/ without rotating", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    sessionStore.set("soulledger_access", "A");
    const calls = stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "GET /me/notification-settings/": { status: 200, data: { locale: "zh-Hans" } },
    });
    renderApp();
    await screen.findByTestId("profile-card");
    expect(calls.some((c) => c.url === "/soul-auth/refresh/")).toBe(false);
  });

  it("the rotation at a cold start offline: the retry screen, the refresh token kept, /me/ not asked", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const calls = stubApi({ "/soul-auth/refresh/": "offline", "/me/": { status: 200, data: PROFILE } });
    renderApp();
    expect((await screen.findByTestId("failure")).props.children).toBe("无法连接服务器，请检查网络后重试");
    expect(secure.get(REFRESH_TOKEN_KEY)).toBe("R");
    expect(calls.some((c) => c.url === "/me/")).toBe(false);
    expect(screen.queryByTestId("login-submit")).toBeNull();
  });

  it("403 password_change_required from ANY /me call routes to the change-password screen", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    sessionStore.set("soulledger_access", "A");
    stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 403, data: { code: "password_change_required" } },
    });
    renderApp();
    await screen.findByTestId("change-password-submit");
    expect(screen.queryByTestId("profile-card")).toBeNull();
  });

  it("skins the app by the soul's civilization", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    // /me/ is answered inside act(): profile-card is on the signed-in tree's FIRST commit, so a findBy for
    // it passed while that tree's mount effects were still queued, and they landed after the test (act()
    // warnings from RootNavigator, MyLifeScreen, PastLivesSection, ChatProvider: 1 of 20 loaded full runs).
    const me = heldReply();
    stubApi({ "/me/": me.reply, "/me/life/": { status: 200, data: life(1) } });
    renderApp();
    await act(async () => me.answer({ status: 200, data: { ...PROFILE, civilization: "EGYPTIAN", welcomed_civilizations: ["EGYPTIAN"] } }));
    // v4: the life tab's ground is the one canvas, header included; the civilization is its header light (jest reports light).
    const flatten = (id: string) => [screen.getByTestId(id).props.style].flat(3).reduce((acc: object, s: object) => ({ ...acc, ...s }), {});
    expect(flatten("profile-card")).toMatchObject({ backgroundColor: v4.light.main });
    expect(flatten("plaque")).toMatchObject({ backgroundColor: v4.light.main });
    expect(glowOf("band-glow")).toBe(v4.civ.eg.glow);
    expect(v4.civ.eg.glow).not.toBe(v4.civ.cn.glow);
    // …and relabels the two scores from Egypt's lexicon, keeping the server's numbers.
    expect(screen.getByText("羽侧")).toBeTruthy();
    expect(screen.queryByText("功")).toBeNull();
    expect(screen.getByText(String(PROFILE.merit_score))).toBeTruthy();
  });

  it("signed in with no known civilization: the neutral skin, no civilization's colour borrowed", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const me = heldReply();
    stubApi({ "/me/": me.reply, "/me/life/": { status: 200, data: life(1) } });
    renderApp();
    await act(async () => me.answer({ status: 200, data: { ...PROFILE, civilization: "ATLANTEAN" } }));
    // The header light falls back to the neutral grey (no civilization colour borrowed).
    expect(glowOf("band-glow")).toBe(NEUTRAL_CIV.glow);
    expect(Object.values(v4.civ).map((c) => c.glow)).not.toContain(glowOf("band-glow"));
  });

  it("returning to the life tab reloads it — an application submitted elsewhere shows up", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": [
        { status: 200, data: life(1) },
        { status: 200, data: life(1, { rebirth_applications: [application()] }) },
      ],
      "/me/rebirth-applications/": {
        status: 200,
        data: { can_apply: false, reason: "application_open", cooldown_until: null, results: [application()] },
      },
    });
    renderApp();
    // The applications section starts collapsed (only merits/demerits open by default).
    fireEvent.press(await screen.findByTestId("section-applications-toggle"));
    await screen.findByText("这一世没有转生申请");
    // By testID: the tab label also appears as the header title and a section heading.
    await pressTab("tab-Applications");
    await screen.findByTestId("eligibility");
    const clock = ageAnswers(); // past the 15 s in which a focus asks nothing (opt-apps2 N3)
    await pressTab("tab-Life");
    await screen.findByText("审批中");
    expect(screen.queryByText("这一世没有转生申请")).toBeNull();
    clock.mockRestore();
  });

  // opt-apps2 N3: tabbing back and forth re-sent every request each time.
  it("a return to the life tab within 15 s of its answer asks nothing -- unless the app changed something since", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const calls = stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "/me/rebirth-applications/": { status: 200, data: { can_apply: true, reason: null, cooldown_until: null, results: [] } },
      "POST /me/test-write/": { status: 200, data: {} },
    });
    renderApp();
    await screen.findByTestId("profile-card");
    const lifeCalls = () => calls.filter((c) => c.url === "/me/life/").length;
    await waitFor(() => expect(lifeCalls()).toBe(1));
    await pressTab("tab-Applications");
    await pressTab("tab-Life");
    expect(lifeCalls()).toBe(1);
    await pressTab("tab-Applications");
    await act(async () => void (await soulHttp.post("/me/test-write/", {})));
    await pressTab("tab-Life");
    await waitFor(() => expect(lifeCalls()).toBe(2));
  });

  it("returning to the life tab also re-reads the profile (/me/) the page head is drawn from", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const calls = stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "/me/rebirth-applications/": {
        status: 200,
        data: { can_apply: false, reason: "application_open", cooldown_until: null, results: [] },
      },
    });
    renderApp();
    await screen.findByTestId("section-applications-toggle");
    const profileReads = () => calls.filter((c) => c.url === "/me/").length;
    const before = profileReads();
    await pressTab("tab-Applications");
    await screen.findByTestId("eligibility");
    expect(profileReads()).toBe(before);
    await pressTab("tab-Life");
    await waitFor(() => expect(profileReads()).toBe(before + 1));
  });

  it("a soul outside Diyu never asks for /me/wangsi/ (枉死城 is Diyu's alone)", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const greek = { ...PROFILE, civilization: "GREEK", home_civilization: "GREEK", welcomed_civilizations: ["GREEK"] };
    const calls = stubApi({ "/me/": { status: 200, data: greek }, "/me/life/": { status: 200, data: life(1) } });
    renderApp();
    await screen.findByTestId("section-applications-toggle");
    expect(calls.some((c) => c.url === "/me/life/")).toBe(true);
    expect(calls.some((c) => c.url === "/me/wangsi/")).toBe(false);
  });

  it("sign-out clears the secure store and returns to login", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const calls = stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "/soul-auth/logout/": { status: 204 },
      "/me/notification-settings/": { status: 200, data: { rebirth: true, judgment: true, residence: true, locale: "zh-Hans" } },
    });
    renderApp();
    // Round 4: sign-out lives at the end of the settings page, reached from the header icon.
    fireEvent.press(await screen.findByTestId("header-account"));
    fireEvent.press(await screen.findByTestId("logout"));
    // Signing out asks first; nothing is cleared until the choice is confirmed.
    await screen.findByTestId("confirm-sheet");
    expect(secure.get(REFRESH_TOKEN_KEY)).toBe("R");
    fireEvent.press(screen.getByTestId("logout-confirm"));
    await screen.findByTestId("login-submit");
    expect(secure.get(REFRESH_TOKEN_KEY) || null).toBeNull();
    await waitFor(() => expect(calls.some((c) => c.url === "/soul-auth/logout/")).toBe(true));
  });

  // F-ACCT-04 (flow walk 2026-11-12): the push unregister hit a 401 and rotated R → R2; sign-out compared the stored
  // token with the R it read first, so it left R2 in the secure store and logged out the blacklisted R (a no-op).
  it("a token rotated during sign-out is the one cleared and logged out", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    persistentStore.set(PUSH_TOKEN_KEY, "ExponentPushToken[f-acct-04]");
    const calls = stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "/soul-auth/refresh/": [
        { status: 200, data: { access: "A", refresh: "R" } },
        { status: 200, data: { access: "A2", refresh: "R2" } },
      ],
      "/me/push-tokens/unregister/": [{ status: 401, data: {} }, { status: 204 }],
      "/soul-auth/logout/": { status: 204 },
      "/me/notification-settings/": { status: 200, data: { rebirth: true, judgment: true, residence: true, locale: "zh-Hans" } },
    });
    renderApp();
    fireEvent.press(await screen.findByTestId("header-account"));
    fireEvent.press(await screen.findByTestId("logout"));
    fireEvent.press(await screen.findByTestId("logout-confirm"));
    await screen.findByTestId("login-submit");
    await waitFor(() => expect(calls.some((c) => c.url === "/soul-auth/logout/")).toBe(true));
    expect(calls.filter((c) => c.url === "/soul-auth/logout/").map((c) => c.body)).toEqual([{ refresh: "R2" }]);
    expect(secure.get(REFRESH_TOKEN_KEY) || null).toBeNull();
    persistentStore.remove(PUSH_TOKEN_KEY);
  });

  it("a sign-out the server never heard is sent again at the next start (2026-10-23)", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "/soul-auth/logout/": "offline",
      "/me/notification-settings/": { status: 200, data: { rebirth: true, judgment: true, residence: true, locale: "zh-Hans" } },
    });
    const first = renderApp();
    fireEvent.press(await screen.findByTestId("header-account"));
    fireEvent.press(await screen.findByTestId("logout"));
    fireEvent.press(await screen.findByTestId("logout-confirm"));
    await screen.findByTestId("login-submit");
    await waitFor(() => expect(secure.get(PENDING_LOGOUT_KEY)).toBe("R"));
    first.unmount();
    const calls = stubApi({ "/soul-auth/logout/": { status: 204 } });
    renderApp();
    await waitFor(() => expect(secure.get(PENDING_LOGOUT_KEY) || null).toBeNull());
    expect(calls.filter((c) => c.url === "/soul-auth/logout/")).toHaveLength(1);
  });

  it("sign-out takes this soul's unsent letters off the device", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const letter = { txnId: "t1", conversationId: "c1", roomId: "!r", body: "枯树那边风大", ts: 1, state: "queued" };
    persistentStore.set(OUTBOX_KEY, JSON.stringify({ owner: PROFILE.soul_code, device: "DEV1", items: [letter] }));
    stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "/soul-auth/logout/": { status: 204 },
      "/me/notification-settings/": { status: 200, data: { rebirth: true, judgment: true, residence: true, locale: "zh-Hans" } },
      // Chat unreachable: the letter stays queued, on disk, until sign-out.
      "/me/chat/conversations/": "offline",
      "/me/chat/session/": "offline",
    });
    renderApp();
    fireEvent.press(await screen.findByTestId("header-account"));
    expect(JSON.parse(persistentStore.get(OUTBOX_KEY) ?? "null")?.items).toHaveLength(1);
    fireEvent.press(await screen.findByTestId("logout"));
    fireEvent.press(await screen.findByTestId("logout-confirm"));
    await screen.findByTestId("login-submit");
    expect(persistentStore.get(OUTBOX_KEY)).toBeNull();
    expect(await AsyncStorage.getItem(OUTBOX_KEY)).toBeNull();
  });
});

describe("the interface language follows the account", () => {
  const login = {
    status: 200,
    data: { access: "A", refresh: "R", soul_code: "QU33Q9FW5F", account: PROFILE.account },
  };
  const settings = (locale: string) => ({ status: 200, data: { rebirth: true, judgment: true, residence: true, chat: true, locale } });

  beforeEach(() => persistentStore.remove(LOCALE_COOKIE));

  it("a new device signing in adopts the account's locale and keeps it on the device", async () => {
    stubApi({ "/soul-auth/login/": login, "/me/": { status: 200, data: PROFILE }, "/me/notification-settings/": settings("en") });
    renderApp();
    await signIn(false);
    await waitFor(() => expect(persistentStore.get(LOCALE_COOKIE)).toBe("en"));
  });

  it("a language already chosen on the device is kept, and written to the account instead", async () => {
    persistentStore.set(LOCALE_COOKIE, "egy");
    const calls = stubApi({
      "/soul-auth/login/": login,
      "/me/": { status: 200, data: PROFILE },
      "/me/notification-settings/": settings("en"),
    });
    renderApp();
    await signIn(false);
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ locale: "egy" }]));
    expect(persistentStore.get(LOCALE_COOKIE)).toBe("egy");
  });

  it("a locale this App does not have is ignored", async () => {
    const calls = stubApi({ "/soul-auth/login/": login, "/me/": { status: 200, data: PROFILE }, "/me/notification-settings/": settings("fr") });
    renderApp();
    await signIn(false);
    await waitFor(() => expect(calls.some((c) => c.url === "/me/notification-settings/")).toBe(true));
    await act(async () => {});
    expect(persistentStore.get(LOCALE_COOKIE)).toBeFalsy();
  });
});
