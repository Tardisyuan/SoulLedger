/**
 * Tests for TenantContext session rehydration.
 *
 * The stored user is intentionally cached without `permissions` (see the
 * security comment in TenantContext.tsx), so on every mount the provider
 * must refetch the current permission list from the server. Nothing else
 * in the codebase exercises this path — the RequireButton/RequirePermission/
 * usePermissions tests all mock useTenant() wholesale, which is exactly why
 * they wouldn't catch the list arriving empty and staying empty.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, useQuery, type QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { createTestQueryClient } from "./support/render";
import { PERMISSION_REFRESH_MS, TenantProvider, useTenant } from "@/src/contexts/TenantContext";

import { permApi } from "@soulledger/core/api";
import { getAccessToken, getRefreshToken } from "@soulledger/core/platform";
import { installWebPlatform } from "@/lib/platform/web";

jest.mock("@soulledger/core/api", () => ({
  permApi: {
    myRolePermissions: jest.fn(),
  },
}));

const mockMyRolePermissions = permApi.myRolePermissions as jest.Mock;

const USER_KEY = "soulledger_user";

function seedStoredUser(tenantCode: string | null = "CN_DIYU") {
  localStorage.setItem(
    USER_KEY,
    JSON.stringify({
      user: {
        id: 1,
        username: "judge1",
        display_name: "Judge One",
        email: "judge1@test.com",
        role: "JUDGE",
        tenant: tenantCode === null ? null : { id: 1, code: tenantCode, display_name: tenantCode },
      },
      storedAt: Date.now(),
    })
  );
}

function wrapper({ children }: { children: React.ReactNode }) {
  return createElement(TenantProvider, null, children);
}

describe("TenantContext rehydration", () => {
  beforeEach(() => {
    localStorage.clear();
    mockMyRolePermissions.mockReset();
  });

  it("refetches permissions from the server after rehydrating a stored user", async () => {
    seedStoredUser();
    mockMyRolePermissions.mockResolvedValue({
      data: { role: "JUDGE", permissions: ["soul.read", "judgment.execute"], details: [] },
    });

    const { result } = renderHook(() => useTenant(), { wrapper });

    // Basic user info is restored synchronously; permissions start empty.
    expect(result.current.user?.role).toBe("JUDGE");
    expect(result.current.user?.permissions).toEqual([]);

    // Once the refetch resolves, the real permission list replaces it.
    await waitFor(() => {
      expect(result.current.user?.permissions).toEqual(["soul.read", "judgment.execute"]);
    });

    expect(mockMyRolePermissions).toHaveBeenCalledTimes(1);
  });

  it("takes the server's role over the cached one — a demotion lands immediately", async () => {
    /* 缓存的 envelope 里写着 ADMIN,而服务器说这个人现在是 VIEWER。

       此前 `.then(({ data }) => ...)` **只读 `data.permissions`,把 `role` 丢掉了**。
       role 于是一直是 localStorage 里那个值,而那个 envelope 的 TTL 是 **24 小时**,
       此后没有任何东西修正它。

       为什么这比一个过期的标签严重得多:`usePermissions.hasPermission` 的第一行是
       `if (user?.role === "ADMIN") return true`。一个被降为 VIEWER 的 ADMIN,
       在最长 24 小时内(跨刷新)对**每一个** `<RequirePermission>` 都照样放行。
       后端会 403,所以不泄露数据 —— 用户看到的是一屏 403,而不是「没有这个功能」。 */
    localStorage.setItem(
      USER_KEY,
      JSON.stringify({
        user: {
          id: 1,
          username: "was_admin",
          display_name: "Was Admin",
          email: "a@test.com",
          role: "ADMIN",
          tenant: { id: 1, code: "CN_DIYU", display_name: "CN_DIYU" },
        },
        storedAt: Date.now(),
      })
    );
    mockMyRolePermissions.mockResolvedValue({
      data: { role: "VIEWER", permissions: ["soul.read"], details: [] },
    });

    const { result } = renderHook(() => useTenant(), { wrapper });

    // 挂载那一刻仍是缓存里的值 —— 这一步是对的,UI 不该被网络阻塞。
    expect(result.current.user?.role).toBe("ADMIN");

    await waitFor(() => {
      expect(result.current.user?.role).toBe("VIEWER");
    });
    // 权限列表也要一起更新,否则「role 对了但权限还是旧的」是另一种半吊子状态。
    expect(result.current.user?.permissions).toEqual(["soul.read"]);
  });

  it("keeps the cached role when the server does not send one", async () => {
    /* 反对照。没有它,一个「无条件把 role 设成 data.role」的实现同样满足上面那条,
       而一个省略了该字段的响应会把角色抹成 undefined —— 那会让每一道门都关上,
       看起来像权限系统坏了。 */
    seedStoredUser();
    mockMyRolePermissions.mockResolvedValue({
      data: { permissions: ["soul.read"], details: [] },
    });

    const { result } = renderHook(() => useTenant(), { wrapper });

    await waitFor(() => {
      expect(result.current.user?.permissions).toEqual(["soul.read"]);
    });
    expect(result.current.user?.role).toBe("JUDGE");
  });

  it("leaves the gate closed (empty permissions) if the refetch fails", async () => {
    seedStoredUser();
    mockMyRolePermissions.mockRejectedValue(new Error("network error"));

    const { result } = renderHook(() => useTenant(), { wrapper });

    await waitFor(() => {
      expect(mockMyRolePermissions).toHaveBeenCalledTimes(1);
    });

    // A failed refetch must not fall back to "allow everything".
    expect(result.current.user?.permissions).toEqual([]);
  });

  // 2026-10-30 D3: between the envelope and the server's answer, "no codes" is not "no right".
  it("is not permissionsReady until the refetch answers, then is", async () => {
    seedStoredUser();
    let answer: (_v: unknown) => void = () => {};
    mockMyRolePermissions.mockReturnValue(new Promise((r) => { answer = r; }));

    const { result } = renderHook(() => useTenant(), { wrapper });

    expect(result.current.user?.role).toBe("JUDGE");
    expect(result.current.permissionsReady).toBe(false);
    await act(async () => answer({ data: { role: "JUDGE", permissions: ["soul.read"] } }));
    expect(result.current.permissionsReady).toBe(true);
    expect(result.current.user?.permissions).toEqual(["soul.read"]);
  });

  it("a failed refetch still ends the wait (the refusal shows, the skeleton does not spin forever)", async () => {
    seedStoredUser();
    mockMyRolePermissions.mockRejectedValue(new Error("network error"));

    const { result } = renderHook(() => useTenant(), { wrapper });

    await waitFor(() => expect(result.current.permissionsReady).toBe(true));
    expect(result.current.user?.permissions).toEqual([]);
  });

  it("第六十一批 E2: a failed load-time read says so (permissionsFailed); a retry that answers clears it", async () => {
    seedStoredUser();
    mockMyRolePermissions.mockRejectedValue(new Error("network error"));
    const { result } = renderHook(() => useTenant(), { wrapper });
    await waitFor(() => expect(result.current.permissionsFailed).toBe(true));
    mockMyRolePermissions.mockResolvedValue({ data: { role: "JUDGE", permissions: ["soul.read"], details: [] } });
    act(() => result.current.refreshFromServer?.(true));
    await waitFor(() => expect(result.current.permissionsFailed).toBe(false));
    expect(result.current.user?.permissions).toEqual(["soul.read"]);
  });

  it("a read that answers is never a failure", async () => {
    seedStoredUser();
    mockMyRolePermissions.mockResolvedValue({ data: { role: "JUDGE", permissions: [], details: [] } });
    const { result } = renderHook(() => useTenant(), { wrapper });
    await waitFor(() => expect(result.current.permissionsReady).toBe(true));
    expect(result.current.permissionsFailed).toBe(false);
  });

  it("with no stored user there is nothing to wait for", () => {
    const { result } = renderHook(() => useTenant(), { wrapper });
    expect(result.current.permissionsReady).toBe(true);
  });

  it("an expired envelope is nothing to wait for either", () => {
    localStorage.setItem(USER_KEY, JSON.stringify({ user: { id: 1, role: "JUDGE" }, storedAt: 0 }));
    const { result } = renderHook(() => useTenant(), { wrapper });
    expect(result.current.user).toBeNull();
    expect(result.current.permissionsReady).toBe(true);
  });

  it("signing in (setUser with the login's permissions) is ready at once, even mid-refetch", async () => {
    seedStoredUser();
    mockMyRolePermissions.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useTenant(), { wrapper });
    expect(result.current.permissionsReady).toBe(false);

    act(() => result.current.setUser({ ...result.current.user!, permissions: ["soul.read"] }));
    expect(result.current.permissionsReady).toBe(true);
  });

  it("does not call the API when there is no stored user", () => {
    const { result } = renderHook(() => useTenant(), { wrapper });

    expect(result.current.user).toBeNull();
    expect(mockMyRolePermissions).not.toHaveBeenCalled();
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(mockMyRolePermissions).not.toHaveBeenCalled();
  });
});

// rbac-web M-3 / 待拍板 14:窗口聚焦时重取(30 秒节流),并带回此刻的殿、id、兼任角色。
describe("TenantContext refresh on window focus", () => {
  beforeEach(() => {
    localStorage.clear();
    mockMyRolePermissions.mockReset();
    jest.useFakeTimers({ now: new Date("2026-10-29T00:00:00Z") });
  });
  afterEach(() => jest.useRealTimers());

  it("refetches on focus after 30 s, not before, and takes the server's hall, id and extra roles", async () => {
    seedStoredUser("CN_DIYU");
    mockMyRolePermissions.mockResolvedValue({ data: { role: "JUDGE", permissions: ["soul.read"], details: [] } });
    const { result } = renderHook(() => useTenant(), { wrapper });
    await waitFor(() => expect(result.current.user?.permissions).toEqual(["soul.read"]));
    expect(mockMyRolePermissions).toHaveBeenCalledTimes(1);
    expect(result.current.user?.civilization).toBeUndefined(); // the stored envelope had none; nor did this answer

    act(() => void window.dispatchEvent(new Event("focus")));
    expect(mockMyRolePermissions).toHaveBeenCalledTimes(1); // throttled: the load-time fetch was just now

    mockMyRolePermissions.mockResolvedValue({
      data: {
        role: "JUDGE", permissions: ["soul.read", "dispatch.read"], details: [],
        id: 1, tenant: { code: "EU_HEAVEN_HELL", display_name: "欧洲" }, extra_roles: ["GUARDIAN"],
        civilization: "EUROPEAN",
      },
    });
    act(() => void jest.advanceTimersByTime(30_001));
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(mockMyRolePermissions).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.user?.permissions).toEqual(["soul.read", "dispatch.read"]));
    expect(result.current.tenantCode).toBe("EU_HEAVEN_HELL");
    expect(result.current.user?.extra_roles).toEqual(["GUARDIAN"]);
    expect(result.current.user?.civilization).toBe("EUROPEAN");
  });

  it("a failed focus refetch keeps the last answer instead of closing every gate", async () => {
    seedStoredUser();
    mockMyRolePermissions.mockResolvedValue({ data: { role: "JUDGE", permissions: ["soul.read"], details: [] } });
    const { result } = renderHook(() => useTenant(), { wrapper });
    await waitFor(() => expect(result.current.user?.permissions).toEqual(["soul.read"]));
    mockMyRolePermissions.mockRejectedValue(new Error("offline"));
    act(() => void jest.advanceTimersByTime(30_001));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(mockMyRolePermissions).toHaveBeenCalledTimes(2));
    expect(result.current.user?.permissions).toEqual(["soul.read"]);
    expect(result.current.tenantCode).toBe("CN_DIYU");
    // Not the load-time read: the last answer stands, so no 「权限没读到」 page (第六十一批 E2).
    expect(result.current.permissionsFailed).toBe(false);
  });
});

/**
 * Logout has to revoke the credential the API client actually sends.
 *
 * `logout` cleared `localStorage` and three cookies — and the access token is
 * in NONE of those. It lives in `sessionStorage` (see `lib/platform/web.ts`),
 * which is where `api/client.ts`'s request interceptor reads it from. So after
 * "logging out" the interceptor kept attaching the old Bearer for the rest of
 * its 30-minute life, in the same tab, to every request the next screen made.
 * `tenant_id` stayed too.
 *
 * The real web adapter is installed for this block, not a probe: the claim is
 * about which browser facilities are emptied, and only the adapter knows.
 */
describe("logout clears the session, not just the cookies", () => {
  beforeEach(() => {
    installWebPlatform();
    localStorage.clear();
    sessionStorage.clear();
    mockMyRolePermissions.mockReset();
    mockMyRolePermissions.mockResolvedValue({ data: { role: "JUDGE", permissions: [] } });
  });

  it("the access token and the refresh token are both gone", async () => {
    seedStoredUser();
    sessionStorage.setItem("soulledger_access", "LIVE-BEARER");
    document.cookie = "soulledger_refresh=LIVE-REFRESH; path=/";

    const { result } = renderHook(() => useTenant(), { wrapper });
    await waitFor(() => expect(result.current.user).not.toBeNull());
    // Prove the seed is readable through the port before asserting its absence,
    // or the assertions below would pass against a store nothing ever filled.
    expect(getAccessToken()).toBe("LIVE-BEARER");
    expect(getRefreshToken()).toBe("LIVE-REFRESH");

    act(() => result.current.logout());

    expect(result.current.user).toBeNull();
    expect(getAccessToken()).toBeNull();
    // The raw facility as well as the port: the port could be re-pointed.
    expect(sessionStorage.getItem("soulledger_access")).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(document.cookie).not.toContain("soulledger_refresh=LIVE-REFRESH");
    expect(localStorage.getItem(USER_KEY)).toBeNull();
  });
});

describe("one identity, one query cache", () => {
  const answer = (over: Record<string, unknown> = {}) => ({
    data: { id: 1, role: "JUDGE", permissions: ["soul.read", "judgment.read"], tenant: { id: 1, code: "CN_DIYU", display_name: "CN_DIYU" }, ...over },
  });
  let client: QueryClient;
  const fetchOpen = jest.fn();
  let now: jest.SpyInstance;

  /** Signed in, permissions read, one query on screen (`open`) and one left behind by another page (`left`). */
  async function mount() {
    seedStoredUser();
    client = createTestQueryClient({ queries: { staleTime: Infinity } });
    const { result } = renderHook(
      () => {
        const tenant = useTenant();
        const open = useQuery({ queryKey: ["open"], queryFn: fetchOpen, enabled: !!tenant.user });
        return { ...tenant, open: open.data };
      },
      {
        wrapper: ({ children }: { children: React.ReactNode }) =>
          createElement(QueryClientProvider, { client }, createElement(TenantProvider, null, children)),
      },
    );
    await waitFor(() => expect(result.current.user?.permissions).toHaveLength(2));
    await waitFor(() => expect(result.current.open).toBe("rows 1"));
    client.setQueryData(["left"], "rows");
    return result;
  }
  const focusAgain = async (calls: number) => {
    now.mockReturnValue(Date.now() + PERMISSION_REFRESH_MS + 1);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mockMyRolePermissions).toHaveBeenCalledTimes(calls);
  };

  beforeEach(() => {
    installWebPlatform();
    localStorage.clear();
    now = jest.spyOn(Date, "now").mockReturnValue(Date.now());
    let n = 0;
    fetchOpen.mockReset().mockImplementation(async () => `rows ${++n}`);
    mockMyRolePermissions.mockReset().mockResolvedValue(answer());
  });
  afterEach(() => now.mockRestore());

  it("keeps the same user object, and the cache, when a focus brings the same answer", async () => {
    const result = await mount();
    const before = result.current.user;
    mockMyRolePermissions.mockResolvedValue(answer({ permissions: ["judgment.read", "soul.read"] })); // order is not a change
    await focusAgain(2);
    expect(result.current.user).toBe(before);
    expect(client.getQueryData(["left"])).toBe("rows");
    expect(fetchOpen).toHaveBeenCalledTimes(1);
  });

  it("signing out empties the cache and this user's notes naming souls, without asking again", async () => {
    const result = await mount();
    localStorage.setItem("soulledger.search.recent.1", "[1]");
    localStorage.setItem("soulledger_last_open_case:1", "{}");
    localStorage.setItem("soulledger.reject.recent.1", '["证词不一"]');
    localStorage.setItem("soulledger_last_open_case:2", "{}");
    act(() => result.current.logout());
    await act(async () => {});
    expect(client.getQueryData(["left"])).toBeUndefined();
    expect(client.getQueryData(["open"])).toBeUndefined();
    expect(fetchOpen).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("soulledger.search.recent.1")).toBeNull();
    expect(localStorage.getItem("soulledger_last_open_case:1")).toBeNull();
    expect(localStorage.getItem("soulledger.reject.recent.1")).toBeNull();
    expect(localStorage.getItem("soulledger_last_open_case:2")).toBe("{}"); // somebody else's
  });

  it.each([
    ["hall", { tenant: { id: 2, code: "EG_DUAT", display_name: "EG_DUAT" } }],
    ["role", { role: "VIEWER" }],
    ["extra role", { extra_roles: ["CLERK"] }],
    ["civilization", { civilization: "EGYPTIAN" }],
    ["permissions", { permissions: ["soul.read"] }],
  ])("another %s drops what is cached and re-asks what is on screen", async (_what, change) => {
    const result = await mount();
    mockMyRolePermissions.mockResolvedValue(answer(change));
    await focusAgain(2);
    await waitFor(() => expect(result.current.open).toBe("rows 2"));
    expect(client.getQueryData(["left"])).toBeUndefined();
    expect(fetchOpen).toHaveBeenCalledTimes(2);
  });
});
