/**
 * The read cache in front of the network (2027-01-02): the kept copy shows at once and nothing can be decided on it
 * until the server has answered; whose answer it is; and when the lists are not asked again.
 */
import { api } from "@soulledger/core/api/client";
import { REFRESH_TOKEN_KEY, platform } from "@soulledger/core/platform";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import { OnlineContext } from "@soulledger/mobile-ui/src/online";
import { COPY_MAX_MS, LIST_FRESH_MS, cacheRead, cacheWrite, clearReadCache, listIsFresh } from "../readCache";
import { clearRemembered, noteWrite, remembered, writeCount } from "../remembered";
import { Detail, type DetailTarget } from "../screens/detail";
import { QueueTab } from "../screens/queue";
import { SwipeScreen } from "../screens/swipe";
import { TodoTab } from "../screens/todo";
import { SessionProvider, USER_KEY } from "../session";
import { Screen } from "../shared";
import { Shell } from "../shell";
import { recountCooldown } from "../todoFacts";
import { OFFICER, httpError, renderOfficer } from "./harness";

const mockTodo = jest.fn();
const mockItem = jest.fn();
const mockProfile = jest.fn();
const mockList = jest.fn();
const mockGet = jest.fn();
const mockStats = jest.fn();
const mockConvo = jest.fn();
jest.mock("@soulledger/core/api/officer-app", () => ({
  ...jest.requireActual("@soulledger/core/api/officer-app"),
  officerAppApi: { todo: () => mockTodo(), item: (...a: unknown[]) => mockItem(...a), registerPush: jest.fn(), unregisterPush: jest.fn() },
}));
jest.mock("@soulledger/core/api/auth", () => ({
  ...jest.requireActual("@soulledger/core/api/auth"),
  authApi: { profile: () => mockProfile(), logout: jest.fn(async () => ({})) },
}));
jest.mock("@soulledger/core/api/workflow", () => ({ workflowApi: { get: () => new Promise(() => {}) } }));
jest.mock("@soulledger/core/api/judgment", () => ({
  ...jest.requireActual("@soulledger/core/api/judgment"),
  judgmentApi: {
    list: (...a: unknown[]) => mockList(...a),
    get: (...a: unknown[]) => mockGet(...a),
    comments: () => new Promise(() => {}),
    attachments: () => new Promise(() => {}),
    queueCounts: async () => ({ data: { mine: 2, unclaimed: 0, others: 0, deferred: 0 } }),
    hallStats: () => mockStats(),
  },
}));
jest.mock("@soulledger/core/api/souls", () => ({
  ...jest.requireActual("@soulledger/core/api/souls"),
  soulsApi: { records: () => new Promise(() => {}) },
}));
jest.mock("@soulledger/core/api/soul-inbox", () => ({
  ...jest.requireActual("@soulledger/core/api/soul-inbox"),
  soulInboxApi: {
    get: () => mockConvo(),
    messages: async () => ({ data: [LETTER] }),
    markRead: jest.fn(async () => ({})),
    draft: () => new Promise(() => {}),
  },
  inboxTemplatesApi: { list: async () => ({ data: [] }) },
}));
jest.mock("@soulledger/core/api/notifications", () => ({
  notificationsApi: { list: jest.fn(async () => ({ data: { results: [] } })), markRead: jest.fn(), markAllRead: jest.fn() },
}));

const LETTER = { event_id: "m1", from_officer: false, body: "x", timestamp: 1, sender_name: "n", officer_title: "", image: null };
const CONVO = { id: "c-1", soul_name: "李白", closed_at: null, last_from: "soul" };
const group = (items: object[]) => ({ count: items.length, items });
const row = (id: string) => ({ kind: "approval", id, title: `t-${id}`, created_at: "2026-10-09T01:00:00Z", target: { kind: "approval", id } });
const todo = (id: string) => ({ approvals: group([row(id)]), reassignments: group([]), cooldowns: group([]), rebirths: group([]) });
const ITEM = { kind: "approval", id: "wf-1", title: "转生配额审批", created_at: "2026-10-09T01:00:00Z", actionable: true, state: "actionable", handled_by: null, handled_at: null, workflow_id: "wf-1", node_id: "n-1" };
const CASE = {
  id: "j-1", case_number: "DY-1", soul: "s-1", soul_name: "李青竹", civilization: "CHINESE", created_at: "2026-11-01T00:00:00Z",
  deadline_remaining_seconds: 1000, conclude_refusal: "", admitted_balance: {}, claimed_by: OFFICER.id, is_final: true,
};
const settle = () => act(async () => {});
const signInAs = (id: number) => platform().persistent.set(USER_KEY, JSON.stringify({ ...OFFICER, id }));
/** A request answered by hand. */
function later<T>() {
  let answer!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const promise = new Promise<T>((a, f) => ((answer = a), (fail = f)));
  return { promise, answer, fail };
}
const disabled = (id: string) => screen.getByTestId(id).props.accessibilityState?.disabled;
const show = (target: DetailTarget) => renderOfficer(<Detail target={target} onBack={() => {}} onSettled={jest.fn()} />);

beforeEach(() => {
  jest.clearAllMocks();
  clearReadCache();
  signInAs(7);
  mockTodo.mockResolvedValue({ data: todo("new") });
  mockItem.mockResolvedValue({ data: ITEM });
  mockList.mockResolvedValue({ data: { results: [] } });
  mockGet.mockResolvedValue({ data: CASE });
  mockStats.mockResolvedValue({ data: { month_done_pct: 5 } });
  mockConvo.mockResolvedValue({ data: CONVO });
  mockProfile.mockResolvedValue({ data: {} });
});
afterEach(() => {
  jest.restoreAllMocks();
  platform().persistent.remove(USER_KEY);
});

describe("an answer that lands after the sign-out (B3)", () => {
  // Mutation seen red: the `same()` check taken out of useCachedRemote.
  it.each([
    ["nobody is signed in", null],
    ["the next officer is", 8],
    ["the same officer is again", 7],
  ])("is neither kept nor shown when %s", async (_name, next) => {
    const asked = later<{ data: unknown }>();
    mockTodo.mockReturnValue(asked.promise);
    renderOfficer(<TodoTab highlight={null} onOpen={() => {}} />);
    platform().persistent.remove(USER_KEY);
    clearReadCache();
    if (next !== null) signInAs(next);
    await act(async () => asked.answer({ data: todo("old") }));
    expect(cacheRead("list:todo")).toBeNull();
    expect(screen.queryByTestId("todo-row-approval-old")).toBeNull();
  });
});

describe("the copy first, the answer behind it (L1)", () => {
  it("a list shows its copy at once, then the answer", async () => {
    cacheWrite("list:todo", todo("old"));
    const asked = later<{ data: unknown }>();
    mockTodo.mockReturnValue(asked.promise);
    renderOfficer(<TodoTab highlight={null} onOpen={() => {}} />);
    expect(screen.getByTestId("todo-row-approval-old")).toBeTruthy();
    await act(async () => asked.answer({ data: todo("new") }));
    expect(screen.getByTestId("todo-row-approval-new")).toBeTruthy();
  });

  // Mutation seen red: `cached` dropped from `held` in detail.tsx / judgmentActions.tsx, from the send button in letter.tsx.
  it.each<[string, DetailTarget, string, unknown, jest.Mock, unknown, string[]]>([
    ["an approval", { type: "todo", kind: "approval", id: "wf-1" }, "detail:approval:wf-1", { item: ITEM, cooldown: null }, mockItem, ITEM, ["action-approve", "action-reject", "action-cosign"]],
    ["a case", { type: "judgment", id: "j-1" }, "detail:judgment:j-1", CASE, mockGet, CASE, ["judgment-judge", "judgment-release", "judgment-more", "comment-send"]],
    ["a letter", { type: "todo", kind: "letter", id: "c-1" }, "detail:letter:c-1", { conversation: CONVO, messages: [LETTER] }, mockConvo, CONVO, ["letter-send", "letter-more"]],
  ])("%s: nothing can be decided until the answer arrives", async (_name, target, key, copy, mock, answer, buttons) => {
    cacheWrite(key, copy);
    const asked = later<{ data: unknown }>();
    mock.mockReturnValue(asked.promise);
    show(target);
    await settle();
    for (const b of buttons) expect([b, disabled(b)]).toEqual([b, true]);
    await act(async () => asked.answer({ data: answer }));
    for (const b of buttons) expect([b, !!disabled(b)]).toEqual([b, false]);
  });

  it("a request that dies leaves the copy up, says so, and still decides nothing", async () => {
    cacheWrite("detail:approval:wf-1", { item: ITEM, cooldown: null });
    mockItem.mockRejectedValue(new Error("Network Error"));
    show({ type: "todo", kind: "approval", id: "wf-1" });
    expect(await screen.findByTestId("refresh-failed")).toBeTruthy();
    expect(disabled("action-approve")).toBe(true);
  });

  it.each([403, 404])("a %s replaces the copy and drops it", async (status) => {
    cacheWrite("detail:approval:wf-1", { item: ITEM, cooldown: null });
    const asked = later<never>();
    mockItem.mockReturnValue(asked.promise);
    show({ type: "todo", kind: "approval", id: "wf-1" });
    await settle();
    expect(screen.getByText("转生配额审批")).toBeTruthy();
    await act(async () => asked.fail(httpError(status)));
    expect(screen.getByTestId("state-gone")).toBeTruthy();
    expect(screen.queryByText("转生配额审批")).toBeNull();
    expect(cacheRead("detail:approval:wf-1")).toBeNull();
  });

  it("a copy older than a day shows offline only", async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now - COPY_MAX_MS - 1000);
    cacheWrite("list:todo", todo("old"));
    clock.mockReturnValue(now);
    mockTodo.mockReturnValue(new Promise(() => {}));
    const online = renderOfficer(<TodoTab highlight={null} onOpen={() => {}} />);
    expect(screen.queryByTestId("todo-row-approval-old")).toBeNull();
    online.unmount();
    renderOfficer(
      <OnlineContext.Provider value={{ offline: true, back: 0 }}>
        <TodoTab highlight={null} onOpen={() => {}} />
      </OnlineContext.Provider>
    );
    await settle();
    expect(screen.getByTestId("todo-row-approval-old")).toBeTruthy();
    expect(mockTodo).toHaveBeenCalledTimes(1);
  });

  it("a cooldown's days left are counted again from its end date, and left out when the copy has none", () => {
    const item = { ...ITEM, kind: "cooldown", facts: { cooldown_now_days: 9 } } as never;
    const now = Date.parse("2027-01-02T00:00:00Z");
    const facts = { remainingDays: 9 };
    const at = (until?: string | null) => recountCooldown({ item, cooldown: { ...facts, until } }, now) as { item: { facts: { cooldown_now_days?: number } }; cooldown: { remainingDays: number } | null };
    expect(at("2027-01-04T01:00:00Z").cooldown?.remainingDays).toBe(3);
    expect(at("2027-01-04T01:00:00Z").item.facts.cooldown_now_days).toBe(3);
    expect(at("2027-01-01T00:00:00Z").cooldown?.remainingDays).toBe(0);
    expect(at(null).cooldown?.remainingDays).toBe(0);
    expect(at(undefined).item.facts.cooldown_now_days).toBeUndefined();
    expect(at(undefined).cooldown).toBeNull();
  });
});

describe("the officer's access changed on a profile refresh (B7)", () => {
  const boot = async (profile: object) => {
    platform().secure.set(REFRESH_TOKEN_KEY, "R");
    cacheWrite("detail:approval:wf-1", { item: ITEM });
    mockProfile.mockResolvedValue({ data: { ...OFFICER, ...profile } });
    renderOfficer(
      <SessionProvider>
        <TodoTab highlight={null} onOpen={() => {}} />
      </SessionProvider>
    );
    await settle();
    await settle();
    platform().secure.remove(REFRESH_TOKEN_KEY);
  };
  it.each([
    ["hall", { tenant: { ...OFFICER.tenant, code: "GR_HADES" } }],
    ["civilization", { tenant: { ...OFFICER.tenant, civilization: "GREEK" } }],
    ["role", { role: "VIEWER" }],
    ["permissions", { permissions: ["workflow.approve"] }],
  ])("%s: the cache goes and the open list is asked again", async (_name, change) => {
    await boot(change);
    expect(cacheRead("detail:approval:wf-1")).toBeNull();
    expect(mockTodo).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("todo-row-approval-new")).toBeTruthy();
  });
  it("the same permissions in another order, or a new name, change nothing", async () => {
    await boot({ permissions: [...OFFICER.permissions].reverse(), display_name: "新名" });
    expect(cacheRead("detail:approval:wf-1")).not.toBeNull();
    expect(mockTodo).toHaveBeenCalledTimes(1);
  });
});

describe("closing a detail (L2)", () => {
  const openAndClose = async (between?: () => void) => {
    renderOfficer(<Shell />);
    await settle();
    fireEvent.press(screen.getByTestId("tab-queue"));
    await settle();
    fireEvent.press(await screen.findByTestId("queue-row-j-1"));
    await settle();
    mockList.mockClear();
    between?.();
    fireEvent.press(screen.getByTestId("detail-back"));
    await settle();
  };
  beforeEach(() => mockList.mockImplementation(async (p: { group: string }) => ({ data: { results: p.group === "mine" ? [CASE] : [] } })));

  it("nothing written and the list just fetched: not asked again", async () => {
    await openAndClose();
    expect(mockList).not.toHaveBeenCalled();
  });
  it("something was written: asked again", async () => {
    await openAndClose(noteWrite);
    expect(mockList).toHaveBeenCalledTimes(4);
  });
  it("the list is past its 30 s: asked again", async () => {
    const now = Date.now();
    await openAndClose(() => void jest.spyOn(Date, "now").mockReturnValue(now + LIST_FRESH_MS + 1000));
    expect(mockList).toHaveBeenCalledTimes(4);
    expect(listIsFresh("list:queue:")).toBe(true);
  });

  it("every non-GET through the client counts as a write, refused ones too; a GET does not", async () => {
    const adapter = api.defaults.adapter;
    try {
      const before = writeCount();
      api.defaults.adapter = async (config) => ({ data: {}, status: 200, statusText: "", headers: {}, config });
      await api.get("/x/");
      expect(writeCount()).toBe(before);
      await api.post("/x/");
      expect(writeCount()).toBe(before + 1);
      api.defaults.adapter = async (config) => Promise.reject(Object.assign(new Error("409"), { config, response: { status: 409, data: {} } }));
      await api.post("/x/").catch(() => {});
      expect(writeCount()).toBe(before + 2);
    } finally {
      api.defaults.adapter = adapter;
    }
  });

  it("the hall's figures are asked once in 5 min, and on a pull", async () => {
    const first = renderOfficer(<QueueTab onOpen={() => {}} version={0} />);
    await settle();
    first.unmount();
    renderOfficer(<QueueTab onOpen={() => {}} version={0} />);
    await settle();
    expect(mockStats).toHaveBeenCalledTimes(1);
    await act(async () => void screen.UNSAFE_getByType(Screen).props.onRefresh());
    expect(mockStats).toHaveBeenCalledTimes(2);
  });

  it("a copied row's 放回 waits for the answer", async () => {
    cacheWrite("list:queue:mine", { results: [CASE] });
    const asked = later<{ data: unknown }>();
    mockList.mockReturnValue(asked.promise);
    cacheWrite("list:queue:deferred", { results: [] });
    cacheWrite("list:queue:unclaimed", { results: [] });
    cacheWrite("list:queue:others", { results: [] });
    renderOfficer(<QueueTab onOpen={() => {}} />);
    await settle();
    expect(disabled("queue-release-j-1")).toBe(true);
    await act(async () => asked.answer({ data: { results: [CASE] } }));
    await waitFor(() => expect(disabled("queue-release-j-1")).toBe(false));
  });
});

describe("kept in memory (L3, R7)", () => {
  it("asked once within the time; again after it, after a write, and after a sign-out", async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now);
    const ask = jest.fn(async () => 1);
    await remembered("k", 60_000, ask);
    await remembered("k", 60_000, ask);
    expect(ask).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 60_000);
    await remembered("k", 60_000, ask);
    expect(ask).toHaveBeenCalledTimes(2);
    noteWrite();
    await remembered("k", 60_000, ask);
    expect(ask).toHaveBeenCalledTimes(3);
    clearRemembered();
    await remembered("k", 60_000, ask);
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it("an answer asked before a write, or before a sign-out, is not kept", async () => {
    for (const between of [noteWrite, clearReadCache]) {
      const asked = later<number>();
      const first = remembered("k", 60_000, () => asked.promise);
      between();
      asked.answer(1);
      await first;
      const again = jest.fn(async () => 2);
      expect(await remembered("k", 60_000, again)).toBe(2);
      clearRemembered();
    }
  });

  it("滑卡: the next card's detail is asked while the top one is shown", async () => {
    mockList.mockResolvedValue({ data: { results: [CASE, { ...CASE, id: "j-2" }] } });
    mockGet.mockImplementation(async (id: string) => ({ data: { ...CASE, id } }));
    renderOfficer(<SwipeScreen onBack={() => {}} />);
    await settle();
    await settle();
    expect(mockGet.mock.calls.map(([id]) => id)).toEqual(["j-1", "j-2"]);
  });
});
