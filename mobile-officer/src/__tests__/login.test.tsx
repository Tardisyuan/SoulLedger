/**
 * Sign-in with no hall: straight in; or a 「选殿」 step after 409 hall_required; or a code step
 * after mfa_required + pending_token. Driven through the real SessionProvider with core's auth
 * endpoints replaced.
 */
import { Linking } from "react-native";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { LoginScreen } from "../screens/login";
import { ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY, platform } from "@soulledger/core/platform";
import { LAST_LOGIN_KEY, SessionProvider, USER_KEY, useSession } from "../session";
import { I18nProvider, ThemeContext, themeFor } from "../shared";
import { OFFICER, httpError } from "./harness";

const mockOfficerLogin = jest.fn();
const mockVerify = jest.fn();
const mockRequestReset = jest.fn();
jest.mock("@soulledger/core/api/auth", () => ({
  ...jest.requireActual("@soulledger/core/api/auth"),
  authApi: {
    officerLogin: (...a: unknown[]) => mockOfficerLogin(...a),
    requestOfficerReset: (...a: unknown[]) => mockRequestReset(...a),
    profile: jest.fn(async () => ({ data: {} })),
    logout: jest.fn(async () => ({})),
  },
  mfaApi: { verify: (...a: unknown[]) => mockVerify(...a) },
}));

function renderLogin() {
  let latest: ReturnType<typeof useSession> | null = null;
  function Capture() {
    latest = useSession();
    return null;
  }
  render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 393, height: 852 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}>
      <I18nProvider>
        <ThemeContext.Provider value={themeFor(null, "light")}>
          <SessionProvider>
            <Capture />
            <LoginScreen />
          </SessionProvider>
        </ThemeContext.Provider>
      </I18nProvider>
    </SafeAreaProvider>
  );
  return () => latest!;
}

const TOKENS = { access: "A", refresh: "R", user: OFFICER };

function fill(user = "yama", password = "pw") {
  fireEvent.changeText(screen.getByTestId("login-username"), user);
  fireEvent.changeText(screen.getByTestId("login-password"), password);
}

// A sign-in lands tokens and the profile in the platform stores, and SessionProvider starts
// signed in when it finds them -- so each test begins from an empty device.
beforeEach(() => {
  jest.clearAllMocks();
  platform().persistent.remove(USER_KEY);
  platform().persistent.remove(LAST_LOGIN_KEY);
  platform().session.remove(ACCESS_TOKEN_KEY);
  platform().secure.remove(REFRESH_TOKEN_KEY);
});

it("signs in with a username and password and no hall", async () => {
  mockOfficerLogin.mockResolvedValue({ data: TOKENS });
  const session = renderLogin();
  fill();
  fireEvent.press(screen.getByTestId("login-submit"));
  await waitFor(() => expect(session().state.status).toBe("signedIn"));
  expect(mockOfficerLogin).toHaveBeenCalledWith({ username: "yama", password: "pw" });
});

it("remembers the username across sign-out; 换一个账号 forgets it; the profile still goes", async () => {
  mockOfficerLogin.mockResolvedValue({ data: TOKENS });
  let session = renderLogin();
  fill();
  fireEvent.press(screen.getByTestId("login-submit"));
  await waitFor(() => expect(session().state.status).toBe("signedIn"));
  act(() => session().signOut());
  // who is signed in goes (owner.ts); who signed in last stays
  expect(platform().persistent.get(USER_KEY)).toBeNull();
  expect(JSON.parse(platform().persistent.get(LAST_LOGIN_KEY)!)).toEqual({ username: "yama", display_name: "阎罗", hall: "CN_DIYU" });
  screen.unmount();
  session = renderLogin();
  // 第五十批 C3: the shared card -- name, masked username, 「换一个账号」, 「欢迎回来」 under the app name.
  expect(screen.getByTestId("login-known-name")).toHaveTextContent("阎罗");
  expect(screen.getByTestId("login-known-code")).toHaveTextContent("y***a");
  expect(screen.getByTestId("login-switch")).toHaveTextContent("换一个账号");
  expect(screen.getByTestId("login-welcome")).toHaveTextContent("欢迎回来");
  expect(screen.queryByText(/yama/)).toBeNull();
  // The known card needs only the password: the remembered username is sent with it.
  fireEvent.changeText(screen.getByTestId("login-password"), "pw");
  fireEvent.press(screen.getByTestId("login-submit"));
  await waitFor(() => expect(session().state.status).toBe("signedIn"));
  expect(mockOfficerLogin).toHaveBeenLastCalledWith({ username: "yama", password: "pw" });
  act(() => session().signOut());
  fireEvent.press(screen.getByTestId("login-switch"));
  expect(platform().persistent.get(LAST_LOGIN_KEY)).toBeNull();
  expect(screen.queryByTestId("login-known")).toBeNull();
  expect(screen.queryByTestId("login-welcome")).toBeNull();
  expect(screen.getByTestId("login-username").props.value).toBe("");
});

it("asks which hall after 409 hall_required, then signs in again with that tenant_code", async () => {
  mockOfficerLogin
    .mockRejectedValueOnce(httpError(409, { code: "hall_required", detail: "x", halls: [{ code: "CN", display_name: "中国地府" }, { code: "EG", display_name: "埃及杜阿特" }] }))
    .mockResolvedValueOnce({ data: TOKENS });
  const session = renderLogin();
  fill();
  fireEvent.press(screen.getByTestId("login-submit"));
  expect(await screen.findByTestId("login-halls")).toBeTruthy();
  fireEvent.press(screen.getByTestId("hall-EG"));
  await waitFor(() => expect(session().state.status).toBe("signedIn"));
  expect(mockOfficerLogin).toHaveBeenLastCalledWith({ username: "yama", password: "pw", tenant_code: "EG" });
});

it("goes on to the code step on mfa_required, and verifies with the pending token", async () => {
  mockOfficerLogin.mockResolvedValue({ data: { mfa_required: true, pending_token: "P", username: "yama" } });
  mockVerify.mockResolvedValue({ data: TOKENS });
  const session = renderLogin();
  fill();
  fireEvent.press(screen.getByTestId("login-submit"));
  expect(await screen.findByTestId("login-mfa")).toBeTruthy();
  expect(session().state.status).toBe("signedOut");
  // Digits only, and no more than six: a late keystroke or a pasted code with a space must not reach the server.
  fireEvent.changeText(screen.getByTestId("mfa-code"), "12 345678");
  expect(screen.getByTestId("mfa-code").props.value).toBe("123456");
  fireEvent.press(screen.getByTestId("mfa-submit"));
  await waitFor(() => expect(session().state.status).toBe("signedIn"));
  expect(mockVerify).toHaveBeenCalledWith({ pending_token: "P", code: "123456" });
});

it("can switch to a recovery code, and says so when the code is wrong", async () => {
  mockOfficerLogin.mockResolvedValue({ data: { mfa_required: true, pending_token: "P", username: "yama" } });
  mockVerify.mockRejectedValue(httpError(401, { code: "wrong" }));
  renderLogin();
  fill();
  fireEvent.press(screen.getByTestId("login-submit"));
  await screen.findByTestId("login-mfa");
  fireEvent.press(screen.getByTestId("mfa-toggle"));
  fireEvent.changeText(screen.getByTestId("mfa-code"), "ABCD-EFGH");
  await act(async () => {
    fireEvent.press(screen.getByTestId("mfa-submit"));
  });
  expect(mockVerify).toHaveBeenCalledWith({ pending_token: "P", recovery_code: "ABCD-EFGH" });
  expect(await screen.findByTestId("login-failure")).toBeTruthy();
});

it("a timed-out sign-in goes back to the password; a stale code stays on the code step", async () => {
  mockOfficerLogin.mockResolvedValue({ data: { mfa_required: true, pending_token: "P", username: "yama" } });
  mockVerify.mockRejectedValueOnce(httpError(401, { code: "expired" })).mockRejectedValueOnce(httpError(401, { code: "pending_invalid" }));
  renderLogin();
  fill();
  fireEvent.press(screen.getByTestId("login-submit"));
  await screen.findByTestId("login-mfa");
  fireEvent.changeText(screen.getByTestId("mfa-code"), "123456");
  await act(async () => {
    fireEvent.press(screen.getByTestId("mfa-submit"));
  });
  expect(await screen.findByText("动态码不对")).toBeTruthy();
  expect(screen.getByTestId("login-mfa")).toBeTruthy();
  fireEvent.changeText(screen.getByTestId("mfa-code"), "654321");
  await act(async () => {
    fireEvent.press(screen.getByTestId("mfa-submit"));
  });
  expect(await screen.findByText("这次登录已超时，请重新登录")).toBeTruthy();
  expect(screen.queryByTestId("login-mfa")).toBeNull();
  expect(screen.getByTestId("login-username")).toBeTruthy();
});

it("says the account is deactivated, not that the password is wrong", async () => {
  mockOfficerLogin.mockRejectedValue(httpError(401, { code: "account_disabled", detail: "This account is deactivated." }));
  renderLogin();
  fill();
  await act(async () => {
    fireEvent.press(screen.getByTestId("login-submit"));
  });
  expect(await screen.findByText("这个账号已停用，请联系本殿管理员")).toBeTruthy();
  expect(screen.queryByText("用户名或密码不对")).toBeNull();
});

it("says the password was wrong and stays on the form", async () => {
  mockOfficerLogin.mockRejectedValue(httpError(401, { code: "invalid" }));
  renderLogin();
  fill();
  await act(async () => {
    fireEvent.press(screen.getByTestId("login-submit"));
  });
  expect(await screen.findByText("用户名或密码不对")).toBeTruthy();
  expect(screen.getByTestId("login-username")).toBeTruthy();
});

it("忘记密码 asks for the e-mail reset in the app and says one neutral sentence", async () => {
  const open = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
  mockRequestReset.mockResolvedValue({ data: { detail: "x" } });
  renderLogin();
  fireEvent.changeText(screen.getByTestId("login-username"), "yama");
  fireEvent.press(screen.getByTestId("login-forgot"));
  // the typed username is carried over; nothing is sent until the officer presses send
  expect(screen.getByTestId("forgot-identifier").props.value).toBe("yama");
  expect(mockRequestReset).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.press(screen.getByTestId("forgot-submit"));
  });
  expect(mockRequestReset).toHaveBeenCalledWith("yama");
  expect(await screen.findByTestId("forgot-sent")).toBeTruthy();
  expect(screen.getByText("已发送（如果账号存在且邮箱已验证）")).toBeTruthy();
  // never says whether the account exists
  expect(screen.queryByText(/不存在|未找到|not found|no account/i)).toBeNull();
  expect(open).not.toHaveBeenCalled();
  fireEvent.press(screen.getByTestId("forgot-admin"));
  expect(open).toHaveBeenCalledWith(expect.stringMatching(/^https?:\/\/.+\/login\?help=1$/));
  fireEvent.press(screen.getByTestId("forgot-back"));
  expect(screen.getByTestId("login-submit")).toBeTruthy();
  open.mockRestore();
});

it("忘记密码: 429 says rate limited, no answer says network, and the form stays", async () => {
  mockRequestReset.mockRejectedValueOnce(httpError(429, { code: "rate_limited", retry_after: 30 }));
  renderLogin();
  fireEvent.press(screen.getByTestId("login-forgot"));
  fireEvent.changeText(screen.getByTestId("forgot-identifier"), "a@b.co");
  await act(async () => {
    fireEvent.press(screen.getByTestId("forgot-submit"));
  });
  expect(await screen.findByText("请求过于频繁，请稍后再试")).toBeTruthy();
  mockRequestReset.mockRejectedValueOnce(Object.assign(new Error("Network Error"), {}));
  await act(async () => {
    fireEvent.press(screen.getByTestId("forgot-submit"));
  });
  expect(await screen.findByText("网络错误")).toBeTruthy();
  expect(screen.queryByTestId("forgot-sent")).toBeNull();
  expect(screen.getByTestId("forgot-form")).toBeTruthy();
});

it("忘记密码 sends nothing for an empty identifier", () => {
  renderLogin();
  fireEvent.press(screen.getByTestId("login-forgot"));
  fireEvent.press(screen.getByTestId("forgot-submit"));
  expect(mockRequestReset).not.toHaveBeenCalled();
});
