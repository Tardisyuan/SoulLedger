import { test, expect, mockApi, setupAuthenticatedPage, zh } from "./fixtures";

/**
 * Public-surface and routing checks.
 *
 * Every assertion here names something the page must actually contain. The
 * previous version leaned on `expect(page.locator("body")).toBeVisible()`,
 * which passes against a blank page, a 500, or a redirect to somewhere else
 * entirely — <body> exists on all of them.
 */

test.describe("Home page", () => {
  test.beforeEach(async ({ page }) => {
    await mockApi(page);
  });

  test("renders hero title and all four civilizations (A10)", async ({ page }) => {
    await page.goto("/");

    // The visible one: while the server's stream is still landing, React keeps a second copy of the subtree in a
    // `<div hidden>` (playwright.config.ts), and a strict locator that matches both throws instead of retrying.
    await expect(page.locator("h1").filter({ visible: true })).toHaveText("同一个问题：这个灵魂过得了关吗？");
    await expect(page.getByRole("heading", { level: 1 }).filter({ visible: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "选一个冥界" }).filter({ visible: true })).toBeVisible();

    // One column per civilization — the row is the page's whole point. Each name follows its
    // ink glyph (■●▲◆, aria-hidden), so match inside the list rather than by exact text.
    const civs = page.getByTestId("landing-civs");
    for (const civilization of ["中国地府", "欧洲天堂与地狱", "埃及冥界", "希腊冥界"]) {
      await expect(civs.getByText(civilization)).toBeVisible();
    }
    await expect(page.getByText("灵魂账本 v0.1").first()).toBeVisible();
  });

  test("language switcher re-renders the page in the chosen locale", async ({ page }) => {
    await page.goto("/");

    // The landing page draws the language switcher twice — in the top row at ≥ 768, above the footer
    // below it (`Landing.tsx`: `max-md:hidden` / `md:hidden`) — and hides the other with CSS. Act on the
    // one this viewport shows. (Only the language switcher: this used to say the theme control was doubled too.)
    const switcher = page.getByLabel("界面语言").filter({ visible: true });
    await expect(switcher).toBeVisible();
    await expect(page.getByText("万古轮回皆有录")).toBeVisible();

    await switcher.selectOption("en");

    // Same slot, English copy — proves the locale actually propagated
    // through I18nContext rather than the control merely existing.
    await expect(page.getByText("Every turn of the wheel is on the record")).toBeVisible();
    await expect(page.getByText("万古轮回皆有录")).toHaveCount(0);
  });

  test("with no saved choice the theme follows the system (规范 v2)", async ({ page }) => {
    const html = page.locator("html");
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/");
    await expect(html).toHaveClass(/light/);
    await expect(html).not.toHaveClass(/dark/);

    // And keeps following it while the page is open.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(html).toHaveClass(/dark/);
    await expect(html).not.toHaveClass(/light/);
  });

  test("theme toggle flips the root theme class", async ({ page }) => {
    // v1 defaulted to dark; v2 follows the system, so pin the system to dark
    // to start from the same place the toggle sequence below assumes.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");

    const html = page.locator("html");
    await expect(html).toHaveClass(/dark/);

    await page.getByTitle("切换到浅色模式").filter({ visible: true }).click();
    await expect(html).toHaveClass(/light/);
    await expect(html).not.toHaveClass(/dark/);

    await page.getByTitle("切换到深色模式").filter({ visible: true }).click();
    await expect(html).toHaveClass(/dark/);
  });

  test("console button navigates an anonymous visitor to login", async ({ page }) => {
    await page.goto("/");

    const consoleLink = page.getByRole("link", { name: /控制台/ });
    await expect(consoleLink).toHaveAttribute("href", "/login");
    await consoleLink.click();

    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole("button", { name: zh("auth.login") })).toBeVisible();
  });
});

test.describe("Login page", () => {
  test("renders the credential form", async ({ page }) => {
    await mockApi(page);
    await page.goto("/login");

    await expect(page.getByRole("heading", { name: zh("auth.login"), level: 1 })).toBeVisible();
    await expect(page.getByLabel(zh("auth.account_or_email"))).toBeVisible();
    await expect(page.getByLabel(zh("auth.password"))).toBeVisible();
    await expect(page.getByRole("button", { name: zh("auth.login") })).toBeEnabled();
  });

  test("empty submit is blocked before any request leaves the browser", async ({ page }) => {
    const api = await mockApi(page);
    await page.goto("/login");

    await page.getByRole("button", { name: zh("auth.login") }).click();

    // WHAT ACTUALLY BLOCKS THIS — and why the comment that used to sit here
    // was describing a mechanism that does not exist.
    //
    // It said "both fields are `required`, so the browser refuses the submit",
    // and asserted `validity.valueMissing === true`. Neither holds.
    // `app/(auth)/login/page.tsx` does pass `required` to <TextField>, but
    // `Field` (src/components/ui/Field.tsx) turns it into `aria-required` and
    // never forwards it to the <input> — so there is no native constraint to
    // violate and `valueMissing` is permanently false. That assertion could
    // never pass; the two below it passed all along, for a different reason
    // than the comment gave.
    //
    // The real mechanism is the form's own validation: `handleSubmit` calls
    // `preventDefault()`, then `validate(form)` against `loginSchema` from
    // `@soulledger/core/validations`, and returns before touching the API when
    // it fails. Native constraint validation is deliberately not used here —
    // the reasoning is recorded on `Field` itself.
    await expect(page).toHaveURL(/\/login/);
    expect(api.countOf("POST", "/auth/login/")).toBe(0);

    // Assert the mechanism, not just its side effect. "No request was sent"
    // is also true of a page whose submit button is broken; what separates
    // "validation refused this" from "nothing happened" is that the form said
    // why, in the app's own locale and its own markup.
    await expect(page.getByRole("alert").filter({ hasText: "请输入用户名" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "请输入密码" })).toBeVisible();
    await expect(page.getByLabel(zh("auth.account_or_email"))).toHaveAttribute("aria-invalid", "true");
  });

  test("a window shorter than the form: the form column scrolls inside, its background never ends", async ({ page, isMobile }) => {
    // ≥ 768 the page is one screen (md:h-dvh). The form column had no overflow of its own, so in
    // a short window its content ran past the column and the page scrolled into bare canvas
    // below the column's background (user screenshot, 2026-10-03).
    test.skip(isMobile, "393 stacks the columns and the page scrolls as a whole");
    await page.setViewportSize({ width: 1440, height: 640 });
    await page.goto("/login");
    await expect(page.getByRole("button", { name: /^登录/ })).toBeAttached();
    const m = await page.evaluate(() => {
      const col = document.querySelector("form")!.closest("div.order-1") as HTMLElement;
      return { doc: document.documentElement.scrollHeight, vh: innerHeight, scroll: col.scrollHeight, client: col.clientHeight };
    });
    expect(m.doc).toBe(m.vh);
    expect(m.scroll).toBeGreaterThan(m.client); // the form really is taller than the window here
    await page.getByRole("button", { name: /^登录/ }).scrollIntoViewIfNeeded();
    await expect(page.getByRole("button", { name: /^登录/ })).toBeInViewport();
  });

  test("bad credentials surface an error and leave the user on /login", async ({ page }) => {
    const api = await mockApi(page);
    await page.goto("/login");

    await page.getByLabel(zh("auth.account_or_email")).fill("nobody");
    await page.getByLabel(zh("auth.password")).fill("wrong-password");
    await page.getByRole("button", { name: zh("auth.login") }).click();

    await expect(page.getByText("账号或密码不对")).toBeVisible();
    await expect(page.getByText("还可以再试 4 次，之后要等一会儿才能再试，最长 15 分钟。")).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
    expect(api.countOf("POST", "/auth/login/")).toBe(1);
  });

  test("a remembered account is the apps' card, not a filled box; 换一个账号 brings the box back (Design 第五十二批 F4)", async ({ page }) => {
    await mockApi(page);
    await page.addInitScript(() => {
      // Once, before the first load: 换一个账号 below must not be undone by this script on a later navigation.
      if (!sessionStorage.getItem("e2e-seeded")) {
        sessionStorage.setItem("e2e-seeded", "1");
        localStorage.setItem("soulledger_last_username", JSON.stringify({ username: "cuijue", display_name: "崔珏" }));
      }
    });
    await page.goto("/login");

    const card = page.getByTestId("login-remembered");
    await expect(card).toBeVisible();
    await expect(card).toContainText("崔珏");
    await expect(card).toContainText("cu***e");
    await expect(page.getByLabel(zh("auth.account_or_email"))).toHaveCount(0);
    await expect(page.getByLabel(zh("auth.password"))).toBeFocused();
    await expect(page.getByRole("checkbox", { name: /保持登录/ })).toBeChecked();

    await card.getByRole("button", { name: "换一个账号" }).click();
    await expect(card).toHaveCount(0);
    await expect(page.getByLabel(zh("auth.account_or_email"))).toHaveValue("");
    expect(await page.evaluate(() => localStorage.getItem("soulledger_last_username"))).toBeNull();
  });
});

test.describe("Protected routes (unauthenticated)", () => {
  const protectedRoutes = ["/dashboard", "/souls", "/users", "/audit", "/permissions", "/dispatch"];

  for (const route of protectedRoutes) {
    test(`redirects ${route} to login and preserves the target`, async ({ page }) => {
      await mockApi(page);
      await page.goto(route);

      // proxy.ts stashes the original path as ?redirect= — asserting
      // it means a redirect to a *generic* login page would fail.
      await expect(page).toHaveURL(`/login?redirect=${encodeURIComponent(route)}`);
      await expect(page.getByRole("heading", { name: zh("auth.login"), level: 1 })).toBeVisible();
    });
  }
});

test.describe("Routing edge cases", () => {
  test("unknown route redirects an anonymous visitor to login", async ({ page }) => {
    await mockApi(page);
    await page.goto("/non-existent-route-xyz");

    await expect(page).toHaveURL(/\/login\?redirect=/);
  });

  test("unknown route renders 404 for an authenticated user", async ({ page }) => {
    await setupAuthenticatedPage(page);
    await page.goto("/non-existent-route-xyz");

    // Past middleware now, so app/not-found.tsx is what should show.
    await expect(page.getByText("404")).toBeVisible();
    await expect(page.getByRole("heading", { name: "卷宗里没有这一页" })).toBeVisible();
  });

  test("welcome page is public and renders its quick actions", async ({ page }) => {
    await mockApi(page);
    await page.goto("/welcome");

    await expect(page).toHaveURL(/\/welcome/);
    await expect(page.getByRole("heading", { name: "接着做" })).toBeVisible();
  });
});

test.describe("Authenticated shell", () => {
  test("the door rail shows the role's doors, and a door's tabs are the pages the API's menu grants", async ({ page }) => {
    await setupAuthenticatedPage(page);
    await page.goto("/permissions");

    // Not redirected — the seeded cookie satisfied middleware.
    await expect(page).toHaveURL(/\/permissions/);

    // 第三十批第 4 步:门是固定的、按角色(管理员五门);≥ 769 立在左边,≤ 768 到底部(殿司不放门,收进「我」)。
    const rail = page.getByTestId("door-rail");
    await expect(rail).toBeVisible();
    await expect(rail.getByRole("link", { name: "名册" })).toHaveAttribute("href", "/souls");
    await expect(rail.getByRole("link", { name: "人间" })).toHaveAttribute("href", "/moderation");

    // 门内的页来自菜单:/permissions 在「司」里,同门的是夹具菜单里的调度、回收站、定时任务、待交付初始密码。
    // ≤ 768 没有页签条(fe-mobile 3.1):同一组页在顶栏「页名 ▾」升起的抽屉里。
    const narrow = (page.viewportSize()?.width ?? 1280) <= 768;
    if (narrow) {
      await expect(page.getByTestId("door-tabs")).toBeHidden();
      await page.getByTestId("door-page-picker").click();
    }
    const tabs = page.getByTestId(narrow ? "door-page-sheet" : "door-tabs");
    await expect(tabs).toHaveAttribute("data-door", "office");
    // 「司」在宽屏是两行(2026-12-28):第一行六节,点一节去它的第一页;第二行只有当前这一节的页。窄屏抽屉照旧全列。
    for (const [page_, section, href] of [
      ["调度管理", "殿司", "/dispatch"],
      ["回收站", "审计", "/recycle-bin"],
      ["定时任务", "系统", "/scheduler"],
    ]) {
      await expect(tabs.getByRole("link", { name: narrow ? page_ : section, exact: true })).toHaveAttribute("href", href);
      if (!narrow) await expect(tabs.getByRole("link", { name: page_ })).toHaveCount(0);
    }
    await expect(tabs.getByRole("link", { name: "权限管理" })).toHaveAttribute("href", "/permissions");
    if (!narrow) {
      // 两行的高写进 `--door-tabs-on`,内容按它让位:量出来的要等于写的。
      const said = await page.evaluate(() => parseInt(getComputedStyle(document.documentElement).getPropertyValue("--door-tabs-on"), 10));
      expect(Math.abs((await tabs.boundingBox())!.height - said)).toBeLessThanOrEqual(2);
    }
    await expect(tabs.getByRole("link", { name: "权限管理" })).toHaveAttribute("aria-current", "page");
    // Absence: a page of another door is not a tab here.
    await expect(tabs.getByRole("link", { name: "灵魂" })).toHaveCount(0);
  });

  test("跳到正文 (A1, 2026-10-30): the first Tab shows it, Enter puts focus on the page past nav and toolbar", async ({ page }) => {
    await setupAuthenticatedPage(page);
    await page.goto("/dashboard");
    await expect(page.getByTestId("app-content")).toBeVisible();

    const skip = page.getByTestId("skip-to-main");
    // Hidden until focused: sr-only clips it to 1px, it is not display:none.
    expect((await skip.boundingBox())?.width ?? 0).toBeLessThanOrEqual(1);
    await page.keyboard.press("Tab");
    await expect(skip).toBeFocused();
    await expect(skip).toHaveText("跳到正文");
    expect((await skip.boundingBox())!.width).toBeGreaterThan(20);

    await page.keyboard.press("Enter");
    await expect(page.locator("main#main")).toBeFocused();
    await expect(page.locator("main")).toHaveCount(1);
  });

  test("⌘K / Ctrl K opens 全局搜索 on the first press (its code arrives by next/dynamic, B3)", async ({ page }) => {
    await setupAuthenticatedPage(page);
    await page.goto("/dashboard");
    // The entry (placeholder or real) is drawn once the user has resolved — before that there is no search to open.
    await expect(page.locator('[data-testid^="global-search-entry"]:visible')).toBeVisible();
    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByRole("dialog", { name: "全局搜索" })).toBeVisible();
  });
});
