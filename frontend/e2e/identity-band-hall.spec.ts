/**
 * 页头的殿名是本殿自己的名字(用户 2027-01-01;此前是「<冥界名> · 第十殿」)。地府分司,司名接在后面。
 * fixtures 的租户是 CN_DIYU,写「第五殿」。殿名在页头标题上方那一行等宽小字里
 * (`[data-page-shell-eyebrow]`,后面可能还接着案号或页面自己的眉题)。四种写法各取一页:
 * 概览(不写司)、语料 → 典籍司、权限 → 规制司、审判列表 → 刑名司。
 */
import { expect, test, setupAuthenticatedPage } from "./fixtures";

for (const [path, hall] of [
  ["/dashboard", "第五殿"],
  ["/corpus", "第五殿 · 典籍司"],
  ["/permissions", "第五殿 · 规制司"],
  ["/judgment", "第五殿 · 刑名司"],
] as const) {
  test(`${path} 的殿名是「${hall}」`, async ({ page }) => {
    await setupAuthenticatedPage(page);
    await page.goto(path);
    const meta = page.getByTestId("page-head").locator("[data-page-shell-eyebrow]");
    await expect(meta).toHaveText(new RegExp(`^${hall}( · |$)`));
    // One header: the old band (and its second title) is gone.
    await expect(page.getByTestId("plaque")).toHaveCount(0);
    await expect(page.locator("h1")).toHaveCount(1);
  });
}
