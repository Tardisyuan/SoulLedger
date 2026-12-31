import { expect, test, type Page } from "@playwright/test";
import { zh } from "../fixtures";
import { clean, enter, recording, rows, signOut, watch } from "./support";

/** Claims the first unclaimed case in the queue and returns the soul's name. */
async function claimFirst(page: Page): Promise<string> {
  await page.goto("/judgment");
  const row = page.getByTestId("queue-group-unclaimed").getByTestId("queue-row").filter({ has: page.getByRole("button", { name: "认领", exact: true }) }).first();
  await expect(row).toBeVisible();
  const name = (await row.getByRole("link").first().innerText()).trim();
  await row.getByRole("button", { name: "认领", exact: true }).click();
  await expect(page.getByTestId("queue-group-mine").getByTestId("queue-row").filter({ hasText: name })).toBeVisible();
  return name;
}

async function concludeOpen(page: Page, name: string, verdict: "PASSED" | "FAILED"): Promise<void> {
  await page.getByTestId("queue-group-mine").getByTestId("queue-row").filter({ hasText: name }).getByRole("link").first().click();
  await page.waitForURL(/\/judgment\/[0-9a-f-]{36}/);
  await page.getByRole("radio").and(page.locator(`[value="${verdict}"]`)).check({ force: true });
  await page.getByRole("textbox", { name: "判词", exact: true }).fill("依功过与证据而断。"); // no seal without words
  await page.getByRole("button", { name: "落印", exact: true }).click();
  // With the flow's stations to pick, there is one more step before the stamp.
  const next = page.getByRole("button", { name: "下一步" });
  const final = page.getByRole("button", { name: /落判并发起|落印并结案|不过 · 落印/ });
  await expect(next.or(final).first()).toBeVisible();
  // v4 S10: a failed original names its reason first (the first the hall offers); the stamp stays grey until then.
  const reasons = page.getByTestId("reject-reasons");
  if (await reasons.isVisible()) await reasons.locator("input:not([disabled])").first().check({ force: true });
  if (await next.isVisible()) await next.click();
  await final.first().click();
  // The layer says so once the write has answered. Leaving the page before that drops the write; `current-ruling` is no
  // sign of it — the desk draws one for screen readers before anything is stamped (flaky 2026-12-31).
  await expect(page.getByTestId("confirm-layer").getByText(zh("judgment.desk.recorded"))).toBeVisible();
}

test("the judge claims a case, concludes it, and a disposition comes out", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge");
  const name = await claimFirst(page);
  await concludeOpen(page, name, "FAILED");

  await page.goto("/judgment");
  await expect(page.getByTestId("queue-row").first()).toBeVisible();
  await expect(page.getByTestId("queue-group-mine").getByText(name)).toHaveCount(0);
  await page.goto("/disposition");
  await expect(page.locator("main").getByText(name).first()).toBeVisible();
  // A reload keeps the session's world.
  await page.reload();
  await expect(page.locator("main").getByText(name).first()).toBeVisible();
  clean(seen, "the judge's main line");
});

// 落印之后的那圈光(`Seal.tsx` `useStamp`:320ms 的压印之后,第二段 WAAPI `STAMP_GLOW_KEYFRAMES` 从印边散开一圈
// `--color-glow`)。jest 只测得到 `animate` 被调用;这里在真浏览器里看它确实挂在落判层的那枚印上。
// 不在落定之后去读 `getAnimations()`:光一共约 0.94 s(延迟 240 + 700),读晚了它已经结束、从列表里消失,
// 红的原因会是「慢」。改成在 `animate` 被调用的那一刻记下:是哪枚印、关键帧动的是哪些属性、它在不在那枚印的
// `getAnimations()` 里。减少动态效果时印直接是落定的样子,一段都不该有。
type SealAnimation = { props: string[]; listed: boolean };
async function recordSealAnimations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const log: SealAnimation[] = [];
    (window as unknown as { __sealAnims: SealAnimation[] }).__sealAnims = log;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, ...args: Parameters<Element["animate"]>) {
      const a = animate.apply(this, args);
      if (this.matches("[data-testid='confirm-layer'] [data-testid='seal']")) {
        const frames = (a.effect as KeyframeEffect | null)?.getKeyframes() ?? [];
        const props = [...new Set(frames.flatMap((k) => Object.keys(k).filter((p) => !["offset", "easing", "composite", "computedOffset"].includes(p))))];
        log.push({ props: props.sort(), listed: this.getAnimations().includes(a) });
      }
      return a;
    };
  });
}
const sealAnimations = (page: Page) => page.evaluate(() => (window as unknown as { __sealAnims: SealAnimation[] }).__sealAnims);

for (const reduced of [false, true]) {
  // Batch 53 G1: one CSS stamp (`.stamp-in`) everywhere — 1.18× → 1 in 200ms, no halo; reduced motion = a 120ms fade.
  // No script animation at all any more (the 1.7× WAAPI drop and its box-shadow glow are gone).
  test(`the verdict seal stamps once with no glow${reduced ? " — a plain fade under reduced motion" : ""}`, async ({ page, context }) => {
    const seen = watch(context, page);
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    await recordSealAnimations(page);
    await enter(page, "judge");
    const name = await claimFirst(page);
    await concludeOpen(page, name, "FAILED");
    const layer = page.getByTestId("confirm-layer");
    const seal = layer.getByTestId("seal");
    await expect(seal).toBeVisible(); // 印真的落了 —— 不然下面量的是一枚不存在的印
    await expect(seal).toHaveClass(/\bstamp-in\b/);
    expect(await sealAnimations(page)).toEqual([]); // no Element.animate() on the seal — and so no glow keyframes
    expect(await seal.evaluate((el) => getComputedStyle(el).animationName)).toBe(reduced ? "seal-fade" : "seal-stamp");
    expect(await seal.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
    clean(seen, "the verdict seal");
  });
}

// Only a flow whose current stop names the account can be decided (`canDecide` in demo/flows.ts, the server's rule): the
// Egyptian judge's heart-weighing flows wait on the judges (stops 2 and 4, a 通知 between), then on named actors.
const judgedFlow = () => rows(recording("judge_eg"), "/workflows/").find((w) => w.status === "IN_PROGRESS" && w.case_type === "HEART_WEIGHING")?.id;
// The one recorded flow a demo account fills at every stop (scripts/demo-seed.py `seed_walkable_flow`): the European
// judge's 炼狱复核, three stops all the role JUDGE's.
const walkableFlow = () => rows(recording("judge_eu"), "/workflows/").find((w) => w.status === "IN_PROGRESS" && w.case_type === "PURGATORY_REVIEW")?.id;

async function decide(page: Page, verdict: string): Promise<void> {
  const radio = page.locator(`input[type="radio"][value="${verdict}"]`).first();
  await radio.locator("xpath=ancestor::label").click();
  await expect(radio).toBeChecked();
  await page.getByRole("button", { name: "提交决定" }).click();
}

test("an approval flow moves on through the judge's stops, and stops offering a decision at someone else's", async ({ page, context }) => {
  test.setTimeout(60000);
  const seen = watch(context, page);
  await enter(page, "judge_eg");
  await page.goto(`/workflow/${judgedFlow()}`);
  const main = page.locator("main");
  const submit = page.getByRole("button", { name: "提交决定" });
  await expect(submit).toBeVisible();
  // Stop 2, then (past the 通知) stop 4; stop 5 names an actor, so the form goes.
  let decided = 0;
  for (; decided < 5 && (await submit.isVisible()); decided += 1) {
    const before = await main.innerText();
    await decide(page, "PASSED");
    await expect.poll(async () => (await main.innerText()) !== before).toBe(true);
    await page.waitForTimeout(150);
  }
  expect(decided).toBe(2);
  await expect(submit).toHaveCount(0);
  // `title` carries the raw status (<DomainEnum>): still open, waiting on the next approver.
  await expect(page.getByTitle("COMPLETED").filter({ visible: true })).toHaveCount(0);
  await page.reload();
  await expect(main).toBeVisible();
  await expect(submit).toHaveCount(0);
  clean(seen, "workflow approve");
});

test("an approval flow can be walked to its end", async ({ page, context }) => {
  test.setTimeout(60000);
  const seen = watch(context, page);
  await enter(page, "judge_eu");
  const id = walkableFlow();
  expect(id).toBeTruthy();
  await page.goto(`/workflow/${id}`);
  const main = page.locator("main");
  const submit = page.getByRole("button", { name: "提交决定" });
  await expect(submit).toBeVisible();
  // `title` carries the raw status (<DomainEnum>); the words 流程完成 also appear in the page's legend.
  const done = page.getByTitle("COMPLETED").filter({ visible: true }).first();
  let decided = 0;
  for (; decided < 6 && !(await done.isVisible()); decided += 1) {
    const before = await main.innerText();
    await decide(page, "PASSED");
    await expect.poll(async () => (await main.innerText()) !== before).toBe(true);
    await page.waitForTimeout(150);
  }
  expect(decided).toBe(3);
  await expect(done).toBeVisible();
  await expect(submit).toHaveCount(0);
  await page.reload();
  await expect(done).toBeVisible();
  clean(seen, "workflow walked to its end");
});

test("an approval flow can be rejected", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge_eg");
  await page.goto(`/workflow/${judgedFlow()}`);
  await page.locator('input[type="radio"][value="REJECTED"]').first().locator("xpath=ancestor::label").click();
  await page.getByRole("textbox", { name: zh("workflow.detail.decision.reason") }).first().fill("演示:驳回");
  await page.getByRole("button", { name: "提交决定" }).click();
  await expect(page.locator("main")).toContainText("已拒绝");
  await page.goto("/workflow");
  clean(seen, "workflow reject");
});

test("a proposed dispatch can be approved, and it leaves the waiting list", async ({ page, context }) => {
  const seen = watch(context, page);
  const proposed = rows(recording("admin"), "/dispatch/records/").find((d) => d.status === "PROPOSED");
  await enter(page, "admin");
  await page.goto(`/dispatch/${proposed?.id}`);
  await expect(page.locator("main")).toContainText("待审批");
  await page.getByRole("button", { name: "批准" }).click();
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: "批准" }).click();
  await expect(page.locator("main")).toContainText("已批准");
  await page.goto("/dispatch");
  await expect(page.locator("main")).toContainText(String(proposed?.soul_name));
  await page.goto(`/dispatch/${proposed?.id}`);
  await expect(page.locator("main")).toContainText("已批准");
  clean(seen, "dispatch approval");
});

test("a post and a comment can be written, and stay after a reload", async ({ page, context }) => {
  const seen = watch(context, page);
  // /social is moderators' and admins' only since Design batch 36 (a judge gets the 403 page).
  await enter(page, "moderator");
  await page.goto("/social");
  await page.getByPlaceholder("今天想说点什么").filter({ visible: true }).fill("第五殿今日无事,奈何桥水位如常。");
  await page.getByRole("button", { name: "发布" }).click();
  const card = page.locator("main").getByText("第五殿今日无事,奈何桥水位如常。").first();
  await expect(card).toBeVisible();
  await page.reload();
  await expect(card).toBeVisible();
  await card.click();
  await page.waitForURL(/\/social\/[0-9a-f-]{36}/);
  await page.getByPlaceholder("写评论…").fill("收到,已转告摆渡人。");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.locator("main").getByText("收到,已转告摆渡人。").first()).toBeVisible();
  clean(seen, "social");
});

test("the moderator hides a reported post and lifts a mute", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "moderator");
  await page.goto("/moderation");
  const before = rows(recording("moderator"), "/social-moderation/reports/").filter((r) => r.status === "OPEN")[0];
  const item = page.locator("main li").filter({ hasText: String(before.content_excerpt).slice(0, 8) }).first();
  await item.getByRole("button").first().click();
  const detail = page.getByRole("region", { name: "审阅详情" });
  await detail.getByLabel("隐藏 / 删除理由（会告诉作者）").selectOption("ABUSE");
  await detail.getByRole("button", { name: /^隐藏/ }).click();
  await expect(page.locator("main li").filter({ hasText: String(before.content_excerpt).slice(0, 8) })).toHaveCount(0);
  await page.getByRole("radio", { name: /^已处理/ }).click();
  await expect(page.locator("main")).toContainText(String(before.content_excerpt).slice(0, 8));

  await page.getByRole("radio", { name: /^禁言\s*(，\d+ 条)?$/ }).first().click();
  await page.getByRole("button", { name: "解除禁言" }).first().click();
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: "解除禁言" }).click();
  await expect(page.getByRole("button", { name: "解除禁言" })).toHaveCount(0);
  clean(seen, "moderation");
});

test("the admin creates a user and a role", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "admin");
  await page.goto("/users");
  await page.getByRole("button", { name: /新建用户/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/用户名/).fill("demo_new_officer");
  await dialog.getByLabel(/邮箱/).fill("new@underworld.example");
  await dialog.getByLabel(/^密码|初始密码/).first().fill("Demo-Only-Passw0rd!");
  await dialog.getByRole("button", { name: /新建|保存|确定/ }).last().click();
  await expect(page.locator("main")).toContainText("demo_new_officer");
  await page.reload();
  await expect(page.locator("main")).toContainText("demo_new_officer");

  await page.goto("/permissions");
  await page.getByRole("radio", { name: /^角色/ }).first().click();
  await page.getByRole("button", { name: /新建角色/ }).click();
  const roleDialog = page.getByRole("dialog");
  await roleDialog.locator("input").first().fill("FERRYMAN");
  await roleDialog.locator("input").nth(1).fill("摆渡人");
  await roleDialog.getByRole("button", { name: /新建|保存|确定/ }).last().click();
  await expect(page.locator("main")).toContainText("摆渡人");
  clean(seen, "users and roles");
});

test("signing out and back in brings the seed back", async ({ page }) => {
  await enter(page, "judge");
  const name = await claimFirst(page);
  await expect(page.getByTestId("queue-group-mine").getByText(name)).toBeVisible();
  await signOut(page);
  await enter(page, "judge");
  await page.goto("/judgment");
  await expect(page.getByTestId("queue-group-unclaimed").getByText(name)).toBeVisible();
  await expect(page.getByTestId("queue-group-mine").getByText(name)).toHaveCount(0);
});

test("two visitors do not see each other's changes", async ({ browser }) => {
  const one = await (await browser.newContext()).newPage();
  const two = await (await browser.newContext()).newPage();
  await enter(one, "judge");
  await enter(two, "judge");
  const name = await claimFirst(one);
  await two.goto("/judgment");
  await expect(two.getByTestId("queue-group-unclaimed").getByText(name)).toBeVisible();
});

test("a second tab starts from the seed", async ({ context, page }) => {
  await enter(page, "judge");
  const name = await claimFirst(page);
  const tab = await context.newPage();
  await tab.goto("/judgment");
  await expect(tab.getByTestId("queue-group-unclaimed").getByText(name)).toBeVisible();
});

test("a disposition can be carried out, and the realm's list moves", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "admin");
  await page.goto("/disposition");
  const before = await page.locator("main").innerText();
  await page.getByRole("button", { name: "执行处置", disabled: false }).first().click();
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: /确认|执行/ }).last().click();
  await expect.poll(async () => (await page.locator("main").innerText()) !== before).toBe(true);
  clean(seen, "disposition execute");
});

test("the assistant answers, and says it is a demo", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge");
  await page.getByTestId("officer-assist-entry").click();
  const box = page.getByPlaceholder("问一个关于这套后台的问题");
  await box.fill("我的队列有多少?");
  await box.press("Enter");
  await expect(page.getByTestId("assist-stream-text").or(page.getByText("这是演示环境")).first()).toContainText("这是演示环境");
  clean(seen, "assistant");
});

test("an export downloads a CSV of the list", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge");
  await page.goto("/souls");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /导出/ }).first().click();
  await download;
  clean(seen, "export");
});

test("the case desk counts down as cases are ruled on, and the old triage address leads there", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge");
  await page.goto("/judgment/queue");
  await expect(page).toHaveURL(/\/desk$/);
  await expect(page.getByTestId("desk-rail")).toHaveAttribute("data-state", "judge");
  const total = Number(/\/ (\d+)/.exec((await page.getByTestId("desk-progress").textContent()) ?? "")?.[1]);
  expect(total).toBeGreaterThan(1);
  // 1 selects, Ctrl/⌘+Enter seals (fast-track, 2026-11-14); the row leaves at once, the ruling is sent after 5 s.
  await page.keyboard.press("1");
  await page.locator("#desk-verdict-notes").fill("功过相抵。"); // no seal without words
  await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("desk-progress")).toContainText(`/ ${total - 1}`);
  await expect(page.getByTestId("desk-undo")).toBeHidden({ timeout: 15000 });
  await expect(page.getByTestId("desk-progress")).toContainText(`/ ${total - 1}`);
  clean(seen, "case desk");
});

test("the bell lists unread notifications, and reading them clears the badge", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge");
  await page.goto("/dashboard");
  const bell = page.getByRole("button", { name: /^通知中心 \(\d+\)$/ });
  const before = Number(/\((\d+)\)/.exec((await bell.getAttribute("aria-label")) ?? "")?.[1]);
  expect(before).toBeGreaterThan(0);
  await bell.click();
  await expect(page.getByRole("link", { name: /查看全部/ }).first()).toBeVisible();
  await page.goto("/notifications");
  await page.getByRole("button", { name: "标为已读" }).first().click();
  await expect(page.getByRole("button", { name: `通知中心 (${before - 1})` })).toBeVisible();
  await page.getByRole("button", { name: "全部已读" }).click();
  await expect(page.getByRole("button", { name: "通知中心", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "通知中心", exact: true })).toBeVisible();
  clean(seen, "bell");
});

test("the souls died on different days, and the dashboard's trend is not a flat line", async ({ page, context }) => {
  const seen = watch(context, page);
  const deaths = rows(recording("admin"), "/souls/").map((s) => JSON.stringify(s.death_date)).filter((d) => d !== "null");
  // Half, not 80%: the seed spreads deaths over days relative to the recording day, so collisions drift with the date
  // (2026-11-12: 62 → 60 of 76 between two recordings of the same seed). Broken spread_time puts them all on one day.
  expect(new Set(deaths).size).toBeGreaterThan(deaths.length / 2);
  const events = rows(recording("admin"), "/events/").map((e) => String(e.create_time ?? e.created_at ?? e.timestamp).slice(0, 10));
  // The recording keeps the newest 200 events. Since judges got this week's verdicts (564986ab8) those 200 fall on
  // 4 days, not 6+; what this guards is spread_time working at all (broken, every event lands on one day).
  expect(new Set(events).size).toBeGreaterThan(3);
  await enter(page, "admin");
  await page.goto("/dashboard");
  await expect(page.locator("main svg polyline").first()).toBeAttached();
  const lines = await page.locator("main svg polyline").evaluateAll((els) => els.map((e) => e.getAttribute("points") ?? ""));
  const shapes = lines.map((l) => new Set(l.trim().split(/\s+/).map((p) => p.split(",")[1])).size);
  expect(Math.max(...shapes)).toBeGreaterThan(3);
  clean(seen, "time");
});

test("a sentence request can be decided", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge");
  await page.goto("/sentence-requests");
  const main = page.locator("main");
  await expect(main.getByRole("button", { name: /批准|同意/ }).first()).toBeVisible();
  const before = await main.getByRole("button", { name: /批准|同意/ }).count();
  await main.getByRole("button", { name: /批准|同意/ }).first().click();
  const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog"));
  if (await dialog.isVisible().catch(() => false)) {
    const why = dialog.locator("textarea").first();
    if (await why.isVisible().catch(() => false)) await why.fill("演示:准");
    await dialog.getByRole("button", { name: /批准|同意|确认/ }).last().click();
  }
  await expect(main.getByRole("button", { name: /批准|同意/ })).toHaveCount(before - 1);
  clean(seen, "sentence requests");
});

test("the recycle bin has entries, and restoring one puts the soul back", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "admin");
  await page.goto("/recycle-bin");
  await expect(page.locator("main")).toContainText("无名氏甲");
  const row = page.locator("main tr").filter({ hasText: "无名氏甲" });
  await row.getByRole("button", { name: /恢复/ }).click();
  const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog"));
  if (await dialog.isVisible().catch(() => false)) await dialog.getByRole("button", { name: /恢复|确认/ }).last().click();
  await expect(page.locator("main")).not.toContainText("无名氏甲");
  await page.goto("/souls");
  await expect(page.locator("main")).toContainText("无名氏甲");
  clean(seen, "recycle bin");
});

test("capture warrants are due", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge");
  await page.goto("/judgment/capture-due");
  await expect(page.locator("main")).toContainText("李靖");
  clean(seen, "capture due");
});

test("a letter can be read and answered", async ({ page, context }) => {
  const seen = watch(context, page);
  // The hall's inbox is the administrator's in the demo: the moderator keeps the circle only, and no judge holds soul_inbox.
  await enter(page, "admin");
  await page.goto("/soul-inbox");
  const main = page.locator("main");
  await main.getByText("未读", { exact: true }).first().click();
  await expect(main).toContainText("托梦");
  const box = main.locator("textarea").filter({ visible: true }).first();
  await box.fill("已阅。待结案后再议。");
  await main.getByRole("button", { name: /发送|回信|回复/ }).filter({ visible: true }).first().click();
  await expect(main).toContainText("已阅。待结案后再议。");
  clean(seen, "inbox");
});

test("each soul's values sit under their own column headers", async ({ page, context }) => {
  const seen = watch(context, page);
  await enter(page, "judge");
  // By name: which page of the list a soul lands on follows the seed's random ages, not the soul.
  await page.goto("/souls?q=项羽");
  await expect(page.locator("main tbody tr").first()).toBeVisible();
  const headers = (await page.locator("main").getByRole("columnheader").allInnerTexts()).map((h) => h.trim());
  const column = headers.findIndex((h) => h.includes("死亡时间"));
  expect(column).toBeGreaterThan(0);
  const named = page.locator("main tbody tr").filter({ hasText: "项羽" }).first();
  await expect(named.locator("td").nth(column)).toContainText("前202年");
  clean(seen, "souls columns");
});

// A link from an older recording (every re-seed mints new ids) or a mistyped id: the soul is simply not there, as on
// the server — not a 500 from a page that got an empty 200 (2026-11-08, /souls/c7b8d72b-… on the live demo).
test("a soul id the recording does not have is a not-found page, not a crash", async ({ page }) => {
  await enter(page, "judge");
  await page.goto("/souls/c7b8d72b-ffa4-4138-a766-aa73ffb1fbbc");
  const main = page.locator("main");
  await expect(main).toContainText(/灵魂未找到|无权查看或已不存在|不存在/);
  await expect(main).not.toContainText(/Cannot read properties|系统发生错误/);
});
