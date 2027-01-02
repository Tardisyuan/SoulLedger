import { test, expect, setupAuthenticatedPage } from "./fixtures";

/**
 * 弹层圆角(用户 2026-11-08 报:右上角弹层圆角不统一):通知、用户菜单、⌘K 搜索、toast 的 computed border-radius
 * 都是 6px(v4 `--radius-panel`)。
 */

test.describe("弹层圆角 · 6px", () => {
  test("通知、用户菜单、全局搜索、toast 的圆角都是 --radius-panel", async ({ page, isMobile }) => {
    await setupAuthenticatedPage(page);
    await page.goto("/dashboard");
    const radius = (sel: string) =>
      page.locator(sel).first().evaluate((el) => getComputedStyle(el).borderTopLeftRadius + " " + getComputedStyle(el).borderBottomRightRadius);

    await page.getByTestId("global-topbar").getByRole("button", { name: /^通知/ }).click();
    const notif = page.locator('[role="dialog"]').filter({ hasText: "通知" }).first();
    await expect(notif).toBeVisible();
    expect(await notif.evaluate((el) => getComputedStyle(el).borderRadius)).toBe("6px");
    await page.keyboard.press("Escape");

    // ≤ 768 the toolbar has no user menu (fe-mobile 3.1): its items are in the door bar's 「我」 sheet, which is a bottom
    // sheet with square corners, not a popover.
    if (!isMobile) {
      await page.getByTestId("user-menu").click();
      const menu = page.locator('[role="dialog"]').filter({ has: page.locator('a[href="/profile"]') }).first();
      await expect(menu).toBeVisible();
      expect(await menu.evaluate((el) => getComputedStyle(el).borderRadius)).toBe("6px");
      await page.keyboard.press("Escape");
    }

    if (!isMobile) {
      // ≤ 768 搜索是全屏,不圆。
      await expect(page.locator('[data-testid^="global-search-entry"]:visible')).toBeVisible();
      await page.keyboard.press("ControlOrMeta+k");
      await expect(page.getByTestId("global-search")).toBeVisible();
      expect(await radius('[data-testid="global-search"]')).toBe("6px 6px");
      await page.keyboard.press("Escape");
    }

    // toast 由 Toast.tsx 直接写 DOM;这里量的是 globals.css 里 `.toast` 那条规则本身。
    await page.evaluate(() => {
      const el = document.createElement("div");
      el.className = "toast";
      el.id = "probe-toast";
      el.textContent = "probe";
      document.body.appendChild(el);
    });
    expect(await radius("#probe-toast")).toBe("6px 6px");
  });
});
