/**
 * Tests for app/notifications/page.tsx.
 *
 * The unread count drives three separate pieces of UI (the bell badge, the
 * "mark all read" button, the tab pill) off one derived number, and the
 * filter tab has to actually change the request — a filter that renders as
 * selected but sends no `is_read=false` looks completely normal on a tenant
 * whose notifications happen to be unread. Both are pinned here, along with
 * the failure toasts for the two mutations.
 */
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import NotificationsPage from "@/app/notifications/page";
import { notificationsApi } from "@soulledger/core/api";
import { mockShowToast } from "./support/mocks";
import { createTestQueryClient, testProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  PAGE_SIZE: 20,
  notificationsApi: { list: jest.fn(), get: jest.fn(), markRead: jest.fn(), markAllRead: jest.fn() },
}));

let mockUser: { role: string; permissions: string[] } | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ params: "colon", formatDateTime: (v: string) => `dt(${v})`, formatDate: (v: string) => `d(${v})`, locale: "en", hydrated: true }));

let mockSearch = "";
const mockReplace = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

let mockWsConnected = false;
jest.mock("@/src/contexts/WebSocketContext", () => ({
  useWebSocket: () => ({ isConnected: mockWsConnected }),
}));

const mockedList = notificationsApi.list as jest.Mock;
const mockedMarkRead = notificationsApi.markRead as jest.Mock;
const mockedMarkAllRead = notificationsApi.markAllRead as jest.Mock;

function notification(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    title: "Verdict ready",
    message: "Soul Meng judged",
    notification_type: "JUDGMENT_COMPLETED",
    is_read: false,
    created_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}

function renderPage() {
  const queryClient = createTestQueryClient();
  const Wrapper = testProviders({ client: queryClient, i18n: false }).wrapper;
  return { ...render(<NotificationsPage />, { wrapper: Wrapper }), queryClient };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = null;
  mockWsConnected = false;
  mockSearch = "";
  mockedList.mockResolvedValue({ data: { count: 1, results: [notification()] } });
  mockedMarkRead.mockResolvedValue({});
  mockedMarkAllRead.mockResolvedValue({});
});

// ── Password help (第三类 F 组 2.6) ──────────────────────────────────

describe("a password-help notification", () => {
  const help = () =>
    notification({
      id: 7,
      notification_type: "PASSWORD_HELP_REQUESTED",
      title: "重设密码求助",
      message: "有人在登录页以账号「cuijue」请求重设密码。",
      request_context: { hall: "第五殿", role: "JUDGE", count_24h: 2, username: "cui jue" },
    });

  it("carries the hall · role · 24h line, 去用户页 for an administrator, and 不是本人 · 忽略 marks it read", async () => {
    mockUser = { role: "ADMIN", permissions: [] };
    mockedList.mockResolvedValue({ data: { results: [help()] } });
    renderPage();
    const line = await screen.findByTestId("request-context");
    // The role goes through DomainEnum (this t() stub knows no labels, so it reads as unrecognised here).
    expect(line.textContent).toMatch(/^第五殿 · .+ · notifications\.help_count_24h:2$/);
    expect(screen.getByRole("link", { name: "notifications.help_open_users" })).toHaveAttribute("href", "/users?username=cui%20jue");
    // The generic mark-read button is replaced, not doubled.
    expect(screen.queryByRole("button", { name: "notifications.mark_read" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "notifications.help_ignore" }));
    await waitFor(() => expect(mockedMarkRead).toHaveBeenCalledWith("7"));
  });

  it("a realm lead gets no 去用户页: user management is ADMIN only", async () => {
    mockUser = { role: "MODERATOR", permissions: ["judgment.assign"] };
    mockedList.mockResolvedValue({ data: { results: [help()] } });
    renderPage();
    await screen.findByTestId("request-context");
    expect(screen.queryByRole("link", { name: "notifications.help_open_users" })).toBeNull();
    expect(screen.getByRole("button", { name: "notifications.help_ignore" })).toBeInTheDocument();
  });

  it("other notifications carry no such line", async () => {
    renderPage();
    await screen.findByText("Verdict ready");
    expect(screen.queryByTestId("request-context")).toBeNull();
  });
});

// ── 请管理员改派 (第三类 F 组 2.7) ───────────────────────────────────

describe("a reassign-request notification", () => {
  it("links to the case it names", async () => {
    mockUser = { role: "ADMIN", permissions: [] };
    mockedList.mockResolvedValue({
      data: {
        results: [
          notification({
            id: 8, notification_type: "JUDGMENT_REASSIGN_REQUESTED", title: "请求改派",
            message: "崔珏 请求改派案件 张三", related_resource: "judgment", related_id: "j-42",
          }),
        ],
      },
    });
    renderPage();
    expect(await screen.findByRole("link", { name: "notifications.open_case" })).toHaveAttribute("href", "/judgment/j-42");
  });

  it.each(["DISPATCH_PROPOSED", "DISPATCH_APPROVED", "DISPATCH_REJECTED", "DISPATCH_CANCELLED"])(
    "%s links to the dispatch it names, and only that kind of notification does",
    async (type) => {
      mockUser = { role: "ADMIN", permissions: [] };
      mockedList.mockResolvedValue({
        data: {
          results: [
            notification({ id: 9, notification_type: type, title: "t", message: "m", related_resource: "DispatchRecord", related_id: "d-7" }),
            notification({ id: 10, notification_type: "SYSTEM", title: "s", message: "m", related_resource: "DispatchRecord", related_id: "d-8" }),
          ],
        },
      });
      renderPage();
      const links = await screen.findAllByRole("link", { name: "notifications.open_dispatch" });
      expect(links).toHaveLength(1);
      expect(links[0]).toHaveAttribute("href", "/dispatch/d-7");
    },
  );

  it("no other notification gets that link", async () => {
    renderPage();
    await screen.findByText("Verdict ready");
    expect(screen.queryByRole("link", { name: "notifications.open_case" })).toBeNull();
  });
});

// ── Listing ──────────────────────────────────────────────────────────

describe("NotificationsPage listing", () => {
  it("renders each notification's title, body and formatted timestamp", async () => {
    renderPage();

    expect(await screen.findByText("Verdict ready")).toBeInTheDocument();
    expect(screen.getByText("Soul Meng judged")).toBeInTheDocument();
    expect(screen.getByText("dt(2026-01-01T00:00:00Z)")).toBeInTheDocument();
  });

  it("shows the empty state when the inbox is empty", async () => {
    mockedList.mockResolvedValue({ data: { results: [] } });

    renderPage();

    expect(await screen.findByText("notifications.empty")).toBeInTheDocument();
  });

  it("renders a distinct icon per notification type and a fallback for unknown ones", async () => {
    mockedList.mockResolvedValue({
      data: {
        results: [
          notification({ id: 1, title: "A", notification_type: "WORKFLOW_ASSIGNED" }),
          notification({ id: 2, title: "B", notification_type: "APPEAL_REQUIRED" }),
          notification({ id: 3, title: "C", notification_type: "REINCARNATION_COMPLETE" }),
          notification({ id: 4, title: "D", notification_type: "KARMIC_UPDATE" }),
          notification({ id: 5, title: "E", notification_type: "ROLE_ASSIGNED" }),
          notification({ id: 6, title: "F", notification_type: "SOMETHING_NEW" }),
          notification({ id: 7, title: "G", notification_type: undefined }),
        ],
      },
    });

    const { container } = renderPage();

    await screen.findByText("A");
    // Seven rows, each with exactly one icon — including the two that fall
    // through to the default bell.
    expect(container.querySelectorAll(".w-10.h-10 svg")).toHaveLength(7);
  });
});

// ── Unread accounting ────────────────────────────────────────────────

describe("NotificationsPage unread count", () => {
  it("the unread tab says the server's count, not how many of this page's rows are unread", async () => {
    mockedList.mockImplementation(async (params?: Record<string, string>) => ({
      data: params?.is_read
        ? { count: 505, results: [] }
        : { count: 506, results: [notification({ id: 1 }), notification({ id: 2, is_read: true, title: "Read one" })] },
    }));

    renderPage();

    await screen.findByText("Read one");
    // Once, on the unread tab. (The bell in the <h1> that repeated it is gone — v3 titles are text.)
    expect(await within(screen.getByRole("button", { name: /notifications\.unread/ })).findByText("505")).toBeInTheDocument();
  });

  it("the page title is the words alone — no bell, no count badge in the <h1> (v3)", async () => {
    mockedList.mockResolvedValue({
      data: { count: 150, results: Array.from({ length: 150 }, (_, i) => notification({ id: i, title: `n${i}` })) },
    });

    renderPage();

    await screen.findByText("150");
    const h1 = screen.getByRole("heading", { level: 1 });
    expect(h1.textContent).toBe("notifications.title");
    expect(h1.querySelector("svg")).toBeNull();
    expect(screen.queryByText("99+")).not.toBeInTheDocument();
  });

  it("hides the badge and the mark-all button when everything is read", async () => {
    mockedList.mockResolvedValue({ data: { count: 0, results: [notification({ is_read: true })] } });

    renderPage();

    await screen.findByText("Verdict ready");
    expect(screen.queryByText("notifications.mark_all_read")).not.toBeInTheDocument();
    expect(screen.queryByText("notifications.mark_read")).not.toBeInTheDocument();
  });
});

// ── Filtering ────────────────────────────────────────────────────────

describe("NotificationsPage filter tabs", () => {
  it("requests everything with no params on the default tab", async () => {
    renderPage();

    await screen.findByText("Verdict ready");
    expect(mockedList).toHaveBeenCalledWith(undefined);
  });

  it("sends is_read=false when the unread tab is selected", async () => {
    renderPage();

    fireEvent.click(await screen.findByText("notifications.unread"));

    await waitFor(() => expect(mockedList).toHaveBeenCalledWith({ is_read: "false" }));
  });

  it("drops the filter again when switching back to all", async () => {
    renderPage();

    fireEvent.click(await screen.findByText("notifications.unread"));
    await waitFor(() => expect(mockedList).toHaveBeenCalledWith({ is_read: "false" }));
    mockedList.mockClear();

    fireEvent.click(screen.getByText("notifications.all"));

    await waitFor(() => expect(mockedList).toHaveBeenCalledWith(undefined));
  });
});

// ── Mutations ────────────────────────────────────────────────────────

describe("NotificationsPage mark-as-read", () => {
  it("is optimistic: the row reads as read before the server answers", async () => {
    let answer!: (_v: unknown) => void;
    mockedMarkRead.mockReturnValue(new Promise((r) => { answer = r; }));
    renderPage();
    fireEvent.click(await screen.findByText("notifications.mark_read"));
    await waitFor(() => expect(screen.queryByText("notifications.mark_read")).toBeNull());
    expect(document.querySelector("[data-unread-mark]")).toBeNull();
    expect(mockedList).toHaveBeenCalledTimes(2); // the list and the unread count
    mockedList.mockResolvedValue({ data: { results: [notification({ is_read: true })] } });
    answer({});
    await waitFor(() => expect(mockedList).toHaveBeenCalledTimes(4));
    expect(screen.queryByText("notifications.mark_read")).toBeNull();
  });

  it("puts the row back as unread when the server refuses", async () => {
    let refuse!: (_e: unknown) => void;
    mockedMarkRead.mockReturnValue(new Promise((_r, j) => { refuse = j; }));
    renderPage();
    fireEvent.click(await screen.findByText("notifications.mark_read"));
    await waitFor(() => expect(screen.queryByText("notifications.mark_read")).toBeNull());
    // The settle-time refetch never answers, so only the rollback can bring the row back.
    mockedList.mockReturnValue(new Promise(() => {}));
    refuse(new Error("500"));
    expect(await screen.findByText("notifications.mark_read")).toBeInTheDocument();
    expect(document.querySelector("[data-unread-mark]")).not.toBeNull();
    expect(mockShowToast).toHaveBeenCalledWith("notifications.mark_read_error", "error");
  });

  it("marks a single notification read by its stringified id", async () => {
    renderPage();

    fireEvent.click(await screen.findByText("notifications.mark_read"));

    await waitFor(() => expect(mockedMarkRead).toHaveBeenCalledWith("1"));
  });

  it("toasts when marking one read fails", async () => {
    mockedMarkRead.mockRejectedValue(new Error("500"));
    renderPage();

    fireEvent.click(await screen.findByText("notifications.mark_read"));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("notifications.mark_read_error", "error"),
    );
  });

  it("marks everything read from the header button", async () => {
    renderPage();

    fireEvent.click(await screen.findByText("notifications.mark_all_read"));

    await waitFor(() => expect(mockedMarkAllRead).toHaveBeenCalled());
  });

  it("toasts when marking all read fails", async () => {
    mockedMarkAllRead.mockRejectedValue(new Error("500"));
    renderPage();

    fireEvent.click(await screen.findByText("notifications.mark_all_read"));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("notifications.mark_all_error", "error"),
    );
  });

  it("offers no mark-read action on an already-read notification", async () => {
    mockedList.mockResolvedValue({
      data: {
        results: [
          notification({ id: 1, is_read: true, title: "Read" }),
          notification({ id: 2, is_read: false, title: "Unread" }),
        ],
      },
    });

    renderPage();

    await screen.findByText("Read");
    expect(screen.getAllByText("notifications.mark_read")).toHaveLength(1);
  });

  /**
   * 选中的那个 tab 自己说自己被选中。
   *
   * 之前两个筛选按钮只在 `border-b-2` 的颜色和文字颜色上不同 —— 读屏用户听到
   * 的是两个一模一样的按钮,分不出当前在看哪一组。这里断言的是真页面,不是一个
   * 我自己写对的合成 tab 条。
   */
  it("筛选 tab 用 aria-pressed 报告选中,而不是只靠颜色", async () => {
    renderPage();

    const all = await screen.findByRole("button", { name: /notifications\.all/ });
    const unread = screen.getByRole("button", { name: /notifications\.unread/ });
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(unread).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(unread);

    // 两边都断言:只断言「新的那个是 true」,在一个把两个都设成 true 的实现下
    // 同样会绿。
    await waitFor(() => expect(unread).toHaveAttribute("aria-pressed", "true"));
    expect(all).toHaveAttribute("aria-pressed", "false");
  });
});

// ── Unread mark and day groups (规范 v1 + 第三类 C 收件箱) ─────────────

describe("NotificationsPage unread mark", () => {
  it("draws the accent square and the 600 title on an unread row, and neither on a read one", async () => {
    mockedList.mockResolvedValue({
      data: {
        results: [
          notification({ id: 1, is_read: false, title: "Unread one" }),
          notification({ id: 2, is_read: true, title: "Read one" }),
        ],
      },
    });
    const { container } = renderPage();
    await screen.findByText("Unread one");

    const rowOf = (title: string) => screen.getByText(title).closest("[data-notification-day] > div:not([aria-hidden])") as HTMLElement;
    const unread = rowOf("Unread one");
    const read = rowOf("Read one");

    // Presence on the unread row…
    const mark = unread.querySelector("[data-unread-mark]");
    expect(mark).not.toBeNull();
    expect(mark!.className).toContain("bg-[oklch(var(--color-accent))]");
    expect(screen.getByText("Unread one").className).toContain("font-semibold");
    // …and absence on the read one: the square is still drawn (so titles line
    // up) but carries neither the marker attribute nor the accent fill.
    expect(read.querySelector("[data-unread-mark]")).toBeNull();
    expect(read.innerHTML).not.toContain("bg-[oklch(var(--color-accent))]");
    expect(screen.getByText("Read one").className).not.toContain("font-semibold");
    // One mark per unread row, not per page.
    expect(container.querySelectorAll("[data-unread-mark]")).toHaveLength(1);
  });
});

describe("NotificationsPage day groups", () => {
  it("puts each notification under its own local day, one header per day, newest day first", async () => {
    // Local-time ISO strings (no `Z`), so the day boundary does not move with
    // the machine's timezone. The third row is out of order on purpose: it
    // must join the first day, not open a second header for the same date.
    mockedList.mockResolvedValue({
      data: {
        results: [
          notification({ id: 1, title: "Jan 2 late", created_at: "2026-01-02T21:00:00" }),
          notification({ id: 2, title: "Jan 1", created_at: "2026-01-01T10:00:00" }),
          notification({ id: 3, title: "Jan 2 early", created_at: "2026-01-02T00:30:00" }),
        ],
      },
    });
    const { container } = renderPage();
    await screen.findByText("Jan 1");

    const days = [...container.querySelectorAll<HTMLElement>("[data-notification-day]")];
    expect(days.map((d) => d.dataset.notificationDay)).toEqual(["2026-01-02", "2026-01-01"]);

    const titlesIn = (day: HTMLElement) => [...day.querySelectorAll("h2")].map((h) => h.textContent);
    expect(titlesIn(days[0])).toEqual(["Jan 2 late", "Jan 2 early"]);
    expect(titlesIn(days[1])).toEqual(["Jan 1"]);

    // The header names the day (formatDate, not formatDateTime) and counts its rows.
    expect(days[0]).toHaveAttribute("aria-label", "d(2026-01-02T21:00:00)");
    expect(days[0].firstElementChild).toHaveTextContent("d(2026-01-02T21:00:00) · 2");
    expect(days[1].firstElementChild).toHaveTextContent("d(2026-01-01T10:00:00) · 1");
  });
});

// ── 记住的筛选(2026-10-15) ─────────────────────────────────────────

describe("NotificationsPage remembered filter", () => {
  const KEY = "soulledger.notifications.filters";

  it("a stored 「只看未读」 comes back on mount and reaches the request", async () => {
    localStorage.setItem(KEY, JSON.stringify({ filter: "unread" }));
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenLastCalledWith({ is_read: "false" }));
    expect(screen.getByRole("button", { name: /notifications\.unread/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("with nothing stored the list opens on 全部 and writes nothing", async () => {
    renderPage();
    await screen.findByText("Verdict ready");
    expect(mockedList).toHaveBeenCalledWith(undefined);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("choosing 未读 stores it; going back to 全部 removes it", async () => {
    renderPage();
    fireEvent.click(await screen.findByText("notifications.unread"));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ filter: "unread" }));
    fireEvent.click(screen.getByRole("button", { name: "notifications.all" }));
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
  });

  it("a stored value that is not a known filter is ignored", async () => {
    localStorage.setItem(KEY, JSON.stringify({ filter: "everything" }));
    renderPage();
    await screen.findByText("Verdict ready");
    expect(mockedList).toHaveBeenCalledWith(undefined);
  });
});

describe("NotificationsPage pages (2027-01-01)", () => {
  it("506 notifications are 26 pages, and page 2 is asked for; changing the filter goes back to page 1", async () => {
    mockedList.mockResolvedValue({ data: { count: 506, results: [notification()] } });
    renderPage();
    await screen.findByText("Verdict ready");
    const box = screen.getByRole("textbox", { name: "pagination.jump" });
    fireEvent.change(box, { target: { value: "2" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(mockedList).toHaveBeenCalledWith({ page: "2" }));
    fireEvent.click(screen.getByRole("button", { name: /notifications\.unread/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "pagination.jump" })).toHaveValue("1"));
    expect(mockedList).not.toHaveBeenCalledWith({ is_read: "false", page: "2" });
  });

  it("one page has no pager", async () => {
    renderPage();
    await screen.findByText("Verdict ready");
    expect(screen.queryByRole("textbox", { name: "pagination.jump" })).toBeNull();
  });
});

describe("the link in a mail, /notifications?n=<id>", () => {
  const mockedGet = notificationsApi.get as jest.Mock;

  it("goes to what that notification is about", async () => {
    mockSearch = "n=42";
    mockedGet.mockResolvedValue({ data: notification({ id: 42, related_resource: "workflow", related_id: "w-9" }) });
    renderPage();
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith("/workflow/w-9"));
    expect(mockedGet).toHaveBeenCalledWith("42");
  });

  it("one that is gone leaves the reader on the list, and says so", async () => {
    mockSearch = "n=42";
    mockedGet.mockRejectedValue({ response: { status: 404 } });
    renderPage();
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith("/notifications"));
    expect(mockShowToast).toHaveBeenCalledWith("notifications.open_failed", "error");
  });

  it("no ?n= asks for nothing", async () => {
    renderPage();
    await screen.findByText("Verdict ready");
    expect(mockedGet).not.toHaveBeenCalled();
  });
});

describe("NotificationsPage polling", () => {
  const intervalOf = (qc: QueryClient) =>
    qc.getQueryCache().findAll({ queryKey: ["notifications", "list"] })[0]?.observers[0]?.options.refetchInterval;

  it("polls every 30 s while the push socket is down", async () => {
    const { queryClient } = renderPage();
    await screen.findByText("Verdict ready");
    expect(intervalOf(queryClient)).toBe(30000);
  });

  it("does not poll while the push socket is connected, and resumes when it drops", async () => {
    mockWsConnected = true;
    const { queryClient, rerender } = renderPage();
    await screen.findByText("Verdict ready");
    expect(intervalOf(queryClient)).toBe(false);
    mockWsConnected = false;
    rerender(<NotificationsPage />);
    await waitFor(() => expect(intervalOf(queryClient)).toBe(30000));
  });
});
