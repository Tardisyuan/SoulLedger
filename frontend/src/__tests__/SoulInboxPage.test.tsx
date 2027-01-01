/**
 * app/soul-inbox/page.tsx — the hall inbox (officer side of soul chat).
 *
 * Same harness as ModerationPage.test.tsx: `RequirePermission` / `usePermissions`
 * run for real against a stubbed `useTenant`, copy is the real zh-Hans bundle,
 * the API module is the only thing stubbed.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { formatListDate } from "@soulledger/core/domain/dates";
import SoulInboxPage from "@/app/soul-inbox/page";
import { tZh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";
import { mockShowToast, page, http } from "./support/mocks";

// 只换掉网络那一层;`renderTemplate` 与占位符表用真的 —— 模板替换正是被测的行为。
jest.mock("@soulledger/core/api/soul-inbox", () => ({
  ...jest.requireActual("@soulledger/core/api/soul-inbox"),
  soulInboxApi: {
    list: jest.fn(), folders: jest.fn(), messages: jest.fn(), reply: jest.fn(), markRead: jest.fn(),
    archive: jest.fn(), unarchive: jest.fn(), draft: jest.fn(), saveDraft: jest.fn(), clearDraft: jest.fn(),
    assign: jest.fn(), unassign: jest.fn(), assignable: jest.fn(), get: jest.fn(),
  },
  inboxTemplatesApi: { list: jest.fn(), create: jest.fn(), update: jest.fn(), remove: jest.fn() },
}));
const { soulInboxApi: apiMock, inboxTemplatesApi: templatesMock } = jest.requireMock("@soulledger/core/api/soul-inbox") as {
  soulInboxApi: Record<string, jest.Mock>;
  inboxTemplatesApi: Record<string, jest.Mock>;
};
// 回复框的 `/` 律条检索走 judgmentApi.statutes;其余照旧用真模块。
jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  judgmentApi: { statutes: jest.fn() },
}));
// 通知「打开来信」带来的 `?c=`(审计 1017 #5)。默认没有。
let mockSearch = new URLSearchParams();
jest.mock("next/navigation", () => ({ useSearchParams: () => mockSearch }));
const { judgmentApi: judgmentMock } = jest.requireMock("@soulledger/core/api") as {
  judgmentApi: Record<string, jest.Mock>;
};

let mockUser: { id: number; username: string; role: string; permissions: string[] } | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));

const mockI18n = { t: tZh, formatDateTime: (v: string) => `dt(${v})`, locale: "zh-Hans", hydrated: true };
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, useI18n: () => mockI18n }));

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

const conversation = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  soul: "s1",
  soul_name: "张三",
  soul_code: "ABCDEFGHJK",
  tenant: 1,
  tenant_name: "中国地府",
  hall_names: { "zh-Hans": "第五殿", en: "The Fifth Court", egy: "Yanluo Wesekhet" },
  last_message_at: "2026-09-18T01:00:00Z",
  last_soul_message_at: "2026-09-18T00:30:00Z",
  last_from: "hall",
  unread: false,
  has_draft: false,
  archived: false,
  assignee: null,
  assigned_at: null,
  created_at: "2026-09-18T00:00:00Z",
  closed_at: null,
  ...over,
});
const COUNTS = {
  all: 1, awaiting_reply: 0, replied: 1, drafts: 0, archived: 0, assigned_to_me: 0, unread: 0, open: 1, closed: 0,
  halls: [{ tenant: 1, hall_names: { "zh-Hans": "第五殿", en: "The Fifth Court", egy: "Yanluo Wesekhet" }, count: 1 }],
};
const noDraft = { data: { last_read_at: null, archived_at: null, draft: "", draft_saved_at: null } };
// 接口新的在前。
const MESSAGES = [
  { event_id: "$2", from_officer: true, sender_name: "崔珏", officer_title: "判官", body: "已收到", image: null, timestamp: 2000 },
  { event_id: "$1", from_officer: false, sender_name: "张三", officer_title: "", body: "我想申诉", image: null, timestamp: 1000 },
];

function renderPage() {
  return renderWithProviders(<SoulInboxPage />, { i18n: false });
}

const asRole = (...permissions: string[]) => (mockUser = { id: 2, username: "op", role: "MODERATOR", permissions });

async function openThread() {
  fireEvent.click(await screen.findByRole("button", { name: /张三/ }));
  return (await screen.findByRole("region", { name: tZh("soul_inbox.thread_label", { name: "张三" }) })) as HTMLElement;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSearch = new URLSearchParams();
  apiMock.list.mockResolvedValue(page([conversation()]));
  apiMock.messages.mockResolvedValue({ data: MESSAGES });
  apiMock.reply.mockResolvedValue({ data: { event_id: "$3" } });
  apiMock.folders.mockResolvedValue({ data: COUNTS });
  apiMock.markRead.mockResolvedValue(noDraft);
  apiMock.archive.mockResolvedValue(noDraft);
  apiMock.unarchive.mockResolvedValue(noDraft);
  apiMock.draft.mockResolvedValue(noDraft);
  apiMock.saveDraft.mockImplementation((_id: string, body: string) =>
    Promise.resolve({ data: { ...noDraft.data, draft: body.trim() ? body : "", draft_saved_at: "2026-09-18T03:00:00Z" } })
  );
  templatesMock.list.mockResolvedValue({ data: [] });
});

it("refuses the page without soul_inbox.read and asks the API nothing", () => {
  asRole("soul.read", "social.moderate");
  renderPage();
  expect(screen.getByText(tZh("permission.denied_title"))).toBeInTheDocument();
  expect(apiMock.list).not.toHaveBeenCalled();
});

it("a letter from the soul app's feedback form shows 「反馈 · 类别」 on its row; an ordinary one, and one with an unknown code, show none", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.list.mockResolvedValue(
    page([
      conversation({ id: "c1", soul_name: "张三", feedback_tag: "record" }),
      conversation({ id: "c2", soul_name: "李四", feedback_tag: "" }),
      conversation({ id: "c3", soul_name: "王五", feedback_tag: "from-a-newer-server" }),
    ])
  );
  renderPage();
  const rows = (await screen.findAllByRole("button", { name: /张三|李四|王五/ })) as HTMLElement[];
  const row = (name: string) => rows.find((r) => r.textContent?.includes(name)) as HTMLElement;
  expect(within(row("张三")).getByTestId("feedback-tag")).toHaveTextContent(tZh("soul_inbox.feedback.label", { category: tZh("soul_inbox.feedback.tags.record") }));
  expect(within(row("张三")).getByTestId("feedback-tag")).toHaveTextContent("反馈 · 我的记录有误");
  expect(within(row("李四")).queryByTestId("feedback-tag")).toBeNull();
  expect(within(row("王五")).queryByTestId("feedback-tag")).toBeNull();
  expect(within(row("王五")).queryByText(/from-a-newer-server/)).toBeNull();
});

// 第六十四批:一栏、按人分组;殿司(这一端的「自己」)的回信组放 surface-2 面板,灵魂的来信直接是正文。
it("reads a thread oldest first in one column: the hall's group on the panel, the soul's plain, one header per group", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  renderPage();
  const thread = await openThread();
  expect(apiMock.messages).toHaveBeenCalledWith("c1");
  const items = await within(thread).findAllByRole("listitem");
  expect(items.map((li) => li.getAttribute("data-event-id"))).toEqual(["$1", "$2"]);
  const groups = [...thread.querySelectorAll("[data-letter-group]")] as HTMLElement[];
  expect(groups.map((g) => g.getAttribute("data-letter-group"))).toEqual(["soul", "hall"]);
  const [soul, hall] = groups;
  expect(hall.className).toMatch(/\brounded-panel\b/);
  expect(hall.className).toContain("bg-[oklch(var(--color-surface-2))]");
  expect(hall.className).toMatch(/\bp-3\b/);
  // The soul's letters: no panel, no fill. And nothing on either side is pushed right or narrowed (the old layout).
  expect(soul.className).not.toMatch(/rounded|bg-/);
  for (const el of [soul, hall, ...items]) expect(el.className).not.toMatch(/ml-auto|text-right|justify-end|self-end|items-end/);
  expect(thread.querySelector("[data-letter-thread]")!.className).toContain("max-w-[680px]");
  // 组头:名字 · 来信 / 回信,右边时:分。殿司那一组写回信的官员,不再拼殿名与职位。
  expect(within(hall).getByText("崔珏")).toBeInTheDocument();
  expect(within(hall).getByText(/· 回信$/)).toBeInTheDocument();
  expect(within(soul).getByText("张三")).toBeInTheDocument();
  expect(within(soul).getByText(/· 来信$/)).toBeInTheDocument();
  expect(within(hall).getAllByText(/^\d{2}:\d{2}$/)).toHaveLength(1);
  expect(thread.querySelectorAll("[data-letter-day]")).toHaveLength(1);
  expect(screen.queryByText(/中国地府/)).toBeNull();
});

it("consecutive letters from one person are one group; a 30+ minute gap adds a time above the later one", async () => {
  asRole("soul_inbox.read");
  const at = (h: number, m: number) => new Date(2026, 9, 9, h, m).getTime();
  const soulAt = (id: string, ts: number) => ({ event_id: id, from_officer: false, sender_name: "张三", officer_title: "", body: `信${id}`, image: null, timestamp: ts });
  apiMock.messages.mockResolvedValue({ data: [soulAt("$2", at(11, 0)), soulAt("$1", at(10, 0))] });
  renderPage();
  const thread = await openThread();
  await within(thread).findByText("信$2");
  const groups = thread.querySelectorAll("[data-letter-group]");
  expect(groups).toHaveLength(1);
  expect(within(groups[0] as HTMLElement).getAllByText(/^\d{2}:\d{2}$/).map((n) => n.textContent)).toEqual(["10:00", "11:00"]);
  const [first, second] = within(thread).getAllByRole("listitem");
  expect(within(first).queryByText(/^\d{2}:\d{2}$/)).toBeNull();
  expect(within(second).getByText("11:00")).toBeInTheDocument();
});

it("replies with the typed text", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  renderPage();
  const thread = await openThread();
  fireEvent.change(within(thread).getByLabelText(tZh("soul_inbox.reply_label")), { target: { value: "已受理" } });
  fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.send") }));
  await waitFor(() => expect(apiMock.reply).toHaveBeenCalledWith("c1", "已受理", expect.any(String)));
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("soul_inbox.sent"), "success"));
});

it("read without reply: the thread shows, the reply box does not", async () => {
  asRole("soul_inbox.read");
  renderPage();
  const thread = await openThread();
  await within(thread).findByText("我想申诉");
  expect(within(thread).queryByLabelText(tZh("soul_inbox.reply_label"))).toBeNull();
});

it("a closed conversation (the soul was reborn) is read-only and says so", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.list.mockResolvedValue(page([conversation({ closed_at: "2026-09-18T02:00:00Z" })]));
  renderPage();
  const thread = await openThread();
  await within(thread).findByText("我想申诉");
  expect(within(thread).getByText(tZh("soul_inbox.closed"))).toBeInTheDocument();
  expect(within(thread).queryByLabelText(tZh("soul_inbox.reply_label"))).toBeNull();
  // Read-only: one grey line, and no whose-turn line.
  expect(within(thread).getByTestId("inbox-closed")).toHaveTextContent("往来已结束 · 只能看");
  expect(within(thread).queryByTestId("inbox-state")).toBeNull();
});

it("a refusal says what the server's code means", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.reply.mockRejectedValue(http(503, { detail: "x", code: "chat_unavailable" }));
  renderPage();
  const thread = await openThread();
  fireEvent.change(within(thread).getByLabelText(tZh("soul_inbox.reply_label")), { target: { value: "x" } });
  fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.send") }));
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("soul_inbox.errors.chat_unavailable"), "error"));
});

// feat-letters 2026-11-01:灵魂调往别处后 `can_reply: false`,回信答 409 `not_current_hall`。
it("a soul transferred away: no reply box, and a line saying why", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.list.mockResolvedValue(page([conversation({ can_reply: false })]));
  renderPage();
  const thread = await openThread();
  expect(await within(thread).findByTestId("inbox-moved-away")).toHaveTextContent(tZh("soul_inbox.errors.not_current_hall"));
  expect(within(thread).queryByLabelText(tZh("soul_inbox.reply_label"))).toBeNull();
});

it("a 409 not_current_hall on send says why and takes the reply box away", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.reply.mockRejectedValue(http(409, { detail: "x", code: "not_current_hall" }));
  renderPage();
  const thread = await openThread();
  expect(within(thread).queryByTestId("inbox-moved-away")).toBeNull();
  fireEvent.change(within(thread).getByLabelText(tZh("soul_inbox.reply_label")), { target: { value: "x" } });
  fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.send") }));
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("soul_inbox.errors.not_current_hall"), "error"));
  expect(await within(thread).findByTestId("inbox-moved-away")).toBeInTheDocument();
  expect(within(thread).queryByLabelText(tZh("soul_inbox.reply_label"))).toBeNull();
});

// 用户 2026-11-02:指派给别人的信先「转给我」才能回;已归档的信可以回,回完列表归属跟着刷新。
describe("who may answer", () => {
  const OTHER = { user_id: 7, display_name: "钟馗" };
  const replyBox = (thread: HTMLElement) => within(thread).queryByLabelText(tZh("soul_inbox.reply_label"));
  beforeEach(() => asRole("soul_inbox.read", "soul_inbox.reply"));

  it("someone else's: one line and 转给我 instead of the box; taking it brings the box back", async () => {
    apiMock.list.mockResolvedValue(page([conversation({ assignee: OTHER })]));
    apiMock.assign.mockResolvedValue({ data: conversation({ assignee: { user_id: 2, display_name: "op" } }) });
    renderPage();
    const thread = await openThread();
    expect(within(thread).getByTestId("inbox-not-yours")).toHaveTextContent(tZh("soul_inbox.assign.handled_by", { name: "钟馗" }));
    expect(replyBox(thread)).toBeNull();
    apiMock.list.mockResolvedValue(page([conversation({ assignee: { user_id: 2, display_name: "op" } })]));
    fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.assign.take_over") }));
    await waitFor(() => expect(apiMock.assign).toHaveBeenCalledWith("c1", 2));
    await waitFor(() => expect(replyBox(thread)).not.toBeNull());
    expect(within(thread).queryByTestId("inbox-not-yours")).toBeNull();
  });

  it("mine, or nobody's: the box and no such line", async () => {
    apiMock.list.mockResolvedValue(page([conversation({ assignee: { user_id: 2, display_name: "op" } })]));
    renderPage();
    const thread = await openThread();
    expect(replyBox(thread)).not.toBeNull();
    expect(within(thread).queryByTestId("inbox-not-yours")).toBeNull();
  });

  it("archived and someone else's: still 转给我 first", async () => {
    apiMock.list.mockResolvedValue(page([conversation({ archived: true, assignee: OTHER })]));
    renderPage();
    const thread = await openThread();
    expect(within(thread).getByTestId("inbox-not-yours")).toBeInTheDocument();
    expect(replyBox(thread)).toBeNull();
  });

  it("a 409 assigned_to_other on send says why, refreshes, and the box gives way", async () => {
    apiMock.reply.mockRejectedValue(http(409, { detail: "x", code: "assigned_to_other" }));
    renderPage();
    const thread = await openThread();
    fireEvent.change(replyBox(thread)!, { target: { value: "写到一半被接走" } });
    apiMock.list.mockResolvedValue(page([conversation({ assignee: OTHER })]));
    fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.send") }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("soul_inbox.errors.assigned_to_other"), "error"));
    expect(await within(thread).findByTestId("inbox-not-yours")).toBeInTheDocument();
    expect(replyBox(thread)).toBeNull();
  });

  it("an archived letter can be answered, and the reply refreshes the lists and the counts", async () => {
    apiMock.list.mockResolvedValue(page([conversation({ archived: true })]));
    renderPage();
    const thread = await openThread();
    fireEvent.change(replyBox(thread)!, { target: { value: "归档了也回" } });
    apiMock.list.mockClear();
    apiMock.folders.mockClear();
    fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.send") }));
    await waitFor(() => expect(apiMock.reply).toHaveBeenCalledWith("c1", "归档了也回", expect.any(String)));
    await waitFor(() => expect(apiMock.list).toHaveBeenCalled());
    expect(apiMock.folders).toHaveBeenCalled();
  });
});

it("an empty inbox says so and asks for no thread", async () => {
  asRole("soul_inbox.read");
  apiMock.list.mockResolvedValue(page([]));
  apiMock.folders.mockResolvedValue({ data: { ...COUNTS, all: 0, replied: 0, open: 0, halls: [] } });
  renderPage();
  expect(await screen.findByText(tZh("soul_inbox.empty"))).toBeInTheDocument();
  expect(apiMock.messages).not.toHaveBeenCalled();
});

// ── 设计稿 C · 09:三栏、文件夹、待回复、收起、`/` 援引 ──

it("folder counts are the server's totals, and a folder asks the server for its rows", async () => {
  asRole("soul_inbox.read");
  // 第一页只回一行,计数却是 5 / 12:计数来自 `folders/`,不是数这一页。
  apiMock.folders.mockResolvedValue({ data: { ...COUNTS, all: 12, awaiting_reply: 5, drafts: 1, closed: 2 } });
  renderPage();
  const folders = await screen.findByRole("navigation", { name: tZh("soul_inbox.folders") });
  const button = (key: string) => within(folders).getByRole("button", { name: new RegExp(`^${tZh(key)}`) });
  await waitFor(() => expect(button("soul_inbox.folder.awaiting_reply")).toHaveTextContent("5"));
  expect(button("soul_inbox.folder.all")).toHaveTextContent("12");
  expect(button("soul_inbox.folder.drafts")).toHaveTextContent("1");
  expect(button("soul_inbox.folder.closed")).toHaveTextContent("2");
  expect(apiMock.list).toHaveBeenLastCalledWith({ page: 1, folder: "all" });

  fireEvent.click(button("soul_inbox.folder.awaiting_reply"));
  await waitFor(() => expect(apiMock.list).toHaveBeenLastCalledWith({ page: 1, folder: "awaiting_reply" }));
  expect(screen.getByText(tZh("soul_inbox.oldest_first"))).toBeInTheDocument();
  expect(screen.queryByText(tZh("soul_inbox.newest_first"))).toBeNull();

  fireEvent.click(button("soul_inbox.folder.closed"));
  await waitFor(() => expect(apiMock.list).toHaveBeenLastCalledWith({ page: 1, folder: "all", status: "closed" }));
  fireEvent.click(within(folders).getByRole("button", { name: /^第五殿/ }));
  await waitFor(() => expect(apiMock.list).toHaveBeenLastCalledWith({ page: 1, folder: "all", hall: 1 }));
});

it("an unread row is bold with a marker; opening it marks it read and the marker goes", async () => {
  asRole("soul_inbox.read");
  apiMock.list.mockResolvedValue(
    page([conversation({ unread: true }), conversation({ id: "c2", soul_name: "李四", unread: false })])
  );
  renderPage();
  const unreadRow = await screen.findByRole("button", { name: /张三/ });
  expect(unreadRow).toHaveAttribute("data-unread", "true");
  expect(within(unreadRow).getByText(tZh("soul_inbox.unread"))).toBeInTheDocument();
  expect(within(unreadRow).getByText("张三")).toHaveClass("font-semibold");
  // 缺席:读过的那一行没有标记、不加粗。
  const readRow = screen.getByRole("button", { name: /李四/ });
  expect(readRow).not.toHaveAttribute("data-unread");
  expect(within(readRow).queryByText(tZh("soul_inbox.unread"))).toBeNull();
  expect(within(readRow).getByText("李四")).not.toHaveClass("font-semibold");

  apiMock.list.mockResolvedValue(page([conversation({ unread: false }), conversation({ id: "c2", soul_name: "李四" })]));
  const thread = await openThread();
  await within(thread).findByText("我想申诉");
  await waitFor(() => expect(apiMock.markRead).toHaveBeenCalledWith("c1"));
  expect(apiMock.markRead).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.getByRole("button", { name: /张三/ })).not.toHaveAttribute("data-unread"));
  expect(within(screen.getByRole("button", { name: /张三/ })).queryByText(tZh("soul_inbox.unread"))).toBeNull();
});

it("opening a thread that is already read does not mark it again", async () => {
  asRole("soul_inbox.read");
  renderPage();
  const thread = await openThread();
  await within(thread).findByText("我想申诉");
  expect(apiMock.markRead).not.toHaveBeenCalled();
});

it("the draft is restored from the server after a reload", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.draft.mockResolvedValue({ data: { ...noDraft.data, draft: "上次没写完", draft_saved_at: "2026-09-18T02:00:00Z" } });
  const first = renderPage();
  let thread = await openThread();
  const box = () => within(thread).getByLabelText(tZh("soul_inbox.reply_label")) as HTMLTextAreaElement;
  await waitFor(() => expect(box().value).toBe("上次没写完"));
  first.unmount();

  renderPage(); // 新的 QueryClient = 重新加载页面
  thread = await openThread();
  await waitFor(() => expect(box().value).toBe("上次没写完"));
  expect(within(thread).getByText(tZh("soul_inbox.draft_saved", { time: formatListDate("2026-09-18T02:00:00Z", "zh-Hans")! }))).toBeInTheDocument();
  // 恢复不是一次保存。
  expect(apiMock.saveDraft).not.toHaveBeenCalled();
});

it("第六十一批 E3: a draft that did not load locks the box, says so with 重试, and saves nothing until it loads", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.draft.mockRejectedValueOnce(new Error("offline"));
  renderPage();
  const thread = await openThread();
  const line = await within(thread).findByTestId("draft-load-failed");
  expect(line).toHaveTextContent(tZh("soul_inbox.draft_load_failed"));
  const box = within(thread).getByLabelText(tZh("soul_inbox.reply_label")) as HTMLTextAreaElement;
  expect(box.readOnly).toBe(true);
  fireEvent.focusOut(box);
  expect(apiMock.saveDraft).not.toHaveBeenCalled();
  // 重试取到了:这一行收起,框可以写,原草稿回来。
  apiMock.draft.mockResolvedValueOnce({ data: { ...noDraft.data, draft: "上次没写完", draft_saved_at: "2026-09-18T02:00:00Z" } });
  fireEvent.click(within(line).getByRole("button", { name: tZh("common.retry") }));
  await waitFor(() => expect(box.value).toBe("上次没写完"));
  expect(within(thread).queryByTestId("draft-load-failed")).toBeNull();
  expect(box.readOnly).toBe(false);
  // 取到之后照常存(审计 2026-11-20 §5:此前取失败一次就再也不存)。
  fireEvent.change(box, { target: { value: "上次没写完,补一句" } });
  fireEvent.focusOut(box);
  await waitFor(() => expect(apiMock.saveDraft).toHaveBeenCalledWith("c1", "上次没写完,补一句"));
});

it("a draft that loads leaves the box editable and shows no load-failed line", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  renderPage();
  const thread = await openThread();
  await waitFor(() => expect(apiMock.draft).toHaveBeenCalledWith("c1"));
  const box = within(thread).getByLabelText(tZh("soul_inbox.reply_label")) as HTMLTextAreaElement;
  expect(box.readOnly).toBe(false);
  expect(within(thread).queryByTestId("draft-load-failed")).toBeNull();
});

it("typing saves the draft after a pause, and blur saves at once", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  renderPage();
  const thread = await openThread();
  await waitFor(() => expect(apiMock.draft).toHaveBeenCalledWith("c1"));
  const box = within(thread).getByLabelText(tZh("soul_inbox.reply_label"));
  fireEvent.change(box, { target: { value: "来信收悉" } });
  expect(apiMock.saveDraft).not.toHaveBeenCalled();
  await waitFor(() => expect(apiMock.saveDraft).toHaveBeenCalledWith("c1", "来信收悉"), { timeout: 2500 });
  expect(apiMock.saveDraft).toHaveBeenCalledTimes(1);

  fireEvent.change(box, { target: { value: "来信收悉,依律" } });
  fireEvent.focusOut(box); // React 的 onBlur 听的是 focusout
  // 失焦立即存,不等 1 秒:超时比防抖短,于是这里绿只能是失焦存的。
  await waitFor(() => expect(apiMock.saveDraft).toHaveBeenLastCalledWith("c1", "来信收悉,依律"), { timeout: 500 });
  await within(thread).findByText(tZh("soul_inbox.draft_saved", { time: formatListDate("2026-09-18T03:00:00Z", "zh-Hans")! }));
});

it("a closed thread asks for no draft and saves none", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.list.mockResolvedValue(page([conversation({ closed_at: "2026-09-18T02:00:00Z" })]));
  renderPage();
  const thread = await openThread();
  await within(thread).findByText("我想申诉");
  expect(apiMock.draft).not.toHaveBeenCalled();
  expect(templatesMock.list).not.toHaveBeenCalled();
  expect(within(thread).queryByRole("button", { name: tZh("soul_inbox.save_draft") })).toBeNull();
});

it("a template is filled with the soul's and the hall's name and inserted", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  templatesMock.list.mockResolvedValue({
    data: [{ id: "t1", title: "收悉", body: "{{soul_name}}:{{ hall_name }}已收悉。", created_at: "", updated_at: "" }],
  });
  renderPage();
  const thread = await openThread();
  const picker = await within(thread).findByRole("combobox", { name: tZh("soul_inbox.template.pick") });
  await within(picker).findByRole("option", { name: "收悉" });
  fireEvent.change(picker, { target: { value: "t1" } });
  const box = within(thread).getByLabelText(tZh("soul_inbox.reply_label")) as HTMLTextAreaElement;
  expect(box.value).toBe("张三:第五殿已收悉。");
  expect(box.value).not.toMatch(/\{\{/);
  expect(apiMock.reply).not.toHaveBeenCalled();
});

// 2026-11-01 书信审计:模板管理曾写在回复 <form> 里,保存模板的提交沿 React 树冒泡,把回复框的字直接发给灵魂。
// 变异:把 <TemplateManager> 移回 <form> 内 → reply 被调用,红。
it("saving a template saves the template and sends nothing from the reply box", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  templatesMock.create.mockResolvedValue({ data: { id: "t9", title: "收悉", body: "已收悉。", created_at: "", updated_at: "" } });
  renderPage();
  const thread = await openThread();
  const box = within(thread).getByLabelText(tZh("soul_inbox.reply_label")) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "还没写完的回信" } });
  fireEvent.click(await within(thread).findByRole("button", { name: tZh("soul_inbox.template.manage") }));
  fireEvent.click(await screen.findByRole("button", { name: tZh("soul_inbox.template.new") }));
  fireEvent.change(screen.getByLabelText(new RegExp(tZh("soul_inbox.template.title"))), { target: { value: "收悉" } });
  fireEvent.change(screen.getByLabelText(new RegExp(tZh("soul_inbox.template.body"))), { target: { value: "已收悉。" } });
  fireEvent.click(screen.getByRole("button", { name: tZh("common.save") }));
  await waitFor(() => expect(templatesMock.create).toHaveBeenCalled());
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("soul_inbox.template.saved"), "success"));
  expect(apiMock.reply).not.toHaveBeenCalled();
  expect(box.value).toBe("还没写完的回信");
});

// 变异:`submit` 每次都生成新事务号 → 重发的号不同,红。
it("a title the hall already has is refused on the title field, and the list says who wrote each template", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  templatesMock.list.mockResolvedValue({
    data: [{ id: "t1", title: "收悉", body: "已收悉。", created_by_name: "崔珏", can_delete: false, created_at: "", updated_at: "" }],
  });
  templatesMock.create.mockRejectedValue(
    http(400, { code: "invalid", detail: "x", errors: [{ field: "title", code: "unique", detail: "本殿已有同名的模板。" }] })
  );
  renderPage();
  const thread = await openThread();
  fireEvent.click(await within(thread).findByRole("button", { name: tZh("soul_inbox.template.manage") }));
  // 别人建的:说是谁建的、只有那人能删,没有「删除」(4-S9)。
  expect(
    await screen.findByText(`${tZh("soul_inbox.template.created_by", { name: "崔珏" })} · ${tZh("soul_inbox.template.not_yours")}`)
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: `${tZh("common.delete")} 收悉` })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: tZh("soul_inbox.template.new") }));
  const title = screen.getByLabelText(new RegExp(tZh("soul_inbox.template.title")));
  fireEvent.change(title, { target: { value: "收悉" } });
  fireEvent.change(screen.getByLabelText(new RegExp(tZh("soul_inbox.template.body"))), { target: { value: "另一份" } });
  fireEvent.click(screen.getByRole("button", { name: tZh("common.save") }));
  await waitFor(() => expect(title).toHaveAttribute("aria-invalid", "true"));
  expect(screen.getByLabelText(new RegExp(tZh("soul_inbox.template.body")))).not.toHaveAttribute("aria-invalid", "true");
});

it("a thread that cannot load because the chat service is down says it is the chat service", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.messages.mockRejectedValue(http(503, { detail: "x", code: "chat_unavailable" }));
  renderPage();
  const thread = await openThread();
  expect(await within(thread).findByText(tZh("soul_inbox.errors.chat_unavailable"))).toBeInTheDocument();
  expect(within(thread).queryByText(tZh("error.title"))).toBeNull();
});

it("sending the same words again after a failure reuses the txn id; different words get a new one", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  apiMock.reply.mockRejectedValue(http(503, { detail: "x", code: "chat_unavailable" }));
  renderPage();
  const thread = await openThread();
  const box = within(thread).getByLabelText(tZh("soul_inbox.reply_label"));
  const send = () => fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.send") }));
  const sentTimes = async (n: number) => {
    await waitFor(() => expect(apiMock.reply).toHaveBeenCalledTimes(n));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(n));
  };
  fireEvent.change(box, { target: { value: "已受理" } });
  send();
  await sentTimes(1);
  send();
  await sentTimes(2);
  fireEvent.change(box, { target: { value: "已受理,另有说明" } });
  send();
  await sentTimes(3);
  const txns = apiMock.reply.mock.calls.map((call) => call[2]);
  expect(txns[0]).toEqual(expect.any(String));
  expect(txns[1]).toBe(txns[0]);
  expect(txns[2]).not.toBe(txns[0]);
});

it("deleting a template asks for its title first — templates are hard-deleted, there is no bin", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  templatesMock.list.mockResolvedValue({
    data: [{ id: "t1", title: "收悉", body: "已收悉。", can_delete: true, created_at: "", updated_at: "" }],
  });
  templatesMock.remove.mockResolvedValue({ data: undefined });
  renderPage();
  const thread = await openThread();
  fireEvent.click(await within(thread).findByRole("button", { name: tZh("soul_inbox.template.manage") }));
  fireEvent.click(await screen.findByRole("button", { name: `${tZh("common.delete")} 收悉` }));
  // 点下「删除」不再直接删。
  expect(templatesMock.remove).not.toHaveBeenCalled();
  const confirm = await screen.findByTestId("name-confirm-action");
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByLabelText(tZh("common.type_name_to_confirm", { name: "收悉" })), { target: { value: "收" } });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByLabelText(tZh("common.type_name_to_confirm", { name: "收悉" })), { target: { value: "收悉" } });
  fireEvent.click(confirm);
  await waitFor(() => expect(templatesMock.remove).toHaveBeenCalledWith("t1"));
});

it("archive and move back call the endpoints for this thread", async () => {
  asRole("soul_inbox.read");
  renderPage();
  const thread = await openThread();
  fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.archive") }));
  await waitFor(() => expect(apiMock.archive).toHaveBeenCalledWith("c1"));
  expect(apiMock.unarchive).not.toHaveBeenCalled();
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("soul_inbox.archived_done"), "success"));
});

it("an archived thread offers to move it back", async () => {
  asRole("soul_inbox.read");
  apiMock.list.mockResolvedValue(page([conversation({ archived: true })]));
  renderPage();
  const thread = await openThread();
  fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.unarchive") }));
  await waitFor(() => expect(apiMock.unarchive).toHaveBeenCalledWith("c1"));
  expect(apiMock.archive).not.toHaveBeenCalled();
});

it("pages through the server's pages", async () => {
  asRole("soul_inbox.read");
  apiMock.list.mockResolvedValue({ data: { count: 45, next: "p2", previous: null, results: [conversation()] } });
  renderPage();
  await screen.findByRole("button", { name: /张三/ });
  expect(screen.getByText(tZh("pagination.info", { page: "1", total: "3", count: "45" }))).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: new RegExp(tZh("common.next")) }));
  await waitFor(() => expect(apiMock.list).toHaveBeenLastCalledWith({ page: 2, folder: "all" }));
});

it("one page of rows draws no pager", async () => {
  asRole("soul_inbox.read");
  renderPage();
  await screen.findByRole("button", { name: /张三/ });
  expect(screen.queryByRole("button", { name: new RegExp(tZh("common.next")) })).toBeNull();
});

// 第六十四批第三节:底部状态行说轮到谁、等了多久,从最后一封来信算起;没回的那组来信左边一道 2px 墨线。
it("the soul's letter last: 「轮到殿司回 · 来信已等 …」 from the last soul letter, the open group's ink line, and no warning badge", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  const now = jest.spyOn(Date, "now").mockReturnValue(1000 + 3 * 86_400_000 + 5 * 3_600_000);
  try {
    apiMock.messages.mockResolvedValue({ data: [{ ...MESSAGES[1], timestamp: 1000 }] });
    renderPage();
    const thread = await openThread();
    await within(thread).findByText("我想申诉");
    expect(within(thread).getByTestId("inbox-state")).toHaveTextContent("轮到殿司回 · 来信已等 3 天");
    expect(within(thread).getByTestId("inbox-state").className).toContain("font-semibold");
    const open = thread.querySelector("[data-letter-group='soul']") as HTMLElement;
    expect(open).toHaveAttribute("data-open");
    expect(open.className).toMatch(/\bborder-l-2\b/);
    expect(open.className).toContain("border-[oklch(var(--color-ink))]");
    expect(within(thread).queryByText(/^待回复 · /)).toBeNull();
    // The status line sits right above the box.
    const state = within(thread).getByTestId("inbox-state");
    expect(state.compareDocumentPosition(within(thread).getByLabelText(tZh("soul_inbox.reply_label"))) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally {
    now.mockRestore();
  }
});

// 与后端 `inbox.awaiting_reply` 同一条规则(@soulledger/core/domain/letters):灵魂调走了,殿司回不了,就不算待回复。
it("a soul's letter last, but the soul moved to another hall: no whose-turn line, no ink line", async () => {
  asRole("soul_inbox.read");
  apiMock.list.mockResolvedValue(page([conversation({ can_reply: false })]));
  apiMock.messages.mockResolvedValue({ data: [...MESSAGES].reverse() });
  renderPage();
  const thread = await openThread();
  await within(thread).findByText("我想申诉");
  expect(within(thread).queryByTestId("inbox-state")).toBeNull();
  expect(thread.querySelector("[data-open]")).toBeNull();
});

it("the hall's reply being last: 「已回 · 等灵魂来信」 in the secondary ink, and no group keeps the ink line", async () => {
  asRole("soul_inbox.read");
  renderPage();
  const thread = await openThread();
  await within(thread).findByText("我想申诉");
  expect(within(thread).getByTestId("inbox-state")).toHaveTextContent("已回 · 等灵魂来信");
  expect(within(thread).getByTestId("inbox-state").className).not.toContain("font-semibold");
  expect(thread.querySelector("[data-open]")).toBeNull();
});

it("letters before the previous one are folded behind a count", async () => {
  asRole("soul_inbox.read");
  apiMock.messages.mockResolvedValue({
    data: [
      { event_id: "$3", from_officer: false, sender_name: "张三", officer_title: "", body: "第三封", timestamp: 3000 },
      ...MESSAGES,
    ],
  });
  renderPage();
  const thread = await openThread();
  await within(thread).findByText("第三封");
  expect(within(thread).getAllByRole("listitem").map((li) => li.getAttribute("data-event-id"))).toEqual(["$2", "$3"]);
  fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.earlier", { n: "1" }) }));
  expect(within(thread).getAllByRole("listitem").map((li) => li.getAttribute("data-event-id"))).toEqual(["$1", "$2", "$3"]);
});

it("`/` in the reply searches statutes and Enter writes the citation into the text", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply", "judgment.read");
  judgmentMock.statutes.mockResolvedValue({
    data: {
      results: [
        {
          id: "st1",
          code: "GGX-17",
          civilization: "CHINESE",
          corpus: "GONGGUOGE",
          ordinal: 17,
          payload_json: { gate: "救濟門", gate_ordinal: 17 },
          display_title: "救濟門 · 十七",
          display_text: "",
        },
      ],
    },
  });
  renderPage();
  const thread = await openThread();
  const box = within(thread).getByLabelText(tZh("soul_inbox.reply_label")) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "依 /救濟" } });
  await within(thread).findByRole("option", { name: /GGX-17/ });
  expect(judgmentMock.statutes).toHaveBeenCalledWith({ search: "救濟" });
  fireEvent.keyDown(box, { key: "Enter" });
  // The canonical 〔文献 · 条号〕 bracket — the corpus page's — not 〔code · title〕.
  expect(box.value).toBe(`依 〔${tZh("judgment.statute_corpus.GONGGUOGE")} · 救濟門 · 十七〕`);
  expect(box.value).not.toContain("GGX-17");
  expect(apiMock.reply).not.toHaveBeenCalled();
});

it("without judgment.read, `/` is only a character: no search, no hint", async () => {
  asRole("soul_inbox.read", "soul_inbox.reply");
  renderPage();
  const thread = await openThread();
  fireEvent.change(within(thread).getByLabelText(tZh("soul_inbox.reply_label")), { target: { value: "/救濟" } });
  expect(within(thread).queryByRole("listbox")).toBeNull();
  expect(within(thread).queryByText(tZh("soul_inbox.cite_hint"))).toBeNull();
  expect(judgmentMock.statutes).not.toHaveBeenCalled();
});

describe("标给同僚", () => {
  const OFFICERS = [
    { user_id: 2, display_name: "我自己" },
    { user_id: 7, display_name: "钟馗" },
  ];

  it("hands the thread to the picked colleague and shows the assignee in the header", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    apiMock.assignable.mockResolvedValue({ data: OFFICERS });
    apiMock.assign.mockResolvedValue({ data: conversation({ assignee: { user_id: 7, display_name: "钟馗" } }) });
    renderPage();
    const thread = await openThread();
    expect(within(thread).queryByTestId("thread-assignee")).toBeNull();
    fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.assign.action") }));
    const dialog = await screen.findByRole("dialog", { name: tZh("soul_inbox.assign.title") });
    await waitFor(() => expect(apiMock.assignable).toHaveBeenCalledWith("c1"));
    const select = await within(dialog).findByRole("combobox", { name: tZh("soul_inbox.assign.to") });
    await waitFor(() => expect(within(select).getAllByRole("option")).toHaveLength(2));
    fireEvent.change(select, { target: { value: "7" } });
    apiMock.list.mockResolvedValue(page([conversation({ assignee: { user_id: 7, display_name: "钟馗" } })]));
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("soul_inbox.assign.confirm") }));
    await waitFor(() => expect(apiMock.assign).toHaveBeenCalledWith("c1", 7));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(tZh("soul_inbox.assign.done", { name: "钟馗" }), "success")
    );
    expect(await within(thread).findByTestId("thread-assignee")).toHaveTextContent(
      tZh("soul_inbox.assign.assignee", { name: "钟馗" })
    );
  });

  it("an invalid assignee is told in words, not as a raw code", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    apiMock.assignable.mockResolvedValue({ data: OFFICERS });
    apiMock.assign.mockRejectedValue(http(400, { detail: "x", code: "invalid_assignee" }));
    renderPage();
    const thread = await openThread();
    fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.assign.action") }));
    const dialog = await screen.findByRole("dialog", { name: tZh("soul_inbox.assign.title") });
    await within(dialog).findByRole("combobox", { name: tZh("soul_inbox.assign.to") });
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("soul_inbox.assign.confirm") }));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(tZh("soul_inbox.errors.invalid_assignee"), "error")
    );
  });

  it("take back clears the assignee", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    apiMock.list.mockResolvedValue(page([conversation({ assignee: { user_id: 7, display_name: "钟馗" } })]));
    apiMock.unassign.mockResolvedValue({ data: conversation() });
    renderPage();
    const thread = await openThread();
    fireEvent.click(within(thread).getByRole("button", { name: tZh("soul_inbox.assign.unassign") }));
    await waitFor(() => expect(apiMock.unassign).toHaveBeenCalledWith("c1"));
  });

  it("read-only officers see the assignee but cannot hand it on", async () => {
    asRole("soul_inbox.read");
    apiMock.list.mockResolvedValue(page([conversation({ assignee: { user_id: 7, display_name: "钟馗" } })]));
    renderPage();
    const thread = await openThread();
    expect(within(thread).getByTestId("thread-assignee")).toBeInTheDocument();
    expect(within(thread).queryByRole("button", { name: tZh("soul_inbox.assign.action") })).toBeNull();
    expect(within(thread).queryByRole("button", { name: tZh("soul_inbox.assign.unassign") })).toBeNull();
  });

  it("「交给我的」 is a folder with the server's count, and asks the server for its rows", async () => {
    asRole("soul_inbox.read");
    apiMock.folders.mockResolvedValue({ data: { ...COUNTS, assigned_to_me: 3 } });
    renderPage();
    const nav = await screen.findByRole("navigation", { name: tZh("soul_inbox.folders") });
    const folder = await within(nav).findByRole("button", { name: new RegExp(tZh("soul_inbox.folder.assigned_to_me")) });
    await waitFor(() => expect(folder).toHaveTextContent("3"));
    fireEvent.click(folder);
    await waitFor(() => expect(apiMock.list).toHaveBeenLastCalledWith({ page: 1, folder: "assigned_to_me" }));
  });
});

describe("images in a soul's letter (2026-10-10)", () => {
  const IMG_A = { id: "1b9e8f2a-0000-4000-8000-00000000000a", url: "/api/v1/chat-images/1b9e8f2a-0000-4000-8000-00000000000a/?t=sigA", width: 800, height: 600 };
  const IMG_B = { id: "1b9e8f2a-0000-4000-8000-00000000000b", url: "/api/v1/chat-images/1b9e8f2a-0000-4000-8000-00000000000b/?t=sigB", width: 600, height: 800 };
  // 接口新的在前:图 B 是最新一封,在它之前有一句文字和图 A。
  const WITH_IMAGES = [
    { event_id: "$3", from_officer: false, sender_name: "张三", officer_title: "", body: "[图片]", image: IMG_B, timestamp: 3000 },
    { event_id: "$2", from_officer: false, sender_name: "张三", officer_title: "", body: "附上一张", image: null, timestamp: 2000 },
    { event_id: "$1", from_officer: false, sender_name: "张三", officer_title: "", body: "[图片]", image: IMG_A, timestamp: 1000 },
  ];

  // 第六十四批:图片信跟其他信一样进组,按原比例放进 160×120,圆角 6,发丝线边;读屏写「一张图，没有附字」。
  it("draws each image as its own letter in the group, within 160×120 — and not the placeholder line", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    apiMock.messages.mockResolvedValue({ data: WITH_IMAGES });
    renderPage();
    const thread = await openThread();
    // The thread shows the last two and folds the rest behind 「更早的 N 封」; unfold to see all three.
    fireEvent.click(await within(thread).findByRole("button", { name: /更早的/ }));
    const tiles = thread.querySelectorAll("[data-letter-image]");
    expect(tiles).toHaveLength(2);
    expect((tiles[0] as HTMLElement).style.width).toBe("160px");
    expect((tiles[0] as HTMLElement).style.height).toBe("120px");
    expect((tiles[1] as HTMLElement).style.width).toBe("90px");
    expect((tiles[0] as HTMLElement).className).toMatch(/\brounded-panel\b/);
    expect(tiles[0].querySelector("img")!.getAttribute("alt")).toBe("一张图，没有附字");
    // Three letters from 张三 in a row: one group.
    expect(thread.querySelectorAll("[data-letter-group]")).toHaveLength(1);
    const img = tiles[0].querySelector("img")!;
    expect(img.getAttribute("src")).toMatch(/\/api\/v1\/chat-images\/1b9e8f2a-0000-4000-8000-00000000000a\/\?t=sigA$/);
    // The words and the pictures are separate rows; an image row has no "[图片]" of its own.
    expect(within(thread).getByText("附上一张")).toBeInTheDocument();
    expect(within(thread).queryByText("[图片]")).toBeNull();
    expect(within(thread).getAllByRole("listitem")).toHaveLength(3);
  });

  it("a refused or expired address says so instead of leaving a blank", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    apiMock.messages.mockResolvedValue({ data: [WITH_IMAGES[2]] });
    renderPage();
    const thread = await openThread();
    await within(thread).findAllByRole("listitem");
    fireEvent.error(thread.querySelector("[data-letter-image] img")!);
    expect(thread.querySelector("[data-letter-image]")).toBeNull();
    expect(thread.querySelector("[data-letter-image-broken]")).toHaveTextContent(tZh("social_moderation.review.media_load_failed"));
  });

  it("a tap opens the black viewer on that image; the arrow keys page through the thread's images; Esc closes", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    apiMock.messages.mockResolvedValue({ data: WITH_IMAGES });
    renderPage();
    const thread = await openThread();
    fireEvent.click(await within(thread).findByRole("button", { name: /更早的/ }));
    expect(document.querySelector("[data-media-viewer]")).toBeNull();
    fireEvent.click(thread.querySelectorAll("[data-letter-image]")[1]); // 图 B, the second in reading order
    const viewer = await waitFor(() => {
      const v = document.querySelector("[data-media-viewer]") as HTMLElement;
      expect(v).toBeTruthy();
      return v;
    });
    expect(viewer.className).toContain("bg-black");
    expect(viewer.querySelector("img")!.getAttribute("src")).toMatch(/sigB$/);
    fireEvent.keyDown(viewer, { key: "ArrowLeft" });
    expect(viewer.querySelector("img")!.getAttribute("src")).toMatch(/sigA$/);
    fireEvent.keyDown(viewer, { key: "Escape" });
    await waitFor(() => expect(document.querySelector("[data-media-viewer]")).toBeNull());
  });

  it("the officer's reply box has no way to attach a picture — a reply is text only", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    apiMock.messages.mockResolvedValue({ data: WITH_IMAGES });
    renderPage();
    const thread = await openThread();
    await within(thread).findAllByRole("listitem");
    const form = within(thread).getByLabelText(tZh("soul_inbox.reply_label")).closest("form")!;
    expect(form.querySelector('input[type="file"]')).toBeNull();
    expect(thread.querySelector('input[type="file"]')).toBeNull();
    expect(within(form).queryByRole("button", { name: /图|image|photo|上传|upload/i })).toBeNull();
  });
});

describe("?c= from a notification's 「打开来信」", () => {
  it("opens that conversation straight away when it is on the first page, without fetching it again", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    mockSearch = new URLSearchParams("c=c1");
    renderPage();
    expect(await screen.findByRole("region", { name: tZh("soul_inbox.thread_label", { name: "张三" }) })).toBeInTheDocument();
    expect(apiMock.get).not.toHaveBeenCalled();
  });

  it("fetches the conversation by id when it is not in the list (archived, or further back)", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    mockSearch = new URLSearchParams("c=c9");
    apiMock.get.mockResolvedValue({ data: conversation({ id: "c9", soul_name: "赵六", archived: true }) });
    renderPage();
    expect(await screen.findByRole("region", { name: tZh("soul_inbox.thread_label", { name: "赵六" }) })).toBeInTheDocument();
    expect(apiMock.get).toHaveBeenCalledWith("c9");
  });

  // 变异:`invalidateLists` 不失效 `conversations()` → 按钮还是「归档」,红。
  it("archiving a conversation fetched by id flips its button: the single fetch refreshes too", async () => {
    asRole("soul_inbox.read", "soul_inbox.reply");
    mockSearch = new URLSearchParams("c=c9");
    apiMock.get.mockResolvedValueOnce({ data: conversation({ id: "c9", soul_name: "赵六", archived: false }) });
    apiMock.get.mockResolvedValue({ data: conversation({ id: "c9", soul_name: "赵六", archived: true }) });
    apiMock.archive.mockResolvedValue({ data: {} });
    renderPage();
    const thread = await screen.findByRole("region", { name: tZh("soul_inbox.thread_label", { name: "赵六" }) });
    fireEvent.click(await within(thread).findByRole("button", { name: tZh("soul_inbox.archive") }));
    expect(await within(thread).findByRole("button", { name: tZh("soul_inbox.unarchive") })).toBeInTheDocument();
    expect(within(thread).queryByRole("button", { name: tZh("soul_inbox.archive") })).toBeNull();
  });
});
