import type { Page } from "@playwright/test";
import { test, expect, deskOf, dossierOf, mockApi, OPENED_JUDGMENT, SOUL_DETAIL, SOUL_LEDGER, TEST_USER, zh } from "./fixtures";

/**
 * 案卷台(Design 第三十批 第 2 步):判官登录就到 `/desk`;J 挪到下一件,↵ 打开卷宗(`/judgment/<id>`)。
 * 路由层的 mock 与其他 spec 相同(fixtures.ts);这里钉的是前端的行为。
 */
const JUDGE = {
  id: 7,
  username: "desk_judge",
  display_name: "崔判官",
  email: "desk@soulledger.test",
  role: "JUDGE" as const,
  tenant: TEST_USER.tenant,
};
const CODENAMES = ["soul.read", "judgment.read", "judgment.execute"];

const MINE = { ...OPENED_JUDGMENT, soul_name: "赵志强", court: "第一殿", source: "queue", claimed_by_name: "崔判官" };
const UNCLAIMED = { ...OPENED_JUDGMENT, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", case_number: "CN-2026-0002", soul_name: "哪吒", court: "第一殿", source: "city_god" };

async function signInAsJudge(page: Page) {
  const api = await mockApi(page);
  api.on("POST", "/auth/login/", (call) => {
    if (call.body?.username !== JUDGE.username) return { status: 401, body: { detail: "No active account found with the given credentials" } };
    return { body: { access: "e2e.judge.access", refresh: "e2e.judge.refresh", user: { ...JUDGE, permissions: CODENAMES } } };
  });
  api.on("GET", "/perm/role-permissions/", { role: "JUDGE", permissions: CODENAMES, details: [] });
  // Two requests: the stack (`/dossiers/desk/`) and the open case (`/dossiers/:id/`). `desk/` after `:id/`: routes are
  // unshifted (the last registered wins), and `:id` matches `desk` too.
  api.on("GET", "/dossiers/:id/", (call) => ({ body: dossierOf(call.path.includes(UNCLAIMED.id) ? UNCLAIMED : MINE) }));
  api.on("GET", "/dossiers/desk/", deskOf({ mine: [MINE], unclaimed: [UNCLAIMED] }));

  await page.goto("/login");
  await page.getByLabel(zh("auth.account_or_email")).fill(JUDGE.username);
  await page.getByLabel(zh("auth.password")).fill("correct-horse-battery");
  await page.getByRole("button", { name: zh("auth.login") }).click();
  await expect(page).toHaveURL(/\/desk$/);
  return api;
}

test.describe("案卷台", () => {
  test("a judge lands on the desk, J moves to the next case, Enter opens it", async ({ page, isMobile }) => {
    test.skip(isMobile, "393 opens a case full-screen on tap; the keys are the desktop desk's");
    const api = await signInAsJudge(page);

    const desk = page.getByTestId("case-desk");
    await expect(desk.getByTestId(`desk-row-${MINE.id}`)).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("desk-overview")).toContainText("无超期");
    await expect(page.getByRole("heading", { level: 1, name: "赵志强" })).toBeVisible();

    await page.keyboard.press("j");
    await expect(desk.getByTestId(`desk-row-${UNCLAIMED.id}`)).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("heading", { level: 1, name: "哪吒" })).toBeVisible();

    // Absence: the desk no longer sends the four group lists or the soul's path it used to.
    expect(api.calls.filter((c) => c.method === "GET" && ((c.path === "/judgment/" && "group" in c.query) || /^\/souls\/[^/]+\/path\/$/.test(c.path)))).toEqual([]);

    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/judgment/${UNCLAIMED.id}$`));
  });

  // fe-mobile 3.2: at 393 a tap on a row is a navigation, so the phone's back gesture returns to the stack instead of
  // leaving the desk.
  test("393: tapping a case pushes ?case=, and back returns to the stack", async ({ page, isMobile }) => {
    test.skip(!isMobile, "the desktop desk selects in place and keeps the address");
    await signInAsJudge(page);
    const desk = page.getByTestId("case-desk");
    await desk.getByTestId(`desk-row-${UNCLAIMED.id}`).click();
    await expect(page).toHaveURL(new RegExp(`/desk\\?case=${UNCLAIMED.id}$`));
    await expect(desk).toHaveAttribute("data-open", "");
    await expect(page.getByRole("heading", { level: 1, name: "哪吒" })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/desk$/);
    await expect(desk).not.toHaveAttribute("data-open", "");
    await expect(desk.getByTestId(`desk-row-${UNCLAIMED.id}`)).toBeVisible();
  });
});

/**
 * 分诊(`/judgment/queue`)2026-12-28 并进案卷台:旧网址跳过来,`?at=` 换成 `?case=`;一件一件判、放进待定、看界域与账簿都在这里。
 */
test.describe("案卷台接过分诊", () => {
  const JUDGED = { ...MINE, kind: "RETRIAL", claimed_by: JUDGE.id };
  const judgable = (row: typeof MINE) => ({ ...dossierOf(row), actions: { claim: false, release: true, conclude: true, refusals: {} } });

  test("the old address lands on the same case here", async ({ page }) => {
    await signInAsJudge(page);
    await page.goto(`/judgment/queue?at=${UNCLAIMED.id}`);
    await expect(page).toHaveURL(new RegExp(`/desk\\?case=${UNCLAIMED.id}$`));
    await expect(page.getByRole("heading", { level: 1, name: "哪吒" })).toBeVisible();
    await page.goto("/judgment/queue");
    await expect(page).toHaveURL(/\/desk$/);
  });

  test("1 selects, Ctrl+Enter seals, the next case is up at once and the verdict goes out after 5 s", async ({ page, isMobile }) => {
    test.skip(isMobile, "393 judges on the dossier page");
    const api = await signInAsJudge(page);
    api.on("GET", "/dossiers/:id/", (call) => ({ body: call.path.includes(UNCLAIMED.id) ? dossierOf(UNCLAIMED) : judgable(JUDGED) }));
    api.on("GET", "/dossiers/desk/", deskOf({ mine: [JUDGED], unclaimed: [UNCLAIMED] }));
    api.on("POST", "/judgment/:id/conclude/", (call) => ({ body: { ...JUDGED, verdict: call.body?.verdict, is_final: true } }));
    await page.goto("/desk");
    await expect(page.getByTestId("desk-rail")).toHaveAttribute("data-state", "judge");
    await expect(page.getByTestId("desk-progress")).toHaveText("第 1 / 2 件");
    await page.keyboard.press("1");
    // The verdict needs its words (2026-12-31); Ctrl+Enter works from inside the box.
    await expect(page.getByTestId("desk-rail-seal")).toBeDisabled();
    await page.locator("#desk-verdict-notes").fill("功过相抵");
    await page.keyboard.press("Control+Enter");
    await expect(page.getByRole("heading", { level: 1, name: "哪吒" })).toBeVisible();
    await expect(page.getByTestId("desk-undo")).toBeVisible();
    expect(api.countOf("POST", "/judgment/:id/conclude/")).toBe(0);
    await expect.poll(() => api.countOf("POST", "/judgment/:id/conclude/"), { timeout: 10_000 }).toBe(1);
    // No `create_workflow` at all (batch 43): the server decides, and an explicit false would be refused.
    expect(api.lastCall("POST", "/judgment/:id/conclude/")?.body).toEqual({ verdict: "PASSED", notes: "功过相抵" });
  });

  test("S asks for a reason and holds the case; the realms, past lives and ledger open on demand", async ({ page, isMobile }) => {
    test.skip(isMobile, "the keys are the desktop desk's");
    const api = await signInAsJudge(page);
    api.on("GET", "/judgment/next/", {
      total: 2, remaining: 2, skipped: 0, position: 1, judgment: MINE, soul: SOUL_DETAIL, ledger: SOUL_LEDGER, prior_cycles: [],
      realm_options: [{ id: "realm-1", realm_code: "DY_01_HEAVEN", civilization: "CHINESE", display_name: "天道", name_local: "天道", realm_type: "HEAVEN", tier: 1, is_eternal: false }],
    });
    api.on("POST", "/judgment/:id/defer/", { ...MINE });
    const evidence = page.getByTestId("desk-evidence");
    await expect(evidence).toBeVisible();
    expect(api.countOf("GET", "/judgment/next/")).toBe(0);
    await evidence.locator("summary").click();
    await expect(evidence.getByRole("heading", { name: "可去往的界域" })).toBeVisible();
    await expect(evidence.getByText("天道")).toBeVisible();

    await page.keyboard.press("s");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill("等城隍补录");
    await dialog.getByRole("button", { name: "放进待定" }).click();
    await expect.poll(() => api.countOf("POST", "/judgment/:id/defer/")).toBe(1);
    expect(api.lastCall("POST", "/judgment/:id/defer/")?.body).toEqual({ reason: "等城隍补录" });
  });
});
