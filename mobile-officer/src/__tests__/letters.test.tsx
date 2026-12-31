/**
 * 待回书信: the to-do group (present only with letters, always last), the thread (第六十四批: one column,
 * grouped, the hall's groups on a card2 panel, a whose-turn line above the footer), the template that is FILLED not sent, the send (once, the
 * words kept on a failure), and the quiet 503.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { Dimensions, Image, KeyboardAvoidingView, Platform, StyleSheet } from "react-native";

import { TodoTab } from "../screens/todo";
import { Detail } from "../screens/detail";
import { INBOX_REPLY_MAX } from "@soulledger/core/api/soul-inbox";
import { clearDrafts, flushDraft, readDraft } from "../drafts";
import { outboxReasonOf } from "../outbox";
import { ToastProvider, themeFor, translate } from "../shared";
import { replyReady } from "@soulledger/core/domain/letters";
import { TODO_GROUPS, noticeLanding, replyFailureKey, withTemplate } from "../rules";
import { OFFICER, httpError, renderOfficer } from "./harness";

const THEME = themeFor(OFFICER.tenant?.civilization, "light");

const mockTodo = jest.fn();
const mockGet = jest.fn();
const mockMessages = jest.fn();
const mockReply = jest.fn();
const mockTemplates = jest.fn();
const mockMarkRead = jest.fn();
const mockAssign = jest.fn();
jest.mock("@soulledger/core/api/officer-app", () => ({
  ...jest.requireActual("@soulledger/core/api/officer-app"),
  officerAppApi: { todo: (...a: unknown[]) => mockTodo(...a), registerPush: jest.fn(), unregisterPush: jest.fn() },
}));
jest.mock("@soulledger/core/api/soul-inbox", () => ({
  ...jest.requireActual("@soulledger/core/api/soul-inbox"),
  soulInboxApi: {
    get: (...a: unknown[]) => mockGet(...a),
    messages: (...a: unknown[]) => mockMessages(...a),
    reply: (...a: unknown[]) => mockReply(...a),
    markRead: (...a: unknown[]) => mockMarkRead(...a),
    assign: (...a: unknown[]) => mockAssign(...a),
    draft: async () => ({ data: { draft: "", draft_saved_at: null, archived_at: null, last_read_at: null } }),
    saveDraft: async () => ({ data: {} }),
    clearDraft: async () => ({ data: {} }),
  },
  inboxTemplatesApi: { list: (...a: unknown[]) => mockTemplates(...a) },
}));

const group = (items: object[]) => ({ count: items.length, items });
const row = (kind: string, id: string) => ({ kind, id, title: `t-${id}`, created_at: "2026-10-09T01:00:00Z", target: { kind, id } });
const NONE = { approvals: group([]), reassignments: group([]), cooldowns: group([]), rebirths: group([]), letters: group([]) };

const CONVO = { id: "c-1", soul_name: "李白", closed_at: null, last_from: "soul" };
// Newest first, as the server sends them.
const MESSAGES = [
  { event_id: "e2", from_officer: true, sender_name: "崔珏", officer_title: "判官", body: "已收到，容我细查。", image: null, timestamp: Date.UTC(2026, 9, 9, 3, 0) },
  { event_id: "e1", from_officer: false, sender_name: "李白", officer_title: "", body: "请问我的案子何时判？", image: null, timestamp: Date.UTC(2026, 9, 9, 2, 0) },
];
const TEMPLATE = { id: "tp-1", title: "已收到", body: "{{soul_name}}：{{hall_name}}已收到您的来信。<b>x</b>", created_at: "", updated_at: "" };

async function openThread() {
  const onSettled = jest.fn();
  renderOfficer(<Detail target={{ type: "todo", kind: "letter", id: "c-1" }} onBack={() => {}} onSettled={onSettled} />);
  await screen.findByTestId("letter-thread");
  return { onSettled };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockTodo.mockResolvedValue({ data: NONE });
  mockGet.mockResolvedValue({ data: CONVO });
  mockMessages.mockResolvedValue({ data: MESSAGES });
  mockTemplates.mockResolvedValue({ data: [TEMPLATE] });
  mockMarkRead.mockResolvedValue({ data: {} });
});

describe("rules", () => {
  it("待回书信 comes after the four that were there; 受刑计划变更 (Design 第四十批 O-f) after it; 待我选站 (第四十三批 O-1) above them all; 城隍初审 (第五十三批) above those; 枉死申诉 (第五十九批 M-3) first", () => {
    expect(TODO_GROUPS.map((g) => g.field)).toEqual(["wangsi", "city_god", "pick_nodes", "approvals", "reassignments", "cooldowns", "rebirths", "letters", "sentence_changes"]);
  });
  it("the assignment notification lands on the thread", () => {
    expect(noticeLanding({ related_resource: "soul_inbox", related_id: "c-1" })).toEqual({ tab: "todo", item: { kind: "letter", id: "c-1" } });
  });
  it("a blank or over-long reply is not ready; the limit is the server's", () => {
    expect(replyReady("")).toBe(false);
    expect(replyReady(" \n\t ")).toBe(false);
    expect(replyReady("好")).toBe(true);
    expect(replyReady("好".repeat(INBOX_REPLY_MAX))).toBe(true);
    expect(replyReady("好".repeat(INBOX_REPLY_MAX + 1))).toBe(false);
    expect(INBOX_REPLY_MAX).toBe(4000);
  });
  it("a template is filled as text: two names replaced, markup and unknown placeholders left as written", () => {
    const values = { soul_name: "李白", hall_name: "酆都" };
    expect(withTemplate("", "{{soul_name}}@{{hall_name}} <b>x</b> {{other}}", values)).toBe("李白@酆都 <b>x</b> {{other}}");
    expect(withTemplate("先写了", "模板", values)).toBe("先写了\n\n模板");
    expect(withTemplate("", "好".repeat(INBOX_REPLY_MAX + 50), values).length).toBe(INBOX_REPLY_MAX);
  });
  it("says why a reply failed without quoting anything", () => {
    expect(replyFailureKey(httpError(503, { code: "chat_not_configured" }))).toBe("officer_app.letter.unavailable");
    expect(replyFailureKey(httpError(409, { code: "closed" }))).toBe("soul_inbox.errors.closed");
    // feat-letters: the soul was dispatched to another hall.
    expect(replyFailureKey(httpError(409, { code: "not_current_hall" }))).toBe("officer_app.letter.moved");
    expect(outboxReasonOf(httpError(409, { code: "not_current_hall" }))).toBe("moved");
    expect(outboxReasonOf(httpError(409, { code: "closed" }))).toBe("archived");
    expect(replyFailureKey(httpError(409, { code: "assigned_to_other" }))).toBe("soul_inbox.errors.assigned_to_other");
    expect(outboxReasonOf(httpError(409, { code: "assigned_to_other" }))).toBe("assigned");
    expect(replyFailureKey(new Error("Network Error"))).toBe("officer_app.letter.failed");
  });
});

it.each(["ios", "android"] as const)("the reply box gives way to the keyboard on %s (Android draws edge-to-edge)", async (os) => {
  const was = jest.replaceProperty(Platform, "OS", os);
  await openThread();
  expect(screen.UNSAFE_getByType(KeyboardAvoidingView).props.behavior).toBe("padding");
  was.restore();
});

describe("the to-do group", () => {
  it("is drawn last, titled with its count, and a row opens the thread", async () => {
    mockTodo.mockResolvedValue({ data: { ...NONE, approvals: group([row("approval", "a1")]), letters: group([row("letter", "c-1"), row("letter", "c-2")]) } });
    const onOpen = jest.fn();
    renderOfficer(<TodoTab highlight={null} onOpen={onOpen} />);
    expect(await screen.findByText("待我回的书信 · 2")).toBeTruthy();
    const drawn = screen.root.findAll((n) => typeof n.props.testID === "string" && /^todo-group-/.test(n.props.testID)).map((n) => n.props.testID);
    expect([...new Set(drawn)]).toEqual(["todo-group-approval", "todo-group-letter"]);
    fireEvent.press(screen.getByTestId("todo-row-letter-c-1"));
    expect(onOpen.mock.calls.map((c) => c[0])).toContainEqual({ kind: "letter", id: "c-1" }); // the 2nd argument is the rows of its group (D1)
  });
  it("is not drawn when it is empty, or when an older server never sent it", async () => {
    mockTodo.mockResolvedValue({ data: { ...NONE, approvals: group([row("approval", "a1")]) } });
    const { unmount } = renderOfficer(<TodoTab highlight={null} onOpen={() => {}} />);
    await screen.findByText("审批节点 · 1");
    expect(screen.queryByTestId("todo-group-letter")).toBeNull();
    // The group's heading ("待我回的书信 · n"); the filter chip of the same name is a separate Text.
    expect(screen.queryByText(/待我回的书信 ·/)).toBeNull();
    unmount();
    const { letters: _omitted, ...older } = { ...NONE, approvals: group([row("approval", "a1")]) };
    mockTodo.mockResolvedValue({ data: older });
    renderOfficer(<TodoTab highlight={null} onOpen={() => {}} />);
    await screen.findByText("审批节点 · 1");
    expect(screen.queryByTestId("todo-group-letter")).toBeNull();
  });
  it("a letter from the soul app's feedback form shows its category on the row, and an ordinary letter shows none", async () => {
    mockTodo.mockResolvedValue({
      data: { ...NONE, letters: group([{ ...row("letter", "c-1"), feedback_tag: "record" }, row("letter", "c-2"), { ...row("letter", "c-3"), feedback_tag: "app" }]) },
    });
    renderOfficer(<TodoTab highlight={null} onOpen={() => {}} />);
    await screen.findByText("待我回的书信 · 3");
    expect(within(screen.getByTestId("todo-row-letter-c-1")).getByText("反馈 · 我的记录有误")).toBeTruthy();
    expect(within(screen.getByTestId("todo-row-letter-c-3")).getByText("反馈 · App 出了问题")).toBeTruthy();
    expect(within(screen.getByTestId("todo-row-letter-c-2")).queryByText(/反馈/)).toBeNull();
  });
  it("a category it does not know shows nothing rather than a raw code", async () => {
    mockTodo.mockResolvedValue({ data: { ...NONE, letters: group([{ ...row("letter", "c-1"), feedback_tag: "from-a-newer-server" }]) } });
    renderOfficer(<TodoTab highlight={null} onOpen={() => {}} />);
    await screen.findByText("待我回的书信 · 1");
    expect(within(screen.getByTestId("todo-row-letter-c-1")).queryByText(/反馈|from-a-newer-server/)).toBeNull();
  });
  it("a list of only letters is not the empty state", async () => {
    mockTodo.mockResolvedValue({ data: { ...NONE, letters: group([row("letter", "c-1")]) } });
    renderOfficer(<TodoTab highlight={null} onOpen={() => {}} />);
    expect(await screen.findByText("待我回的书信 · 1")).toBeTruthy();
    expect(screen.queryByText("此刻没有待办")).toBeNull();
  });
});

describe("the thread", () => {
  // 第六十四批: one full-width column; this side (the hall) on a neutral card2 panel, the soul's plain on the canvas.
  it("reads oldest first in one column: the hall's group on the card2 panel, the soul's plain, nothing aligned left or right", async () => {
    await openThread();
    await screen.findByText("请问我的案子何时判？");
    const ids = screen.root.findAll((n) => typeof n.props.testID === "string" && /^letter-(soul|hall)-/.test(n.props.testID)).map((n) => n.props.testID);
    expect([...new Set(ids)]).toEqual(["letter-soul-e1", "letter-hall-e2"]);
    const soul = StyleSheet.flatten(screen.getByTestId("letter-group-soul").props.style);
    const hall = StyleSheet.flatten(screen.getByTestId("letter-group-hall").props.style);
    expect(hall).toMatchObject({ backgroundColor: THEME.s2, borderRadius: 6, padding: 12, alignSelf: "stretch" });
    expect(soul.backgroundColor).toBeUndefined();
    expect(soul.borderRadius).toBeUndefined();
    expect(soul.alignSelf).toBe("stretch");
    // No half widths, no right-aligned replies (the old layout), on the group or on a letter.
    for (const id of ["letter-group-soul", "letter-group-hall", "letter-soul-e1", "letter-hall-e2"]) {
      const s = StyleSheet.flatten(screen.getByTestId(id).props.style);
      expect(s.maxWidth).toBeUndefined();
      expect(s.alignItems).toBeUndefined();
      expect(["flex-end", "flex-start"]).not.toContain(s.alignSelf);
    }
    expect(StyleSheet.flatten(screen.getByText("已收到，容我细查。").props.style).textAlign).toBeUndefined();
    // One header line per group: name · 来信 / 回信, and the time on its own (时:分).
    expect(within(screen.getByTestId("letter-group-soul")).getByText("· 来信")).toBeTruthy();
    expect(within(screen.getByTestId("letter-group-hall")).getByText("· 回信")).toBeTruthy();
    expect(within(screen.getByTestId("letter-group-hall")).getAllByText(/^\d{2}:\d{2}$/)).toHaveLength(1);
    // A day divider above the first group.
    expect(screen.root.findAll((n) => typeof n.props.testID === "string" && /^letter-day-\d{4}-\d{2}-\d{2}$/.test(n.props.testID)).length).toBeGreaterThan(0);
  });

  it("consecutive letters from one person are one group under one header; a 30+ minute gap adds a small time above the later one", async () => {
    const at = (h: number, m: number) => new Date(2026, 9, 9, h, m).getTime();
    mockMessages.mockResolvedValue({
      data: [
        { ...MESSAGES[1], event_id: "s3", body: "第三封", timestamp: at(11, 0) },
        { ...MESSAGES[1], event_id: "s2", body: "第二封", timestamp: at(10, 10) },
        { ...MESSAGES[1], event_id: "s1", body: "第一封", timestamp: at(10, 0) },
      ],
    });
    await openThread();
    await screen.findByText("第三封");
    expect(screen.getAllByTestId(/^letter-group-/)).toHaveLength(1);
    const g = screen.getByTestId("letter-group-soul-open");
    expect(within(g).getAllByText("· 来信")).toHaveLength(1);
    // 10:00 in the head; 10:10 is 10 minutes on, no time; 11:00 is 50 minutes on, its own time.
    expect(within(g).getAllByText(/^\d{2}:\d{2}$/).map((n) => n.props.children)).toEqual(["10:00", "11:00"]);
    expect(within(screen.getByTestId("letter-soul-s3")).getByText("11:00")).toBeTruthy();
    expect(within(screen.getByTestId("letter-soul-s2")).queryByText(/^\d{2}:\d{2}$/)).toBeNull();
  });

  it("awaiting the hall: 「轮到殿司回 · 来信已等 …」 above the box, counted from the last soul letter, and the open group has the ink line", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 9, 12, 2, 30));
    try {
      mockMessages.mockResolvedValue({ data: [MESSAGES[1]] }); // the soul's, 2026-10-09 02:00Z: three days ago
      await openThread();
      await screen.findByText("请问我的案子何时判？");
      expect(screen.getByTestId("letter-state").props.children).toBe("轮到殿司回 · 来信已等 3 天");
      const footer = screen.getByTestId("letter-footer");
      expect(within(footer).getByTestId("letter-composer")).toBeTruthy();
      const open = StyleSheet.flatten(screen.getByTestId("letter-group-soul-open").props.style);
      expect(open).toMatchObject({ borderLeftWidth: 2, borderLeftColor: THEME.ink, paddingLeft: 12 });
      expect(open.backgroundColor).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });

  it("answered: 「已回 · 等灵魂来信」, and no group keeps the ink line", async () => {
    await openThread();
    await screen.findByText("已收到，容我细查。");
    expect(screen.getByTestId("letter-state").props.children).toBe("已回 · 等灵魂来信");
    expect(screen.queryByTestId("letter-group-soul-open")).toBeNull();
    for (const g of screen.getAllByTestId(/^letter-group-/)) expect(StyleSheet.flatten(g.props.style).borderLeftWidth).toBeUndefined();
    expect(screen.getByTestId("letter-input")).toBeTruthy();
  });

  it("typing a reply does not draw the letters above it again (R2)", async () => {
    await openThread();
    await screen.findByText("请问我的案子何时判？");
    await act(async () => {}); // the opening's own requests (read mark, archive date) settle first
    const soul = screen.getByTestId("letter-group-soul").props.style;
    const hall = screen.getByTestId("letter-group-hall").props.style;
    fireEvent.changeText(screen.getByTestId("letter-input"), "稍");
    fireEvent.changeText(screen.getByTestId("letter-input"), "稍候");
    expect(screen.getByTestId("letter-input").props.value).toBe("稍候");
    // The same style arrays: neither group rendered again (each render builds a new one).
    expect(screen.getByTestId("letter-group-soul").props.style).toBe(soul);
    expect(screen.getByTestId("letter-group-hall").props.style).toBe(hall);
  });

  it("opening it marks it read, once", async () => {
    await openThread();
    await waitFor(() => expect(mockMarkRead).toHaveBeenCalledWith("c-1"));
    expect(mockMarkRead).toHaveBeenCalledTimes(1);
  });

  it("a full page offers 「更早的信」, which puts the older page above, oldest first; a short page has no button", async () => {
    const letter = (n: number) => ({ event_id: `e${n}`, from_officer: false, sender_name: "李白", officer_title: "", body: `信${n}`, image: null, timestamp: Date.UTC(2026, 9, 9, 0, n) });
    // Newest first: e100 … e51 is the first page; e50 … e49 is what came before.
    const page = Array.from({ length: 50 }, (_, i) => letter(100 - i));
    mockMessages.mockImplementation(async (_id: string, before?: string) => (before === "e51" ? { data: [letter(50), letter(49)] } : { data: page }));
    await openThread();
    fireEvent.press(await screen.findByTestId("letter-earlier"));
    expect(await screen.findByText("信49")).toBeTruthy();
    expect(mockMessages).toHaveBeenLastCalledWith("c-1", "e51");
    const ids = screen.root.findAll((n) => typeof n.props.testID === "string" && /^letter-soul-/.test(n.props.testID)).map((n) => n.props.testID);
    expect([...new Set(ids)].slice(0, 3)).toEqual(["letter-soul-e49", "letter-soul-e50", "letter-soul-e51"]);
    expect(screen.queryByTestId("letter-earlier")).toBeNull();
  });

  it("a failed 「更早」 says so above the letters and can be tried again", async () => {
    const page = Array.from({ length: 50 }, (_, i) => ({ ...MESSAGES[1], event_id: `e${100 - i}`, body: `信${100 - i}` }));
    mockMessages.mockImplementation(async (_id: string, before?: string) => {
      if (before) throw new Error("Network Error");
      return { data: page };
    });
    await openThread();
    fireEvent.press(await screen.findByTestId("letter-earlier"));
    expect(await screen.findByTestId("letter-earlier-failed")).toBeTruthy();
  });

  it("says 发出后不能撤回 above 发送, and asks nothing after it", async () => {
    mockReply.mockResolvedValue({ data: { event_id: "e3" } });
    await openThread();
    expect(screen.getByText("发出后不能撤回")).toBeTruthy();
    fireEvent.changeText(screen.getByTestId("letter-input"), "稍候回复");
    fireEvent.press(screen.getByTestId("letter-send"));
    await waitFor(() => expect(mockReply).toHaveBeenCalledTimes(1));
  });

  it("a chosen template is filled into the box and NOT sent; the officer can still edit it", async () => {
    await openThread();
    fireEvent.press(await screen.findByTestId("letter-template"));
    fireEvent.press(await screen.findByTestId("template-tp-1"));
    expect(screen.getByTestId("letter-input").props.value).toBe("李白：第五殿已收到您的来信。<b>x</b>");
    expect(mockReply).not.toHaveBeenCalled();
    fireEvent.changeText(screen.getByTestId("letter-input"), "李白：容我细查。");
    expect(screen.getByTestId("letter-input").props.value).toBe("李白：容我细查。");
    expect(mockReply).not.toHaveBeenCalled();
  });

  it("sends the trimmed words once, clears the box, and tells the list to ask again", async () => {
    mockReply.mockResolvedValue({ data: { event_id: "e3" } });
    const { onSettled } = await openThread();
    fireEvent.changeText(screen.getByTestId("letter-input"), "  稍候回复  ");
    fireEvent.press(screen.getByTestId("letter-send"));
    await waitFor(() => expect(mockReply).toHaveBeenCalledWith("c-1", "稍候回复", expect.any(String)));
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("letter-input").props.value).toBe(""));
    expect(mockMessages.mock.calls.length).toBeGreaterThan(1);
  });

  it("sends nothing for a blank box", async () => {
    await openThread();
    fireEvent.changeText(screen.getByTestId("letter-input"), "  \n ");
    fireEvent.press(screen.getByTestId("letter-send"));
    expect(mockReply).not.toHaveBeenCalled();
  });

  it("two quick presses make one reply", async () => {
    let finish: (v: unknown) => void = () => {};
    mockReply.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await openThread();
    fireEvent.changeText(screen.getByTestId("letter-input"), "稍候回复");
    fireEvent.press(screen.getByTestId("letter-send"));
    fireEvent.press(screen.getByTestId("letter-send"));
    expect(mockReply).toHaveBeenCalledTimes(1);
    finish({ data: { event_id: "e3" } });
    await waitFor(() => expect(screen.getByTestId("letter-input").props.value).toBe(""));
  });

  it("a failed send keeps what was typed, says so, and can be sent again", async () => {
    mockReply.mockRejectedValueOnce(new Error("Network Error")).mockResolvedValueOnce({ data: { event_id: "e3" } });
    const { onSettled } = await openThread();
    fireEvent.changeText(screen.getByTestId("letter-input"), "稍候回复");
    fireEvent.press(screen.getByTestId("letter-send"));
    expect(await screen.findByTestId("letter-failed")).toBeTruthy();
    expect(screen.getByTestId("letter-input").props.value).toBe("稍候回复");
    expect(onSettled).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId("letter-send"));
    await waitFor(() => expect(mockReply).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId("letter-failed")).toBeNull());
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  });

  it("503 on the thread is said quietly: no composer, no error screen", async () => {
    mockMessages.mockRejectedValue(httpError(503, { code: "chat_not_configured" }));
    renderOfficer(<Detail target={{ type: "todo", kind: "letter", id: "c-1" }} onBack={() => {}} onSettled={() => {}} />);
    expect(await screen.findByTestId("letter-unavailable")).toBeTruthy();
    expect(screen.getByText("书信暂未开通")).toBeTruthy();
    expect(screen.queryByTestId("letter-input")).toBeNull();
    expect(screen.queryByTestId("state-error")).toBeNull();
  });

  it("a closed thread has no box to write in", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, closed_at: "2026-10-09T05:00:00Z" } });
    await openThread();
    // Read-only: one grey line in the footer, and nothing else -- no whose-turn line, no buttons, no box.
    expect(screen.getByTestId("letter-closed").props.children).toBe("往来已结束 · 只能看");
    expect(within(screen.getByTestId("letter-footer")).getByTestId("letter-closed")).toBeTruthy();
    expect(screen.queryByTestId("letter-state")).toBeNull();
    expect(screen.queryByTestId("letter-input")).toBeNull();
    expect(screen.queryByTestId("letter-send")).toBeNull();
    expect(screen.queryByTestId("letter-take-bar")).toBeNull();
    expect(screen.queryByTestId("letter-group-soul-open")).toBeNull();
  });

  it("without the template list (no permission, service down) the row is simply absent", async () => {
    mockTemplates.mockRejectedValue(httpError(403));
    await openThread();
    await waitFor(() => expect(mockTemplates).toHaveBeenCalled());
    expect(screen.queryByTestId("letter-template")).toBeNull();
    expect(screen.getByTestId("letter-input")).toBeTruthy();
  });
});

describe("a soul's pictures in the thread (2026-10-10)", () => {
  const A = { id: "1b9e8f2a-0000-4000-8000-00000000000a", url: "/api/v1/chat-images/1b9e8f2a-0000-4000-8000-00000000000a/?t=sigA", width: 800, height: 600 };
  const B = { id: "1b9e8f2a-0000-4000-8000-00000000000b", url: "/api/v1/chat-images/1b9e8f2a-0000-4000-8000-00000000000b/?t=sigB", width: 600, height: 800 };
  // Newest first, as the server sends them: a picture, a line of words, a picture.
  const WITH_PICTURES = [
    { event_id: "e3", from_officer: false, sender_name: "李白", officer_title: "", body: "[图片]", image: B, timestamp: Date.UTC(2026, 9, 9, 4, 0) },
    { event_id: "e2", from_officer: false, sender_name: "李白", officer_title: "", body: "附上一张", image: null, timestamp: Date.UTC(2026, 9, 9, 3, 0) },
    { event_id: "e1", from_officer: false, sender_name: "李白", officer_title: "", body: "[图片]", image: A, timestamp: Date.UTC(2026, 9, 9, 2, 0) },
  ];

  // 第六十四批: a picture joins its group like any letter, fitted into 160×120, radius 6, a hairline, read as 「一张图，没有附字」.
  it("draws each as its own letter in the group, at its ratio within 160×120, not the placeholder line", async () => {
    mockMessages.mockResolvedValue({ data: WITH_PICTURES });
    await openThread();
    await screen.findByText("附上一张");
    const tiles = screen.getAllByTestId("letter-image");
    expect(tiles).toHaveLength(2);
    expect(StyleSheet.flatten(tiles[0].props.style)).toMatchObject({ width: 160, height: 120, borderRadius: 6, borderWidth: 1 });
    expect(StyleSheet.flatten(tiles[1].props.style)).toMatchObject({ width: 90, height: 120 });
    expect(StyleSheet.flatten(tiles[0].props.style).aspectRatio).toBeUndefined();
    expect(tiles[0].props.accessibilityLabel).toBe("一张图，没有附字");
    // Three letters from 李白 in a row: one group, the pictures inside it.
    expect(screen.getAllByTestId(/^letter-group-/)).toHaveLength(1);
    expect(within(screen.getByTestId("letter-soul-e1")).getByTestId("letter-image")).toBeTruthy();
    // The words are another letter; a picture's letter has none of its own.
    expect(screen.queryByText("[图片]")).toBeNull();
    const source = screen.UNSAFE_getAllByType(Image).find((n) => String(n.props.source?.uri).includes("sigA"))!;
    expect(source.props.source.uri).toMatch(/\/api\/v1\/chat-images\/1b9e8f2a-0000-4000-8000-00000000000a\/\?t=sigA$/);
  });

  it("a refused address says so instead of leaving a blank", async () => {
    mockMessages.mockResolvedValue({ data: [WITH_PICTURES[2]] });
    await openThread();
    await screen.findByTestId("letter-image");
    fireEvent(screen.UNSAFE_getAllByType(Image)[0], "error");
    expect(await screen.findByTestId("letter-image-broken")).toBeTruthy();
    expect(screen.getByText("图片加载失败")).toBeTruthy();
    expect(screen.queryByTestId("letter-image")).toBeNull();
  });

  it("a broken picture can be retried: the thread is read again and the fresh address is shown", async () => {
    mockMessages.mockResolvedValue({ data: [WITH_PICTURES[2]] });
    await openThread();
    fireEvent(screen.UNSAFE_getAllByType(Image)[0], "error");
    await screen.findByTestId("letter-image-broken");
    const before = mockMessages.mock.calls.length;
    const fresh = { ...WITH_PICTURES[2], image: { ...WITH_PICTURES[2].image!, url: `${WITH_PICTURES[2].image!.url}?sig=fresh` } };
    mockMessages.mockResolvedValue({ data: [fresh] });
    fireEvent.press(screen.getByTestId("letter-image-broken"));
    await screen.findByTestId("letter-image");
    expect(mockMessages.mock.calls.length).toBe(before + 1);
    expect(screen.queryByTestId("letter-image-broken")).toBeNull();
  });

  it("a tap opens a black viewer on that picture, paged across the thread's pictures; a tap closes it; nothing saves", async () => {
    mockMessages.mockResolvedValue({ data: WITH_PICTURES });
    await openThread();
    await screen.findByText("附上一张");
    expect(screen.queryByTestId("letter-image-viewer")).toBeNull();
    fireEvent.press(screen.getAllByTestId("letter-image")[1]); // B, the second in reading order
    const viewer = await screen.findByTestId("letter-image-viewer");
    expect(StyleSheet.flatten(viewer.props.style).backgroundColor).toBe("#000000");
    const pages = screen.getByTestId("letter-image-viewer-pages");
    expect(pages.props.pagingEnabled).toBe(true);
    expect(pages.props.contentOffset).toEqual({ x: Dimensions.get("window").width, y: 0 });
    // PhotoPager mounts the page in front first; A, a page to the left, comes with the list's layout.
    expect(screen.getByTestId(`letter-viewer-image-${B.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`letter-viewer-image-${A.id}`)).toBeNull();
    for (const word of [/保存/, /分享/, /下载/]) expect(within(viewer).queryByText(word)).toBeNull();
    // The page is a 「关闭」 button to a screen reader; the finger's tap is PhotoPager's gesture (mobile photoZoom.test.tsx).
    fireEvent(within(viewer).getAllByLabelText("关闭")[0], "accessibilityAction", { nativeEvent: { actionName: "activate" } });
    await waitFor(() => expect(screen.queryByTestId("letter-image-viewer")).toBeNull());
  });

  it("the hall's reply box has no way to attach a picture: a reply is words only", async () => {
    mockMessages.mockResolvedValue({ data: WITH_PICTURES });
    await openThread();
    await screen.findByText("附上一张");
    const composer = screen.getByTestId("letter-composer");
    const labels = within(composer).getAllByRole("button").map((b) => String(b.props.accessibilityLabel ?? ""));
    expect(labels.length).toBeGreaterThan(0); // the buttons are there to be checked: 模板 and 发送
    expect(labels.filter((l) => /图|image|photo|上传/i.test(l))).toEqual([]);
    expect(within(composer).queryByTestId("letter-image-add")).toBeNull();
    expect(within(composer).queryByTestId("chat-image-add")).toBeNull();
    expect(within(composer).queryByText("图")).toBeNull();
  });
});

// ── Design 第四十批 O-e:信头写经办人;别人经办的信,回信框换成一句说明 ─────────

describe("who handles the letter", () => {
  it("the header says who: 经办 · name, or 经办 · 未分配", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, assignee: { user_id: 7, display_name: "阎罗" } } });
    await openThread();
    expect(screen.getByTestId("letter-handler").props.children).toBe("经办 · 阎罗");
    expect(screen.getByTestId("letter-composer")).toBeTruthy();
    expect(screen.queryByTestId("letter-not-yours")).toBeNull();
  });

  it("unassigned: 经办 · 未分配, and the take bar as before", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, assignee: null } });
    await openThread();
    expect(screen.getByTestId("letter-handler").props.children).toBe("经办 · 未分配");
    expect(screen.getByTestId("letter-take-bar")).toBeTruthy();
  });

  it("unassigned, read by an officer of no hall (a civilization admin): the box, not 由我来回 -- assign would refuse them", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, assignee: null } });
    renderOfficer(<Detail target={{ type: "todo", kind: "letter", id: "c-1" }} onBack={() => {}} onSettled={() => {}} />, { user: { ...OFFICER, tenant: null } });
    await screen.findByTestId("letter-thread");
    expect(screen.getByTestId("letter-composer")).toBeTruthy();
    expect(screen.queryByTestId("letter-take-bar")).toBeNull();
  });

  it("someone else's: one line instead of the box (not greyed, nothing to confirm), and 转给我 for who may hand letters on", async () => {
    mockAssign.mockResolvedValue({ data: {} });
    mockGet.mockResolvedValue({ data: { ...CONVO, assignee: { user_id: 9, display_name: "钟书吏" } } });
    await openThread();
    expect(screen.getByTestId("letter-handler").props.children).toBe("经办 · 钟书吏");
    expect(screen.queryByTestId("letter-composer")).toBeNull();
    expect(screen.queryByTestId("letter-input")).toBeNull();
    expect(screen.getByText("这封信由钟书吏经办，回信框只给经办人。要接过来，请经办人放回，或请管理员转过来。")).toBeTruthy();
    fireEvent.press(screen.getByTestId("letter-assign-to-me"));
    await waitFor(() => expect(mockAssign).toHaveBeenCalledWith("c-1", 7));
  });

  const READER = { ...OFFICER, permissions: OFFICER.permissions.filter((code) => code !== "soul_inbox.reply") };
  const openAsReader = async () => {
    renderOfficer(<Detail target={{ type: "todo", kind: "letter", id: "c-1" }} onBack={() => {}} onSettled={() => {}} />, { user: READER });
    await screen.findByTestId("letter-thread");
  };

  it("someone else's, without soul_inbox.reply: the line, and no 转给我", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, assignee: { user_id: 9, display_name: "钟书吏" } } });
    await openAsReader();
    expect(screen.getByTestId("letter-not-yours")).toBeTruthy();
    expect(screen.queryByTestId("letter-assign-to-me")).toBeNull();
  });

  // The web's rule: the server takes neither a reply nor 由我来回 without soul_inbox.reply, so neither is offered.
  it.each([
    ["mine", { user_id: 7, display_name: "阎罗" }],
    ["unassigned", null],
  ])("%s, without soul_inbox.reply: no box and no take bar", async (_name, assignee) => {
    mockGet.mockResolvedValue({ data: { ...CONVO, assignee } });
    await openAsReader();
    expect(screen.queryByTestId("letter-composer")).toBeNull();
    expect(screen.queryByTestId("letter-take-bar")).toBeNull();
  });
});

// User, 2026-11-02: an archived letter can be answered (the reply takes it out of the archive, on the server);
// a letter someone else holds cannot, until 转给我, archived or not.
describe("archived, and taken while writing", () => {
  const ARCHIVED = { ...CONVO, archived: true, assignee: { user_id: 7, display_name: "阎罗" } };
  afterEach(() => clearDrafts());
  const open = async (onSettled = jest.fn()) => {
    renderOfficer(
      <ToastProvider>
        <Detail target={{ type: "todo", kind: "letter", id: "c-1" }} onBack={() => {}} onSettled={onSettled} />
      </ToastProvider>
    );
    await screen.findByTestId("letter-thread");
    return onSettled;
  };

  it("an archived letter of mine has a live box; the reply goes out and the list behind refreshes", async () => {
    mockGet.mockResolvedValue({ data: ARCHIVED });
    mockReply.mockResolvedValue({ data: {} });
    const onSettled = await open();
    expect(screen.getByTestId("letter-archived")).toBeTruthy();
    expect(screen.getByTestId("letter-input").props.editable).toBe(true);
    expect(screen.getByTestId("letter-send").props.accessibilityState.disabled).toBeFalsy();
    fireEvent.changeText(screen.getByTestId("letter-input"), "归档了也回");
    fireEvent.press(screen.getByTestId("letter-send"));
    await waitFor(() => expect(mockReply).toHaveBeenCalledWith("c-1", "归档了也回", expect.any(String)));
    await waitFor(() => expect(onSettled).toHaveBeenCalled());
  });

  it("an archived letter someone else holds: the line, not the box", async () => {
    mockGet.mockResolvedValue({ data: { ...ARCHIVED, assignee: { user_id: 9, display_name: "钟书吏" } } });
    await open();
    expect(screen.getByTestId("letter-not-yours")).toBeTruthy();
    expect(screen.queryByTestId("letter-input")).toBeNull();
  });

  it("409 assigned_to_other: told, the thread reloads into 转给我, the words stay, the list refreshes", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, assignee: { user_id: 7, display_name: "阎罗" } } });
    mockReply.mockRejectedValue(httpError(409, { code: "assigned_to_other" }));
    const onSettled = await open();
    fireEvent.changeText(screen.getByTestId("letter-input"), "写到一半被接走");
    mockGet.mockResolvedValue({ data: { ...CONVO, assignee: { user_id: 9, display_name: "钟书吏" } } });
    fireEvent.press(screen.getByTestId("letter-send"));
    await screen.findByTestId("letter-not-yours");
    expect(screen.queryByTestId("letter-input")).toBeNull();
    expect(screen.queryByTestId("letter-failed")).toBeNull();
    expect(onSettled).toHaveBeenCalled();
    await screen.findByText(translate("zh-Hans", "soul_inbox.errors.assigned_to_other"));
    flushDraft();
    expect(readDraft("c-1")).toBe("写到一半被接走");
  });
});

// feat-letters: `can_reply: false` -- the soul was dispatched elsewhere; the box gives way to one line saying so.
describe("a soul moved to another hall", () => {
  const open = async (id: string) => {
    renderOfficer(<Detail target={{ type: "todo", kind: "letter", id }} onBack={() => {}} onSettled={jest.fn()} />);
    await screen.findByTestId("letter-thread");
  };

  it("can_reply false: no reply box, the line instead", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, id: "c-m1", can_reply: false } });
    mockMessages.mockResolvedValue({ data: [MESSAGES[1]] }); // the soul wrote last
    await open("c-m1");
    await screen.findByTestId("letter-group-soul");
    expect(screen.getByTestId("letter-moved")).toBeTruthy();
    expect(screen.queryByTestId("letter-input")).toBeNull();
    // Read-only like a closed one: the moved line alone, no whose-turn line, and the soul's last group without the ink line.
    expect(screen.queryByTestId("letter-state")).toBeNull();
    expect(screen.queryByTestId("letter-group-soul-open")).toBeNull();
  });

  it("can_reply true: the box, and no such line", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, id: "c-m2", can_reply: true } });
    await open("c-m2");
    expect(screen.queryByTestId("letter-moved")).toBeNull();
    expect(screen.getByTestId("letter-input")).toBeTruthy();
  });

  // The web's rule: a send answered 409 not_current_hall (the list not yet told) takes the box away as well.
  it("a send answered not_current_hall: the box gives way to the line, the words stay in the draft", async () => {
    mockGet.mockResolvedValue({ data: { ...CONVO, id: "c-m3", can_reply: true } });
    mockReply.mockRejectedValue(httpError(409, { code: "not_current_hall" }));
    await open("c-m3");
    fireEvent.changeText(screen.getByTestId("letter-input"), "调走之前写的");
    fireEvent.press(screen.getByTestId("letter-send"));
    expect(await screen.findByTestId("letter-moved")).toBeTruthy();
    expect(screen.queryByTestId("letter-input")).toBeNull();
    flushDraft();
    expect(readDraft("c-m3")).toBe("调走之前写的");
  });
});
