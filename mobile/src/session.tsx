/**
 * The soul's session, as a state the navigator renders from.
 *
 * The server is the only authority on "must this soul change its password":
 * the login response says so, and afterwards any `/me/` call answers 403
 * `password_change_required` (core's soul client turns that into
 * `onSoulPasswordChangeRequired`). Nothing about it is persisted here, so a
 * restart asks the server again instead of trusting a flag on the device.
 */
import {
  clearSoulTokens,
  isMfaRequired,
  onSoulPasswordChangeRequired,
  rotateSoulTokens,
  soulApi,
  soulCodeMessage,
  soulErrorCode,
  soulErrorMessage,
  soulErrorStatus,
  soulHttp,
  soulRefreshSettled,
  soulSessionRefused,
  storeSoulTokens,
  takeSessionEndCode,
  type MeProfile,
  type SoulErrorMessage,
  type SoulLoginOutcome,
  type SoulLoginResponse,
} from "@soulledger/core/api/soul";
import { getAccessToken, getRefreshToken, platform } from "@soulledger/core/platform";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { LOCALE_COOKIE, isLocale } from "@soulledger/core/config/locale";

import { clearOutbox } from "./chat";
import { clearKept, flushKept, keepProfile, keptProfile, openKept, outdateKept } from "./kept";
import { bioEnabled, readCredential, rememberAccount, rememberedAccount, spendAutoPrompt } from "./deviceLogin";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { deviceTokenFor, forgetDevice, rememberDevice } from "./mfa";
import { onForeground, setUnauthorizedHandler } from "@soulledger/mobile-ui/src/platform";
import { PUSH_TOKEN_KEY, hasRegisteredDevice, unregisterDevice } from "./push";
import { clearVoiceNumbers } from "@soulledger/mobile-ui/src/voiceCache";
import { clearSocialStatus } from "./socialStatus";
import { markWritten } from "@soulledger/mobile-ui/src/ui";

// Every change this soul makes on the server ends the refocus throttle's "fresh" (ui.tsx `useReloadOnRefocus`).
soulHttp.interceptors.response.use((res) => {
  if ((res.config.method ?? "get").toLowerCase() !== "get") {
    markWritten();
    outdateKept(res.config.url ?? "");
  }
  return res;
});

/**
 * A sign-out the server never heard (offline): its refresh token is kept and the logout is sent again at the next
 * start. The server ends this device's session on logout (2026-10-23), which is what stops the lock-screen pushes;
 * until then the phone kept getting the previous soul's notifications. Only a lost request is kept: an answer of any
 * kind (the token already dead included) is final. ponytail: one retry per start, no backoff.
 */
export const PENDING_LOGOUT_KEY = "soulledger.pendingLogout";

function keepPendingLogout(error: unknown, refresh: string): void {
  if (!(error as { response?: unknown })?.response) platform().secure.set(PENDING_LOGOUT_KEY, refresh);
}

export function retryPendingLogout(): void {
  const refresh = platform().secure.get(PENDING_LOGOUT_KEY);
  if (!refresh) return;
  soulApi.logout(refresh).then(
    () => platform().secure.remove(PENDING_LOGOUT_KEY),
    (e: unknown) => {
      if ((e as { response?: unknown })?.response) platform().secure.remove(PENDING_LOGOUT_KEY);
    }
  );
}

export type SessionState =
  | { status: "booting" }
  | { status: "unreachable"; error: SoulErrorMessage }
  | { status: "signedOut"; notice?: SoulErrorMessage }
  | { status: "mustChangePassword"; expiresAt: string | null }
  | { status: "signedIn"; profile: MeProfile };

/**
 * Sign-in step 1 passed and this soul has two-step verification on: the password is right, no token has been
 * issued. `pendingToken` opens exactly one door (the second step, five minutes) and lives in the login
 * screen's state only -- not in the session, a store, a navigation param or a log. `hall` is what the
 * 「手机和恢复码都没有了」 page names, taken from step 1's answer so no anonymous endpoint has to tell it.
 */
export interface MfaChallenge {
  pendingToken: string;
  soulCode: string;
  hall: { displayName: string; hallNames: Record<string, string> };
}

export interface Session {
  state: SessionState;
  /** `null`: signed in (or must change the password). A challenge: the second step is next. */
  signIn: (soulCode: string, password: string) => Promise<MfaChallenge | null>;
  /** 面容 / 指纹: the credential read from the secure store in place of a password. Same answer as `signIn`; throws the axios error. */
  deviceSignIn: (soulCode: string, credential: string) => Promise<MfaChallenge | null>;
  /**
   * The password typed at this sign-in or password change, held in memory only so 「下次用面容登录？」 can use it.
   * Never stored; `dropPassword` ends it (the question was answered, or the soul signed out).
   */
  heldPassword: () => string | null;
  dropPassword: () => void;
  /**
   * True from the forced change of the initial password until `endFreshAccount`: the home page then asks, once,
   * for a contact email -- without one 「忘记密码」 has nowhere to send the code (review 2026-11-01). Memory only.
   */
  freshAccount: () => boolean;
  endFreshAccount: () => void;
  /** Step 2. Throws the axios error: the screen reads it with `soulMfaFailure`. */
  verifyMfa: (
    challenge: MfaChallenge,
    proof: { code: string } | { recoveryCode: string },
    remember: boolean
  ) => Promise<void>;
  /** `initial`: the forced change of the initial password (it starts `freshAccount`). */
  changePassword: (oldPassword: string, newPassword: string, initial?: boolean) => Promise<void>;
  signOut: () => void;
  refreshProfile: () => Promise<void>;
  retryBoot: () => void;
}

export const SessionContext = createContext<Session | null>(null);

const signedIn = (profile: MeProfile): SessionState => ({ status: "signedIn", profile });

/** Signed in with `profile` -- the same state object when it is already that (the server's JSON unchanged). */
export function withProfile(prev: SessionState, profile: MeProfile): SessionState {
  return prev.status === "signedIn" && JSON.stringify(prev.profile) === JSON.stringify(profile) ? prev : signedIn(profile);
}

/** What a failed `GET /me/` means for the session. */
export function stateAfterFailedMe(error: unknown): SessionState {
  const status = soulErrorStatus(error);
  if (soulErrorCode(error) === "password_change_required") {
    clearKept();
    return { status: "mustChangePassword", expiresAt: null };
  }
  if (!soulSessionRefused(error)) return { status: "unreachable", error: soulErrorMessage(error) };
  // 401: the soul client has already cleared the tokens and called onUnauthorized.
  if (status === 401) return { status: "signedOut" };
  // e.g. 403 initial_password_expired: this session can go nowhere; say why.
  clearSoulTokens();
  clearOutbox();
  clearVoiceNumbers();
  clearSocialStatus();
  clearKept();
  return { status: "signedOut", notice: soulErrorMessage(error) };
}

/**
 * True while the signed-in session is one restored from the stored refresh token (a cold start), not one the soul
 * just signed into. 切回 App 时也要验证 reads it once (`takeRestoredSession`): a cold start skips the sign-in page,
 * so without it swiping the app away and reopening it walked past the lock (F-ACCT-05).
 */
let restoredSession = false;

export function takeRestoredSession(): boolean {
  const was = restoredSession;
  restoredSession = false;
  return was;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>(() =>
    getRefreshToken() ? { status: "booting" } : { status: "signedOut" }
  );
  const { setLocale } = useI18n();
  const password = useRef<string | null>(null);
  const fresh = useRef(false);
  /**
   * Bumped by every sign-in and sign-out: a sign-out's clean-up tells its own tokens from a later session's, and a
   * cold start still asking the server behind kept content does not land a session that has ended meanwhile.
   */
  const signIns = useRef(0);

  /**
   * The account's language is the one the settings screen promises to follow:
   * once we know who we are, adopt it — on a device that has no language of its
   * own yet (one stored here was picked by the soul and is written to the account
   * by `syncPushLocale`). Best effort: a failed read, or a locale this App lacks,
   * keeps the device's.
   */
  const adoptAccountLocale = useCallback(() => {
    if (isLocale(platform().persistent.get(LOCALE_COOKIE))) return;
    soulApi.notificationSettings().then(
      ({ locale }) => {
        if (isLocale(locale)) setLocale(locale);
      },
      () => {}
    );
  }, [setLocale]);

  const land = useCallback(
    (profile: MeProfile) => {
      openKept(profile.soul_code);
      keepProfile(profile);
      setState((prev) => withProfile(prev, profile));
      // The sign-in page of the next cold start is this account's (name included, so a rename shows).
      rememberAccount(profile.soul_code, profile.name);
      spendAutoPrompt();
      adoptAccountLocale();
    },
    [adoptAccountLocale]
  );

  /** `/me/` (or the rotation before it) failed. No answer at all leaves a soul who is already looking at kept content there. */
  const fail = useCallback((e: unknown) => {
    const next = stateAfterFailedMe(e);
    setState((prev) => (next.status === "unreachable" && prev.status === "signedIn" ? prev : next));
  }, []);

  /** Where every successful authentication lands: ask the server who we are. Dropped if the session ended meanwhile. */
  const enter = useCallback(() => {
    const mine = signIns.current;
    return soulApi.me().then(
      (p) => (mine === signIns.current ? land(p) : undefined),
      (e) => (mine === signIns.current ? fail(e) : undefined)
    );
  }, [land, fail]);

  /**
   * A cold start holds the refresh token only (the access token lives in memory): `/me/` would be a certain 401
   * and then a rotation. Rotate first (opt-apps2 S1), as the client's 401 handler would: a refusal with an answer
   * ends the session; no answer (offline) keeps the tokens and shows the retry screen.
   *
   * With this soul's profile kept from last time (kept.ts) the app lands on it at once and all of that happens behind
   * it; offline it simply stays there. `restoredSession` is set first, so the app lock covers it as it does any cold start.
   */
  const boot = useCallback(() => {
    restoredSession = true;
    const refresh = getRefreshToken();
    // The stored token is the last account's that signed in: the first remembered one.
    const last = refresh ? rememberedAccount() : null;
    if (last) openKept(last.code);
    else clearKept();
    const kept = keptProfile();
    if (kept) setState(signedIn(kept));
    if (!refresh || getAccessToken()) return enter();
    const mine = signIns.current;
    return rotateSoulTokens(refresh).then(() => (mine === signIns.current ? enter() : undefined), (e: unknown) => {
      if (mine !== signIns.current) return;
      if (!soulSessionRefused(e)) return fail(e);
      clearSoulTokens();
      platform().onUnauthorized();
    });
  }, [enter, fail]);

  const retryBoot = useCallback(() => {
    setState({ status: "booting" });
    void boot();
  }, [boot]);

  useEffect(() => {
    // An expired session ends like a sign-out: the unsent letters leave the device too.
    setUnauthorizedHandler(() => {
      clearOutbox();
      clearVoiceNumbers();
      clearSocialStatus();
      clearKept();
      // The life ended (reborn, devoured) or the soul is in the recycle bin: say so on the sign-in page.
      const ended = takeSessionEndCode();
      // Several pages can be refused one after the other: a later refusal, with no code, keeps the reason already given.
      setState((prev) => (!ended && prev.status === "signedOut" ? prev : { status: "signedOut", ...(ended ? { notice: soulCodeMessage(ended) } : {}) }));
    });
    const off = onSoulPasswordChangeRequired(() => {
      clearKept();
      setState((prev) => (prev.status === "mustChangePassword" ? prev : { status: "mustChangePassword", expiresAt: null }));
    });
    const offSuspend = platform().onSessionSuspend(flushKept);
    return () => {
      off();
      offSuspend();
      setUnauthorizedHandler(() => {});
    };
  }, []);

  // A stored refresh token from a previous run: ask the server whether it still holds.
  useEffect(() => {
    retryPendingLogout();
    // Kept content lands here and not in the first state: this effect starts the rotation, and a page mounted with the
    // first render would ask before it (children's effects run first) and collect a 401.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one extra render, once per start
    if (getRefreshToken()) void boot();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- boot runs once
  }, []);

  /** Both ways in (the password alone, or the password and the second step) end here. */
  const finishSignIn = useCallback(
    async (response: SoulLoginResponse) => {
      signIns.current += 1;
      restoredSession = false;
      storeSoulTokens(response);
      if (response.account.must_change_password) {
        setState({ status: "mustChangePassword", expiresAt: response.account.initial_password_expires_at ?? null });
        return;
      }
      await enter();
    },
    [enter]
  );

  /** The answer to a password or a device-credential sign-in, which have one shape. */
  const afterFirstStep = useCallback(
    async (response: SoulLoginOutcome, sent: string | undefined, soulCode: string): Promise<MfaChallenge | null> => {
      // S1 (2026-11-15): the password (or credential) was right, so the number is remembered now -- a first sign-in
      // that stops at 改密 or at the second step never reaches `land()`. The name follows there; a name already
      // remembered for this same number is kept meanwhile.
      const before = rememberedAccount();
      rememberAccount(response.soul_code, before?.code === response.soul_code ? before.name : "");
      if (isMfaRequired(response)) {
        // The server did not honour the remembered phone (expired, voided, another account's): forget it.
        if (sent) forgetDevice(soulCode);
        const home = response.home_tenant;
        return {
          pendingToken: response.pending_token,
          soulCode: response.soul_code,
          hall: { displayName: home.display_name, hallNames: home.hall_names },
        };
      }
      await finishSignIn(response);
      return null;
    },
    [finishSignIn]
  );

  const signIn = useCallback(
    async (soulCode: string, typed: string): Promise<MfaChallenge | null> => {
      // An email sign-in (2026-11-15) has no code yet: 「30 天不再询问」 is kept per code, so try the remembered
      // account's. If the email belongs to someone else the server just ignores it and asks; nothing is forgotten,
      // since `forgetDevice` below is keyed by what was typed.
      const sent = deviceTokenFor(soulCode) ?? (soulCode.includes("@") ? deviceTokenFor(rememberedAccount()?.code ?? "") : undefined);
      const response = await soulApi.login(soulCode, typed, sent);
      // Held before the profile lands: the question on the home page reads it as the page appears.
      password.current = typed;
      try {
        return await afterFirstStep(response, sent, soulCode);
      } catch (e) {
        password.current = null;
        throw e;
      }
    },
    [afterFirstStep]
  );

  const deviceSignIn = useCallback<Session["deviceSignIn"]>(
    async (soulCode, credential) => {
      const sent = deviceTokenFor(soulCode);
      return afterFirstStep(await soulApi.deviceLogin({ soul_code: soulCode, credential, device_token: sent }), sent, soulCode);
    },
    [afterFirstStep]
  );

  const verifyMfa = useCallback<Session["verifyMfa"]>(
    async (challenge, proof, remember) => {
      const response = await soulApi.mfaVerify({
        pending_token: challenge.pendingToken,
        ...("code" in proof ? { code: proof.code } : { recovery_code: proof.recoveryCode }),
        remember_device: remember,
      });
      if (remember && response.device_token) rememberDevice(challenge.soulCode, response.device_token);
      await finishSignIn(response);
    },
    [finishSignIn]
  );

  const changePassword = useCallback(
    async (oldPassword: string, newPassword: string, initial?: boolean) => {
      // 面容 / 指纹 on this phone survives its own password change (第二十批 §5): the credential goes along and the
      // server keeps it. That costs one system verification; if the soul declines it the request goes without,
      // and the credential lapses -- the sign-in page then says so.
      const credential = bioEnabled() ? await readCredential() : null;
      // The other devices are signed out (and their push registrations stopped); this phone keeps its own push
      // token and swaps to the new token pair the server hands back.
      storeSoulTokens(
        await soulApi.changePassword(
          oldPassword,
          newPassword,
          platform().persistent.get(PUSH_TOKEN_KEY) ?? undefined,
          credential?.status === "ok" ? credential.credential : undefined
        )
      );
      password.current = newPassword;
      if (initial) fresh.current = true;
      await enter();
    },
    [enter]
  );

  /**
   * The push token is unregistered FIRST: that endpoint is authenticated, so it
   * must run before the tokens are cleared and the session revoked. The screen
   * returns to login at once; the clean-up follows, and clears only the tokens
   * it started with (a quick sign-in in between keeps its own).
   */
  const signOut = useCallback(() => {
    const refresh = getRefreshToken();
    const epoch = ++signIns.current;
    restoredSession = false;
    clearOutbox();
    clearVoiceNumbers();
    clearSocialStatus();
    clearKept();
    password.current = null;
    fresh.current = false;
    setState({ status: "signedOut" });
    // F-ACCT-04: the push unregister (or a request already out) may hit a 401 and rotate the token read above;
    // the server then blacklists that one, so logging out with it is a silent no-op and the rotated pair stays
    // stored -- the next cold start signed straight back in. Wait for any rotation, then end whatever this
    // session holds now. A sign-in in between (`signIns` moved) owns the stored pair: only the old token goes.
    const end = async () => {
      await soulRefreshSettled();
      const latest = signIns.current === epoch ? getRefreshToken() ?? refresh : refresh;
      if (signIns.current === epoch) clearSoulTokens();
      if (latest) soulApi.logout(latest).catch((e: unknown) => keepPendingLogout(e, latest));
    };
    if (hasRegisteredDevice()) void unregisterDevice().finally(end);
    else void end();
  }, []);

  const refreshProfile = useCallback(async () => {
    const profile = await soulApi.me();
    keepProfile(profile);
    setState((prev) => withProfile(prev, profile));
  }, []);

  // Back in the foreground, `/me/` is asked again (as the officer app does, 847150bf): the record can change while
  // the app sleeps -- a judgment delivered, a name corrected -- and 本世 reads the profile from here (phone QA 10-29b).
  // Only a session still signed in takes the answer; a failure keeps what is shown (a 401 / 403 is the client's to end).
  // An answer equal to what is shown keeps the state object, so nothing under the session redraws (opt-apps2 R1).
  const isSignedIn = state.status === "signedIn";
  useEffect(() => {
    if (!isSignedIn) return;
    return onForeground(() => {
      soulApi.me().then(
        (profile) => {
          keepProfile(profile);
          setState((prev) => (prev.status === "signedIn" ? withProfile(prev, profile) : prev));
        },
        () => {}
      );
    });
  }, [isSignedIn]);

  const value = useMemo<Session>(
    () => ({
      state,
      signIn,
      deviceSignIn,
      heldPassword: () => password.current,
      dropPassword: () => void (password.current = null),
      freshAccount: () => fresh.current,
      endFreshAccount: () => void (fresh.current = false),
      verifyMfa,
      changePassword,
      signOut,
      refreshProfile,
      retryBoot,
    }),
    [state, signIn, deviceSignIn, verifyMfa, changePassword, signOut, refreshProfile, retryBoot]
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/** The soul is marked lost: the app is read-only until the hall recalls it (the server refuses writes with `soul_lost`). */
export function useIsLost(): boolean {
  const session = useContext(SessionContext);
  return session?.state.status === "signedIn" && session.state.profile.current_state === "LOST";
}

export function useSession(): Session {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession outside SessionProvider");
  return value;
}
