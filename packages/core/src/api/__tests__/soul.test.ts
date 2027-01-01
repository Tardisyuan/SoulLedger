/**
 * The soul client's session rules, driven through the REAL interceptors with a
 * stubbed transport (axios `adapter`), not a mocked axios — a mock of axios
 * would be a test of the mock.
 */
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  configurePlatform,
  resetPlatform,
  type KeyValueStore,
} from "../../platform/index";
import {
  clearSoulTokens,
  isMfaRequired,
  onSoulPasswordChangeRequired,
  passwordResetAttemptsLeft,
  passwordResetErrorMessage,
  passwordResetRetryAfter,
  soulApi,
  soulDeviceLoginFailure,
  soulErrorMessage,
  soulHttp,
  soulMfaFailure,
  storeSoulTokens,
  takeSessionEndCode,
} from "../soul";

function memoryStore(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: (k) => data.get(k) ?? null,
    set: (k, v) => void data.set(k, v),
    remove: (k) => void data.delete(k),
  };
}

type Reply = { status: number; data?: unknown } | "offline";
let session: ReturnType<typeof memoryStore>;
let persistent: ReturnType<typeof memoryStore>;
let secure: ReturnType<typeof memoryStore>;
let onUnauthorized: ReturnType<typeof vi.fn<() => void>>;
let calls: { url: string; auth: string | undefined; body: unknown }[];

function script(routes: Record<string, Reply[]>) {
  soulHttp.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const url = config.url ?? "";
    calls.push({
      url,
      auth: config.headers?.Authorization as string | undefined,
      body: config.data ? JSON.parse(config.data as string) : undefined,
    });
    const reply = routes[url]?.shift();
    if (!reply) throw new Error(`unscripted request: ${url}`);
    if (reply === "offline") {
      throw new AxiosError("Network Error", "ERR_NETWORK", config);
    }
    const response = { status: reply.status, data: reply.data, headers: {}, config, statusText: "" } as AxiosResponse;
    if (reply.status >= 400) {
      throw new AxiosError("fail", "ERR_BAD_RESPONSE", config, null, response);
    }
    return response;
  };
}

beforeEach(() => {
  session = memoryStore();
  persistent = memoryStore();
  secure = memoryStore();
  onUnauthorized = vi.fn<() => void>();
  calls = [];
  configurePlatform({
    session,
    persistent,
    secure,
    onUnauthorized,
    onSessionSuspend: () => () => {},
    onSessionResume: () => () => {},
    notify: () => {},
    baseUrl: "http://api.test/api/v1",
  });
});

afterEach(() => {
  resetPlatform();
});

describe("token storage", () => {
  it("puts the refresh token in secure and the access token in session — never in persistent", () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    expect(secure.data.get(REFRESH_TOKEN_KEY)).toBe("R1");
    expect(session.data.get(ACCESS_TOKEN_KEY)).toBe("A1");
    expect([...persistent.data.values()]).toEqual([]);
  });

  it("clears both stores", () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    clearSoulTokens();
    expect(secure.data.size + session.data.size).toBe(0);
  });
});

describe("401 handling", () => {
  it("refreshes through /soul-auth/refresh/ once, stores the rotated pair, and replays", async () => {
    storeSoulTokens({ access: "old", refresh: "R1" });
    script({
      "/me/": [{ status: 401 }, { status: 200, data: { soul_code: "S" } }],
      "/soul-auth/refresh/": [{ status: 200, data: { access: "new", refresh: "R2" } }],
    });
    const me = await soulApi.me();
    expect(me).toEqual({ soul_code: "S" });
    expect(calls.map((c) => c.url)).toEqual(["/me/", "/soul-auth/refresh/", "/me/"]);
    expect(calls[1].body).toEqual({ refresh: "R1" });
    expect(calls[2].auth).toBe("Bearer new");
    expect(secure.data.get(REFRESH_TOKEN_KEY)).toBe("R2");
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("ends the session when the server refuses the refresh", async () => {
    storeSoulTokens({ access: "old", refresh: "R1" });
    script({
      "/me/life/": [{ status: 401 }],
      "/soul-auth/refresh/": [{ status: 401, data: { code: "token_not_valid" } }],
    });
    await expect(soulApi.life()).rejects.toBeTruthy();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(secure.data.has(REFRESH_TOKEN_KEY)).toBe(false);
    expect(session.data.has(ACCESS_TOKEN_KEY)).toBe(false);
  });

  it("keeps why the life ended for the sign-in page, once; an ordinary expiry leaves nothing", async () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    script({
      "/me/": [{ status: 401 }, { status: 401 }],
      "/soul-auth/refresh/": [{ status: 401, data: { code: "account_reincarnated" } }, { status: 401, data: { code: "token_not_valid" } }],
    });
    await expect(soulApi.me()).rejects.toBeDefined();
    expect(takeSessionEndCode()).toBe("account_reincarnated");
    expect(takeSessionEndCode()).toBeNull();

    storeSoulTokens({ access: "A1", refresh: "R1" });
    await expect(soulApi.me()).rejects.toBeDefined();
    expect(takeSessionEndCode()).toBeNull();
  });

  it("ends the session when there is no refresh token at all", async () => {
    script({ "/me/": [{ status: 401 }] });
    await expect(soulApi.me()).rejects.toBeTruthy();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("keeps the session when the refresh never reached the server (offline)", async () => {
    storeSoulTokens({ access: "old", refresh: "R1" });
    script({ "/me/": [{ status: 401 }], "/soul-auth/refresh/": ["offline"] });
    const error = await soulApi.me().catch((e) => e);
    expect(soulErrorMessage(error).key).toBe("soul_app.errors.network");
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(secure.data.get(REFRESH_TOKEN_KEY)).toBe("R1");
  });

  it.each([502, 503, 429])("keeps the session when the server is restarting (%i)", async (status) => {
    storeSoulTokens({ access: "old", refresh: "R1" });
    script({ "/me/": [{ status: 401 }], "/soul-auth/refresh/": [{ status }] });
    await expect(soulApi.me()).rejects.toBeTruthy();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(secure.data.get(REFRESH_TOKEN_KEY)).toBe("R1");
  });

  it("does not refresh-and-replay a failed login", async () => {
    storeSoulTokens({ access: "old", refresh: "R1" });
    script({ "/soul-auth/login/": [{ status: 401, data: { code: "invalid_credentials" } }] });
    const error = await soulApi.login("X", "bad").catch((e) => e);
    expect(calls.map((c) => c.url)).toEqual(["/soul-auth/login/"]);
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(soulErrorMessage(error).key).toBe("soul_app.errors.invalid_credentials");
  });
});

describe("403 password_change_required", () => {
  it("tells subscribers, and only for that code", async () => {
    const handler = vi.fn();
    const off = onSoulPasswordChangeRequired(handler);
    script({
      "/me/": [
        { status: 403, data: { code: "password_change_required" } },
        { status: 403, data: { code: "initial_password_expired" } },
      ],
    });
    await soulApi.me().catch(() => {});
    expect(handler).toHaveBeenCalledTimes(1);
    await soulApi.me().catch(() => {});
    expect(handler).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).not.toHaveBeenCalled();
    off();
  });
});

describe("soulErrorMessage", () => {
  function httpError(status: number, data?: unknown) {
    return new AxiosError("x", "ERR", undefined, null, { status, data } as AxiosResponse);
  }

  it.each([
    ["invalid_credentials", 401],
    ["rate_limited", 429],
    ["weak_password", 400],
    ["cooldown", 409],
    ["appeal_used", 409],
    ["past_life_read_only", 403],
  ])("maps %s to its own key", (code, status) => {
    expect(soulErrorMessage(httpError(status, { code }))).toEqual({ key: `soul_app.errors.${code}` });
  });

  it("does not swallow an unmapped code: it travels as a parameter", () => {
    expect(soulErrorMessage(httpError(409, { code: "brand_new_rule" }))).toEqual({
      key: "soul_app.errors.unknown",
      params: { code: "brand_new_rule" },
    });
    expect(soulErrorMessage(httpError(500))).toEqual({
      key: "soul_app.errors.unknown",
      params: { code: "500" },
    });
  });

  it("separates DRF field validation from a coded 400", () => {
    expect(soulErrorMessage(httpError(400, { code: "invalid", errors: [{ field: "soul_code", code: "invalid", detail: "required" }] })).key).toBe(
      "soul_app.errors.validation"
    );
  });

  it("does not call a programming error a network failure", () => {
    expect(soulErrorMessage(new TypeError("boom")).key).toBe("soul_app.errors.unknown");
  });

  it("carries the short request id of the failed call, and nothing when the call had none", () => {
    const stamped = new AxiosError("x", "ERR", undefined, null, {
      status: 500, data: {}, headers: { "x-request-id": "0123456789abcdef0123456789abcdef" },
    } as unknown as AxiosResponse);
    expect(soulErrorMessage(stamped)).toEqual({ key: "soul_app.errors.unknown", params: { code: "500" }, requestId: "01234567" });
    expect("requestId" in soulErrorMessage(httpError(500))).toBe(false);
  });
});

describe("password reset (「忘记密码」)", () => {
  function httpError(status: number, data?: unknown) {
    return new AxiosError("x", "ERR", undefined, null, { status, data } as AxiosResponse);
  }

  it("posts step 1 and step 2 to the auth endpoints, signed out, and hands back only {detail}", async () => {
    script({
      "/auth/reset-password/": [{ status: 200, data: { detail: "sent" } }],
      "/auth/set-new-password/": [{ status: 200, data: { detail: "done" } }],
    });
    await expect(soulApi.requestPasswordReset("soul@example.com")).resolves.toEqual({ detail: "sent" });
    const body = { email: "soul@example.com", code: "123456", new_password: "new-password-1" };
    await expect(soulApi.setNewPassword(body)).resolves.toEqual({ detail: "done" });
    expect(calls).toEqual([
      { url: "/auth/reset-password/", auth: undefined, body: { email: "soul@example.com" } },
      { url: "/auth/set-new-password/", auth: undefined, body },
    ]);
    // A reset is not a sign-in: nothing was stored.
    expect(session.data.size + secure.data.size + persistent.data.size).toBe(0);
  });

  it.each<[string, unknown, string]>([
    ["expired", httpError(400, { detail: "x", code: "reset_code_expired" }), "soul_app.forgot_password.err_expired_title"],
    ["wrong", httpError(400, { detail: "x", code: "reset_code_wrong" }), "soul_app.forgot_password.err_wrong_title"],
    ["validator refusal", httpError(400, { detail: "x", code: "weak_password" }), "soul_app.errors.weak_password"],
    ["new_password field", httpError(400, { code: "invalid", errors: [{ field: "new_password", code: "invalid", detail: "too short" }] }), "soul_app.errors.weak_password"],
    // DRF's field error on `code` is a LIST — not a refusal code.
    ["code field", httpError(400, { code: "invalid", errors: [{ field: "code", code: "invalid", detail: "验证码必须是6位数字" }] }), "soul_app.forgot_password.err_wrong_title"],
    ["email field", httpError(400, { code: "invalid", errors: [{ field: "email", code: "invalid", detail: "bad" }] }), "soul_app.errors.validation"],
    ["too many tries", httpError(429, { detail: "x", code: "reset_code_attempts_exceeded" }), "soul_app.forgot_password.err_exhausted_title"],
    ["throttled", httpError(429, { detail: "x", code: "rate_limited", retry_after: 30 }), "soul_app.errors.rate_limited"],
    ["no soul account", httpError(404, { detail: "x", code: "no_soul_account" }), "soul_app.forgot_password.ask_hall"],
    ["two accounts", httpError(409, { detail: "x", code: "ambiguous_email" }), "soul_app.forgot_password.ask_hall"],
    ["offline", new AxiosError("Network Error", "ERR_NETWORK"), "soul_app.errors.network"],
  ])("classifies %s by its code", (_, error, key) => {
    expect(passwordResetErrorMessage(error).key).toBe(key);
  });

  it("never reads the sentence: the same sentence under different codes classifies differently", () => {
    // The sentence the App used to match, now carried beside a different code.
    const sentence = "验证码错误";
    expect(passwordResetErrorMessage(httpError(400, { error: sentence, code: "reset_code_expired" })).key).toBe(
      "soul_app.forgot_password.err_expired_title"
    );
    expect(passwordResetErrorMessage(httpError(400, { error: sentence, code: "weak_password" })).key).toBe(
      "soul_app.errors.weak_password"
    );
    // And a bare `{error}` with no code is not guessed at from its words.
    expect(passwordResetErrorMessage(httpError(400, { error: sentence })).key).toBe("soul_app.errors.validation");
  });

  it("does not swallow an unexpected status or an unmapped code", () => {
    expect(passwordResetErrorMessage(httpError(500))).toEqual({ key: "soul_app.errors.unknown", params: { code: "500" } });
    expect(passwordResetErrorMessage(httpError(400, { detail: "x", code: "brand_new" }))).toEqual({
      key: "soul_app.errors.unknown",
      params: { code: "brand_new" },
    });
  });

  it("reads retry_after only when it is a positive number", () => {
    expect(passwordResetRetryAfter(httpError(429, { detail: "x", code: "rate_limited", retry_after: 42 }))).toBe(42);
    expect(passwordResetRetryAfter(httpError(429, { detail: "x", code: "reset_code_attempts_exceeded" }))).toBeNull();
    expect(passwordResetRetryAfter(httpError(429, { retry_after: "42" }))).toBeNull();
    expect(passwordResetRetryAfter(new AxiosError("Network Error", "ERR_NETWORK"))).toBeNull();
    expect(passwordResetRetryAfter(new Error("x"))).toBeNull();
  });

  it("reads attempts_left only when it is a non-negative number, zero included", () => {
    expect(passwordResetAttemptsLeft(httpError(400, { detail: "x", code: "reset_code_wrong", attempts_left: 2 }))).toBe(2);
    expect(passwordResetAttemptsLeft(httpError(400, { detail: "x", code: "reset_code_wrong", attempts_left: 0 }))).toBe(0);
    expect(passwordResetAttemptsLeft(httpError(400, { detail: "x", code: "reset_code_wrong" }))).toBeNull();
    expect(passwordResetAttemptsLeft(httpError(400, { attempts_left: "2" }))).toBeNull();
    expect(passwordResetAttemptsLeft(new AxiosError("Network Error", "ERR_NETWORK"))).toBeNull();
  });
});

describe("push tokens and notification settings", () => {
  function recordRequests(replies: Record<string, { status: number; data?: unknown }>) {
    const seen: { method: string; url: string; auth: unknown; body: unknown; params?: unknown }[] = [];
    soulHttp.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? "";
      seen.push({
        method: (config.method ?? "").toUpperCase(),
        url,
        params: config.params,
        auth: config.headers?.Authorization,
        body: config.data ? JSON.parse(config.data as string) : undefined,
      });
      const reply = replies[url];
      if (!reply) throw new Error(`unscripted request: ${url}`);
      return { status: reply.status, data: reply.data, headers: {}, config, statusText: "" } as AxiosResponse;
    };
    return seen;
  }

  it("registers a token with the soul's access token and returns the device", async () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    const device = { id: "d1", platform: "IOS", is_active: true, last_seen_at: "t", created_at: "t" };
    const seen = recordRequests({ "/me/push-tokens/": { status: 201, data: device } });
    await expect(soulApi.registerPushToken("ExponentPushToken[abc]", "IOS")).resolves.toEqual(device);
    expect(seen).toEqual([
      {
        method: "POST",
        url: "/me/push-tokens/",
        auth: "Bearer A1",
        body: { token: "ExponentPushToken[abc]", platform: "IOS" },
      },
    ]);
  });

  it("unregisters by posting the token and resolves to nothing", async () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    const seen = recordRequests({ "/me/push-tokens/unregister/": { status: 204 } });
    await expect(soulApi.unregisterPushToken("ExponentPushToken[abc]")).resolves.toBeUndefined();
    expect(seen.map((c) => [c.method, c.url, c.body])).toEqual([
      ["POST", "/me/push-tokens/unregister/", { token: "ExponentPushToken[abc]" }],
    ]);
  });

  it("reads one page of the push history with GET /me/notifications/?page=N", async () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    const page = {
      count: 1,
      next: null,
      previous: null,
      results: [{ id: "d-1", kind: "judgment_result", title: "t", body: "b", status: "SENT", data: { screen: "Life" }, created_at: "2026-10-08T00:00:00Z" }],
    };
    const seen = recordRequests({ "/me/notifications/": { status: 200, data: page } });
    await expect(soulApi.notifications(2)).resolves.toEqual(page);
    await expect(soulApi.notifications()).resolves.toEqual(page);
    expect(seen.map((c) => [c.method, c.url, c.params])).toEqual([
      ["GET", "/me/notifications/", { page: 2 }],
      ["GET", "/me/notifications/", { page: 1 }],
    ]);
  });

  it("reads settings with GET and sends only the changed fields with PATCH", async () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    const settings = { rebirth: true, judgment: false, residence: true, locale: "en" };
    const seen = recordRequests({ "/me/notification-settings/": { status: 200, data: settings } });
    await expect(soulApi.notificationSettings()).resolves.toEqual(settings);
    await expect(soulApi.updateNotificationSettings({ judgment: false })).resolves.toEqual(settings);
    expect(seen.map((c) => [c.method, c.body])).toEqual([
      ["GET", undefined],
      ["PATCH", { judgment: false }],
    ]);
  });
});

describe("two-step verification (soul)", () => {
  const PENDING = { mfa_required: true, pending_token: "P", soul_code: "S1", home_tenant: { code: "CN_DIYU" } };
  function recordRequests(replies: Record<string, { status: number; data?: unknown }>) {
    const seen: { method: string; url: string; auth: unknown; body: unknown; params?: unknown }[] = [];
    soulHttp.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? "";
      seen.push({
        method: (config.method ?? "").toUpperCase(),
        url,
        params: config.params,
        auth: config.headers?.Authorization,
        body: config.data ? JSON.parse(config.data as string) : undefined,
      });
      const reply = replies[url];
      if (!reply) throw new Error(`unscripted request: ${url}`);
      return { status: reply.status, data: reply.data, headers: {}, config, statusText: "" } as AxiosResponse;
    };
    return seen;
  }


  it("sends a device token only when there is one, and tells the pending answer from tokens", async () => {
    script({
      "/soul-auth/login/": [
        { status: 200, data: PENDING },
        { status: 200, data: { access: "A", refresh: "R", soul_code: "S1", account: {} } },
      ],
    });
    const first = await soulApi.login("S1", "pw");
    expect(isMfaRequired(first)).toBe(true);
    const second = await soulApi.login("S1", "pw", "DEV");
    expect(isMfaRequired(second)).toBe(false);
    expect(calls.map((c) => c.body)).toEqual([
      { soul_code: "S1", password: "pw" },
      { soul_code: "S1", password: "pw", device_token: "DEV" },
    ]);
  });

  it("a 401 from the verify step is a timed-out step, not an expired session", async () => {
    storeSoulTokens({ access: "old", refresh: "R1" });
    script({ "/soul-auth/mfa/verify/": [{ status: 401, data: { code: "pending_invalid", detail: "x" } }] });
    const error = await soulApi.mfaVerify({ pending_token: "P", code: "123456" }).catch((e) => e);
    expect(calls.map((c) => c.url)).toEqual(["/soul-auth/mfa/verify/"]); // no refresh-and-replay
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(secure.data.get(REFRESH_TOKEN_KEY)).toBe("R1");
    expect(soulMfaFailure(error).code).toBe("pending_invalid");
  });

  it("reads the structured reason: tries left, lock time, network", async () => {
    script({
      "/soul-auth/mfa/verify/": [
        { status: 400, data: { code: "wrong", remaining_attempts: 3 } },
        { status: 429, data: { code: "locked", retry_after: 900, locked_until: "2026-10-11T21:46:00Z" } },
        "offline",
        { status: 500, data: "boom" },
      ],
    });
    const failures = [];
    for (let i = 0; i < 4; i++) failures.push(soulMfaFailure(await soulApi.mfaVerify({ pending_token: "P", code: "1" }).catch((e) => e)));
    expect(failures[0]).toEqual({ code: "wrong", remainingAttempts: 3, lockedUntil: null, retryAfter: null });
    expect(failures[1]).toEqual({ code: "locked", remainingAttempts: null, lockedUntil: "2026-10-11T21:46:00Z", retryAfter: 900 });
    expect(failures[2].code).toBe("network");
    expect(failures[3].code).toBe("other");
    expect(soulMfaFailure(new Error("x")).code).toBe("other");
  });

  it("the management calls hit /me/mfa/ with the access token, and the recovery codes come back bare", async () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    const seen = recordRequests({
      "/me/mfa/": { status: 200, data: { enabled: false } },
      "/me/mfa/setup/": { status: 200, data: { secret: "S", otpauth_url: "otpauth://x" } },
      "/me/mfa/confirm/": { status: 200, data: { recovery_codes: ["a-b"] } },
      "/me/mfa/recovery-codes/": { status: 200, data: { recovery_codes: ["c-d"] } },
      "/me/mfa/disable/": { status: 200, data: { enabled: false } },
    });
    await soulApi.mfaStatus();
    await soulApi.mfaSetup("pw");
    await expect(soulApi.mfaConfirm("123456")).resolves.toEqual(["a-b"]);
    await expect(soulApi.mfaRegenerate({ method: "totp", code: "654321" })).resolves.toEqual(["c-d"]);
    await soulApi.mfaDisable({ method: "recovery", code: "abcd-efgh" });
    await soulApi.mfaCancelSetup().catch(() => undefined);
    expect(seen.slice(0, 5).map((c) => [c.method, c.url, c.body])).toEqual([
      ["GET", "/me/mfa/", undefined],
      ["POST", "/me/mfa/setup/", { password: "pw" }],
      ["POST", "/me/mfa/confirm/", { code: "123456" }],
      ["POST", "/me/mfa/recovery-codes/", { method: "totp", code: "654321" }],
      ["POST", "/me/mfa/disable/", { method: "recovery", code: "abcd-efgh" }],
    ]);
  });
});

describe("面容 / 指纹 login", () => {
  it("is a sign-in without a token: a revoked credential is a 401 that does NOT try to refresh or end a session", async () => {
    storeSoulTokens({ access: "old", refresh: "R1" });
    script({ "/soul-auth/device-login/": [{ status: 401, data: { detail: "x", code: "device_login_revoked", reason: "password_changed" } }] });
    const error = await soulApi.deviceLogin({ soul_code: "S1", credential: "C" }).catch((e) => e);
    expect(calls.map((c) => c.url)).toEqual(["/soul-auth/device-login/"]); // no refresh-and-replay
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(soulDeviceLoginFailure(error)).toEqual({ code: "revoked", reason: "password_changed" });
  });

  it("sends the number, the credential and -- only when there is one -- the 30-day device token", async () => {
    script({ "/soul-auth/device-login/": [{ status: 200, data: { access: "A", refresh: "R" } }, { status: 200, data: { access: "A", refresh: "R" } }] });
    await soulApi.deviceLogin({ soul_code: "S1", credential: "C" });
    await soulApi.deviceLogin({ soul_code: "S1", credential: "C", device_token: "DEV" });
    expect(calls.map((c) => c.body)).toEqual([
      { soul_code: "S1", credential: "C" },
      { soul_code: "S1", credential: "C", device_token: "DEV" },
    ]);
  });

  it("tells the refusals apart by the body's code, and a missing answer as the network", async () => {
    script({
      "/soul-auth/device-login/": [
        { status: 401, data: { code: "device_login_revoked" } },
        { status: 401, data: { code: "device_login_invalid" } },
        { status: 429, data: { code: "rate_limited" } },
        "offline",
        { status: 500, data: "boom" },
      ],
    });
    const failures = [];
    for (let i = 0; i < 5; i++) failures.push(soulDeviceLoginFailure(await soulApi.deviceLogin({ soul_code: "S1", credential: "C" }).catch((e) => e)));
    expect(failures).toEqual([{ code: "revoked", reason: null }, { code: "invalid" }, { code: "rate_limited" }, { code: "network" }, { code: "other" }]);
    expect(soulDeviceLoginFailure(new Error("x"))).toEqual({ code: "other" });
  });

  it("turning it on gives back the credential bare; turning it off sends it; a password change may carry it", async () => {
    storeSoulTokens({ access: "A1", refresh: "R1" });
    script({
      "/me/device-login/": [{ status: 201, data: { credential: "C1" } }],
      "/soul-auth/device-login/revoke/": [{ status: 204 }],
      "/me/password/": [{ status: 200, data: { access: "A2", refresh: "R2" } }, { status: 200, data: { access: "A3", refresh: "R3" } }],
    });
    expect(await soulApi.enableDeviceLogin("pw")).toBe("C1");
    await soulApi.revokeDeviceLogin("C1");
    await soulApi.changePassword("old", "new", undefined, "C1");
    await soulApi.changePassword("old", "new");
    expect(calls.map((c) => c.body)).toEqual([
      { password: "pw" },
      { credential: "C1" },
      { old_password: "old", new_password: "new", device_credential: "C1" },
      { old_password: "old", new_password: "new" },
    ]);
  });
});
