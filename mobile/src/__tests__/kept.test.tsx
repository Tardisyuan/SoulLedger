/**
 * What the soul last saw (kept.ts): a page opens with it, the server's answer replaces it, and it never reaches
 * another soul. The cold-start half runs the real session and navigator; only the network and the stores are doubles.
 */
import type { MeProfile } from "@soulledger/core/api/soul";
import { REFRESH_TOKEN_KEY } from "@soulledger/core/platform";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { act, renderHook, screen, waitFor } from "@testing-library/react-native";
import * as LocalAuthentication from "expo-local-authentication";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

import { installMobilePlatform, persistentStore, sessionStore } from "@soulledger/mobile-ui/src/platform";
import { APP_LOCK_KEY, BIO_KEY, rememberAccount } from "../deviceLogin";
import { KEPT_KEY, KEPT_MAX_CHARS, clearKept, flushKept, keepProfile, keptFor, keptProfile, openKept, outdateKept, useKept } from "../kept";
import { useLiveProgress } from "../liveProgress";
import { RootNavigator } from "../navigation";
import { SessionProvider, useSession, type Session } from "../session";
import { inSoulFrame, renderSoul } from "./harness";
import { PROFILE, heldReply, life, resetLoginMemory, stubApi } from "./stubApi";

const secure = (SecureStore as unknown as { __store: Map<string, string> }).__store;
const ME = PROFILE.soul_code;

/** What a fresh process finds: the memory copy gone, the phone's store as it was. */
function restart(code: string) {
  flushKept();
  const stored = persistentStore.get(KEPT_KEY);
  clearKept();
  if (stored) persistentStore.set(KEPT_KEY, stored);
  openKept(code);
}

beforeEach(async () => {
  installMobilePlatform();
  resetLoginMemory();
  secure.clear();
  sessionStore.remove("soulledger_access");
  await AsyncStorage.clear();
});

describe("the store", () => {
  it("survives a restart for the same soul; another soul finds nothing, and it is gone from the phone", () => {
    openKept("A");
    keptFor("life").write({ n: 1 });
    restart("A");
    expect(keptFor("life").read()?.data).toEqual({ n: 1 });
    restart("B");
    expect(keptFor("life").read()).toBeNull();
    expect(persistentStore.get(KEPT_KEY)).toBeNull();
  });

  it("an answer that lands after the sign-out, or after the next soul signed in, is not written", () => {
    openKept("A");
    const handle = keptFor("life");
    clearKept();
    handle.write({ n: 1 });
    openKept("B");
    handle.write({ n: 1 });
    expect(keptFor("life").read()).toBeNull();
    flushKept();
    expect(persistentStore.get(KEPT_KEY)).toBeNull();
  });

  it("memory-only content never reaches the phone's store", () => {
    openKept("A");
    keptFor("feed", false).write(["a post"]);
    keptFor("life").write({ n: 1 });
    flushKept();
    expect(persistentStore.get(KEPT_KEY)).toContain("life");
    expect(persistentStore.get(KEPT_KEY)).not.toContain("a post");
  });

  it("past the size cap the oldest go first", () => {
    openKept("A");
    for (const key of ["old", "mid", "new"]) keptFor(key).write("x".repeat(KEPT_MAX_CHARS * 0.4));
    flushKept();
    expect(persistentStore.get(KEPT_KEY)!.length).toBeLessThan(KEPT_MAX_CHARS + 100);
    restart("A");
    expect(keptFor("old").read()).toBeNull();
    expect(keptFor("new").read()).not.toBeNull();
  });

  it("after this soul changes something, older copies are not shown again; its own token rotation changes nothing", () => {
    openKept("A");
    keptFor("appeals").write(["open"]);
    keptFor("feed", false).write(["p"]);
    outdateKept("/soul-auth/refresh/");
    expect(keptFor("appeals").read()).not.toBeNull();
    outdateKept("/me/social/feed/");
    expect(keptFor("appeals").read()).not.toBeNull();
    expect(keptFor("feed").read()).toBeNull();
    outdateKept("/me/judgment-appeals/1/withdraw/");
    expect(keptFor("appeals").read()).toBeNull();
    keptFor("appeals").write(["withdrawn"]);
    expect(keptFor("appeals").read()?.data).toEqual(["withdrawn"]);
  });
});

describe("useKept", () => {
  it("shows the kept answer on the first render, marked kept, then the server's", async () => {
    openKept(ME);
    keptFor("k").write("old");
    let answer!: (v: string) => void;
    const fetcher = () => new Promise<string>((r) => (answer = r));
    const seen: unknown[] = [];
    const { result } = renderHook(() => {
      const r = useKept("k", fetcher);
      seen.push(r.data);
      return r;
    });
    expect(seen[0]).toBe("old");
    expect(result.current).toMatchObject({ data: "old", kept: true, loading: true });
    await act(async () => answer("new"));
    expect(result.current).toMatchObject({ data: "new", kept: false, loading: false });
    expect(keptFor("k").read()?.data).toBe("new");
  });

  it("a failed refresh keeps the copy and its time; 404 takes it away", async () => {
    openKept(ME);
    keptFor("k").write("old");
    const at = keptFor("k").read()!.at;
    let fails: unknown = new Error("offline");
    const fetcher = () => Promise.reject(fails);
    const { result } = renderHook(() => useKept<string>("k", fetcher));
    await act(async () => {});
    expect(result.current).toMatchObject({ data: "old", at, kept: true });
    expect(result.current.error).toBeTruthy();
    fails = { response: { status: 404 } };
    await act(async () => void (await result.current.reload()));
    expect(result.current).toMatchObject({ data: null, kept: false });
    expect(keptFor("k").read()).toBeNull();
  });

  it("another key shows that key's copy, never the last one's", async () => {
    openKept(ME);
    keptFor("a").write("A");
    const never = { a: () => new Promise<string>(() => {}), b: () => new Promise<string>(() => {}) };
    const { result, rerender } = renderHook(({ k }: { k: "a" | "b" }) => useKept(k, never[k]), { initialProps: { k: "a" } as { k: "a" | "b" } });
    expect(result.current.data).toBe("A");
    rerender({ k: "b" });
    expect(result.current.data).toBeNull();
  });
});

describe("the lock screen's progress", () => {
  it("is not touched by a route read from a kept copy, and is once the server has answered", async () => {
    Platform.OS = "android";
    const touched = jest.spyOn(Notifications, "dismissNotificationAsync").mockResolvedValue(undefined);
    const { rerender } = renderHook(({ hold }: { hold: boolean }) => useLiveProgress(null, "", hold), {
      initialProps: { hold: true },
      wrapper: ({ children }) => inSoulFrame(<>{children}</>),
    });
    await act(async () => {});
    expect(touched).not.toHaveBeenCalled();
    rerender({ hold: false });
    await act(async () => {});
    expect(touched).toHaveBeenCalledTimes(1);
    touched.mockRestore();
    Platform.OS = "ios";
  });
});

describe("a cold start with a kept profile", () => {
  const session: { now: Session | null } = { now: null };
  function Probe() {
    session.now = useSession();
    return null;
  }
  const renderApp = () =>
    renderSoul(
      <SessionProvider>
        <RootNavigator />
        <Probe />
      </SessionProvider>
    );

  beforeEach(() => {
    rememberAccount(ME, PROFILE.name);
    openKept(ME);
    keepProfile(PROFILE as unknown as MeProfile);
    keptFor("life").write(life(1));
    restart(ME);
    secure.set(REFRESH_TOKEN_KEY, "R");
  });

  it("lands at once; the pages wait for the one rotation instead of each collecting a 401", async () => {
    const refresh = heldReply();
    const calls = stubApi({
      "/soul-auth/refresh/": refresh.reply,
      "/me/": { status: 200, data: { ...PROFILE, name: "新名字" } },
      "/me/life/": { status: 200, data: life(1) },
      "GET /me/notification-settings/": { status: 200, data: { locale: "zh-Hans" } },
    });
    renderApp();
    await screen.findByTestId("profile-card");
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls.map((c) => c.url)).toEqual(["/soul-auth/refresh/"]);
    await act(async () => refresh.answer({ status: 200, data: { access: "A9", refresh: "R9" } }));
    await waitFor(() => expect(keptProfile()?.name).toBe("新名字"));
    expect(session.now!.state).toMatchObject({ status: "signedIn", profile: { name: "新名字" } });
    expect(calls.filter((c) => c.url === "/soul-auth/refresh/")).toHaveLength(1);
  });

  it("offline: stays signed in on the kept content, which says from when it is", async () => {
    stubApi({ "/soul-auth/refresh/": "offline", "/me/": "offline", "/me/life/": "offline" });
    renderApp();
    await screen.findByTestId("profile-card");
    expect(await screen.findByTestId("stale-line")).toBeTruthy();
    expect(screen.queryByTestId("failure")).toBeNull();
    expect(secure.get(REFRESH_TOKEN_KEY)).toBe("R");
  });

  it.each(["/soul-auth/refresh/", "/me/"])("the server is restarting (502 on %s): nobody is signed out", async (url) => {
    const pair = { status: 200, data: { access: "A2", refresh: "R2" } };
    stubApi({ "/soul-auth/refresh/": pair, "/me/life/": "offline", [url]: { status: 502, data: "<html>" } });
    renderApp();
    await screen.findByTestId("stale-line");
    expect(screen.getByTestId("profile-card")).toBeTruthy();
    expect(secure.get(REFRESH_TOKEN_KEY)).toBe(url === "/me/" ? "R2" : "R");
  });

  it("the rotation is refused (the life has ended): signed out, told why, and nothing stays on the phone", async () => {
    const refresh = heldReply();
    stubApi({ "/soul-auth/refresh/": refresh.reply, "/me/": { status: 401 }, "/me/life/": { status: 401 } });
    renderApp();
    await screen.findByTestId("profile-card");
    await act(async () => refresh.answer({ status: 401, data: { code: "account_reincarnated" } }));
    expect(await screen.findByTestId("login-submit")).toBeOnTheScreen();
    expect(screen.getByText("你已转生，上一世的账号停用了。请用这一世的初始密码登录。")).toBeOnTheScreen();
    expect(persistentStore.get(KEPT_KEY)).toBeNull();
    expect(keptProfile()).toBeNull();
  });

  it("a sign-out while the server is still being asked is not undone by its answer", async () => {
    const refresh = heldReply();
    const calls = stubApi({ "/soul-auth/refresh/": refresh.reply, "/me/": { status: 200, data: PROFILE }, "/soul-auth/logout/": { status: 200 } });
    renderApp();
    await screen.findByTestId("profile-card");
    await act(async () => session.now!.signOut());
    await act(async () => refresh.answer({ status: 200, data: { access: "A9", refresh: "R9" } }));
    await waitFor(() => expect(calls.some((c) => c.url === "/soul-auth/logout/")).toBe(true));
    expect(session.now!.state.status).toBe("signedOut");
    expect(secure.get(REFRESH_TOKEN_KEY) || null).toBeNull();
    expect(persistentStore.get(KEPT_KEY)).toBeNull();
  });

  it("nor by a `/me/` already on its way", async () => {
    const me = heldReply();
    const calls = stubApi({ "/soul-auth/refresh/": { status: 200, data: { access: "A9", refresh: "R9" } }, "/me/": me.reply, "/soul-auth/logout/": { status: 200 } });
    renderApp();
    await waitFor(() => expect(calls.some((c) => c.url === "/me/")).toBe(true));
    await act(async () => session.now!.signOut());
    await act(async () => me.answer({ status: 200, data: PROFILE }));
    expect(session.now!.state.status).toBe("signedOut");
    expect(keptProfile()).toBeNull();
  });

  it("the phone last signed in another soul: this one's copy is not shown", async () => {
    flushKept();
    clearKept();
    persistentStore.set(KEPT_KEY, JSON.stringify({ owner: "SOMEONE", rows: [["profile", 1, PROFILE]] }));
    stubApi({ "/soul-auth/refresh/": "offline" });
    renderApp();
    expect(await screen.findByTestId("failure")).toBeTruthy();
    expect(screen.queryByTestId("profile-card")).toBeNull();
  });

  it("切回 App 时也要验证 is on: no render has the kept page without the lock over it", async () => {
    persistentStore.set(BIO_KEY, "face");
    persistentStore.set(APP_LOCK_KEY, "1");
    // The system's face sheet stays open: nobody has been recognised.
    (LocalAuthentication as unknown as { __state: { gate: Promise<void> | null } }).__state.gate = new Promise(() => {});
    stubApi({ "/soul-auth/refresh/": "offline" });
    renderApp();
    const H = { includeHiddenElements: true };
    expect(screen.getByTestId("profile-card", H)).toBeTruthy();
    expect(screen.getByTestId("app-lock", H)).toBeTruthy();
    await act(async () => {});
    expect(screen.getByTestId("app-lock", H)).toBeTruthy();
  });
});
