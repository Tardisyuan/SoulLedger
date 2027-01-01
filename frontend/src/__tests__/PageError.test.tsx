/**
 * Tests for PageError component
 */
import { readdirSync } from "fs";
import path from "path";
import { render, screen, fireEvent } from "@testing-library/react";
import { PageError, QueryError, StatusCard, firstError } from "@/src/components/ui/PageError";
import NotFound from "@/app/not-found";
import RouteError from "@/app/error";
import zh from "@soulledger/core/messages/zh-Hans.json";
import en from "@soulledger/core/messages/en.json";
import egy from "@soulledger/core/messages/egy.json";

jest.mock("@/src/contexts/I18nContext", () =>
  require("./support/mocks").i18nMock({
    map: {
      "error.title": "Server Error",
      "error.description": "Something went wrong",
      "error.retry": "Retry",
      "error.home": "Return Home",
    },
    locale: "en",
    hydrated: true,
  }),
);

describe("PageError", () => {
  let consoleError: jest.SpyInstance;
  beforeEach(() => {
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => consoleError.mockRestore());

  it("renders the title and the generic description, not the error's own message", () => {
    const error = new Error("Request failed with status code 500");
    render(<PageError error={error} reset={() => {}} />);
    expect(screen.getByText("Server Error")).toBeInTheDocument();
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(screen.queryByText("Request failed with status code 500")).not.toBeInTheDocument();
  });

  it("logs the error itself for whoever debugs it", () => {
    const error = new Error("boom");
    render(<PageError error={error} reset={() => {}} />);
    expect(consoleError).toHaveBeenCalledWith(error);
  });

  it("renders retry button", () => {
    const error = new Error("Test error");
    render(<PageError error={error} reset={() => {}} />);
    expect(screen.getByText("Retry")).toBeInTheDocument();
  });

  it("calls reset when retry is clicked", () => {
    const reset = jest.fn();
    const error = new Error("Test error");
    render(<PageError error={error} reset={reset} />);
    fireEvent.click(screen.getByText("Retry"));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("a failed API call shows the short request id; an error without one shows none", () => {
    const failed = Object.assign(new Error("Request failed"), {
      response: { status: 500, headers: { "x-request-id": "0123456789abcdef0123456789abcdef" } },
    });
    const { unmount } = render(<PageError error={failed} reset={() => {}} />);
    expect(screen.getByText("request 01234567")).toBeInTheDocument();
    unmount();
    render(<PageError error={new Error("plain")} reset={() => {}} />);
    expect(screen.queryByText(/^request /)).not.toBeInTheDocument();
  });

});

/**
 * 规范 v3 错误页(2026-10-01):s1 底、至少 200px、居中;等宽 28px 的「500」是冷玫红,
 * 而且**只有它是** —— 标题是 ink 的 `<h1>`,text-lg(DESIGN.md「Headings」页面标题)。
 */
describe("PageError · 规范 v3", () => {
  const render500 = () => render(<PageError error={new Error("boom")} reset={() => {}} />);

  it("至少 200px 高、居中,直接在 canvas 上(第三十批:不再是 s1 底卡)", () => {
    const { container } = render500();
    const root = container.querySelector<HTMLElement>("[data-page-error]")!;
    expect(root.className).not.toMatch(/\bbg-/);
    expect(root.className).toMatch(/\bmin-h-\[200px\]/);
    expect(root.className).toMatch(/\bitems-center\b/);
    expect(root.className).toMatch(/\bjustify-center\b/);
  });

  it("代码 500:等宽小码 12(text-xs)、冷玫红", () => {
    const { container } = render500();
    const code = container.querySelector<HTMLElement>("[data-page-error-code]")!;
    expect(code.textContent).toBe("500");
    expect(code.className).toMatch(/\bfont-mono\b/);
    expect(code.className).toMatch(/\btext-xs\b/);
    expect(code.className).not.toMatch(/\btext-xl\b/);
    expect(code.className).toContain("text-[oklch(var(--color-danger))]");
  });

  it("标题是一个 text-lg 的 <h1>,ink 色 —— 冷玫红只给代码", () => {
    const { container } = render500();
    const h1 = screen.getByRole("heading", { level: 1 });
    expect(h1).toHaveTextContent("Server Error");
    expect(h1.className).toMatch(/\btext-lg\b/);
    expect(h1.className).toContain("text-[oklch(var(--color-ink))]");
    // 缺席:除了代码,树里没有第二处冷玫红(v2 的标题与 ✕ 都是冷玫红)。
    const danger = Array.from(container.querySelectorAll('[class*="--color-danger"]'));
    expect(danger.map((el) => el.hasAttribute("data-page-error-code"))).toEqual([true]);
    expect(container.textContent).not.toContain("✕");
  });
});

/**
 * 403 / 404 / 500 是同一块 v3 卡(用户 2026-10-01 拍板)。冷玫红只给 500 的代码;
 * 403 / 404 的代码是 ink —— 断言缺席:它们的树里一处 `--color-danger` 都没有。
 */
jest.mock("next/navigation", () => ({ usePathname: () => "/no-such-page" }));

describe("StatusCard · 403 / 404 与 500 同一块卡", () => {
  const danger = (root: HTMLElement) => root.querySelectorAll('[class*="--color-danger"]').length;

  it.each(["403", "404"] as const)("%s 的代码是 faint 的等宽小码,整块里没有冷玫红", (code) => {
    const { container } = render(
      <StatusCard code={code} title="T" message="M" action={<button type="button">B</button>} />
    );
    const el = container.querySelector<HTMLElement>("[data-page-error-code]")!;
    expect(el.textContent).toBe(code);
    expect(el.className).toContain("text-[oklch(var(--color-faint-text))]");
    expect(danger(container)).toBe(0);
    expect(screen.getByRole("status")).toBe(container.firstChild);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("500 的卡是 alert,代码是唯一一处冷玫红", () => {
    const { container } = render(<PageError error={new Error("boom")} reset={() => {}} />);
    expect(screen.getByRole("alert")).toBe(container.firstChild);
    expect(danger(container)).toBe(1);
  });

  it("not-found:同一块,代码 404,标题是唯一的 <h1>,一个出口「回案卷台」(墨色实底,先指向默认页),路径在细节行", () => {
    const { container } = render(<NotFound />);
    expect(container.querySelector("[data-page-error]")).not.toBeNull();
    expect(container.querySelector("[data-page-error-code]")!.textContent).toBe("404");
    expect(danger(container)).toBe(0);
    const h1s = container.querySelectorAll("h1");
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent("not_found.title");
    const exit = screen.getByRole("link", { name: "not_found.to_desk" });
    // 没登录(这份测试没有 TenantProvider):默认页是 /dashboard,壳再送去登录。案卷台的路由第 2 步才有。
    expect(exit).toHaveAttribute("href", "/dashboard");
    expect(exit.className).toContain("bg-(--main-fill)");
    // v2 的「返回」按钮与匾都没了:卡里只有一个动作。
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByText("/no-such-page").className).toMatch(/\bfont-mono\b/);
  });

  // 各段那 40 份照抄的 error.tsx 于 2026-12-28 删掉:错误冒泡到 app/error.tsx,外壳在根布局里,仍然留着。
  it("只有根段一份 error.tsx", () => {
    const app = path.join(__dirname, "..", "..", "app");
    const found = (readdirSync(app, { recursive: true }) as string[]).filter((f) => path.basename(f) === "error.tsx");
    expect(found).toEqual(["error.tsx"]);
  });

  it("app/error 走 PageError:同一块 500 卡,不再是自画的 status-error 与主按钮", () => {
    const reset = jest.fn();
    const { container } = render(<RouteError error={new Error("boom")} reset={reset} />);
    expect(container.querySelector("[data-page-error]")).not.toBeNull();
    expect(container.querySelector("[data-page-error-code]")!.className).toContain("--color-danger");
    expect(container.innerHTML).not.toContain("--color-status-error");
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(reset).toHaveBeenCalledTimes(1);
  });
});

describe("500 的文案是规范 v3 的(2026-10-01)", () => {
  // egy:标题是 Tehi(第三十五批由 Sethet 改,thj「走偏」);按钮从 Wehem Iri(再做)
  // 换成包里已有的「重新加载」= Wehem Ini(permissions.matrix.conflict_reload_button 等)——
  // egyLexiconRules「加载一律 Ini」要求中文含「载入」的键必含 Ini。
  it("系统发生错误 / 重新载入;egy Tehi / Wehem Ini", () => {
    expect(zh.error.title).toBe("系统发生错误");
    expect(zh.error.retry).toBe("重新载入");
    expect(en.error.title).toBe("A system error occurred");
    expect(en.error.retry).toBe("Reload");
    expect(egy.error.title).toBe("Tehi");
    expect(egy.error.retry).toBe("Wehem Ini");
  });
});

describe("QueryError · 403", () => {
  it("a 403 is the permission card, not a system failure", () => {
    render(<QueryError onRetry={() => {}} error={{ response: { status: 403 } }} />);
    expect(screen.getByTestId("permission-denied")).toBeInTheDocument();
    expect(document.querySelector("[data-query-error]")).toBeNull();
  });

  it("firstError: the first query that failed, in reading order; null when none did", () => {
    const forbidden = { response: { status: 403 } };
    const broken = { response: { status: 500 } };
    expect(firstError({ error: null }, { error: forbidden }, { error: broken })).toBe(forbidden);
    expect(firstError({ error: broken }, undefined, { error: forbidden })).toBe(broken);
    expect(firstError({ error: null }, undefined)).toBeNull();
  });

  it("a 404 says it is not there and offers no retry; a 429 says to wait, with the seconds when known", () => {
    const { rerender } = render(<QueryError onRetry={() => {}} error={{ response: { status: 404 } }} />);
    expect(screen.getByText("error.not_found")).toBeInTheDocument();
    expect(screen.queryByText("Server Error")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    rerender(<QueryError onRetry={() => {}} error={{ response: { status: 429, headers: { "retry-after": "30" } } }} />);
    expect(screen.getByText("error.throttled")).toBeInTheDocument();
    expect(screen.getByText(/^error\.throttled_wait/)).toBeInTheDocument();
    expect(screen.queryByText("Server Error")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    rerender(<QueryError onRetry={() => {}} error={{ response: { status: 429 } }} />);
    expect(screen.getByText("error.throttled_body")).toBeInTheDocument();
  });

  it("a 503 whose cause the caller can name is titled by it, not by a system error; without one it stays as it was", () => {
    const error = { response: { status: 503 } };
    const { rerender } = render(<QueryError onRetry={() => {}} detail="Chat is down" error={error} />);
    expect(screen.getByText("Chat is down")).toBeInTheDocument();
    expect(screen.getByText("error.throttled_body")).toBeInTheDocument();
    expect(screen.queryByText("Server Error")).not.toBeInTheDocument();
    rerender(<QueryError onRetry={() => {}} error={error} />);
    expect(screen.getByText("Server Error")).toBeInTheDocument();
  });

  it("any other failure stays the query error", () => {
    render(<QueryError onRetry={() => {}} error={{ response: { status: 500 } }} />);
    expect(document.querySelector("[data-query-error]")).not.toBeNull();
    expect(screen.queryByTestId("permission-denied")).not.toBeInTheDocument();
  });
});
