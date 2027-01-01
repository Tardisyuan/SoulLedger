/**
 * The officer's session, as a state the shell renders from.
 *
 * Login is username + password with NO hall: the server infers the hall from the account, and
 * answers 409 `hall_required` (+ the halls) only when the same password fits officers in more
 * than one -- then `signIn` is called again with that `tenantCode`. An account with two-step
 * verification answers 200 `{mfa_required, pending_token}` instead of tokens; `verifyMfa`
 * finishes it. An officer whose ROLE must use two-step verification but has not set it up is let
 * in (the same rule as the web) and `needsMfaSetup` keeps the banner on screen.
 *
 * The profile (name, role, hall, civilization -- nothing secret) is kept in the persistent store
 * so a restart can draw the identity band before the network answers; the tokens are the
 * platform's: access in memory, refresh in the secure store.
 */
import { authApi, isMfaRequired, mfaApi, type LoginResponse, type LoginUser } from "@soulledger/core/api/auth";
import { api, onMfaSetupRequired, onPasswordChangeRequired } from "@soulledger/core/api/client";
import { ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY, getRefreshToken, platform, setAccessToken, setRefreshToken } from "@soulledger/core/platform";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { officerDevice, spendAutoPrompt } from "./deviceLogin";

import { DRAFTS_KEY, clearDrafts, flushDraft } from "./drafts";
import { OUTBOX_KEY, clearOutbox, outboxEntries } from "./outbox";
import { clearKeptText } from "./keptText";
import { MEMORY_KEYS, clearMemory } from "./memory";
import { USER_KEY, dropUnowned } from "./owner";
import { clearReadCache, resetReadCache } from "./readCache";
import { noteWrite } from "./remembered";
import { hasRegisteredDevice, unregisterDevice } from "./push";
import { hallChoiceOf } from "./rules";
import { clearVoiceNumbers, onForeground, readBiometry, setUnauthorizedHandler } from "./shared";

export { USER_KEY };

// Every write, from whatever screen: a refused or unanswered one may have landed, or says the case has changed.
const written = (config?: { method?: string }) => {
  if (config?.method && config.method.toLowerCase() !== "get") noteWrite();
};
api.interceptors.response.use(
  (res) => {
    written(res.config);
    return res;
  },
  (e: { config?: { method?: string } } | null) => {
    written(e?.config);
    return Promise.reject(e);
  }
);

/** The signed-in officer. `email_verified` comes with the profile; undefined until it has been read once. */
export type OfficerUser = LoginUser & { email_verified?: boolean };

/** What decides what the server lets this officer read. */
const accessOf = (u: LoginUser) =>
  JSON.stringify([u.role, u.tenant?.code ?? null, u.tenant?.civilization ?? null, u.civilization ?? null, [...(u.permissions ?? [])].sort()]);

export type SessionState =
  | { status: "booting" }
  | { status: "signedOut" }
  | { status: "signedIn"; user: OfficerUser };

export interface Hall {
  code: string;
  display_name: string;
}

/** What `signIn` found out. `done` means the state is already signed in. */
export type SignInResult =
  | { kind: "done" }
  | { kind: "hall"; halls: Hall[] }
  | { kind: "mfa"; pendingToken: string };

export interface Session {
  state: SessionState;
  signIn: (username: string, password: string, tenantCode?: string) => Promise<SignInResult>;
  /** 指纹登录: the credential the phone handed over after the fingerprint, in place of the password. `hall` never comes back. */
  signInWithCredential: (username: string, credential: string) => Promise<SignInResult>;
  /** The password typed at this sign-in, in memory only, for 「下次用指纹登录？」 (`bioLogin.tsx`); null once dropped. */
  heldPassword: () => string | null;
  dropPassword: () => void;
  verifyMfa: (input: { pendingToken: string; code?: string; recoveryCode?: string; remember?: boolean }) => Promise<void>;
  /** `keepUnsent`: the outbox and the drafts stay, as when the server ends the session (a reset password did). */
  signOut: (options?: { keepUnsent?: boolean }) => void;
  /** Two-step verification was turned on or off here: keep the cached profile (and so the banner) in step. */
  setMfaEnabled: (enabled: boolean) => void;
  /** The password must be changed before anything else (first sign-in, an administrator's reset, aged out), or has just been. */
  setPasswordChangeRequired: (required: boolean) => void;
  /** The officer renamed themself (「我的 › 姓名」): keep the cached profile in step. */
  setDisplayName: (name: string) => void;
}

export const SessionContext = createContext<Session | null>(null);

// The stored session was resumed at start (no sign-in page passed): the app lock asks first (appLock.tsx).
let restored = false;
/** True once, for the session resumed at start. */
export function takeRestoredSession(): boolean {
  const was = restored;
  restored = false;
  return was;
}

function readStoredUser(): LoginUser | null {
  try {
    const raw = platform().persistent.get(USER_KEY);
    const user = raw ? (JSON.parse(raw) as LoginUser) : null;
    return user && typeof user.username === "string" ? user : null;
  } catch {
    return null;
  }
}

/**
 * The last officer who signed in on this phone, for the sign-in page (audit 2026-11-15 §2.2 A1). Not `USER_KEY`:
 * that one says who is signed in NOW (owner.ts) and must go on sign-out. This one survives sign-out, a 401 and a
 * cold start; only 「换一个账号」 or another officer's sign-in replaces it. Nothing secret: name, username, hall.
 */
export const LAST_LOGIN_KEY = "officer_last_login";

export interface LastLogin {
  username: string;
  display_name: string;
  hall: string;
}

export function readLastLogin(): LastLogin | null {
  try {
    const v = JSON.parse(platform().persistent.get(LAST_LOGIN_KEY) ?? "null") as Partial<LastLogin> | null;
    return v && typeof v.username === "string" && v.username
      ? { username: v.username, display_name: typeof v.display_name === "string" ? v.display_name : "", hall: typeof v.hall === "string" ? v.hall : "" }
      : null;
  } catch {
    return null;
  }
}

export const forgetLastLogin = () => platform().persistent.remove(LAST_LOGIN_KEY);

/** Two-step verification is mandatory for this role and not yet on: the standing banner. */
export function needsMfaSetup(user: Pick<LoginUser, "mfa_required" | "mfa_enabled">): boolean {
  return !!user.mfa_required && !user.mfa_enabled;
}

/**
 * The server ended the session (401, or nothing to resume at start). The profile, the voice numbers and the read
 * cache go; the reply outbox and the drafts STAY (user, 2026-11-01): with the profile gone nobody reads them
 * (owner.ts), and the next sign-in keeps them only for the same officer (`dropUnowned` in `land`). Sign-out by the
 * officer still clears everything, after saying what is unsent (screens/signOut.tsx).
 */
function endedByServer(): void {
  flushDraft();
  platform().persistent.remove(USER_KEY);
  clearVoiceNumbers();
  clearReadCache();
  clearKeptText();
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>(() => {
    const user = getRefreshToken() ? readStoredUser() : null;
    restored = !!user;
    if (user) return { status: "signedIn", user };
    // No session to resume (the refresh token is gone or unreadable): the same as a session the server ended
    // (below). Idempotent, so a second initializer run (StrictMode) is harmless.
    endedByServer();
    return { status: "signedOut" };
  });

  const held = useRef<string | null>(null);

  const land = useCallback((response: LoginResponse) => {
    // The fingerprint credential is the remembered officer's: another officer signing in here takes it off this phone.
    if (officerDevice.bioEnabled() && readLastLogin()?.username !== response.user.username) officerDevice.clearCredential();
    restored = false;
    spendAutoPrompt();
    setAccessToken(response.access);
    setRefreshToken(response.refresh);
    platform().persistent.set(USER_KEY, JSON.stringify(response.user));
    const last: LastLogin = { username: response.user.username, display_name: response.user.display_name, hall: response.user.tenant?.code ?? "" };
    platform().persistent.set(LAST_LOGIN_KEY, JSON.stringify(last));
    // Unsent replies and drafts kept from a session the server ended: the same officer gets them back, anyone else
    // finds them gone (A7).
    dropUnowned([DRAFTS_KEY, OUTBOX_KEY, ...MEMORY_KEYS]);
    // The outbox keeps a snapshot per owner: read it now under this officer, so none of another one's outlives the removal.
    outboxEntries();
    setState({ status: "signedIn", user: response.user });
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      endedByServer();
      setState({ status: "signedOut" });
    });
    return () => setUnauthorizedHandler(() => {});
  }, []);

  // The profile is asked about at start, after a sign-in, and again whenever the app comes back to the foreground: role,
  // two-step state and the permission list can all change while the app sleeps (an administrator's
  // grant), and the button gates read `user.permissions` (RBAC review M1). A refused refresh ends the
  // session (the handler above); a network failure keeps the cached identity and lets each tab say
  // what it could not load.
  const refreshProfile = useCallback(() => {
    authApi.profile().then(
      ({ data: profile }) =>
        setState((prev) => {
          if (prev.status !== "signedIn") return prev;
          // Asked under the last officer, answered under the next.
          if (profile.id !== undefined && prev.user.id !== undefined && profile.id !== prev.user.id) return prev;
          const user: OfficerUser = {
            ...prev.user,
            email: profile.email ?? prev.user.email,
            email_verified: profile.email_verified ?? prev.user.email_verified,
            mfa_enabled: profile.mfa_enabled,
            mfa_required: profile.mfa_required,
            display_name: profile.display_name ?? prev.user.display_name,
            role: profile.role ?? prev.user.role,
            password_change_required: profile.password_change_required ?? prev.user.password_change_required,
            mfa_setup_required: profile.mfa_setup_required ?? prev.user.mfa_setup_required,
            permissions: Array.isArray(profile.permissions) ? profile.permissions : prev.user.permissions,
            // The hall (names, civilization, seal glyphs) can change too, and a session signed in before the
            // server sent a field (hall_names, 2026-11-14) would keep the old shape until the next sign-in.
            tenant: profile.tenant ?? prev.user.tenant,
          };
          // Nothing changed: the same state object, so the shell and its tabs do not redraw (opt-apps2 R1).
          const stored = JSON.stringify(user);
          if (stored === JSON.stringify(prev.user)) return prev;
          platform().persistent.set(USER_KEY, stored);
          return { status: "signedIn", user };
        }),
      () => {}
    );
  }, []);

  const signedIn = state.status === "signedIn";
  useEffect(() => {
    if (!signedIn) return;
    refreshProfile();
    return onForeground(refreshProfile);
  }, [signedIn, refreshProfile]);

  // Before paint: a screen drawn for the new permissions must not show what was read under the old ones.
  const access = state.status === "signedIn" ? accessOf(state.user) : null;
  const seenAccess = useRef(access);
  useLayoutEffect(() => {
    const before = seenAccess.current;
    seenAccess.current = access;
    if (before !== null && access !== null && before !== access) resetReadCache();
  }, [access]);

  const signIn = useCallback(
    async (username: string, typed: string, tenantCode?: string): Promise<SignInResult> => {
      try {
        const { data } = await authApi.officerLogin({ username, password: typed, ...(tenantCode ? { tenant_code: tenantCode } : {}) });
        held.current = typed;
        // For 「下次用指纹登录？」 (bioLogin.tsx): known on the first frame after landing.
        await readBiometry();
        if (isMfaRequired(data)) return { kind: "mfa", pendingToken: data.pending_token };
        land(data);
        return { kind: "done" };
      } catch (error) {
        const choice = hallChoiceOf(error);
        if (choice && !tenantCode) return { kind: "hall", halls: choice.halls };
        throw error;
      }
    },
    [land]
  );

  const signInWithCredential = useCallback(
    async (username: string, credential: string): Promise<SignInResult> => {
      held.current = null;
      const { data } = await authApi.officerDeviceLogin({ username, credential });
      if (isMfaRequired(data)) return { kind: "mfa", pendingToken: data.pending_token };
      land(data);
      return { kind: "done" };
    },
    [land]
  );

  const verifyMfa = useCallback(
    async ({ pendingToken, code, recoveryCode, remember }: { pendingToken: string; code?: string; recoveryCode?: string; remember?: boolean }) => {
      const { data } = await mfaApi.verify({
        pending_token: pendingToken,
        ...(code ? { code } : {}),
        ...(recoveryCode ? { recovery_code: recoveryCode } : {}),
        ...(remember ? { remember_device: true } : {}),
      });
      land(data);
    },
    [land]
  );

  /**
   * The push token is unregistered FIRST (that endpoint is authenticated), then the refresh token is
   * revoked server-side; the screen returns to login at once.
   */
  const signOut = useCallback((options?: { keepUnsent?: boolean }) => {
    const refresh = getRefreshToken();
    held.current = null;
    setState({ status: "signedOut" });
    if (options?.keepUnsent) {
      // The password reset ended every session, this one included: kept for the same officer, as after a 401
      // (user, 2026-11-01).
      endedByServer();
    } else {
      platform().persistent.remove(USER_KEY);
      clearVoiceNumbers();
      clearDrafts();
      clearOutbox();
      clearReadCache();
      clearKeptText();
      clearMemory();
    }
    // `authApi.logout` reads the stored refresh token, so the tokens go only after it has been sent
    // -- and only if no quick sign-in in between has replaced them.
    const end = () => {
      const clear = () => {
        if (getRefreshToken() === refresh) {
          platform().session.remove(ACCESS_TOKEN_KEY);
          platform().secure.remove(REFRESH_TOKEN_KEY);
        }
      };
      if (refresh) void authApi.logout().catch(() => {}).finally(clear);
      else clear();
    };
    if (hasRegisteredDevice()) void unregisterDevice().finally(end);
    else end();
  }, []);

  const setMfaEnabled = useCallback((enabled: boolean) => {
    setState((prev) => {
      if (prev.status !== "signedIn") return prev;
      // Turning it on lifts the server's hold (`mfa_setup_required`); turning it off does not set it — the next 403 does.
      const user = { ...prev.user, mfa_enabled: enabled, mfa_setup_required: enabled ? false : prev.user.mfa_setup_required };
      platform().persistent.set(USER_KEY, JSON.stringify(user));
      return { status: "signedIn", user };
    });
  }, []);

  const setPasswordChangeRequired = useCallback((required: boolean) => {
    setState((prev) => {
      // The password typed at this sign-in is about to be replaced: 「下次用指纹登录？」 must not offer it.
      if (required) held.current = null;
      if (prev.status !== "signedIn" || !!prev.user.password_change_required === required) return prev;
      const user = { ...prev.user, password_change_required: required };
      platform().persistent.set(USER_KEY, JSON.stringify(user));
      return { status: "signedIn", user };
    });
  }, []);

  const setDisplayName = useCallback((name: string) => {
    setState((prev) => {
      if (prev.status !== "signedIn") return prev;
      const user = { ...prev.user, display_name: name };
      platform().persistent.set(USER_KEY, JSON.stringify(user));
      return { status: "signedIn", user };
    });
  }, []);

  // A 403 `password_change_required` from any request (the password aged out while the app was open).
  useEffect(() => {
    onPasswordChangeRequired(() => setPasswordChangeRequired(true));
    return () => onPasswordChangeRequired(null);
  }, [setPasswordChangeRequired]);

  // A 403 `mfa_setup_required`: the role requires two-step verification and it is off (e.g. a hall setting changed
  // while the app was open). The shell then shows only the setup screen.
  useEffect(() => {
    onMfaSetupRequired(() =>
      setState((prev) => {
        if (prev.status !== "signedIn" || prev.user.mfa_setup_required) return prev;
        const user = { ...prev.user, mfa_setup_required: true };
        platform().persistent.set(USER_KEY, JSON.stringify(user));
        return { status: "signedIn", user };
      })
    );
    return () => onMfaSetupRequired(null);
  }, []);

  const value = useMemo<Session>(
    () => ({
      state,
      signIn,
      signInWithCredential,
      heldPassword: () => held.current,
      dropPassword: () => void (held.current = null),
      verifyMfa,
      signOut,
      setMfaEnabled,
      setPasswordChangeRequired,
      setDisplayName,
    }),
    [state, signIn, signInWithCredential, verifyMfa, signOut, setMfaEnabled, setPasswordChangeRequired, setDisplayName]
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession outside SessionProvider");
  return value;
}

/** Whether the signed-in officer holds `code` (the server re-checks; this only hides what would be a 403). */
export function useCan(code: string): boolean {
  const { state } = useSession();
  return state.status === "signedIn" && !!state.user.permissions?.includes(code);
}
