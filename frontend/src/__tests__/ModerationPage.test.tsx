/**
 * app/moderation/page.tsx — the officer side of the soul circle, four segments
 * (举报 / 敏感词 / 禁言 / 已处理, C 组 08 + E 组 08b / 08c / 08d).
 *
 * `RequirePermission` / `usePermissions` run for real against a stubbed
 * `useTenant` (SchedulerPage.test.tsx says why). Copy is the real zh-Hans
 * bundle, so a key the page asks for that the bundle lacks shows up as a miss.
 * The API module is the only thing stubbed.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import ModerationPage from "@/app/moderation/page";
import { tZh } from "./support/zhBundle";

import { rangeStart } from "@/src/components/moderation/HandledSection";
import { renderWithProviders } from "./support/render";
import { mockShowToast, page, http } from "./support/mocks";
jest.mock("@soulledger/core/api/social-moderation", () => ({
  socialModerationApi: {
    reports: jest.fn(),
    resolveReport: jest.fn(),
    content: jest.fn(),
    item: jest.fn(),
    act: jest.fn(),
    words: jest.fn(),
    addWord: jest.fn(),
    removeWord: jest.fn(),
    removeWords: jest.fn(),
    updateWord: jest.fn(),
    updateWords: jest.fn(),
    copyWords: jest.fn(),
    handled: jest.fn(),
    mutes: jest.fn(),
    muteSouls: jest.fn(),
    muteExecutors: jest.fn(),
    mute: jest.fn(),
    liftMute: jest.fn(),
  },
}));
const { socialModerationApi: apiMock } = jest.requireMock("@soulledger/core/api/social-moderation") as {
  socialModerationApi: Record<string, jest.Mock>;
};

jest.mock("@soulledger/core/api/tenants", () => ({ tenantsApi: { list: jest.fn(), get: jest.fn() } }));
const { tenantsApi: tenantsMock } = jest.requireMock("@soulledger/core/api/tenants") as {
  tenantsApi: Record<string, jest.Mock>;
};

let mockUser: Record<string, unknown> | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: mockUser, tenantCode: (mockUser?.tenant as { code?: string } | undefined)?.code ?? null }),
}));

const mockI18n = { t: tZh, formatDateTime: (v: string) => `dt(${v})`, locale: "zh-Hans", hydrated: true };
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, useI18n: () => mockI18n }));

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

const author = { user_id: 7, display_name: "王五" };
const report = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  target_type: "POST",
  post: "p1",
  comment: null,
  target_user: author,
  status: "OPEN",
  report_count: 3,
  content_excerpt: "被举报的帖子摘录",
  content_status: "PUBLISHED",
  media_count: 0,
  entries: [{ reporter: { user_id: 8, display_name: "举报人" }, reason: "ABUSE", detail: "骂人", created_at: "2026-09-18T02:00:00Z" }],
  created_at: "2026-09-18T01:00:00Z",
  last_reported_at: "2026-09-18T02:00:00Z",
  resolution: "",
  resolution_note: "",
  resolved_at: null,
  ...over,
});
const post = (over: Record<string, unknown> = {}) => ({
  id: "p9",
  author: { user_id: 9, display_name: "赵六" },
  content: "命中敏感词的帖子全文",
  moderation_status: "PENDING",
  open_report_count: 0,
  create_time: "2026-09-18T01:30:00Z",
  visibility: "PUBLIC",
  comment_count: 4,
  pending_comment_count: 0,
  hidden_comment_count: 0,
  reaction_counts: { LIKE: 5, LOVE: 12, RESPECT: 0, SYMPATHY: 0, ETERNAL_LIGHT: 0 },
  media: [],
  media_count: 0,
  ...over,
});
const media = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `m${i + 1}`, url: `/api/v1/social-media/m${i + 1}/?t=s${i + 1}`, width: 1080, height: 720 }));

function renderPage() {
  return renderWithProviders(<ModerationPage />, { i18n: false });
}

const asRole = (...permissions: string[]) =>
  (mockUser = { id: 2, username: "op", role: "MODERATOR", permissions, tenant: { code: "CN_DIYU", display_name: "中国地府" } });
const asAdmin = () =>
  (mockUser = { id: 1, username: "admin", role: "ADMIN", permissions: [], tenant: { code: "CN_DIYU", display_name: "中国地府" } });
// The name is the label, then the count for screen readers (review-2026-11-01 Web 7) once it has loaded.
const segment = (key: string) => screen.getByRole("radio", { name: new RegExp(`^${tZh(`social_moderation.tabs.${key}`)}`) });
const detail = () => screen.getByRole("region", { name: tZh("social_moderation.review.detail_label") });

beforeEach(() => {
  jest.clearAllMocks();
  // The segment lives in ?segment= now; one test's segment must not open the next test's page.
  window.history.replaceState(null, "", "/");
  apiMock.reports.mockResolvedValue(page([report()]));
  apiMock.content.mockResolvedValue(page([]));
  apiMock.item.mockResolvedValue({ data: post({ id: "p1", content: "被举报的帖子全文，比摘录长", moderation_status: "PUBLISHED", comment_count: 2 }) });
  apiMock.words.mockResolvedValue(page([]));
  apiMock.mutes.mockResolvedValue(page([]));
  apiMock.muteSouls.mockResolvedValue({ data: [] });
  apiMock.muteExecutors.mockResolvedValue({ data: [] });
  apiMock.handled.mockResolvedValue(page([]));
  apiMock.resolveReport.mockResolvedValue({ data: report({ status: "RESOLVED" }) });
  apiMock.act.mockResolvedValue({ status: 200 });
});

it("refuses the page without social.moderate and asks the API nothing", () => {
  asRole("soul.read", "soul_account.read");
  renderPage();
  expect(screen.getByText(tZh("permission.denied_title"))).toBeInTheDocument();
  expect(apiMock.reports).not.toHaveBeenCalled();
});

describe("page header", () => {
  it("names the civilization scope and offers the four segments", async () => {
    asRole("social.moderate");
    renderPage();
    expect(screen.getByText("中国地府")).toBeInTheDocument();
    for (const key of ["reports", "words", "mutes", "handled"]) expect(segment(key)).toBeInTheDocument();
    // The old 「待审内容」 tab is gone: rule hits are in the 举报 queue now.
    expect(screen.queryByRole("radio", { name: tZh("social_moderation.tabs.content") })).toBeNull();
    expect(segment("reports")).toHaveAttribute("aria-checked", "true");
  });

  // 分殿 1A:无殿 ADMIN 只管本文明,系统管理员才是全部文明。
  it("a hall-less ADMIN's scope reads 「本文明各殿」; the system administrator's 「全部文明」", () => {
    mockUser = { id: 1, username: "g", role: "ADMIN", permissions: [], tenant: null };
    const { unmount } = renderPage();
    expect(screen.getByText(tZh("social_moderation.scope_civilization"))).toBeInTheDocument();
    expect(screen.queryByText(tZh("social_moderation.scope_all"))).toBeNull();
    unmount();

    mockUser = { id: 9, username: "sysadmin", role: "SYSTEM_ADMIN", permissions: [], tenant: null };
    renderPage();
    expect(screen.getByText(tZh("social_moderation.scope_all"))).toBeInTheDocument();
    expect(screen.queryByText(tZh("social_moderation.scope_civilization"))).toBeNull();
  });

  // review-2026-11-01 Web 7:分段进地址栏;计数读屏也读得到。
  it("keeps the segment in ?segment= and opens on it; the count is in the button's name", async () => {
    asRole("social.moderate");
    window.history.replaceState(null, "", "/moderation?segment=mutes");
    const { unmount } = renderPage();
    await waitFor(() => expect(segment("mutes")).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(segment("words"));
    expect(window.location.search).toBe("?segment=words");
    fireEvent.click(segment("reports"));
    expect(window.location.search).toBe("");
    await waitFor(() => expect(segment("reports")).toHaveAccessibleName(new RegExp(`^${tZh("social_moderation.tabs.reports")}.*1`)));
    unmount();
    window.history.replaceState(null, "", "/");
  });
});

describe("举报 tab count", () => {
  // F-SOC-04: word-list holds sit in the same queue; counting reports alone read 0 for a queue with work in it.
  it("adds the PENDING posts and comments to the reports", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([report()]));
    apiMock.content.mockImplementation(async (kind: string) => page(kind === "posts" ? [post({ id: "pp1" }), post({ id: "pp2" })] : []));
    renderPage();
    await waitFor(() => expect(segment("reports")).toHaveAccessibleName(new RegExp(`^${tZh("social_moderation.tabs.reports")}.*3`)));
  });
});

describe("举报 · images (C-08 MediaTile)", () => {
  const grid = () => within(detail()).queryByRole("list", { name: tZh("social_moderation.review.media_label") });

  it("list rows carry 「图 N」 for posts only; the detail draws square tiles with mono captions, linked to the full image", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(
      page([
        report({ media_count: 2 }),
        report({ id: "r2", target_type: "COMMENT", post: null, comment: "c1", content_excerpt: "评论摘录", last_reported_at: "2026-09-18T01:00:00Z" }),
      ])
    );
    apiMock.item.mockResolvedValue({ data: post({ id: "p1", moderation_status: "PUBLISHED", media: media(2), media_count: 2 }) });
    renderPage();
    const list = await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    const [postRow, commentRow] = within(list).getAllByRole("listitem");
    expect(within(postRow).getByText(tZh("social_moderation.review.media_n", { n: "2" }))).toBeInTheDocument();
    // 评论没有图:不写「图 0」。
    expect(commentRow.querySelector("[data-media-count]")).toBeNull();

    const tiles = await waitFor(() => {
      const g = grid();
      expect(g).not.toBeNull();
      return within(g!).getAllByRole("listitem");
    });
    expect(tiles).toHaveLength(2);
    expect(grid()).toHaveAttribute("data-columns", "2");
    const img = within(tiles[1]).getByRole("img");
    expect(img).toHaveAttribute("alt", tZh("social_moderation.review.media_caption", { i: "2", w: "1080", h: "720" }));
    expect(img.getAttribute("src")).toMatch(/\/api\/v1\/social-media\/m2\/\?t=s2$/);
    expect(tiles[1].className).toContain("aspect-square");
    expect(tiles[1].className).not.toMatch(/rounded/);
    expect(within(tiles[0]).getByText("图 1 · 1080×720")).toBeInTheDocument();
  });

  it.each([
    [1, "1"],
    [4, "2"],
    [5, "3"],
    [9, "3"],
  ])("%i images → %s columns", async (n, cols) => {
    asRole("social.moderate");
    apiMock.item.mockResolvedValue({ data: post({ id: "p1", moderation_status: "PUBLISHED", media: media(n), media_count: n }) });
    renderPage();
    await waitFor(() => expect(grid()).not.toBeNull());
    expect(grid()).toHaveAttribute("data-columns", cols);
    expect(within(grid()!).getAllByRole("listitem")).toHaveLength(n);
  });

  it("v2 C15 查看器:点格子打开纯黑底原图,← → 切换,「关闭」与 Esc 关;开着时审阅快捷键不响应", async () => {
    asRole("social.moderate");
    apiMock.item.mockResolvedValue({ data: post({ id: "p1", moderation_status: "PUBLISHED", media: media(2), media_count: 2 }) });
    renderPage();
    await waitFor(() => expect(grid()).not.toBeNull());
    const [first] = within(grid()!).getAllByRole("listitem");
    fireEvent.click(within(first).getByRole("button"));

    const viewer = await screen.findByRole("dialog");
    expect(viewer).toHaveAttribute("data-media-viewer");
    expect(viewer.className).toContain("bg-black");
    const shown = () => within(viewer).getByRole("img").getAttribute("src") ?? "";
    expect(shown()).toMatch(/m1\/\?t=s1$/);
    expect(viewer).toHaveTextContent("图 1 · 1080×720");
    expect(within(viewer).getByTestId("viewer-position").textContent?.replace(/\s/g, "")).toBe("1/2");

    fireEvent.keyDown(viewer, { key: "ArrowRight" });
    expect(shown()).toMatch(/m2\/\?t=s2$/);
    fireEvent.keyDown(viewer, { key: "ArrowRight" });
    expect(shown()).toMatch(/m1\/\?t=s1$/);
    fireEvent.keyDown(viewer, { key: "ArrowLeft" });
    expect(shown()).toMatch(/m2\/\?t=s2$/);

    // H 在查看器里不是「隐藏」:ReportsReview 在有 dialog 时不接快捷键。
    fireEvent.keyDown(document.body, { key: "h" });
    expect(screen.queryByText("隐藏与警告必须写理由")).toBeNull();

    fireEvent.click(within(viewer).getByRole("button", { name: tZh("common.close") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a text-only post has no grid", async () => {
    asRole("social.moderate");
    renderPage();
    await screen.findByText("被举报的帖子全文，比摘录长");
    expect(grid()).toBeNull();
  });

  it("an image that will not load says so instead of a blank square", async () => {
    asRole("social.moderate");
    apiMock.item.mockResolvedValue({ data: post({ id: "p1", moderation_status: "PUBLISHED", media: media(2), media_count: 2 }) });
    renderPage();
    await waitFor(() => expect(grid()).not.toBeNull());
    const [first, second] = within(grid()!).getAllByRole("listitem");
    fireEvent.error(within(first).getByRole("img"));
    expect(within(first).getByText(tZh("social_moderation.review.media_load_failed"))).toBeInTheDocument();
    expect(within(first).queryByRole("img")).toBeNull();
    expect(within(second).getByRole("img")).toBeInTheDocument();
  });

  it("a rule-hit post carries its images from the queue row itself", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([]));
    apiMock.content.mockImplementation(async (kind: string) => page(kind === "posts" ? [post({ media: media(3), media_count: 3 })] : []));
    renderPage();
    const list = await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    expect(within(list).getByText(tZh("social_moderation.review.media_n", { n: "3" }))).toBeInTheDocument();
    await waitFor(() => expect(grid()).not.toBeNull());
    expect(within(grid()!).getAllByRole("listitem")).toHaveLength(3);
    expect(apiMock.item).not.toHaveBeenCalled();
  });
});

describe("举报 · the C-08 review layout", () => {
  it("a word-list hold says which word: 因敏感词「…」待审, in the list and in the detail", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([]));
    apiMock.content.mockImplementation(async (kind: string) =>
      page(kind === "posts" ? [post({ moderation_reason: "sensitive_word:还阳" })] : [])
    );
    renderPage();
    const list = await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    const held = tZh("social_moderation.review.held_for_word", { word: "还阳" });
    expect(held).toBe("因敏感词「还阳」待审");
    expect(await within(list).findByText(held)).toBeInTheDocument();
    expect(within(list).queryByText(tZh("social_moderation.review.rule_hit"))).toBeNull();
    fireEvent.click(within(list).getByText("命中敏感词的帖子全文"));
    expect(await within(detail()).findByText(held)).toBeInTheDocument();
  });

  it("several words in the text: the first is named with 「等 N 个」, its category and action beside it, every hit marked", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([]));
    apiMock.words.mockResolvedValue(
      page([
        { id: "w1", word: "还阳", category: "INDUCEMENT", action: "REVIEW", hits_30d: 3 },
        { id: "w2", word: "回魂", category: "ABUSE", action: "HIDE", hits_30d: 1 },
        { id: "w3", word: "不在文中", category: "", action: "MASK", hits_30d: 0 },
      ])
    );
    apiMock.content.mockImplementation(async (kind: string) =>
      page(kind === "posts" ? [post({ content: "他说还阳，又说回魂，还阳。", moderation_reason: "sensitive_word:还阳" })] : [])
    );
    renderPage();
    const list = await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    const held = tZh("social_moderation.review.held_for_words", { word: "还阳", n: "2" });
    expect(held).toBe("因敏感词「还阳」等 2 个待审");
    expect(await within(list).findByText(held)).toBeInTheDocument();
    fireEvent.click(within(list).getByText("他说还阳，又说回魂，还阳。"));
    const region = detail();
    expect(await within(region).findByText(held)).toBeInTheDocument();
    const meta = region.querySelector("[data-word-meta]") as HTMLElement;
    expect(meta.textContent).toBe(
      `${tZh("social_moderation.words.col_category")} ${tZh("social_moderation.word_category.INDUCEMENT")} · ${tZh("social_moderation.words.col_action")} ${tZh("social_moderation.word_action.REVIEW")}`
    );
    const marks = Array.from(region.querySelectorAll("mark[data-word-hit]")).map((m) => m.textContent);
    expect(marks).toEqual(["还阳", "回魂", "还阳"]);
  });

  it("lists reports and rule hits together; the detail shows the full text in serif and translated reasons", async () => {
    asRole("social.moderate");
    apiMock.content.mockImplementation(async (kind: string) => page(kind === "posts" ? [post()] : []));
    renderPage();
    const list = await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    expect(within(list).getByText("被举报的帖子摘录")).toBeInTheDocument();
    expect(within(list).getByText("命中敏感词的帖子全文")).toBeInTheDocument();
    expect(within(list).getByText(tZh("social_moderation.review.rule_hit"))).toBeInTheDocument();

    // The first (newest) item is the report; its full text comes from the item endpoint.
    const body = await within(detail()).findByText("被举报的帖子全文，比摘录长");
    expect(body.className).toContain("font-serif");
    expect(apiMock.item).toHaveBeenCalledWith("posts", "p1");
    // The hide/delete reason picker lists the same labels as <option>s; the report's own reason is the one outside it.
    expect(within(detail()).getAllByText(tZh("social_moderation.reason.ABUSE")).filter((el) => el.tagName !== "OPTION")).toHaveLength(1);
    expect(within(detail()).queryByText("ABUSE")).toBeNull();
    // Text reactions, not emoji, in the soul app's words: each of the five kinds with its own count
    // (念 is LOVE, not the total 17); a kind at 0 is not drawn; no 「转」 — no reposts. The comment
    // count is its own line (评论 N, split by moderation status), not part of this one.
    const counts = detail().querySelector("[data-reaction-counts]") as HTMLElement;
    expect(counts).toHaveTextContent(/^喜 5·念 12$/);
    expect(counts).not.toHaveTextContent("17");
    for (const absent of ["转", "敬", "悲", "长明灯", " 0"]) expect(counts).not.toHaveTextContent(absent);
  });

  it("the detail draws every reaction kind that has a count, and none of those at 0", async () => {
    asRole("social.moderate");
    apiMock.item.mockResolvedValue({
      data: post({
        id: "p1", content: "被举报的帖子全文，比摘录长", moderation_status: "PUBLISHED", comment_count: 0,
        reaction_counts: { LIKE: 1, LOVE: 2, RESPECT: 3, SYMPATHY: 4, ETERNAL_LIGHT: 5 },
      }),
    });
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText(/被举报的帖子全文/);
    const counts = detail().querySelector("[data-reaction-counts]") as HTMLElement;
    expect(counts).toHaveTextContent(/^喜 1·念 2·敬 3·悲 4·长明灯 5$/);
    expect(counts).not.toHaveTextContent("评");
  });

  it("the detail's comment line is 评论 N · 待审核 N · 已隐藏 N, and leaves out 待审核 / 已隐藏 at 0", async () => {
    asRole("social.moderate");
    apiMock.item.mockResolvedValue({
      data: post({ id: "p1", content: "被举报的帖子全文，比摘录长", moderation_status: "PUBLISHED", comment_count: 5, pending_comment_count: 2, hidden_comment_count: 1 }),
    });
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText(/被举报的帖子全文/);
    expect(detail().querySelector("[data-comment-counts]")).toHaveTextContent(/^评论 5·待审核 2·已隐藏 1$/);
  });

  it.each([
    [{ pending_comment_count: 2, hidden_comment_count: 0 }, /^评论 3·待审核 2$/],
    [{ pending_comment_count: 0, hidden_comment_count: 4 }, /^评论 3·已隐藏 4$/],
    [{ pending_comment_count: 0, hidden_comment_count: 0 }, /^评论 3$/],
  ])("a zero status segment is not drawn (%j)", async (over, shown) => {
    asRole("social.moderate");
    apiMock.item.mockResolvedValue({ data: post({ id: "p1", content: "被举报的帖子全文，比摘录长", moderation_status: "PUBLISHED", comment_count: 3, ...over }) });
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText(/被举报的帖子全文/);
    expect(detail().querySelector("[data-comment-counts]")).toHaveTextContent(shown);
  });

  it("H without a picked reason says so and sends nothing; with one it hides through the report", async () => {
    asRole("social.moderate");
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText(/被举报的帖子全文/);

    // 备注写了也不够:隐藏要的是推给作者的预设理由。
    fireEvent.change(screen.getByLabelText(tZh("social_moderation.review.reason_label")), { target: { value: "辱骂他人" } });
    fireEvent.keyDown(document.body, { key: "h" });
    expect(await screen.findByRole("alert")).toHaveTextContent(tZh("social_moderation.review.mod_reason_required"));
    expect(apiMock.resolveReport).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(tZh("social_moderation.review.mod_reason_label")), { target: { value: "ABUSE" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.keyDown(document.body, { key: "h" });
    await waitFor(() =>
      expect(apiMock.resolveReport).toHaveBeenCalledWith("r1", "HIDE", "辱骂他人", undefined, { reason_code: "ABUSE" })
    );
  });

  it("the reason select lists the report reasons; 其他 opens a field that must be filled", async () => {
    asRole("social.moderate");
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText(/被举报的帖子全文/);

    const select = screen.getByLabelText(tZh("social_moderation.review.mod_reason_label"));
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual([
      tZh("social_moderation.review.mod_reason_placeholder"),
      ...["SPAM", "ABUSE", "SEXUAL", "ILLEGAL", "OTHER"].map((c) => tZh(`social_moderation.reason.${c}`)),
    ]);
    expect(screen.queryByLabelText(tZh("social_moderation.review.other_note_label"))).toBeNull();

    fireEvent.change(select, { target: { value: "OTHER" } });
    expect(screen.getByLabelText(tZh("social_moderation.review.other_note_label"))).toBeInTheDocument();
    // 换回预设理由:「其他」的输入框收起;再选「其他」又出来。
    fireEvent.change(select, { target: { value: "SPAM" } });
    expect(screen.queryByLabelText(tZh("social_moderation.review.other_note_label"))).toBeNull();
    fireEvent.change(select, { target: { value: "OTHER" } });
    const other = screen.getByLabelText(tZh("social_moderation.review.other_note_label"));
    fireEvent.keyDown(document.body, { key: "h" });
    expect(await screen.findByRole("alert")).toHaveTextContent(tZh("social_moderation.review.other_note_required"));
    expect(apiMock.resolveReport).not.toHaveBeenCalled();

    fireEvent.change(other, { target: { value: "  冒充他人  " } });
    fireEvent.keyDown(document.body, { key: "h" });
    await waitFor(() =>
      expect(apiMock.resolveReport).toHaveBeenCalledWith("r1", "HIDE", undefined, undefined, {
        reason_code: "OTHER",
        reason_note: "冒充他人",
      })
    );
  });

  it("a held-back post nobody reported hides with its reason through the content action", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([]));
    apiMock.content.mockImplementation(async (kind: string) => page(kind === "posts" ? [post()] : []));
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText("命中敏感词的帖子全文");
    fireEvent.change(screen.getByLabelText(tZh("social_moderation.review.mod_reason_label")), { target: { value: "SPAM" } });
    fireEvent.keyDown(document.body, { key: "h" });
    await waitFor(() => expect(apiMock.act).toHaveBeenCalledWith("posts", "p9", "hide", undefined, { reason_code: "SPAM" }));
  });

  it("W without a reason says so and sends nothing; with one it warns through the report", async () => {
    asRole("social.moderate");
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText(/被举报的帖子全文/);

    fireEvent.keyDown(document.body, { key: "w" });
    expect(await screen.findByRole("alert")).toHaveTextContent(tZh("social_moderation.review.reason_required"));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${tZh("social_moderation.review.warn")}`) }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apiMock.resolveReport).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(tZh("social_moderation.review.reason_label")), { target: { value: "注意言辞" } });
    fireEvent.keyDown(document.body, { key: "w" });
    await waitFor(() => expect(apiMock.resolveReport).toHaveBeenCalledWith("r1", "WARN", "注意言辞", undefined, undefined));
    expect(apiMock.resolveReport).toHaveBeenCalledTimes(1);
    expect(apiMock.act).not.toHaveBeenCalled();
  });

  it("a rule hit nobody reported has no 警告作者 — there is no report to resolve", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([]));
    apiMock.content.mockImplementation(async (kind: string) => page(kind === "posts" ? [post()] : []));
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText("命中敏感词的帖子全文");
    expect(screen.queryByRole("button", { name: new RegExp(`^${tZh("social_moderation.review.warn")}`) })).toBeNull();
    // No W here, so neither the legend nor the note's label mentions 警告.
    const legend = detail().querySelector("[data-shortcuts]")!;
    expect(legend).toHaveTextContent(`A ${tZh("social_moderation.review.approve")}`);
    expect(legend).toHaveTextContent(`H ${tZh("social_moderation.actions.hide")}`);
    expect(legend.textContent).not.toContain("W ");
    expect(screen.queryByLabelText(tZh("social_moderation.review.reason_label"))).toBeNull();
    fireEvent.change(screen.getByLabelText(tZh("social_moderation.review.reason_label_plain")), { target: { value: "x" } });
    fireEvent.keyDown(document.body, { key: "w" });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apiMock.resolveReport).not.toHaveBeenCalled();
    expect(apiMock.act).not.toHaveBeenCalled();
  });

  it("one's own held-back post cannot be let through: 放行 is disabled with the reason, A does nothing, the legend drops A", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([]));
    apiMock.content.mockImplementation(async (kind: string) =>
      page(kind === "posts" ? [post({ author: { user_id: 2, display_name: "op" } })] : [])
    );
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText("命中敏感词的帖子全文");
    const approve = within(detail()).getByRole("button", { name: new RegExp(`^${tZh("social_moderation.review.approve")}`) });
    expect(approve).toBeDisabled();
    expect(approve).toHaveAccessibleDescription(tZh("social_moderation.errors.self_moderation"));
    fireEvent.keyDown(document.body, { key: "a" });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(apiMock.act).not.toHaveBeenCalled();
    const legend = detail().querySelector("[data-shortcuts]")!;
    expect(legend.textContent).not.toContain("A ");
    expect(legend).toHaveTextContent(`H ${tZh("social_moderation.actions.hide")}`);
  });

  it("someone else's held-back post: 放行 stays enabled and carries no own-content hint", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([]));
    apiMock.content.mockImplementation(async (kind: string) => page(kind === "posts" ? [post()] : []));
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText("命中敏感词的帖子全文");
    expect(within(detail()).getByRole("button", { name: new RegExp(`^${tZh("social_moderation.review.approve")}`) })).toBeEnabled();
    expect(within(detail()).queryByText(tZh("social_moderation.errors.self_moderation"))).toBeNull();
  });

  it("letters typed into the reason box are text, not verdicts", async () => {
    asRole("social.moderate");
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText(/被举报的帖子全文/);
    const box = screen.getByLabelText(tZh("social_moderation.review.reason_label"));
    fireEvent.keyDown(box, { key: "a" });
    fireEvent.keyDown(box, { key: "h" });
    fireEvent.change(box, { target: { value: "w" } });
    fireEvent.keyDown(box, { key: "w" });
    // A mutation reaches the API a tick later; let it, or the absence proves nothing.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apiMock.resolveReport).not.toHaveBeenCalled();
    expect(apiMock.act).not.toHaveBeenCalled();
  });

  it("A on a reported post that the word list also held back dismisses the report AND approves the post", async () => {
    asRole("social.moderate");
    apiMock.content.mockImplementation(async (kind: string) =>
      page(kind === "posts" ? [post({ id: "p1", content: "同一条帖子", open_report_count: 1 })] : [])
    );
    renderPage();
    const list = await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    // One row, not two.
    expect(within(list).getAllByRole("button")).toHaveLength(1);
    fireEvent.keyDown(document.body, { key: "a" });
    // review-2026-11-01 Web 7:单键 A 先问一句。
    const dialog = await screen.findByRole("alertdialog");
    expect(apiMock.act).not.toHaveBeenCalled();
    expect(apiMock.resolveReport).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("social_moderation.review.approve") }));
    await waitFor(() => expect(apiMock.act).toHaveBeenCalledWith("posts", "p1", "approve", undefined, undefined));
    expect(apiMock.resolveReport).toHaveBeenCalledWith("r1", "DISMISS", undefined, undefined, undefined);
  });

  it("a post the word list hid by itself waits in the queue, says so, and 放行 restores it", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([]));
    apiMock.content.mockImplementation(async (kind: string) =>
      page(kind === "posts" ? [post({ moderation_status: "HIDDEN", moderation_reason: "sensitive_word:还阳" })] : [])
    );
    renderPage();
    const list = await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    expect(await within(list).findByText(tZh("social_moderation.review.auto_hidden", { word: "还阳" }))).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "a" });
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("social_moderation.review.approve") }));
    await waitFor(() => expect(apiMock.act).toHaveBeenCalledWith("posts", "p9", "restore", undefined, undefined));
  });

  it("A then 取消 approves nothing; 禁言 asks first too, and cancel sends nothing", async () => {
    asRole("social.moderate");
    renderPage();
    await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    fireEvent.keyDown(document.body, { key: "a" });
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: tZh("common.cancel") }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(apiMock.resolveReport).not.toHaveBeenCalled();

    fireEvent.click(within(detail()).getByRole("button", { name: tZh("social_moderation.actions.mute") }));
    const dialog = await screen.findByRole("alertdialog");
    expect(apiMock.resolveReport).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.cancel") }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(apiMock.resolveReport).not.toHaveBeenCalled();

    fireEvent.click(within(detail()).getByRole("button", { name: tZh("social_moderation.actions.mute") }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: tZh("social_moderation.actions.mute") }));
    await waitFor(() => expect(apiMock.resolveReport).toHaveBeenCalledWith("r1", "MUTE", undefined, expect.any(Number), undefined));
  });

  it("a report against a user offers no hide or delete — there is no content to act on", async () => {
    asRole("social.moderate");
    apiMock.reports.mockResolvedValue(page([report({ target_type: "USER", post: null, content_excerpt: "", content_status: "" })]));
    renderPage();
    await screen.findByText(tZh("social_moderation.review.user_target_note"));
    expect(screen.queryByRole("button", { name: new RegExp(`^${tZh("social_moderation.actions.hide")}`) })).toBeNull();
    expect(screen.queryByRole("button", { name: tZh("social_moderation.actions.delete") })).toBeNull();
    expect(screen.getByRole("button", { name: new RegExp(`^${tZh("social_moderation.review.approve")}`) })).toBeInTheDocument();
    expect(apiMock.item).not.toHaveBeenCalled();
  });

  it("delete goes through a confirmation, and only then reaches the API", async () => {
    asRole("social.moderate");
    renderPage();
    await within(await screen.findByRole("region", { name: tZh("social_moderation.review.detail_label") })).findByText(/被举报的帖子全文/);
    // 没选理由:不开确认框,说缺什么。
    fireEvent.click(screen.getByRole("button", { name: tZh("social_moderation.actions.delete") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(tZh("social_moderation.review.mod_reason_required"));
    expect(screen.queryByRole("alertdialog")).toBeNull();

    fireEvent.change(screen.getByLabelText(tZh("social_moderation.review.mod_reason_label")), { target: { value: "ILLEGAL" } });
    fireEvent.click(screen.getByRole("button", { name: tZh("social_moderation.actions.delete") }));
    expect(apiMock.resolveReport).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    const confirm = within(dialog).getByRole("button", { name: tZh("social_moderation.actions.delete") });
    // 官员删除进回收站(可撤回)→ 警示按钮(橙),不是次按钮、也不是实底红。
    expect(confirm.className).toContain("--color-warning");
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(apiMock.resolveReport).toHaveBeenCalledWith("r1", "DELETE", undefined, undefined, { reason_code: "ILLEGAL" })
    );
  });

  it("a refusal says what the server's code means, not a generic failure", async () => {
    asRole("social.moderate");
    apiMock.resolveReport.mockRejectedValue(http(409, { detail: "x", code: "already_resolved" }));
    renderPage();
    await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${tZh("social_moderation.review.approve")}`) }));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(tZh("social_moderation.errors.already_resolved"), "error")
    );
  });

  it("a code no bundle knows falls back to the generic failure, never the raw key", async () => {
    asRole("social.moderate");
    apiMock.resolveReport.mockRejectedValue(http(409, { detail: "x", code: "no_such_code_yet" }));
    renderPage();
    await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${tZh("social_moderation.review.approve")}`) }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("social_moderation.failed"), "error"));
    expect(mockShowToast).not.toHaveBeenCalledWith(expect.stringContaining("social_moderation.errors"), "error");
  });
});

describe("敏感词 · E-08b", () => {
  const words = [
    { id: "w1", word: "还阳", category: "INDUCEMENT", action: "REVIEW", hits_30d: 6, created_by: { user_id: 1, display_name: "崔珏" }, created_at: "t" },
    { id: "w2", word: "越狱", category: "", action: "HIDE", hits_30d: 3, created_by: null, created_at: "t" },
  ];

  it("adds from the inline row with category and action; Enter submits", async () => {
    asRole("social.moderate");
    apiMock.addWord.mockResolvedValue({ data: words[0] });
    renderPage();
    fireEvent.click(segment("words"));
    await screen.findByText(tZh("social_moderation.empty.words"));
    fireEvent.change(screen.getByLabelText(tZh("social_moderation.words.col_category")), { target: { value: "PRIVACY" } });
    fireEvent.change(screen.getByLabelText(tZh("social_moderation.words.col_action")), { target: { value: "MASK" } });
    const input = screen.getByLabelText(tZh("social_moderation.fields.word"));
    fireEvent.change(input, { target: { value: "门牌号" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() => expect(apiMock.addWord).toHaveBeenCalledWith({ word: "门牌号", category: "PRIVACY", action: "MASK" }));
    // The toast names the word, not a bare 「已处理」.
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(tZh("social_moderation.words.added", { word: "门牌号" }), "success")
    );
    expect(mockShowToast).not.toHaveBeenCalledWith(tZh("social_moderation.done"), "success");
  });

  it("requires a category: 添加 stays disabled and Enter sends nothing until one is chosen", async () => {
    asRole("social.moderate");
    apiMock.addWord.mockResolvedValue({ data: words[0] });
    renderPage();
    fireEvent.click(segment("words"));
    await screen.findByText(tZh("social_moderation.empty.words"));
    const select = screen.getByLabelText(tZh("social_moderation.words.col_category"));
    expect(select).toBeRequired();
    expect(select).toHaveValue("");
    // No 「未分类」 choice for a new word — that label is for words that predate the rule.
    expect(within(select).queryByRole("option", { name: tZh("social_moderation.word_category.NONE") })).toBeNull();
    const input = screen.getByLabelText(tZh("social_moderation.fields.word"));
    fireEvent.change(input, { target: { value: "门牌号" } });
    const addButton = screen.getByRole("button", { name: new RegExp(tZh("social_moderation.actions.add_word")) });
    expect(addButton).toBeDisabled();
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(apiMock.addWord).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: "ABUSE" } });
    expect(addButton).toBeEnabled();
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() => expect(apiMock.addWord).toHaveBeenCalledWith({ word: "门牌号", category: "ABUSE", action: "REVIEW" }));
  });

  it("rows carry no delete button; deleting is select → batch bar → confirm → batch-delete", async () => {
    asRole("social.moderate");
    apiMock.words.mockResolvedValue(page(words));
    apiMock.removeWords.mockResolvedValue({ data: { deleted: 1 } });
    renderPage();
    fireEvent.click(segment("words"));
    const row = (await screen.findByText("还阳")).closest("tr") as HTMLElement;
    expect(within(row).getByText(tZh("social_moderation.word_action.REVIEW"))).toBeInTheDocument();
    expect(within(row).getByText(tZh("social_moderation.word_category.INDUCEMENT"))).toBeInTheDocument();
    // The row's one button is the word itself (it opens the editor) — no delete at the row end.
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["还阳"]);
    // No batch bar before anything is selected.
    expect(screen.queryByRole("button", { name: tZh("social_moderation.words.delete_selected") })).toBeNull();

    fireEvent.click(within(row).getByRole("checkbox", { name: tZh("social_moderation.words.select_row", { word: "还阳" }) }));
    fireEvent.click(screen.getByRole("button", { name: tZh("social_moderation.words.delete_selected") }));
    expect(apiMock.removeWords).not.toHaveBeenCalled();
    // 敏感词硬删、不进回收站 → 输入名称以确认;只选一个时输的是那个词本身。
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByTestId("name-confirm-action");
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "还阳" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(apiMock.removeWords).toHaveBeenCalledWith(["w1"]));
    expect(apiMock.removeWord).not.toHaveBeenCalled();
  });

  it("deleting several words has no one name to type: a plain confirm with ✕, no textbox", async () => {
    asRole("social.moderate");
    apiMock.words.mockResolvedValue(page(words));
    apiMock.removeWords.mockResolvedValue({ data: { deleted: 2 } });
    renderPage();
    fireEvent.click(segment("words"));
    await screen.findByText("还阳");
    for (const box of screen.getAllByRole("checkbox", { name: /./ }).filter((b) => b.closest("tbody"))) fireEvent.click(box);
    const n = words.length;
    fireEvent.click(screen.getByRole("button", { name: tZh("social_moderation.words.delete_selected") }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(tZh("social_moderation.words.confirm_title", { n: String(n) }));
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).queryByTestId("name-confirm-action")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.confirm_delete") }));
    await waitFor(() => expect(apiMock.removeWords).toHaveBeenCalledWith(words.map((w) => w.id)));
  });

  it("an empty list offers 从其他文明复制 to ADMIN only", async () => {
    asRole("social.moderate");
    renderPage();
    fireEvent.click(segment("words"));
    await screen.findByText(tZh("social_moderation.empty.words"));
    expect(screen.queryByRole("button", { name: tZh("social_moderation.words.copy_from") })).toBeNull();
    expect(tenantsMock.list).not.toHaveBeenCalled();
  });

  it("a hall's ADMIN is not offered the copy: it may copy only a shared list, and there is none (A1-04)", async () => {
    asAdmin();
    renderPage();
    fireEvent.click(segment("words"));
    await screen.findByText(tZh("social_moderation.empty.words"));
    expect(screen.queryByRole("button", { name: tZh("social_moderation.words.copy_from") })).toBeNull();
    expect(tenantsMock.list).not.toHaveBeenCalled();
  });

  // 分殿 1A:跨殿复制是 SYSTEM_ONLY(后端 tests/tenancy_exempt_sites.py)—— 文明 ADMIN 不给入口,系统管理员给。
  it("a civilization ADMIN is not offered the copy; the system administrator is", async () => {
    mockUser = { id: 1, username: "g", role: "ADMIN", civilization: "CHINESE", permissions: [], tenant: null };
    const { unmount } = renderPage();
    fireEvent.click(segment("words"));
    await screen.findByText(tZh("social_moderation.empty.words"));
    expect(screen.queryByRole("button", { name: tZh("social_moderation.words.copy_from") })).toBeNull();
    unmount();

    mockUser = { id: 9, username: "sysadmin", role: "SYSTEM_ADMIN", permissions: [], tenant: null };
    renderPage();
    fireEvent.click(segment("words"));
    expect(await screen.findByRole("button", { name: tZh("social_moderation.words.copy_from") })).toBeInTheDocument();
  });

  it("the system administrator names the target hall; the source list leaves the target out; both go to the server", async () => {
    mockUser = { id: 9, username: "sysadmin", role: "SYSTEM_ADMIN", permissions: [], tenant: null };
    tenantsMock.list.mockResolvedValue(
      page([
        { id: 1, code: "CN_DIYU", display_name: "中国地府" },
        { id: 2, code: "EU_HEAVEN_HELL", display_name: "欧洲天堂与地狱" },
      ])
    );
    apiMock.copyWords.mockResolvedValue({ data: { copied: 2, skipped: 0 } });
    renderPage();
    fireEvent.click(segment("words"));
    fireEvent.click(await screen.findByRole("button", { name: tZh("social_moderation.words.copy_from") }));
    const dialog = await screen.findByRole("dialog", { name: tZh("social_moderation.words.copy_from") });
    const target = within(dialog).getByLabelText(tZh("social_moderation.words.copy_target"));
    const source = within(dialog).getByLabelText(tZh("social_moderation.words.copy_source"));
    const confirm = within(dialog).getByRole("button", { name: tZh("social_moderation.words.copy_confirm") });
    await within(target).findByRole("option", { name: "中国地府" });
    fireEvent.change(target, { target: { value: "CN_DIYU" } });
    expect(within(source).queryByRole("option", { name: "中国地府" })).toBeNull();
    fireEvent.change(source, { target: { value: "EU_HEAVEN_HELL" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(apiMock.copyWords).toHaveBeenCalledWith("EU_HEAVEN_HELL", "CN_DIYU"));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(tZh("social_moderation.words.copy_done", { copied: "2", skipped: "0" }), "success")
    );
  });

  it("clicking a row opens the edit drawer; an uncategorised word cannot be saved until it gets a category", async () => {
    asRole("social.moderate");
    apiMock.words.mockResolvedValue(page(words));
    apiMock.updateWord.mockResolvedValue({ data: { ...words[1], category: "ABUSE" } });
    renderPage();
    fireEvent.click(segment("words"));
    fireEvent.click(await screen.findByRole("button", { name: "越狱" }));
    const drawer = await screen.findByRole("dialog");
    const form = within(drawer).getByRole("form", { name: tZh("social_moderation.words.edit_title") });
    const save = within(form).getByRole("button", { name: tZh("common.save") });
    expect(within(form).getByLabelText(tZh("social_moderation.words.col_action"))).toHaveValue("HIDE");
    expect(save).toBeDisabled();
    fireEvent.submit(form);
    expect(apiMock.updateWord).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText(tZh("social_moderation.words.col_category")), { target: { value: "ABUSE" } });
    fireEvent.change(within(form).getByLabelText(tZh("social_moderation.words.col_action")), { target: { value: "MASK" } });
    fireEvent.change(within(form).getByLabelText(tZh("social_moderation.fields.word")), { target: { value: " 越狱术 " } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() =>
      expect(apiMock.updateWord).toHaveBeenCalledWith("w2", { word: "越狱术", category: "ABUSE", action: "MASK" })
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("改动作… changes the action of every selected word in one batch-update; a refusal is told in words", async () => {
    asRole("social.moderate");
    apiMock.words.mockResolvedValue(page(words));
    apiMock.updateWords.mockRejectedValueOnce(http(404, { detail: "x", code: "not_found", missing: ["w2"] }));
    apiMock.updateWords.mockResolvedValueOnce({ data: { updated: 2 } });
    renderPage();
    fireEvent.click(segment("words"));
    await screen.findByText("还阳");
    fireEvent.click(screen.getByRole("checkbox", { name: tZh("souls.batch.select_all") }));
    fireEvent.click(screen.getByRole("button", { name: tZh("social_moderation.words.change_action") }));
    const dialog = await screen.findByRole("dialog", { name: tZh("social_moderation.words.change_action_title", { n: "2" }) });
    expect(apiMock.updateWords).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText(tZh("social_moderation.words.col_action")), { target: { value: "HIDE" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.save") }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("social_moderation.errors.not_found"), "error"));
    expect(apiMock.updateWords).toHaveBeenCalledWith(["w1", "w2"], "HIDE");
    // Refused: the dialog stays, with the choice, for another try.
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.save") }));
    await waitFor(() => expect(apiMock.updateWords).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMock.removeWords).not.toHaveBeenCalled();
  });
});

describe("禁言 · E-08c", () => {
  it("draws the remaining term as a meter; lifting asks first; a lifted row has no button", async () => {
    asRole("social.moderate");
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    const day = 86_400_000;
    apiMock.mutes.mockResolvedValue(
      page([
        { id: "m1", user: author, until: iso(5 * day), reason: "刷屏", created_at: iso(-5 * day), created_by: null, lifted_at: null, lifted_by: null, is_active: true },
        { id: "m2", user: { user_id: 9, display_name: "赵六" }, until: iso(-day), reason: "", created_at: iso(-3 * day), created_by: null, lifted_at: iso(-2 * day), lifted_by: null, is_active: false },
      ])
    );
    apiMock.liftMute.mockResolvedValue({ data: {} });
    renderPage();
    fireEvent.click(segment("mutes"));
    const meter = await screen.findByRole("meter", { name: tZh("social_moderation.mutes.term_label", { name: "王五" }) });
    const pct = Number(meter.getAttribute("aria-valuenow"));
    expect(pct).toBeGreaterThanOrEqual(49);
    expect(pct).toBeLessThanOrEqual(51);

    const lifted = screen.getByText("赵六").closest("tr") as HTMLElement;
    expect(within(lifted).getByText(tZh("social_moderation.mute_lifted"))).toBeInTheDocument();
    expect(within(lifted).queryByRole("button")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: tZh("social_moderation.actions.lift") }));
    expect(apiMock.liftMute).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(tZh("social_moderation.mutes.confirm_body"))).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("social_moderation.actions.lift") }));
    await waitFor(() => expect(apiMock.liftMute).toHaveBeenCalledWith("m1"));
  });
});

describe("禁言 · filters and 禁言…", () => {
  it("status, term, executor and name each narrow the list through the API", async () => {
    asRole("social.moderate");
    apiMock.muteExecutors.mockResolvedValue({ data: [{ user_id: 31, display_name: "崔珏" }] });
    renderPage();
    fireEvent.click(segment("mutes"));
    await screen.findByRole("button", { name: tZh("filter.clear_all") });
    // The list opens on 禁言中 (2026-09-26 product decision) and can still be switched to all.
    const status = screen.getByLabelText(tZh("social_moderation.mutes.filter_status")) as HTMLSelectElement;
    expect(status.value).toBe("ACTIVE");
    // Every request so far asked for 禁言中 — the unfiltered list was never fetched first.
    expect(apiMock.mutes.mock.calls.map((c) => c[0])).toEqual(apiMock.mutes.mock.calls.map(() => ({ status: "ACTIVE" })));
    fireEvent.change(status, { target: { value: "" } });
    await waitFor(() => expect(apiMock.mutes).toHaveBeenLastCalledWith({}));

    fireEvent.change(status, { target: { value: "ACTIVE" } });
    await waitFor(() => expect(apiMock.mutes).toHaveBeenLastCalledWith({ status: "ACTIVE" }));
    fireEvent.change(screen.getByLabelText(tZh("social_moderation.mutes.col_term")), { target: { value: "LONG" } });
    await waitFor(() => expect(apiMock.mutes).toHaveBeenLastCalledWith({ status: "ACTIVE", term: "LONG" }));
    const executor = screen.getByLabelText(tZh("social_moderation.mutes.col_by"));
    await within(executor).findByRole("option", { name: "崔珏" });
    fireEvent.change(executor, { target: { value: "31" } });
    await waitFor(() => expect(apiMock.mutes).toHaveBeenLastCalledWith({ status: "ACTIVE", term: "LONG", created_by: 31 }));
    fireEvent.change(screen.getAllByLabelText(tZh("social_moderation.mutes.search"))[0], { target: { value: " 素心 " } });
    await waitFor(() =>
      expect(apiMock.mutes).toHaveBeenLastCalledWith({ status: "ACTIVE", term: "LONG", created_by: 31, q: "素心" })
    );
    // The filtered empty state offers to clear, and clearing asks for everything (not back to 禁言中).
    fireEvent.click(await screen.findByRole("button", { name: tZh("filter.clear_all") }));
    await waitFor(() => expect(apiMock.mutes).toHaveBeenLastCalledWith({}));
  });

  it("禁言… picks a soul by name, 1–365 days with no permanent choice, and mutes through the API", async () => {
    asRole("social.moderate");
    apiMock.muteSouls.mockImplementation(async (q: string) => ({
      data: q ? [{ user_id: 42, display_name: "王素心" }] : [{ user_id: 41, display_name: "韩守一" }, { user_id: 42, display_name: "王素心" }],
    }));
    apiMock.mute.mockResolvedValue({ data: {} });
    renderPage();
    fireEvent.click(segment("mutes"));
    await screen.findByRole("button", { name: tZh("filter.clear_all") });
    expect(apiMock.muteSouls).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: tZh("social_moderation.mutes.new") }));
    const dialog = await screen.findByRole("dialog", { name: tZh("social_moderation.mutes.new_title") });
    await within(dialog).findByRole("radio", { name: "韩守一" });

    const submit = within(dialog).getByRole("button", { name: tZh("social_moderation.actions.mute") });
    expect(submit).toBeDisabled();
    const days = within(dialog).getByLabelText(tZh("social_moderation.mute_days")) as HTMLSelectElement;
    expect([...days.options].map((o) => Number(o.value))).toEqual([1, 3, 7, 30, 90, 365]);

    fireEvent.change(within(dialog).getByLabelText(tZh("social_moderation.mutes.search")), { target: { value: "素心" } });
    await waitFor(() => expect(apiMock.muteSouls).toHaveBeenLastCalledWith("素心"));
    await waitFor(() => expect(within(dialog).queryByRole("radio", { name: "韩守一" })).toBeNull());
    fireEvent.click(within(dialog).getByRole("radio", { name: "王素心" }));
    fireEvent.change(days, { target: { value: "30" } });
    fireEvent.change(within(dialog).getByLabelText(tZh("social_moderation.fields.reason")), { target: { value: "代转阳间家书" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(apiMock.mute).toHaveBeenCalledWith(42, 30, "代转阳间家书"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("已处理 · E-08d", () => {
  const handled = [
    { type: "POST", id: "h1", post: "h1", author, excerpt: "被隐藏的帖子", handling: "HIDDEN", reason: "诽谤官员", handled_by: { user_id: 1, display_name: "崔珏" }, handled_at: "t", media_count: 2 },
    { type: "COMMENT", id: "h2", post: "p0", author, excerpt: "被删除的评论", handling: "DELETED", reason: "", handled_by: null, handled_at: "t", media_count: 0 },
  ];

  it("a HIDDEN row opens read-only with 恢复可见; restoring calls the restore action", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page(handled));
    apiMock.item.mockResolvedValue({ data: post({ id: "h1", content: "被隐藏的帖子全文", moderation_status: "HIDDEN" }) });
    renderPage();
    fireEvent.click(segment("handled"));
    const row = (await screen.findByText("被隐藏的帖子")).closest("tr") as HTMLElement;
    // No row-end button: the row's one control is the opener on the author.
    expect(within(row).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(within(row).getByRole("button", { name: "王五" }));
    const drawer = await screen.findByRole("dialog");
    expect(await within(drawer).findByText("被隐藏的帖子全文")).toBeInTheDocument();
    expect(within(drawer).queryByText(tZh("social_moderation.handled.in_recycle_bin"))).toBeNull();
    fireEvent.click(within(drawer).getByRole("button", { name: tZh("social_moderation.handled.restore") }));
    await waitFor(() => expect(apiMock.act).toHaveBeenCalledWith("posts", "h1", "restore", undefined));
  });

  it("a HIDDEN post's drawer shows 评论 N · 待审核 N · 已隐藏 N (zero segments left out); a comment's drawer has no such line", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page(handled));
    apiMock.item.mockResolvedValue({
      data: post({ id: "h1", content: "被隐藏的帖子全文", moderation_status: "HIDDEN", comment_count: 5, pending_comment_count: 2, hidden_comment_count: 0 }),
    });
    renderPage();
    fireEvent.click(segment("handled"));
    const row = (await screen.findByText("被隐藏的帖子")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "王五" }));
    const drawer = await screen.findByRole("dialog");
    await within(drawer).findByText("被隐藏的帖子全文");
    expect(drawer.querySelector("[data-comment-counts]")).toHaveTextContent(/^评论 5·待审核 2$/);
  });

  it("改过正文的帖子:抽屉里直接写出「编辑于 时间」,不靠悬停;没改过的没有", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page(handled));
    apiMock.item.mockResolvedValue({ data: post({ id: "h1", content: "改过的全文", moderation_status: "HIDDEN", edited_at: "2026-09-19T02:00:00Z" }) });
    renderPage();
    fireEvent.click(segment("handled"));
    const row = (await screen.findByText("被隐藏的帖子")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "王五" }));
    const drawer = await screen.findByRole("dialog");
    await within(drawer).findByText("改过的全文");
    const mark = drawer.querySelector("[data-edited]");
    expect(mark).not.toBeNull();
    expect(mark!.textContent).toMatch(/2026/);
    expect(mark!.getAttribute("title")).toBeNull();
  });

  it("时间范围:默认近 30 天(date_from 进请求),放宽到全部时不再带 date_from", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page(handled));
    renderPage();
    fireEvent.click(segment("handled"));
    await screen.findByText("被隐藏的帖子");
    expect(apiMock.handled).toHaveBeenLastCalledWith({ date_from: rangeStart("30d") });
    fireEvent.change(screen.getByRole("combobox", { name: tZh("social_moderation.handled.range") }), { target: { value: "90d" } });
    await waitFor(() => expect(apiMock.handled).toHaveBeenLastCalledWith({ date_from: rangeStart("90d") }));
    fireEvent.change(screen.getByRole("combobox", { name: tZh("social_moderation.handled.range") }), { target: { value: "" } });
    await waitFor(() => expect(apiMock.handled).toHaveBeenLastCalledWith({}));
  });

  it("a handled post row says 图 N like the reports list; a comment row says nothing about images", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page(handled));
    renderPage();
    fireEvent.click(segment("handled"));
    const postRow = (await screen.findByText("被隐藏的帖子")).closest("tr") as HTMLElement;
    expect(within(postRow).getByText(tZh("social_moderation.review.media_n", { n: "2" }))).toBeInTheDocument();
    const commentRow = screen.getByText("被删除的评论").closest("tr") as HTMLElement;
    expect(commentRow.querySelector("[data-media-count]")).toBeNull();
  });

  it("a post with no images says nothing about images (no 「图 0」), in the handled list and the reports list", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page([{ ...handled[0], media_count: 0 }]));
    renderPage();
    const list = await screen.findByRole("list", { name: tZh("social_moderation.review.list_label") });
    expect(within(list).getByText("被举报的帖子摘录")).toBeInTheDocument();
    expect(list.querySelector("[data-media-count]")).toBeNull();
    fireEvent.click(segment("handled"));
    const postRow = (await screen.findByText("被隐藏的帖子")).closest("tr") as HTMLElement;
    expect(postRow.querySelector("[data-media-count]")).toBeNull();
    expect(within(postRow).queryByText(tZh("social_moderation.review.media_n", { n: "0" }))).toBeNull();
  });

  it("the handling badge uses the feed's tone: 已隐藏 is error (red), not warning; 已删除 is ink", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page(handled));
    renderPage();
    fireEvent.click(segment("handled"));
    const hidden = (await screen.findByText("被隐藏的帖子")).closest("tr") as HTMLElement;
    expect(within(hidden).getByText(tZh("social_moderation.handling.HIDDEN"))).toBeInTheDocument();
    expect(hidden.outerHTML).toContain("--color-danger");
    expect(hidden.outerHTML).not.toContain("--color-warning");
    const deleted = screen.getByText("被删除的评论").closest("tr") as HTMLElement;
    expect(deleted.outerHTML).not.toContain("--color-danger");
  });

  it("a hidden post the author later deleted stays in the history, says so, and offers no 恢复可见", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page([{ ...handled[0], author_deleted: true }]));
    renderPage();
    fireEvent.click(segment("handled"));
    const row = (await screen.findByText("被隐藏的帖子")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "王五" }));
    const drawer = await screen.findByRole("dialog");
    expect(within(drawer).getByText(tZh("social_moderation.handled.author_deleted"))).toBeInTheDocument();
    expect(within(drawer).queryByRole("button", { name: tZh("social_moderation.handled.restore") })).toBeNull();
    // The content is gone: the drawer does not ask for it.
    expect(apiMock.item).not.toHaveBeenCalledWith("posts", "h1");
  });

  it("rangeStart counts today as the first of N days, in UTC", () => {
    const now = Date.UTC(2026, 8, 25, 23, 30);
    expect(rangeStart("30d", now)).toBe("2026-08-27");
    expect(rangeStart("90d", now)).toBe("2026-06-28");
    expect(rangeStart("all", now)).toBeUndefined();
  });

  it("a DELETED row says 在回收站 and links there — no second restore path", async () => {
    asRole("social.moderate");
    apiMock.handled.mockResolvedValue(page(handled));
    renderPage();
    fireEvent.click(segment("handled"));
    const row = (await screen.findByText("被删除的评论")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "王五" }));
    const drawer = await screen.findByRole("dialog");
    expect(within(drawer).getByText(tZh("social_moderation.handled.in_recycle_bin"))).toBeInTheDocument();
    expect(within(drawer).getByRole("link", { name: new RegExp(tZh("recycle_bin.manage_from_bin")) })).toHaveAttribute("href", "/recycle-bin");
    expect(within(drawer).queryByRole("button", { name: tZh("social_moderation.handled.restore") })).toBeNull();
    // A deleted item is not fetched in full: the endpoint 404s for it.
    expect(apiMock.item).not.toHaveBeenCalled();
  });
});
