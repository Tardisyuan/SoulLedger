/**
 * 官员「忘记密码」(邮箱重置链接)的四个页面落点,2026-10-09:
 * /forgot-password(申请 → 「已发送」)、/reset-password(链接里的令牌 → 新密码)、
 * /verify-email(链接落点),以及资料页的「邮箱验证」一行。
 *
 * 申请页对任何输入给同一句话(账号存在与否不可见),只按状态码分支;
 * 令牌读出来之后从地址栏抹掉;邮箱验证链接只用一次,严格模式下 effect 跑两遍也只发一个请求。
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ForgotPasswordPage from "@/app/(auth)/forgot-password/page";
import ResetPasswordPage from "@/app/(auth)/reset-password/page";
import VerifyEmailPage from "@/app/(auth)/verify-email/page";
import { EmailVerificationRow } from "@/src/components/profile/EmailVerificationRow";
import { authApi } from "@soulledger/core/api";

jest.mock("@soulledger/core/api", () => ({
  authApi: {
    requestOfficerReset: jest.fn(),
    confirmOfficerReset: jest.fn(),
    checkOfficerLink: jest.fn(),
    verifyEmail: jest.fn(),
    sendEmailVerification: jest.fn(),
  },
}));

const mockShowToast = jest.fn();
jest.mock("@/src/components/ui/Toast", () => ({ showToast: (...args: unknown[]) => mockShowToast(...args) }));
jest.mock("@/src/contexts/I18nContext", () => ({
  LOCALE_LABELS: jest.requireActual("@/src/contexts/I18nContext").LOCALE_LABELS,
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}(${Object.values(params).join(",")})` : key,
    formatDate: (d: Date) => `T${d.getTime()}`,
    locale: "zh-Hans",
    hydrated: true,
    setLocale: jest.fn(),
  }),
}));

const request = authApi.requestOfficerReset as jest.Mock;
const confirm = authApi.confirmOfficerReset as jest.Mock;
const check = authApi.checkOfficerLink as jest.Mock;
const verify = authApi.verifyEmail as jest.Mock;
const sendVerification = authApi.sendEmailVerification as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  check.mockResolvedValue({ data: { state: "ok" } });
  window.history.pushState({}, "", "/");
});

describe("/forgot-password", () => {
  const ask = (who: string) => {
    fireEvent.change(screen.getByLabelText(/auth\.forgot_email_label/), { target: { value: who } });
    fireEvent.click(screen.getByRole("button", { name: "auth.forgot_email_submit" }));
  };

  it("sends the identifier and shows the one 'sent' sentence, whatever the 200 body says", async () => {
    const seen: string[] = [];
    for (const body of [{ detail: "a" }, { detail: "账号不存在" }, {}]) {
      request.mockResolvedValueOnce({ data: body });
      const view = render(<ForgotPasswordPage />);
      ask("yama");
      seen.push((await screen.findByTestId("officer-reset-sent")).textContent ?? "");
      view.unmount();
    }
    expect(request).toHaveBeenCalledWith("yama");
    expect(new Set(seen).size).toBe(1);
    expect(seen[0]).toContain("auth.forgot_email_sent");
  });

  it("offers the admin-notification fallback before and after sending", async () => {
    request.mockResolvedValue({ data: {} });
    render(<ForgotPasswordPage />);
    expect(screen.getByRole("link", { name: "auth.forgot_notify_admin" })).toHaveAttribute("href", "/login?help=1");
    ask("yama");
    await screen.findByTestId("officer-reset-sent");
    expect(screen.getByRole("link", { name: "auth.forgot_notify_admin" })).toHaveAttribute("href", "/login?help=1");
  });

  it("says 'too frequent' on a 429 and stays on the form", async () => {
    request.mockRejectedValue({ response: { status: 429 } });
    render(<ForgotPasswordPage />);
    ask("yama");
    expect(await screen.findByRole("alert")).toHaveTextContent("auth.rate_limited");
    expect(screen.getByTestId("officer-reset-form")).toBeInTheDocument();
  });

  it("does not submit an empty identifier", () => {
    render(<ForgotPasswordPage />);
    expect(screen.getByRole("button", { name: "auth.forgot_email_submit" })).toBeDisabled();
  });
});

describe("/reset-password", () => {
  const open = (query: string) => {
    window.history.pushState({}, "", `/reset-password${query}`);
    return render(<ResetPasswordPage />);
  };
  const fill = (a: string, b: string) => {
    fireEvent.change(screen.getByLabelText(/profile\.new_password/), { target: { value: a } });
    fireEvent.change(screen.getByLabelText(/profile\.confirm_password/), { target: { value: b } });
    fireEvent.click(screen.getByRole("button", { name: "auth.reset_submit" }));
  };

  it("reads uid and token from the URL, wipes them from the address bar, and posts them", async () => {
    confirm.mockResolvedValue({ data: { detail: "ok" } });
    open("?uid=MQ&token=abc-123");
    expect(await screen.findByTestId("officer-reset-password-form")).toBeInTheDocument();
    expect(window.location.search).toBe("");

    fill("N0t-Guessable!2026", "N0t-Guessable!2026");

    await screen.findByTestId("officer-reset-done");
    expect(confirm).toHaveBeenCalledWith({ uid: "MQ", token: "abc-123", new_password: "N0t-Guessable!2026" });
  });

  describe("the 'open in the officer app' link", () => {
    const TOKEN = "cdx1k2-0123456789abcdef0123456789abcdef";
    const agent = (value: string) => jest.spyOn(window.navigator, "userAgent", "get").mockReturnValue(value);
    beforeEach(() => void agent("Mozilla/5.0 (Linux; Android 16; Pixel 9) Chrome/143 Mobile"));
    afterEach(() => jest.restoreAllMocks());

    it("is not offered where the link cannot name the app: another one claiming the scheme would get the token", async () => {
      agent("Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) Version/27.3 Mobile/15E148 Safari/604.1");
      open(`?uid=MQ&token=${TOKEN}`);
      expect(await screen.findByTestId("officer-reset-password-form")).toBeInTheDocument();
      expect(screen.queryByTestId("officer-reset-open-app")).not.toBeInTheDocument();
    });

    it("carries uid and token to the app's reset link, encoded, next to a form that is still there", async () => {
      open(`?uid=MQ&token=${TOKEN}`);
      const link = await screen.findByTestId("officer-reset-open-app");
      expect(link).toHaveAttribute("href", `intent://reset?uid=MQ&token=${encodeURIComponent(TOKEN)}#Intent;scheme=soulledger-officer;package=com.soulledger.officer;end`);
      expect(link).toHaveTextContent("auth.reset_open_in_app");
      expect(screen.getByRole("button", { name: "auth.reset_submit" })).toBeInTheDocument();
    });

    it.each([
      ["no credential at all", ""],
      ["a uid with characters a link could use to smuggle a parameter", `?uid=${encodeURIComponent("MQ&x=1")}&token=${TOKEN}`],
      ["a token with a slash", `?uid=MQ&token=${encodeURIComponent("abc/def-0123456789")}`],
      ["a token that is too short to be one", "?uid=MQ&token=t"],
    ])("is not offered with %s", async (_why, query) => {
      open(query);
      await waitFor(() => expect(screen.queryByTestId("officer-reset-open-app")).not.toBeInTheDocument());
    });

    it("is not offered on the invalid-link or done pages", async () => {
      confirm.mockResolvedValue({ data: { detail: "ok" } });
      open(`?uid=MQ&token=${TOKEN}`);
      await screen.findByTestId("officer-reset-open-app");
      fill("N0t-Guessable!2026", "N0t-Guessable!2026");
      await screen.findByTestId("officer-reset-done");
      expect(screen.queryByTestId("officer-reset-open-app")).not.toBeInTheDocument();
    });
  });

  it("asks about the link first: a dead one never shows the form", async () => {
    check.mockResolvedValue({ data: { state: "invalid" } });
    open("?uid=MQ&token=t");
    expect(await screen.findByTestId("officer-reset-invalid")).toBeInTheDocument();
    expect(check).toHaveBeenCalledWith({ kind: "reset", uid: "MQ", token: "t" });
    expect(screen.queryByTestId("officer-reset-password-form")).not.toBeInTheDocument();
  });

  it("when the question itself fails, the form is there and the submit decides", async () => {
    check.mockRejectedValue({ response: { status: 429 } });
    open("?uid=MQ&token=t");
    expect(await screen.findByTestId("officer-reset-password-form")).toBeInTheDocument();
  });

  it("without a token it is the invalid-link state, not a form", async () => {
    open("");
    expect(await screen.findByTestId("officer-reset-invalid")).toBeInTheDocument();
    expect(screen.queryByTestId("officer-reset-password-form")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "auth.reset_request_again" })).toHaveAttribute("href", "/forgot-password");
  });

  it("a mismatch or a short password never reaches the server; the checklist marks what is wrong", async () => {
    open("?uid=MQ&token=t");
    await screen.findByTestId("officer-reset-password-form");
    fill("N0t-Guessable!2026", "different-one-here");
    expect(screen.getByTestId("password-rule-match")).toHaveAttribute("data-state", "bad");
    expect(screen.getByTestId("password-rule-match")).toHaveTextContent("password_rules.match_bad");
    fill("short", "short");
    expect(screen.getByTestId("password-rule-min_length")).toHaveAttribute("data-state", "bad");
    expect(screen.getByTestId("password-rules-announce")).toHaveTextContent("password_rules.summary(1,password_rules.min_length)");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("lists two rules and the note (no current-password rule), all unmarked on arrival", async () => {
    open("?uid=MQ&token=t");
    await screen.findByTestId("officer-reset-password-form");
    expect(screen.queryByTestId("password-rule-not_current")).not.toBeInTheDocument();
    const states = ["min_length", "not_digits", "note"].map((k) => screen.getByTestId(`password-rule-${k}`).getAttribute("data-state"));
    expect(states).toEqual(["idle", "idle", "note"]);
    expect(screen.queryByTestId("password-rules-announce")).not.toBeInTheDocument();
  });

  it("an expired link turns the page into the invalid-link state", async () => {
    confirm.mockRejectedValue({ response: { status: 400, data: { code: "reset_link_invalid", detail: "x" } } });
    open("?uid=MQ&token=t");
    await screen.findByTestId("officer-reset-password-form");
    fill("N0t-Guessable!2026", "N0t-Guessable!2026");
    expect(await screen.findByTestId("officer-reset-invalid")).toBeInTheDocument();
  });

  it("a weak password keeps the form and shows the common-password line, not the server's English or the old sentence", async () => {
    confirm.mockRejectedValue({
      response: {
        status: 400,
        data: {
          code: "weak_password",
          detail: "This password is too common.",
          errors: [{ field: "new_password", code: "password_too_common", detail: "This password is too common." }],
        },
      },
    });
    open("?uid=MQ&token=t");
    await screen.findByTestId("officer-reset-password-form");
    fill("password-123", "password-123");
    const common = await screen.findByTestId("password-rules-common");
    expect(common).toHaveTextContent("password_rules.common_title");
    expect(common).toHaveTextContent("password_rules.common_body");
    expect(screen.queryByText(/auth\.reset_weak|This password|password_reason/)).not.toBeInTheDocument();
    // the ticks stay: the mistake is not in them
    for (const k of ["min_length", "not_digits"]) expect(screen.getByTestId(`password-rule-${k}`)).toHaveAttribute("data-state", "ok");
    expect(screen.getByTestId("password-rule-match")).toHaveAttribute("data-state", "ok");
    expect(screen.queryByTestId("password-rule-note")).not.toBeInTheDocument();
    const field = screen.getByLabelText(/profile\.new_password/) as HTMLInputElement;
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveFocus();
    expect(field.value).toBe("password-123");
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(12);
    expect(screen.getByTestId("officer-reset-password-form")).toBeInTheDocument();
  });

  it("a reused password says so, not 'too common' (2026-10-23)", async () => {
    confirm.mockRejectedValue({
      response: { status: 400, data: { code: "weak_password", detail: "x", errors: [{ field: "new_password", code: "password_reused", detail: "x" }] } },
    });
    open("?uid=MQ&token=t");
    await screen.findByTestId("officer-reset-password-form");
    fill("N0t-Guessable!2026", "N0t-Guessable!2026");
    expect(await screen.findByText("profile.password_reason_reused")).toBeInTheDocument();
    expect(screen.queryByTestId("password-rules-common")).not.toBeInTheDocument();
  });

  it("typing never turns a rule into '!'; leaving the box does; fixing it ticks at once; a clean form submits", async () => {
    confirm.mockResolvedValue({ data: { detail: "ok" } });
    open("?uid=MQ&token=t");
    await screen.findByTestId("officer-reset-password-form");
    const field = screen.getByLabelText(/profile\.new_password/);
    const rule = () => screen.getByTestId("password-rule-min_length");
    fireEvent.change(field, { target: { value: "1234" } });
    expect(rule()).toHaveAttribute("data-state", "idle");
    expect(screen.getByTestId("password-rule-not_digits")).toHaveAttribute("data-state", "idle");
    expect(screen.getByTestId("password-rules-list").textContent).not.toContain("!");
    fireEvent.blur(field);
    expect(rule()).toHaveAttribute("data-state", "bad");
    fireEvent.change(field, { target: { value: "N0t-Guessable!2026" } });
    expect(rule()).toHaveAttribute("data-state", "ok");
    expect(field).not.toHaveAttribute("aria-invalid");
    fireEvent.change(screen.getByLabelText(/profile\.confirm_password/), { target: { value: "N0t-Guessable!2026" } });
    fireEvent.submit(screen.getByTestId("officer-reset-password-form"));
    await screen.findByTestId("officer-reset-done");
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});

describe("/verify-email", () => {
  it("verifies once from the link and says so", async () => {
    verify.mockResolvedValue({ data: { detail: "ok" } });
    window.history.pushState({}, "", "/verify-email?uid=MQ&token=tok");
    render(<VerifyEmailPage />);
    await waitFor(() => expect(screen.getByTestId("verify-email")).toHaveAttribute("data-phase", "done"));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith({ uid: "MQ", token: "tok" });
    expect(window.location.search).toBe("");
  });

  it("an invalid link or a missing token is the invalid state", async () => {
    verify.mockRejectedValue({ response: { status: 400 } });
    window.history.pushState({}, "", "/verify-email?uid=MQ&token=bad");
    const view = render(<VerifyEmailPage />);
    await waitFor(() => expect(screen.getByTestId("verify-email")).toHaveAttribute("data-phase", "invalid"));
    view.unmount();

    verify.mockClear();
    window.history.pushState({}, "", "/verify-email");
    render(<VerifyEmailPage />);
    await waitFor(() => expect(screen.getByTestId("verify-email")).toHaveAttribute("data-phase", "invalid"));
    expect(verify).not.toHaveBeenCalled();
  });

  // The token is not spent by a request that never reached a verdict, and it is already gone from the address bar:
  // these must not read "link invalid", and Retry must send the same credential again.
  it.each([
    ["no response (network)", {}],
    ["a 5xx", { response: { status: 502 } }],
    ["a 429", { response: { status: 429 } }],
  ])("%s is a retry state, not the invalid-link state", async (_name, rejection) => {
    verify.mockReset();
    verify.mockRejectedValueOnce(rejection).mockResolvedValueOnce({ data: { detail: "ok" } });
    window.history.pushState({}, "", "/verify-email?uid=MQ&token=tok");
    render(<VerifyEmailPage />);
    await waitFor(() => expect(screen.getByTestId("verify-email")).toHaveAttribute("data-phase", "failed"));
    expect(screen.queryByText("auth.verify_invalid")).not.toBeInTheDocument();
    expect(window.location.search).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    await waitFor(() => expect(screen.getByTestId("verify-email")).toHaveAttribute("data-phase", "done"));
    expect(verify.mock.calls).toEqual([[{ uid: "MQ", token: "tok" }], [{ uid: "MQ", token: "tok" }]]);
  });
});

describe("profile · 邮箱验证 row", () => {
  function renderRow(props: { hasEmail: boolean; verified: boolean }) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <dl>{children}</dl>
      </QueryClientProvider>
    );
    return render(<EmailVerificationRow {...props} />, { wrapper: Wrapper });
  }

  it("shows 已验证 and no send button when verified", () => {
    renderRow({ hasEmail: true, verified: true });
    expect(screen.getByTestId("email-verification")).toHaveTextContent("profile.email_verified");
    expect(screen.queryByRole("button", { name: "profile.email_send_verification" })).not.toBeInTheDocument();
  });

  it("shows 未验证 with 发送验证邮件, which calls the endpoint and toasts", async () => {
    sendVerification.mockResolvedValue({ data: { detail: "ok" } });
    renderRow({ hasEmail: true, verified: false });
    expect(screen.getByTestId("email-verification")).toHaveTextContent("profile.email_unverified");
    fireEvent.click(screen.getByRole("button", { name: "profile.email_send_verification" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("profile.email_verification_sent", "success"));
    expect(sendVerification).toHaveBeenCalledTimes(1);
  });

  it("a 429 says 'too frequent'; any other failure says it could not send", async () => {
    sendVerification.mockRejectedValueOnce({ response: { status: 429 } });
    renderRow({ hasEmail: true, verified: false });
    fireEvent.click(screen.getByRole("button", { name: "profile.email_send_verification" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("auth.rate_limited", "error"));
    sendVerification.mockRejectedValueOnce({ response: { status: 500 } });
    fireEvent.click(screen.getByRole("button", { name: "profile.email_send_verification" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("profile.email_verification_failed", "error"));
  });

  it("draws nothing when the account has no email", () => {
    renderRow({ hasEmail: false, verified: false });
    expect(screen.queryByTestId("email-verification")).not.toBeInTheDocument();
  });
});
