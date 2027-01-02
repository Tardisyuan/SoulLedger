"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useEffect,
  type ReactNode,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { permApi } from "@soulledger/core/api";
import { onMfaSetupRequired, onPasswordChangeRequired } from "@soulledger/core/api/client";
import type { UserRole } from "@soulledger/core/api";
import {
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  platform,
} from "@soulledger/core/platform";
import { civSkinOf } from "@/src/lib/civSkin";
import { readStoredJson, removeStored, writeStored } from "@/src/lib/browserStorage";
import { forgetLastOpenCase } from "@/src/lib/lastOpenCase";
import { forgetRecent } from "@/src/lib/recentOpened";
import { forgetReasons } from "@/src/lib/recentRejectReasons";
import { clearReturnTo } from "@/src/lib/returnTo";
import { onSessionMessage } from "@/src/lib/sessionChannel";
import { prefersReducedMotion } from "@/lib/motion";

export { civSkinOf };

// ── Types ────────────────────────────────────────────────────────────

export interface TenantInfo {
  /**
   * Optional: the login response's `user.tenant` is built by
   * UserWithTenantSerializer.get_tenant (backend/apps/authentication/
   * serializers.py:53) and carries only `code` and `display_name`. Nothing
   * reads the id off an AuthUser; the /users/ payload, which does include it,
   * is a different type (lib/api/users.ts).
   */
  id?: number;
  code: string;
  display_name: string;
  /** `LoginTenantRefSerializer`(登录与 `/auth/profile/`):匾的文明与 1–2 个印文,空 = 文明默认。
   *  可选:24 小时内缓存的旧用户信封里没有这两项。 */
  civilization?: string;
  seal_glyphs?: string[];
  /** 殿名,按界面语言(`Tenant.hall_names`,第四十五批页头的地府记号读它)。旧的缓存信封里没有。 */
  hall_names?: Record<string, string>;
  /** false = 本殿已停用(`HallInactiveBanner`)。旧的缓存信封里没有,读作在用。 */
  is_active?: boolean;
}

// Permissions stored separately in memory only (not localStorage) for security
export interface AuthUser {
  id: number;
  username: string;
  display_name: string;
  email: string;
  /**
   * The shared `UserRole`, not a fourth spelling of it.
   *
   * This line used to inline `"ADMIN" | "JUDGE" | "GUARDIAN" | "VIEWER"` — a
   * third copy of the role list in the frontend, and like the other two it was
   * missing MODERATOR. It was found by widening `UserRole` in
   * `@soulledger/core/api` to the five members the backend actually has: `tsc`
   * then refused `LoginUser` and the profile payload here, which is the copy
   * announcing itself.
   */
  role: UserRole;
  tenant: TenantInfo | null;
  /** 文明 ADMIN(无殿 ADMIN)管的文明;别人为 null。登录应答带回(只读)。旧的缓存信封里没有 —— 那时 `ownsHall` 只认自己那一殿。 */
  civilization?: string | null;
  permissions: string[];
  /** 两步验证(A12)。Both optional: a pre-A12 cached envelope has neither, and absent reads as "no banner". */
  mfa_enabled?: boolean;
  mfa_required?: boolean;
  /** 首次登录 / 管理员重置 / 密码超期:除改密码外的接口 403,`AppLayout` 把人带去个人中心改密码。 */
  password_change_required?: boolean;
  /** 兼任的角色(`GET /perm/role-permissions/` 带回)。侧栏缓存键含它:兼了角色,菜单跟着变。 */
  extra_roles?: string[];
  /** 角色要求两步验证而没开(2026-10-29 服务端强制):除设置两步验证 / 退出 / 读自己外的接口 403,`AppLayout` 把人带去个人中心开启。 */
  mfa_setup_required?: boolean;
}

// Safe subset persisted to localStorage (no permissions)
type CachedUser = Omit<AuthUser, "permissions"> & { permissions?: never };

interface CachedUserEnvelope {
  user: CachedUser;
  storedAt: number;
}

const USER_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

interface TenantContextValue {
  user: AuthUser | null;
  tenantCode: string | null;
  /**
   * The only role boolean left, and the only one that ever had a reader.
   *
   * `isJudge` / `isGuardian` / `isViewer` sat beside it from the start with
   * **zero** consumers anywhere in `app/`, `src/`, `components/`, `lib/` or
   * `e2e/` — measured over every git-tracked source file with comments
   * stripped first, because the comments in this repo name the symbols they
   * discuss and defeat a plain grep. The only mentions were in
   * `usePermissions.test.ts`, which builds its own context object and would
   * have kept passing if the provider had never set them.
   *
   * Three booleans nobody reads are not free: each one is a public promise
   * that `role` can be asked about here, which is the invitation that put a
   * second `role === "ADMIN"` in `src/hooks/usePermissions.ts`.
   *
   * `isAdmin` is gone from here too. Its one production reader,
   * `src/components/menus/MenuFormModal.tsx:55`, was asking an authorization
   * question, and `usePermissions` already answers it — `hasPermission`
   * short-circuits on the same rule, so that module has to know it regardless.
   * There is now exactly one derivation of "admin" in the app instead of two.
   * Do not add a role boolean back here: ask `usePermissions`.
   */
  setUser: (user: AuthUser | null) => void;
  /**
   * 刷新页面时，本地信封先把人恢复出来、权限清空，再去服务端取 —— 这段时间里「没有权限码」
   * 不等于「无权」。`false` 只在这段时间里成立(取到或取失败都转 `true`);登录、退出、没登录都是 `true`。
   * `hasPermission` 不看它(门照旧关着);是否画拒绝页的那几处看它，未就绪时画骨架。
   * 可选:测试里手搓的 context 没有这一项，读作已就绪。
   */
  permissionsReady?: boolean;
  /**
   * 整页加载时那一次没读到权限(第六十一批 E2):门照旧关着,但拒绝页换成「权限没读到」整页 ——
   * 不是「没有权限」。只在加载那一次失败时为真(聚焦时那一次失败保留上一份答案,不算);重取成功即为假。
   */
  permissionsFailed?: boolean;
  logout: () => void;
  /** Re-read this user's permissions, role and hall from the server (focus, and the server's
   *  `permission.refreshed` push after a demotion or a grant change — decision 10).
   *  `initial`: the load-time read (permissions emptied first) — its failure is `permissionsFailed`. */
  refreshFromServer?: (initial?: boolean) => void;
}

// ── Constants ────────────────────────────────────────────────────────

const USER_KEY = "soulledger_user";
/** 窗口聚焦重取权限的最短间隔。 */
export const PERMISSION_REFRESH_MS = 30_000;

/** What decides which rows the server answers with: another value means every cached answer is someone else's. */
const identityOf = (u: AuthUser) =>
  JSON.stringify([u.id, u.tenant?.code ?? null, u.civilization ?? null, u.role, [...(u.extra_roles ?? [])].sort()]);
const permissionsOf = (u: AuthUser) => JSON.stringify([...u.permissions].sort());

// ── Context ──────────────────────────────────────────────────────────

const TenantContext = createContext<TenantContextValue>({
  user: null,
  tenantCode: null,
  setUser: () => {},
  permissionsReady: true,
  logout: () => {},
});

export function TenantProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<AuthUser | null>(null);
  // 挂载后读本地信封之前也算「未就绪」:那一拍里 user 还是 null,不能据此画拒绝页。
  const [permissionsReady, setPermissionsReady] = useState(false);
  const [permissionsFailed, setPermissionsFailed] = useState(false);
  const tenantCode = user?.tenant?.code ?? null;

  // 文明皮(规范 v2 §三):<html data-civ="cn|eu|eg|gr|neutral">,globals.css 据此只换
  // 匾色 `--color-main`。前缀取自 CIVILIZATION_SHORT_CODES(由租户代码推出,不另写一份);
  // 没登录、或租户代码不属于四个文明时是 neutral(登录前的中性皮)。
  const civ = civSkinOf(tenantCode);
  // v4:换文明时光、印与主视觉一起过渡 —— 把改写包进 View Transitions(globals.css 给 320ms 交叉淡化,令牌 slow)。
  // 第一次写(加载、登录前的中性皮)不过渡;浏览器不支持或要求减少动态效果时直接换。
  // 登录与登出(一边是 neutral)也不过渡:那不是换文明，后面紧跟着换页。此前登录时这里拍下落地页 / 登录页的快照，
  // 在演示的入场印上面叠着淡出 360ms —— 新页面已经在下面了，旧画面还压在上面。
  useEffect(() => {
    const root = document.documentElement;
    const previous = root.dataset.civ;
    const apply = () => {
      root.dataset.civ = civ;
    };
    const doc = document as Document & { startViewTransition?: (update: () => void) => unknown };
    // `data-civ-change="covered"`:有别的东西正盖着这次换文明(演示的入场印),它自己等新页面就绪再收;这里再淡化
    // 只会把旧页面冻成快照叠在它上面。
    const covered = root.dataset.civChange === "covered";
    const switching = previous && previous !== "neutral" && civ !== "neutral" && previous !== civ && !covered;
    if (switching && typeof doc.startViewTransition === "function" && !prefersReducedMotion()) {
      doc.startViewTransition(apply);
    } else {
      apply();
    }
  }, [civ]);

  // Any 403 `password_change_required` (the password aged out mid-session, an administrator reset it) flips the flag;
  // `AppLayout` then routes to the profile page.
  useEffect(() => {
    onPasswordChangeRequired(() =>
      setUserState((prev) => (prev && !prev.password_change_required ? { ...prev, password_change_required: true } : prev))
    );
    return () => onPasswordChangeRequired(null);
  }, []);

  /**
   * 重取本人的权限、角色与身份(`GET /perm/role-permissions/`):整页加载时一次,之后窗口聚焦时再一次,
   * 两次之间至少隔 `PERMISSION_REFRESH_MS`(rbac-web M-3 / 待拍板 14)。此前只在加载时取,管理员改了授权、
   * 调了殿,对方要自己刷新页面;`tenant` / `id` 更是只来自 24 小时的本地信封,前端的「本殿」判断最长按旧殿算。
   * 失败时什么也不改:加载时那一次之前权限已清空(门关着,不猜开),聚焦时那一次保留上一份答案。
   */
  const lastRefresh = useRef(0);
  const refreshFromServer = useCallback((initial = false) => {
    lastRefresh.current = Date.now();
    permApi
      .myRolePermissions()
      .then(({ data }) => {
        setPermissionsFailed(false);
        setUserState((prev) => {
          if (!prev) return prev;
          const next: AuthUser = {
            ...prev,
            permissions: data?.permissions ?? [],
            // The role comes back in the same response and used to be
            // **dropped on the floor** — only `data.permissions` was
            // read. `role` therefore stayed whatever the localStorage
            // envelope said, and that envelope has a 24-hour TTL with
            // nothing else correcting it.
            //
            // That matters more than a stale label, because
            // `usePermissions.hasPermission` opens with
            // `if (user?.role === "ADMIN") return true`. An ADMIN
            // demoted to VIEWER kept sailing through **every**
            // `<RequirePermission>` in the app for up to 24 hours,
            // across reloads. The backend answers 403, so nothing is
            // leaked — what the user gets is a screenful of 403s
            // instead of a UI that simply does not offer the feature.
            //
            // `?? prev.role`: on the one hand a server that omits the
            // field must not blank the role; on the other, when it
            // does send one, the server's answer wins.
            role: (data?.role as AuthUser["role"]) ?? prev.role,
            // 同一个应答带回此刻的身份;老后端没有这几项时保留原值。
            id: data?.id ?? prev.id,
            tenant: data?.tenant !== undefined ? data.tenant : prev.tenant,
            extra_roles: data?.extra_roles ?? prev.extra_roles,
            // 文明 ADMIN 的文明(`ownsHall` 读它):旧信封里没有时也从这里补上,不必重新登录。
            civilization: data?.civilization !== undefined ? data.civilization : prev.civilization,
          };
          // Same answer, same object: a new one on every window focus re-ran every effect keyed on `user`.
          const rest = (u: AuthUser) => JSON.stringify({ ...u, permissions: [] });
          return permissionsOf(next) === permissionsOf(prev) && rest(next) === rest(prev) ? prev : next;
        });
      })
      .catch(() => {
        // Leave permissions as they are — on load they were just emptied (gates closed, not guessed open).
        // 加载时那一次:说「没读到」,不让拒绝页冒充「没有权限」(第六十一批 E2)。
        if (initial) setPermissionsFailed(true);
      })
      // 取到或取失败都算就绪:失败时门关着、拒绝页照画，不让骨架一直转。
      .finally(() => setPermissionsReady(true));
  }, []);

  // 窗口聚焦时重取(节流)。没登录不取。
  const signedIn = user !== null;
  useEffect(() => {
    if (!signedIn) return;
    const onFocus = () => {
      if (Date.now() - lastRefresh.current < PERMISSION_REFRESH_MS) return;
      refreshFromServer();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [signedIn, refreshFromServer]);

  // A 403 `mfa_setup_required` (the role requires two-step verification and it is off) flips this flag the same way.
  useEffect(() => {
    onMfaSetupRequired(() =>
      setUserState((prev) => (prev && !prev.mfa_setup_required ? { ...prev, mfa_setup_required: true } : prev))
    );
    return () => onMfaSetupRequired(null);
  }, []);

  // Hydrate from localStorage on mount (client-only)
  // Permissions are NOT loaded from localStorage for security - they must be fetched from server
  useEffect(() => {
    let refreshing = false;
    try {
      const envelope = readStoredJson("local", USER_KEY) as CachedUserEnvelope | null;
      if (envelope) {
        // Expire stale cache
        if (Date.now() - envelope.storedAt > USER_TTL_MS) {
          removeStored("local", USER_KEY);
          return;
        }
        // Restore basic user info immediately so the UI isn't blocked on the
        // network, then refetch permissions from the server. We deliberately
        // do NOT cache permissions ourselves (in localStorage or otherwise)
        // and re-fetch on every rehydration instead: a cached list would go
        // stale the moment an admin changes this user's role in another tab,
        // and a stale "yes" is worse than a momentary "no". If the fetch
        // fails, permissions stay empty rather than guessed.
        setUserState({ ...envelope.user, permissions: [] });
        refreshing = true;
        refreshFromServer(true);
      }
    } catch {
      // ignore
    } finally {
      // 没有信封(或已过期、读坏了)就没有要等的权限;有就等 refreshFromServer 收尾。
      if (!refreshing) setPermissionsReady(true);
    }
  }, [refreshFromServer]);

  /**
   * The query cache belongs to one identity. In an effect, not in `logout`: by now every page has re-rendered without
   * its user, so dropping the entries does not make a still-mounted query ask again with no token.
   * - signed out: everything goes (`clear` also cancels what is in flight), with this browser's notes naming souls;
   * - another person, hall, civilization or role: every entry is reset, and the ones on screen are asked again.
   *   `resetQueries`, not `clear`: a mounted query keeps showing its removed entry until something re-renders it;
   * - other permissions: unseen entries go and the ones on screen are re-asked in place, so an administrator editing
   *   a role does not blank the form somebody is typing in.
   * `permissionsReady`: the empty permissions between the stored envelope and the server's answer are not a change.
   */
  const queryClient = useContext(QueryClientContext);
  const cachedFor = useRef<AuthUser | null>(null);
  useEffect(() => {
    if (user && !permissionsReady) return;
    const before = cachedFor.current;
    cachedFor.current = user;
    if (!before || before === user) return;
    if (!user) {
      queryClient?.clear();
      forgetRecent(before.id);
      forgetLastOpenCase(before.id);
      forgetReasons(before.id);
    } else if (identityOf(before) !== identityOf(user)) {
      void queryClient?.resetQueries();
    } else if (permissionsOf(before) !== permissionsOf(user)) {
      queryClient?.removeQueries({ type: "inactive" });
      void queryClient?.invalidateQueries();
    }
  }, [user, permissionsReady, queryClient]);

  const setUser = useCallback((u: AuthUser | null) => {
    setUserState(u);
    // 登录带回的就是完整权限;退出后也没有要等的。
    setPermissionsReady(true);
    if (u) {
      // Store only safe user fields to localStorage, NOT permissions
      const { permissions: _ignored, ...safeUser } = u;
      const envelope: CachedUserEnvelope = { user: safeUser, storedAt: Date.now() };
      writeStored("local", USER_KEY, JSON.stringify(envelope));
    } else {
      removeStored("local", USER_KEY);
    }
  }, []);

  /**
   * Through the platform ports, and each store by name.
   *
   * This used to clear `localStorage` and three cookies by hand — and the
   * access token is in none of those. It lives in the **session** store
   * (`sessionStorage` on web, see `lib/platform/web.ts`), which is exactly
   * where `api/client.ts`'s request interceptor reads it from. So "logout"
   * left the old Bearer on every request the next screen made, for the rest
   * of the token's 30 minutes, in the same tab (FL-02). The cookie it did
   * clear, `soulledger_access`, is the legacy 24-hour one that
   * `rotateRefreshToken` stopped writing — worth removing, but not the token.
   *
   * The same knowledge — which facility each token lives in — was held here
   * and in the login page as a second and third copy of what the adapter
   * knows (FL-10). Both now call the ports; `accessTokenNeverBecomesACookie`
   * pins that no code in the frontend trees spells the token names at all.
   */
  const logout = useCallback(() => {
    setUser(null);
    const host = platform();
    host.session.remove(ACCESS_TOKEN_KEY);
    // The legacy cookie copy and the `soulledger_user` cookie from before the
    // cache moved to localStorage. `persistent.remove` clears both facilities.
    host.persistent.remove(ACCESS_TOKEN_KEY);
    host.persistent.remove(USER_KEY);
    host.secure.remove(REFRESH_TOKEN_KEY);
    // A page remembered for "back after sign-in" is this operator's, not the next one's (W1).
    clearReturnTo();
    // The remembered account (W3) stays: after sign-out the sign-in page still shows its card and asks only for the
    // password; 「换一个账号」 there is what forgets it (Design 第五十二批 F4).
  }, [setUser]);

  /**
   * Another tab of this browser signed out or in (W4, `src/lib/sessionChannel.ts`). Signed out: this tab's
   * own copy of the session (the access token is per tab) goes too, and it leaves for /login unless it is
   * already on the way in or on the farewell page. Signed in: this tab's old access token would keep the
   * previous session alive here for up to 30 minutes, so it is dropped and the page reloads — the refresh
   * cookie, which the other tab just replaced, brings in the new one. The sender never hears its own message.
   */
  useEffect(
    () =>
      onSessionMessage((message) => {
        const path = window.location.pathname;
        if (message === "signed-in") {
          platform().session.remove(ACCESS_TOKEN_KEY);
          window.location.reload();
          return;
        }
        logout();
        if (path === "/login" || path.startsWith("/login/") || path === "/goodbye") return;
        window.location.assign("/login");
      }),
    [logout]
  );

  const value = useMemo(
    () => ({
      user,
      tenantCode,
      setUser,
      permissionsReady,
      permissionsFailed,
      logout,
      refreshFromServer,
    }),
    // `tenantCode` is derived from `user` and cannot move without it; it is
    // listed because it is read here, not because it adds a trigger.
    [user, tenantCode, setUser, permissionsReady, permissionsFailed, logout, refreshFromServer]
  );

  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
}

export const useTenant = () => useContext(TenantContext);
