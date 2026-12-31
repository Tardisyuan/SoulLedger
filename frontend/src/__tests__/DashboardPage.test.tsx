/**
 * Tests for app/dashboard/page.tsx.
 *
 * Two things here are worth guarding. First the permission gate: the ledger
 * tab exposes admin-only figures, and both the tab *and* the panel behind it
 * have to refuse a non-admin — a gate that only hides the tab is no gate at
 * all, since the tab is selected from the query string. Second
 * bucketMidpoint(), which turns "< -50" / "-5 to 5" / "> 50" bucket labels
 * into an average balance; a wrong parse there produces a plausible-looking
 * number and nothing else.
 */
import { cleanup, screen, waitFor, fireEvent } from "@testing-library/react";
import DashboardPage from "@/app/dashboard/page";
import { deathSyncApi, dispatchApi, judgmentApi, ledgerApi, officerAppApi } from "@soulledger/core/api";
import { tZh, zh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";

const mockReplace = jest.fn();
let mockSearch = new URLSearchParams();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => mockSearch,
}));

jest.mock("@soulledger/core/api", () => ({
  // statsTrends: the 趋势 panel on the overview tab (its own states are in TrendsPanel.test.tsx).
  ledgerApi: {
    statsOverview: jest.fn(),
    exportStats: jest.fn(),
    statsTrends: jest.fn().mockResolvedValue({ data: { range: "30d", since: "2026-09-09", until: "2026-10-08", points: [] } }),
  },
  dispatchApi: { proposed: jest.fn() },
  judgmentApi: { next: jest.fn(), list: jest.fn() },
  deathSyncApi: { summary: jest.fn() },
  officerAppApi: { todo: jest.fn() },
  menusApi: { all: jest.fn().mockResolvedValue({ data: [] }), list: jest.fn().mockResolvedValue({ data: { results: [] } }) },
}));

let mockViewing: object | null = null;
jest.mock("@/src/components/impersonation/useImpersonation", () => ({
  ...jest.requireActual("@/src/components/impersonation/useImpersonation"),
  useImpersonation: () => mockViewing,
}));

// The v4 overview cards (hall-stats, todo lists) have their own states in HallOverview.test.tsx.
jest.mock("@/src/components/dashboard/HallOverview", () => ({ HallOverview: () => null }));

jest.mock("@soulledger/core/api/sentence-plans", () => ({ sentencePlansApi: { list: jest.fn() } }));
jest.mock("@soulledger/core/api/social-moderation", () => ({ socialModerationApi: { reports: jest.fn(), content: jest.fn() } }));
const mockedModeration = (jest.requireMock("@soulledger/core/api/social-moderation") as {
  socialModerationApi: { reports: jest.Mock; content: jest.Mock };
}).socialModerationApi;
const mockedReports = mockedModeration.reports;
const mockedContent = mockedModeration.content;
const mockedPlans = (jest.requireMock("@soulledger/core/api/sentence-plans") as { sentencePlansApi: { list: jest.Mock } })
  .sentencePlansApi.list;

// The identity band's right column is what the page reports through usePlaque.
const mockPlaque = jest.fn();
jest.mock("@/src/components/plaque/Plaque", () => ({
  usePlaque: (text: unknown) => mockPlaque(text),
}));
const plaqueMeta = () => mockPlaque.mock.calls.at(-1)?.[0]?.meta as string | undefined;

const mockShowToast = jest.fn();
const mockT = jest.fn((key: string, _params?: Record<string, string>) => key);
let mockUser: { role: string; permissions?: string[]; tenant?: object } | null = { role: "ADMIN" };

jest.mock("@/src/contexts/TenantContext", () => require("./support/mocks").tenantMock({ user: () => mockUser }));

jest.mock("@/src/contexts/ToastContext", () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));

jest.mock("@/src/contexts/I18nContext", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) => mockT(key, params),
    formatDate: (v: string) => `dt(${v})`,
    formatDateTime: (v: string) => `dt(${v})`,
    locale: "en",
    hydrated: true,
  }),
}));

const mockedStats = ledgerApi.statsOverview as jest.Mock;
const mockedProposed = dispatchApi.proposed as jest.Mock;
const mockedNext = judgmentApi.next as jest.Mock;
const mockedJudgmentList = judgmentApi.list as jest.Mock;
const mockedDeathSummary = deathSyncApi.summary as jest.Mock;
const mockedOfficerTodo = officerAppApi.todo as jest.Mock;
const group = (count: number) => ({ count, items: [] });
const officerTodo = (counts: Partial<Record<string, number>> = {}) => ({
  data: Object.fromEntries(
    ["approvals", "reassignments", "cooldowns", "rebirths", "letters", "unassigned_letters"].map((k) => [k, group(counts[k] ?? 0)])
  ),
});
/** The seven cells after the first four (2026-10-17), all zero by default: approvals, rebirths, cooldowns,
 *  letters, unassigned letters, sentence requests, reports. */
const LATER_ZEROS = Array<string>(7).fill("0");
const mockedExport = ledgerApi.exportStats as jest.Mock;

/** 服务端的等宽直方图:[-300, 300) 每 50 一格,两端开口 —— 共 14 格。 */
const histogramBuckets = [
  { min: null, max: -300, count: 1 },
  ...Array.from({ length: 12 }, (_, i) => ({ min: -300 + 50 * i, max: -250 + 50 * i, count: i === 5 ? 2 : i === 6 ? 3 : 0 })),
  { min: 300, max: null, count: 4 },
];

const baseStats = {
  as_of: "2026-10-02T08:00:00Z",
  total_souls: 4,
  average_balance: -15,
  // `label` 是**枚举成员原样**,不是英文标签。
  //
  // 这份夹具原来写的是 `"Alive"` / `"Judging"` / `"Disposed"`,而后端
  // (`apps/ledger/views.py`)写的是 `{"label": s}` —— SCREAMING_SNAKE 原样。
  // 夹具和它旁边那条注释一起,把一个不存在的接线说成了事实,于是下面两条测试
  // **钉住的是那个不存在的接线**。
  state_distribution: [
    { state: "ALIVE", label: "ALIVE", count: 2, average_balance: 12.5 },
    { state: "JUDGING", label: "JUDGING", count: 1, average_balance: -40 },
    { state: "DISPOSED", label: "DISPOSED", count: 1, average_balance: null },
  ],
  tenants: [
    { tenant_code: "CN_DIYU", tenant_name: "地府", total_souls: 3, state_breakdown: { ALIVE: 2, JUDGING: 1 } },
    { tenant_code: "EG_DUAT", tenant_name: "", total_souls: 1, state_breakdown: { DISPOSED: 1 } },
  ],
  souls_by_realm: [{ realm_code: "R1", realm_name: "Diyu", civilization: "CHINESE", realm_type: "HELL", count: 3, capacity: 8, held: 2 }],
  karma_distribution: [
    { label: "< -50", count: 2 },
    { label: "-5 to 5", count: 3 },
    { label: "> 50", count: 1 },
    { label: "unparseable", count: 5 },
  ],
  balance_histogram: { bucket_width: 50, buckets: histogramBuckets, total: 10 },
  recent_activity: [
    { id: 1, action: "CREATE", description: "made a soul", user: "admin", resource: "Soul", timestamp: "T1" },
    { id: 2, action: "CREATE", description: "", user: "admin", resource: "SoulResource", timestamp: "T2" },
    { id: 3, action: "WEIRD_ACTION", description: "odd", user: "clerk", resource: "X", timestamp: "T3" },
  ],
};

/** Waits until `selector` exists — a waitFor callback has to THROW to keep waiting. */
async function found(container: HTMLElement, selector: string): Promise<HTMLElement> {
  await waitFor(() => expect(container.querySelector(selector)).not.toBeNull());
  return container.querySelector(selector) as HTMLElement;
}

function renderPage() {
  return renderWithProviders(<DashboardPage />, { i18n: false });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSearch = new URLSearchParams();
  mockUser = { role: "ADMIN" };
  mockT.mockImplementation((key: string) => key);
  mockedStats.mockResolvedValue({ data: baseStats });
  mockedProposed.mockResolvedValue({ data: { count: 1, results: [] } });
  mockedNext.mockResolvedValue({ data: { total: 0 } });
  mockedJudgmentList.mockResolvedValue({ data: { count: 0, results: [] } });
  mockViewing = null;
  mockedDeathSummary.mockResolvedValue({ data: { anomaly_status: "FAILED", anomaly_count: 3 } });
  mockedPlans.mockResolvedValue({ data: { count: 0, results: [] } });
  mockedOfficerTodo.mockResolvedValue(officerTodo());
  mockedReports.mockResolvedValue({ data: { count: 0, results: [] } });
  mockedContent.mockResolvedValue({ data: { count: 0, results: [] } });
});

// ── Overview tab ─────────────────────────────────────────────────────

describe("DashboardPage 数据截至 (identity band meta)", () => {
  it("adds 'data as of' after the date once the stats carry as_of", async () => {
    renderPage();
    await waitFor(() => expect(mockT).toHaveBeenCalledWith("dashboard.data_as_of", { time: expect.any(String) }));
    expect(plaqueMeta()).toMatch(/^dt\(.*\) · dashboard\.data_as_of$/);
  });

  it("writes the date alone, with no placeholder, when the stats have no as_of", async () => {
    const { as_of: _omit, ...withoutAsOf } = baseStats;
    void _omit;
    mockedStats.mockResolvedValue({ data: withoutAsOf });
    mockSearch = new URLSearchParams("tab=more"); // the KPI row lives in 更多 now
    renderPage();
    await waitFor(() => expect(document.querySelector("[data-kpi]")).not.toBeNull());
    expect(mockT).not.toHaveBeenCalledWith("dashboard.data_as_of", expect.anything());
    expect(plaqueMeta()).toMatch(/^dt\(.*\)$/);
    expect(plaqueMeta()).not.toContain("·");
  });
});

describe("DashboardPage 概览 vs 更多 (用户 2026-11-06)", () => {
  it("the overview carries only the v4 cards: no 待办条, no census charts until 更多 is opened", async () => {
    const { container } = renderPage();
    expect(await screen.findByText("nav.more")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("dashboard.tab_overview")).toHaveAttribute("aria-pressed", "true");
    // the stats query still lands (the plaque reads it), but nothing of the v3 page is drawn
    await waitFor(() => expect(mockedStats).toHaveBeenCalled());
    expect(container.querySelector("[data-legend-ledger]")).toBeNull();
    expect(container.querySelector("[data-kpi-card]")).toBeNull();
    expect(container.querySelector("[data-todo]")).toBeNull();
    expect(mockedProposed).not.toHaveBeenCalled();
  });

  it("writes ?tab=more when 更多 is picked", async () => {
    renderPage();
    fireEvent.click(await screen.findByText("nav.more"));
    expect(mockReplace).toHaveBeenCalledWith("/dashboard?tab=more", { scroll: false });
  });

  it("draws the v3 page at ?tab=more, with 更多 the pressed toggle", async () => {
    mockSearch = new URLSearchParams("tab=more");
    const { container } = renderPage();
    expect(await found(container, "[data-legend-ledger]")).toBeInTheDocument();
    expect(screen.getByText("nav.more")).toHaveAttribute("aria-pressed", "true");
  });
});

describe("DashboardPage 更多 (the v3 overview, moved)", () => {
  beforeEach(() => {
    mockSearch = new URLSearchParams("tab=more");
  });

  it("renders the lifecycle row from the payload, in lifecycle order", async () => {
    renderPage();

    // Selected by `data-kpi`, not by class name (a KPI test must not fail
    // because the cards changed size). ALIVE / JUDGING / DISPOSED /
    // REINCARNATING / SETTLED — the last two absent from the payload, so 0.
    await waitFor(() =>
      expect(Array.from(document.querySelectorAll<HTMLElement>("[data-kpi]")).map((el) => el.textContent)).toEqual([
        "2", "1", "1", "0", "0",
      ])
    );
  });

  it("carries the 趋势 small-multiples panel on the overview: empty first, then a figure per state once snapshots exist", async () => {
    renderPage();
    await waitFor(() => expect(document.querySelector("[data-trends-state='empty']")).not.toBeNull());
    expect(document.querySelectorAll("[data-trend-cell]")).toHaveLength(0);

    const trends = ledgerApi.statsTrends as jest.Mock;
    trends.mockResolvedValueOnce({
      data: {
        range: "30d",
        since: "2026-10-07",
        until: "2026-10-08",
        points: [
          { day: "2026-10-07", soul_count: 3, by_state: { ALIVE: 3 }, by_civilization: {}, by_realm: {} },
          { day: "2026-10-08", soul_count: 4, by_state: { ALIVE: 4 }, by_civilization: {}, by_realm: {} },
        ],
      },
    });
    cleanup();
    renderPage();
    await waitFor(() => expect(document.querySelector("[data-trends-state='ready']")).not.toBeNull());
    expect(document.querySelectorAll("figure[data-trend-cell]")).toHaveLength(6);
    expect(document.querySelector("[data-trend-cell='ALIVE'] [data-trend-change]")!.textContent).toBe("↑ 33%");
  });

  it("falls back to zero for a state the payload omits", async () => {
    mockedStats.mockResolvedValue({ ...baseStats, data: { ...baseStats, state_distribution: [] } });

    renderPage();

    await waitFor(() => expect(screen.getAllByText("0").length).toBeGreaterThanOrEqual(3));
  });

  describe("图例账 — no pie chart, every number in a row", () => {
    it("draws no pie and puts each state's count and share in its own ledger row", async () => {
      const { container } = renderPage();
      const ledger = await found(container, "[data-legend-ledger]");
      expect(screen.queryByTestId("pie")).not.toBeInTheDocument();
      // 2 of 4 alive: the row carries both numbers, beside the swatch, not on it.
      const alive = ledger.querySelector('[data-legend-row="ALIVE"]') as HTMLElement;
      expect(alive).toHaveTextContent("2");
      expect(alive).toHaveTextContent("50%");
      const judging = ledger.querySelector('[data-legend-row="JUDGING"]') as HTMLElement;
      expect(judging).toHaveTextContent("25%");
      // A zero state is still a row (0, 0%), never a vanished legend entry.
      expect(ledger.querySelector('[data-legend-row="SETTLED"]')).toHaveTextContent("0%");
    });

    it("翻译缺失时,图例账里不会出现裸枚举成员", async () => {
      mockT.mockImplementation((key: string) => key);
      const { container } = renderPage();
      const ledger = await found(container, "[data-legend-ledger]");
      expect(ledger).not.toHaveTextContent("ALIVE");
      expect(ledger).not.toHaveTextContent("JUDGING");
    });

    it("**断存在。** 有翻译时用翻译", async () => {
      mockT.mockImplementation((key: string) => (key === "souls.states.ALIVE" ? "存活" : key));
      const { container } = renderPage();
      await waitFor(() =>
        expect(container.querySelector('[data-legend-row="ALIVE"]')).toHaveTextContent("存活")
      );
    });
  });

  it("renders the error text, and no empty-state copy, when the query fails", async () => {
    mockedStats.mockRejectedValue(new Error("500"));

    renderPage();

    expect(await screen.findByText("dashboard.error_load")).toBeInTheDocument();
    expect(screen.queryByText("dashboard.no_activity")).not.toBeInTheDocument();
  });

  it("lists all four civilizations; one with no souls says so and links to register", async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-civ-row="CHINESE"]')).toHaveTextContent("3"));
    expect(container.querySelector('[data-civ-row="CHINESE"]')).toHaveTextContent("75%");
    expect(container.querySelector('[data-civ-row="EGYPTIAN"]')).toHaveTextContent("25%");
    const greek = container.querySelector('[data-civ-row="GREEK"]') as HTMLElement;
    expect(greek).toHaveTextContent("0");
    expect(greek.querySelector("a")).toHaveAttribute("href", "/souls");
    // Four rows, not "as many as tenants happened to come back".
    expect(container.querySelectorAll("[data-civ-row]")).toHaveLength(4);
  });

  it("a hall's own account sees its own civilization only, not three empty rows it cannot look into", async () => {
    mockUser = { role: "ADMIN", tenant: { code: "CN_DIYU" } };
    mockedStats.mockResolvedValue({ data: { ...baseStats, tenants: baseStats.tenants.slice(0, 1) } });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-civ-row="CHINESE"]')).toHaveTextContent("3"));
    expect([...container.querySelectorAll("[data-civ-row]")].map((r) => r.getAttribute("data-civ-row"))).toEqual(["CHINESE"]);
  });

  it("without audit.read there is no 最近动态 card, instead of one that says nothing happened", async () => {
    mockUser = { role: "JUDGE", permissions: ["ledger.read"] };
    mockedStats.mockResolvedValue({ data: { ...baseStats, recent_activity: [] } });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-civ-row="CHINESE"]')).toHaveTextContent("3"));
    expect(screen.queryByText("dashboard.recent_activity")).toBeNull();
    expect(screen.queryByText("dashboard.no_activity")).toBeNull();
  });

  it("draws the fixed-width histogram (每格 50, −300…+300, open ends) by the sign of each bucket — never a status colour (Design A4)", async () => {
    const { container } = renderPage();
    await found(container, "[data-histogram-bar]");
    const bars = Array.from(container.querySelectorAll<HTMLElement>("[data-histogram-bar]"));
    // `balance_histogram`, not the seven old `karma_distribution` buckets.
    expect(bars).toHaveLength(14);
    expect(bars.map((b) => b.getAttribute("data-histogram-bar"))).not.toContain("-5 to 5");
    const bar = (label: string) => bars.find((el) => el.getAttribute("data-histogram-bar") === label) as HTMLElement;
    const fill = (label: string) => bar(label).querySelector("[aria-hidden]")?.className ?? "";
    expect(bar("< −300")).toHaveTextContent("1");
    expect(bar("−50 – 0")).toHaveTextContent("2");
    expect(bar("0 – +50")).toHaveTextContent("3");
    expect(bar("≥ +300")).toHaveTextContent("4");
    // [−50, 0) is the negative side (4th ramp step); [0, 50) the positive side (2nd).
    expect(fill("−50 – 0")).toMatch(/^block w-full bg-\[oklch\(var\(--color-chart-4\)\)\]$/);
    expect(fill("0 – +50")).toMatch(/^block w-full bg-\[oklch\(var\(--color-chart-2\)\)\]$/);
    // The 0 line sits on the boundary between them: 7 of 14 buckets.
    expect(container.querySelector<HTMLElement>("[data-zero-line]")?.style.left).toBe("50%");
    // Ticks −300 / −150 / 0 / +150 / +300 at those buckets' lower edges.
    const ticks = Array.from(container.querySelectorAll<HTMLElement>("[data-histogram-tick]"));
    expect(ticks.map((t) => [t.textContent, t.style.left])).toEqual([
      ["−300", `${(1 / 14) * 100}%`],
      ["−150", `${(4 / 14) * 100}%`],
      ["0", "50%"],
      ["+150", `${(10 / 14) * 100}%`],
      ["+300", `${(13 / 14) * 100}%`],
    ]);
    expect(screen.getByText(/dashboard\.bucket_width/)).toBeInTheDocument();
    // 只数已处置的(Design A4「已处置 · 每格 50」):n 是直方图自己的 total(10),不是 total_souls(4)。
    const scope = container.querySelector("[data-histogram-scope]");
    expect(scope).toHaveTextContent(/^dashboard\.disposed · n = 10 · dashboard\.bucket_width$/);
    expect(scope).not.toHaveTextContent("n = 4");
    // Absence: no feedback colour anywhere in the histogram.
    expect(container.querySelector("[data-histogram]")?.innerHTML).not.toMatch(/--color-(danger|success)/);
  });

  it("图例账:生命周期占梯度第 1–5 档,迷失是第 1 档空框、排在最后(v2 A5 / D 组)", async () => {
    mockedStats.mockResolvedValue({
      ...baseStats,
      data: { ...baseStats, state_distribution: [{ state: "LOST", label: "LOST", count: 1 }, ...baseStats.state_distribution] },
    });
    const { container } = renderPage();
    const ledger = await found(container, "[data-legend-ledger]");
    await waitFor(() => expect(ledger.querySelector('[data-legend-row="LOST"]')).not.toBeNull());
    const rows = Array.from(ledger.querySelectorAll<HTMLElement>("[data-legend-row]")).map((r) => r.dataset.legendRow);
    expect(rows).toEqual(["ALIVE", "JUDGING", "DISPOSED", "REINCARNATING", "SETTLED", "LOST"]);
    const swatch = (state: string) => ledger.querySelector(`[data-legend-row="${state}"] > span`)?.className ?? "";
    ["ALIVE", "JUDGING", "DISPOSED", "REINCARNATING", "SETTLED"].forEach((state, i) =>
      expect(swatch(state)).toContain(`bg-[oklch(var(--color-chart-${i + 1}))]`)
    );
    expect(swatch("LOST")).toContain("border-[oklch(var(--color-chart-1))]");
    expect(swatch("LOST")).not.toContain("bg-");
    expect(ledger.innerHTML).not.toContain("--color-status-");
  });

  describe("待办 row", () => {
    it("shows the approval inbox count with its link, and a zero queue as 「无待办」 without one", async () => {
      renderPage();
      const link = await screen.findByRole("link", { name: "dashboard.todo.go_approve" });
      expect(link).toHaveAttribute("href", "/dispatch");
      // The count comes from the inbox endpoint, not the both-directions list.
      expect(mockedProposed).toHaveBeenCalled();
      expect((await screen.findAllByText("dashboard.todo.none")).length).toBeGreaterThan(0);
      expect(screen.queryByRole("link", { name: "dashboard.todo.enter" })).not.toBeInTheDocument();
    });

    it("links into the queue when something is waiting", async () => {
      mockedNext.mockResolvedValue({ data: { total: 2 } });
      renderPage();
      expect(await screen.findByRole("link", { name: "dashboard.todo.enter" })).toHaveAttribute("href", "/desk");
    });

    it("a failed count is an error, not a zero", async () => {
      mockedProposed.mockRejectedValue(new Error("500"));
      renderPage();
      expect(await screen.findByText("dashboard.todo.load_error")).toBeInTheDocument();
    });

    it("a failed cell fails alone: the others still count, and 重试 refetches only that one", async () => {
      mockedProposed.mockRejectedValueOnce(new Error("500")).mockResolvedValue({ data: { count: 4, results: [] } });
      const { container } = renderPage();
      const retry = await screen.findByRole("button", { name: "common.retry" });
      // The queue and death-sync cells still show their numbers beside the failure.
      const counts = () => Array.from(container.querySelectorAll("[data-todo-count]")).map((el) => el.textContent);
      await waitFor(() => expect(counts()).toEqual(["0", "3", "0", ...LATER_ZEROS]));
      const nextCalls = mockedNext.mock.calls.length;
      fireEvent.click(retry);
      await waitFor(() => expect(counts()).toEqual(["4", "0", "3", "0", ...LATER_ZEROS]));
      expect(screen.queryByText("dashboard.todo.load_error")).not.toBeInTheDocument();
      expect(mockedNext.mock.calls.length).toBe(nextCalls);
    });

    it("marks only the cells that need me (count > 0); an empty cell shows 0 and stays", async () => {
      // dispatch 1, queue 0, death-sync 3 (beforeEach)
      const { container } = renderPage();
      await screen.findByText("dashboard.todo.unbooked");
      const cells = Array.from(container.querySelectorAll<HTMLElement>("[data-todo]"));
      expect(cells).toHaveLength(11);
      expect(cells.map((c) => c.hasAttribute("data-todo-mine"))).toEqual([true, false, true, false, ...Array(7).fill(false)]);
      expect(cells.map((c) => c.querySelectorAll('[data-testid="row-mark"]').length)).toEqual([1, 0, 1, 0, ...Array(7).fill(0)]);
      expect(cells[1].querySelector("[data-todo-count]")).toHaveTextContent("0");
      expect(cells[1]).toHaveTextContent("dashboard.todo.none");
    });

    it("a clean death sync says so, without the 未入簿 alarm", async () => {
      mockedDeathSummary.mockResolvedValue({ data: { anomaly_status: "FAILED", anomaly_count: 0 } });
      renderPage();
      expect(await screen.findByText("dashboard.todo.sync_ok")).toBeInTheDocument();
      expect(screen.queryByText("dashboard.todo.unbooked")).not.toBeInTheDocument();
    });

    it("counts death-sync anomalies for an admin and links to the status the server counted", async () => {
      mockedDeathSummary.mockResolvedValue({ data: { anomaly_status: "FAILED", anomaly_count: 3 } });
      renderPage();
      const link = await screen.findByRole("link", { name: "dashboard.todo.go_view" });
      expect(link).toHaveAttribute("href", "/death-sync?status=FAILED");
      expect(screen.getByText("dashboard.todo.death_sync_anomaly")).toBeInTheDocument();
    });

    it("has no death-sync cell, and asks nothing, for a non-admin who holds the other two", async () => {
      mockUser = { role: "JUDGE", permissions: ["dispatch.read", "judgment.read"] };
      renderPage();
      await screen.findByText("dashboard.todo.approve_dispatch");
      expect(screen.queryByText("dashboard.todo.death_sync_anomaly")).not.toBeInTheDocument();
      expect(mockedDeathSummary).not.toHaveBeenCalled();
    });

    it("the 重新发起 cell counts this hall's refused dispatches and links to the plan list filtered the same way", async () => {
      mockedPlans.mockResolvedValue({ data: { count: 2, results: [{ soul: "s-9" }, { soul: "s-4" }] } });
      renderPage();
      const cell = (await screen.findByText("dashboard.todo.resend_dispatch")).closest("[data-todo]")!;
      // 数到了才出链接(取数中只有标签);不再落到第一份计划的灵魂:数量大于 1 时其余的也要找得到。
      await waitFor(() => expect(cell.querySelector("a")).toHaveAttribute("href", "/sentence-plans?awaiting_redispatch=true"));
      expect(mockedPlans).toHaveBeenCalledWith({ awaiting_redispatch: true, page: 1 });
    });

    it("the 重新发起 cell is for whoever may send a dispatch again (judgment.execute), and asks nothing of anyone else", async () => {
      mockUser = { role: "JUDGE", permissions: ["dispatch.read", "judgment.read"] };
      renderPage();
      await screen.findByText("dashboard.todo.approve_dispatch");
      expect(screen.queryByText("dashboard.todo.resend_dispatch")).not.toBeInTheDocument();
      expect(mockedPlans).not.toHaveBeenCalled();

      mockUser = { role: "JUDGE", permissions: ["judgment.execute"] };
      renderPage();
      expect(await screen.findByText("dashboard.todo.resend_dispatch")).toBeInTheDocument();
    });

    it("is not shown, and asks nothing, for someone who may open neither page", async () => {
      mockUser = { role: "VIEWER", permissions: ["ledger.read"] };
      const { container } = renderPage();
      await waitFor(() => expect(container.querySelector('[data-civ-row="CHINESE"]')).toHaveTextContent("3"));
      expect(screen.queryByText("dashboard.todo.approve_dispatch")).not.toBeInTheDocument();
      expect(mockedProposed).not.toHaveBeenCalled();
      expect(mockedNext).not.toHaveBeenCalled();
      expect(mockedDeathSummary).not.toHaveBeenCalled();
      expect(mockedPlans).not.toHaveBeenCalled();
      expect(mockedOfficerTodo).not.toHaveBeenCalled();
      expect(mockedReports).not.toHaveBeenCalled();
    });

    it("the officer work queues come from one /officer-app/todo/ read and link to the page that lists each", async () => {
      mockedOfficerTodo.mockResolvedValue(officerTodo({ approvals: 2, rebirths: 1, cooldowns: 3, letters: 4, unassigned_letters: 5 }));
      mockedPlans.mockImplementation(async (params: { pending_request?: boolean }) => ({
        data: { count: params.pending_request ? 6 : 0, results: [] },
      }));
      // F-SOC-04: the cell counts word-list holds (PENDING posts + comments) with the OPEN reports: 4 + 2 + 1.
      mockedReports.mockResolvedValue({ data: { count: 4, results: [] } });
      mockedContent.mockImplementation(async (kind: string) => ({ data: { count: kind === "posts" ? 2 : 1, results: [] } }));
      const { container } = renderPage();
      const cell = async (label: string) => {
        await screen.findByText(label);
        return screen.getByText(label).closest<HTMLElement>("[data-todo]")!;
      };
      const expectations: [string, string, string][] = [
        ["dashboard.todo.approvals", "2", "/workflow?tab=instances"],
        ["dashboard.todo.rebirths", "1", "/rebirth-applications"],
        ["dashboard.todo.cooldowns", "3", "/rebirth-applications?tab=shortenings"],
        ["dashboard.todo.letters", "4", "/soul-inbox?folder=assigned_to_me"],
        ["dashboard.todo.unassigned_letters", "5", "/soul-inbox?folder=awaiting_reply"],
        ["dashboard.todo.sentence_requests", "6", "/sentence-requests"],
        ["dashboard.todo.reports", "7", "/moderation"],
      ];
      for (const [label, count, href] of expectations) {
        const c = await cell(label);
        await waitFor(() => expect(c.querySelector("[data-todo-count]")).toHaveTextContent(count));
        expect(c.querySelector("a")).toHaveAttribute("href", href);
      }
      // One aggregate read for five cells, not five.
      expect(mockedOfficerTodo).toHaveBeenCalledTimes(1);
      expect(mockedPlans).toHaveBeenCalledWith({ pending_request: true, page: 1 });
      expect(container.querySelectorAll("[data-todo]")).toHaveLength(11);
    });

    it("城隍初审 / 枉死申诉 (the app's groups): from the same read, a cell only while it has something, each on its own code", async () => {
      mockedOfficerTodo.mockResolvedValue({ data: { ...officerTodo().data, city_god: group(2), wangsi: group(3) } });
      const { container } = renderPage();
      const wangsi = (await screen.findByText("dashboard.todo.wangsi")).closest<HTMLElement>("[data-todo]")!;
      await waitFor(() => expect(wangsi.querySelector("[data-todo-count]")).toHaveTextContent("3"));
      expect(wangsi.querySelector("a")).toHaveAttribute("href", "/judgment/wangsi");
      const cityGod = screen.getByText("dashboard.todo.city_god").closest<HTMLElement>("[data-todo]")!;
      expect(cityGod.querySelector("[data-todo-count]")).toHaveTextContent("2");
      expect(cityGod.querySelector("a")).toHaveAttribute("href", "/city-god-cases");
      expect(container.querySelectorAll("[data-todo]")).toHaveLength(13);
      expect(mockedOfficerTodo).toHaveBeenCalledTimes(1);
      cleanup();

      // Zero: no cell (an officer under no City God is never anything but 0).
      mockedOfficerTodo.mockResolvedValue({ data: { ...officerTodo().data, city_god: group(0), wangsi: group(0) } });
      renderPage();
      await screen.findByText("dashboard.todo.approvals");
      expect(screen.queryByText("dashboard.todo.wangsi")).not.toBeInTheDocument();
      expect(screen.queryByText("dashboard.todo.city_god")).not.toBeInTheDocument();
      cleanup();

      // Each on its own code: wangsi.execute alone reads the aggregate and shows only 枉死申诉.
      mockUser = { role: "JUDGE", permissions: ["wangsi.execute"] };
      mockedOfficerTodo.mockResolvedValue({ data: { ...officerTodo().data, city_god: group(2), wangsi: group(3) } });
      renderPage();
      expect(await screen.findByText("dashboard.todo.wangsi")).toBeInTheDocument();
      expect(screen.queryByText("dashboard.todo.city_god")).not.toBeInTheDocument();
    });

    it("改派请求: judgment.assign only, a cell only while there is one, linking to the queue filtered by it; not while viewing as someone", async () => {
      mockUser = { role: "JUDGE", permissions: ["judgment.read", "judgment.assign"] };
      mockedJudgmentList.mockResolvedValue({ data: { count: 2, results: [] } });
      renderPage();
      const cell = (await screen.findByText("dashboard.todo.reassign_requests")).closest<HTMLElement>("[data-todo]")!;
      await waitFor(() => expect(cell.querySelector("[data-todo-count]")).toHaveTextContent("2"));
      expect(cell.querySelector("a")).toHaveAttribute("href", "/judgment?reassign_requested=true");
      expect(mockedJudgmentList).toHaveBeenCalledWith({ reassign_requested: "true", page: "1" });
      cleanup();

      // Zero: no cell.
      mockedJudgmentList.mockResolvedValue({ data: { count: 0, results: [] } });
      renderPage();
      await screen.findByText("dashboard.todo.judgment_queue");
      await waitFor(() => expect(mockedJudgmentList).toHaveBeenCalled());
      expect(screen.queryByText("dashboard.todo.reassign_requests")).not.toBeInTheDocument();
      cleanup();

      // Without judgment.assign: not asked at all.
      mockedJudgmentList.mockClear();
      mockedJudgmentList.mockResolvedValue({ data: { count: 2, results: [] } });
      mockUser = { role: "JUDGE", permissions: ["judgment.read"] };
      renderPage();
      await screen.findByText("dashboard.todo.judgment_queue");
      expect(screen.queryByText("dashboard.todo.reassign_requests")).not.toBeInTheDocument();
      expect(mockedJudgmentList).not.toHaveBeenCalled();
      cleanup();

      // Viewing as someone: hidden, like the other officer cells.
      mockUser = { role: "JUDGE", permissions: ["judgment.read", "judgment.assign"] };
      mockViewing = { username: "someone" };
      renderPage();
      await screen.findByText("dashboard.todo.judgment_queue");
      expect(screen.queryByText("dashboard.todo.reassign_requests")).not.toBeInTheDocument();
      expect(mockedJudgmentList).not.toHaveBeenCalled();
    });

    it("each new cell needs its own permission: letters without approvals, reports for a moderator only", async () => {
      mockUser = { role: "JUDGE", permissions: ["soul_inbox.reply"] };
      renderPage();
      expect(await screen.findByText("dashboard.todo.letters")).toBeInTheDocument();
      expect(screen.getByText("dashboard.todo.unassigned_letters")).toBeInTheDocument();
      expect(screen.queryByText("dashboard.todo.approvals")).not.toBeInTheDocument();
      expect(screen.queryByText("dashboard.todo.reports")).not.toBeInTheDocument();
      expect(screen.queryByText("dashboard.todo.sentence_requests")).not.toBeInTheDocument();
      expect(mockedReports).not.toHaveBeenCalled();
      cleanup();

      mockUser = { role: "MODERATOR", permissions: ["social.moderate"] };
      renderPage();
      expect(await screen.findByText("dashboard.todo.reports")).toBeInTheDocument();
      expect(screen.queryByText("dashboard.todo.letters")).not.toBeInTheDocument();
    });
  });

  it("draws each realm bar in its realm type's pattern (A5: 炼狱实底 / 天界半色 / 地狱斜线 / 中立空框)", async () => {
    const realm = (code: string, realm_type: string, count: number) =>
      ({ realm_code: code, realm_name: code, civilization: "CHINESE", realm_type, count });
    mockedStats.mockResolvedValue({
      data: {
        ...baseStats,
        souls_by_realm: [realm("H", "HELL", 4), realm("P", "PURGATORY", 3), realm("B", "BLISS", 2), realm("N", "NEUTRAL", 1)],
      },
    });
    const { container } = renderPage();
    await found(container, "[data-realm-bar]");
    const drawn = Array.from(container.querySelectorAll<HTMLElement>("[data-realm-bar]")).map(
      (el) => `${el.getAttribute("data-realm-bar")}:${el.querySelector("[data-pattern]")?.getAttribute("data-pattern")}`
    );
    expect(drawn).toEqual(["H:hatch", "P:solid", "B:half", "N:outline"]);
    // Absence: the four patterns are drawn in one ramp step, no realm-type hue.
    expect(container.querySelector("[data-realm-bars]")?.innerHTML).not.toMatch(/--color-(chart-[2-6]|danger|success|warning|civ)/);
  });

  it("shows a placeholder instead of a realm chart when there are no realms", async () => {
    mockedStats.mockResolvedValue({ data: { ...baseStats, souls_by_realm: [] } });

    renderPage();

    expect(await screen.findByText("dashboard.no_realm_data")).toBeInTheDocument();
  });

  it("groups recent activity by action and counts each group in bundle copy", async () => {
    // Real zh-Hans here, not key-echo: with an echoing `t` every enum member
    // renders as "unrecognised", and this test used to pin `CREATE` — the raw
    // member — as the correct output (FT-01, 2026-09-12).
    mockT.mockImplementation(tZh);
    renderPage();

    // §4.6: translated copy in the text node, the raw member only in `title`.
    expect(await screen.findByText(zh("audit.actions.CREATE"))).toBeInTheDocument();
    expect(screen.getByTitle("CREATE")).toBeInTheDocument();
    expect(screen.queryByText("CREATE")).not.toBeInTheDocument();
    // A member the bundle does not know is "unrecognised", never verbatim.
    expect(screen.getByTitle("WEIRD_ACTION")).toHaveTextContent(zh("common.value.unrecognized"));
    expect(screen.queryByText("WEIRD_ACTION")).not.toBeInTheDocument();
    // The two CREATE rows collapse into one group. The count was English-only
    // (`"action" : "actions"`) inline in the page; it is bundle copy now.
    expect(screen.getByText(zh("dashboard.activity_count", { count: "2" }))).toBeInTheDocument();
    expect(screen.getByText(zh("dashboard.activity_count", { count: "1" }))).toBeInTheDocument();
    expect(screen.queryByText("2 actions")).not.toBeInTheDocument();
  });

  it("falls back to the resource name when an activity row has no description", async () => {
    renderPage();

    expect(await screen.findByText("made a soul")).toBeInTheDocument();
    expect(screen.getByText("SoulResource")).toBeInTheDocument();
  });

  it("shows the empty state when there is no recent activity", async () => {
    mockedStats.mockResolvedValue({ data: { ...baseStats, recent_activity: [] } });

    renderPage();

    expect(await screen.findByText("dashboard.no_activity")).toBeInTheDocument();
  });
});

// ── Permission gate ──────────────────────────────────────────────────

describe("DashboardPage permission gate", () => {
  it("shows the ledger tab to an admin", async () => {
    renderPage();

    expect(await screen.findByText("dashboard.tab_ledger")).toBeInTheDocument();
  });

  // The ledger tab and its panel read /ledger/stats/overview/, which asks `ledger.read` alone since
  // 2026-10-29 (user item 33); the stats CSV asks `ledger.export`. Both were RequireAdmin before.
  it("hides the ledger tab from someone without ledger.read", async () => {
    mockUser = { role: "JUDGE", permissions: ["judgment.read", "ledger.export"] };

    renderPage();

    await screen.findByText("dashboard.tab_overview");
    expect(screen.queryByText("dashboard.tab_ledger")).not.toBeInTheDocument();
  });

  it("shows the ledger tab to a non-admin holding ledger.read", async () => {
    mockUser = { role: "VIEWER", permissions: ["ledger.read"] };

    renderPage();

    expect(await screen.findByText("dashboard.tab_ledger")).toBeInTheDocument();
  });

  // The overview asks `judgment.read`; a guard, a viewer and a moderator got an empty page (2026-12-30).
  it("says which permission the overview needs instead of drawing nothing", async () => {
    mockUser = { role: "MODERATOR", permissions: ["dashboard.read", "social.moderate"] };

    renderPage();

    expect(await screen.findByTestId("permission-denied")).toBeInTheDocument();
  });

  // A moderator holds dashboard.read and not ledger.read: 更多 used to ask for the census anyway, get a 403, and say
  // 「加载统计数据失败」 (the demo's moderator, 2026-11-08). The to-do strip stays; the census is the 403 state.
  it("does not ask for the census without ledger.read, and says so rather than that it failed", async () => {
    mockUser = { role: "MODERATOR", permissions: ["dashboard.read", "social.moderate"] };
    mockSearch = new URLSearchParams("tab=more");

    renderPage();

    expect(await screen.findByText("dashboard.todo.reports")).toBeInTheDocument();
    expect(screen.getByTestId("permission-denied")).toBeInTheDocument();
    expect(screen.queryByText("dashboard.error_load")).not.toBeInTheDocument();
    expect(mockedStats).not.toHaveBeenCalled();
  });

  it("refuses the ledger panel to someone without ledger.read who reaches it via ?tab=ledger", async () => {
    mockUser = { role: "JUDGE", permissions: [] };
    mockSearch = new URLSearchParams("tab=ledger");

    renderPage();

    await waitFor(() => expect(screen.queryByText("admin.avg_balance")).not.toBeInTheDocument());
    expect(screen.queryByText("dashboard.top_realms")).not.toBeInTheDocument();
  });

  it("renders the ledger panel for an admin at ?tab=ledger", async () => {
    mockSearch = new URLSearchParams("tab=ledger");

    renderPage();

    expect((await screen.findAllByText("admin.avg_balance")).length).toBeGreaterThan(0);
    // The overview-only cards must be gone.
    expect(screen.queryByTestId("pie")).not.toBeInTheDocument();
  });

  it("hides the export button from someone holding ledger.read but not ledger.export", async () => {
    mockUser = { role: "GUARDIAN", permissions: ["ledger.read", "ledger.manage", "ledger.calculate"] };

    renderPage();

    await screen.findByText("dashboard.tab_overview");
    expect(screen.queryByText("dashboard.export_stats")).not.toBeInTheDocument();
  });

  it("shows the export button to a non-admin holding ledger.export", async () => {
    mockUser = { role: "VIEWER", permissions: ["ledger.read", "ledger.export"] };

    renderPage();

    expect(await screen.findByText("dashboard.export_stats")).toBeInTheDocument();
  });

  it("shows the export button to an admin", async () => {
    mockUser = { role: "ADMIN", permissions: [] };

    renderPage();

    expect(await screen.findByText("dashboard.export_stats")).toBeInTheDocument();
  });
});

// ── Ledger tab arithmetic ────────────────────────────────────────────

describe("DashboardPage ledger tab", () => {
  beforeEach(() => {
    mockSearch = new URLSearchParams("tab=ledger");
  });

  it("较上月: the server's delta in mono with a true minus; the half-sentence is absent without a previous snapshot", async () => {
    mockedStats.mockResolvedValue({
      data: { ...baseStats, average_balance: 42.7, average_balance_prev_month: 44, average_balance_delta: -1.3 },
    });
    const first = renderPage();
    const delta = await found(first.container, "[data-avg-delta]");
    expect(delta).toHaveTextContent(/^−1\.3$/);
    expect(delta.parentElement).toHaveTextContent("dashboard.avg_scope · dashboard.vs_last_month −1.3");
    first.unmount();

    // No snapshot for last month: null, and the card says only its scope — not 0.0, not 未记录.
    mockedStats.mockResolvedValue({
      data: { ...baseStats, average_balance: 42.7, average_balance_prev_month: null, average_balance_delta: null },
    });
    const { container } = renderPage();
    await found(container, "[data-avg-balance]");
    expect(container.querySelector("[data-avg-delta]")).toBeNull();
    expect(screen.queryByText(/dashboard\.vs_last_month/)).toBeNull();
    expect(screen.getByText("dashboard.avg_scope")).toBeInTheDocument();
  });

  it("shows the server's exact mean balance, signed, one decimal — not a bucket-midpoint estimate", async () => {
    // The old buckets' midpoints would give (-60 * 2 + 60 * 1) / 4 = -15.0 too, so move the
    // server's number off it: what is printed must be `average_balance` and nothing else.
    mockedStats.mockResolvedValue({ data: { ...baseStats, average_balance: 42.7 } });
    const { container } = renderPage();

    expect(await screen.findByText("+42.7")).toBeInTheDocument();
    expect(container.querySelector("[data-avg-balance]")).toHaveTextContent("+42.7");
    expect(screen.queryByText("-15.0")).not.toBeInTheDocument();
  });

  it("writes 未记录, not 0.0, when there are no souls to average", async () => {
    mockedStats.mockResolvedValue({ data: { ...baseStats, total_souls: 0, average_balance: null } });
    const { container } = renderPage();

    const avg = await found(container, "[data-avg-balance]");
    expect(avg.querySelector('[data-missing="unrecorded"]')).not.toBeNull();
    expect(avg).not.toHaveTextContent("0.0");
  });

  it("gives each state its mean balance; a state with no souls is 不适用, not 0", async () => {
    const { container } = renderPage();

    const cell = async (state: string) => found(container, `[data-avg-of="${state}"]`);
    expect(await cell("ALIVE")).toHaveTextContent("+12.5");
    expect(await cell("JUDGING")).toHaveTextContent("−40.0");
    const disposed = await cell("DISPOSED");
    expect(disposed.querySelector('[data-missing="inapplicable"]')).not.toBeNull();
    expect(disposed).not.toHaveTextContent("0.0");
  });

  it("占容量: held / capacity as a percentage; 「■ 满」 at held ≥ capacity; 未记录 without a capacity", async () => {
    mockedStats.mockResolvedValue({
      data: {
        ...baseStats,
        souls_by_realm: [
          { realm_code: "A", realm_name: "Half", civilization: "CHINESE", realm_type: "HELL", count: 9, capacity: 8, held: 4 },
          { realm_code: "B", realm_name: "Full", civilization: "CHINESE", realm_type: "HELL", count: 5, capacity: 5, held: 5 },
          { realm_code: "C", realm_name: "Open", civilization: "CHINESE", realm_type: "HELL", count: 1, capacity: null, held: 3 },
          { realm_code: "D", realm_name: "Forever", civilization: "EGYPTIAN", realm_type: "PARADISE", count: 9, capacity: 5, held: 9, is_eternal: true },
        ],
      },
    });
    renderPage();

    const row = async (name: string) => (await screen.findByText(name)).closest("tr") as HTMLElement;
    const half = await row("Half");
    expect(half.querySelector("[data-occupancy]")).toHaveTextContent(/^50%$/);
    const full = await row("Full");
    expect(full.querySelector('[data-occupancy="full"]')).toHaveTextContent("■ realms.table.full");
    expect(full).not.toHaveTextContent("100%");
    const open = await row("Open");
    expect(open.querySelector("[data-occupancy]")).toBeNull();
    expect(open.querySelector('[data-missing="unrecorded"]')).not.toBeNull();
    // An eternal realm has no capacity to fill (2027-01-01).
    const forever = await row("Forever");
    expect(forever).toHaveTextContent("realms.table.no_capacity");
    expect(forever.querySelector("[data-occupancy]")).toBeNull();
  });

  it("lists the realms in the top-realms table", async () => {
    renderPage();

    expect(await screen.findByText("Diyu")).toBeInTheDocument();
    // Since BRIEF §4.6 the raw enum member lives in `title`, not in the text
    // node — see src/lib/domainDisplay.ts. (`t` is mocked to echo its key
    // here, so the visible label is the convention's unrecognized copy.)
    expect(screen.getByTitle("CHINESE")).toBeInTheDocument();
  });

  it("shows the table's empty message when no realms came back", async () => {
    mockedStats.mockResolvedValue({ data: { ...baseStats, souls_by_realm: [] } });

    renderPage();

    expect(await screen.findByText("admin.no_realm_data")).toBeInTheDocument();
  });
});

// ── Tab navigation ───────────────────────────────────────────────────

describe("DashboardPage tab navigation", () => {
  it("writes ?tab=ledger to the URL when the ledger tab is picked", async () => {
    renderPage();

    fireEvent.click(await screen.findByText("dashboard.tab_ledger"));

    expect(mockReplace).toHaveBeenCalledWith("/dashboard?tab=ledger", { scroll: false });
  });

  it("drops the tab parameter entirely when returning to overview", async () => {
    mockSearch = new URLSearchParams("tab=ledger");
    renderPage();

    fireEvent.click(await screen.findByText("dashboard.tab_overview"));

    expect(mockReplace).toHaveBeenCalledWith("/dashboard", { scroll: false });
  });

  it("preserves unrelated query parameters when switching tabs", async () => {
    mockSearch = new URLSearchParams("keep=1&tab=ledger");
    renderPage();

    fireEvent.click(await screen.findByText("dashboard.tab_overview"));

    expect(mockReplace).toHaveBeenCalledWith("/dashboard?keep=1", { scroll: false });
  });

  it("treats an unrecognised tab value as overview", async () => {
    mockSearch = new URLSearchParams("tab=nonsense");

    const { container } = renderPage();

    // Overview is the pressed toggle, and none of 更多's v3 page is drawn.
    expect(await screen.findByText("dashboard.tab_overview")).toHaveAttribute("aria-pressed", "true");
    expect(container.querySelector("[data-legend-ledger]")).toBeNull();
  });
});

// ── Export ───────────────────────────────────────────────────────────

describe("DashboardPage export", () => {
  const createObjectURL = jest.fn(() => "blob:csv");
  const revokeObjectURL = jest.fn();

  beforeEach(() => {
    Object.defineProperty(window.URL, "createObjectURL", { value: createObjectURL, writable: true });
    Object.defineProperty(window.URL, "revokeObjectURL", { value: revokeObjectURL, writable: true });
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
  });

  it("builds a download from the exported CSV payload, and lets the blob go afterwards", async () => {
    mockedExport.mockResolvedValue({ data: "a,b\n1,2" });
    renderPage();

    fireEvent.click(await screen.findByText("dashboard.export_stats"));

    await waitFor(() => expect(createObjectURL).toHaveBeenCalled());
    // 2026-10-30: through `saveBlob`, which revokes the URL; the page's own copy never did.
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:csv"));
    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it("surfaces an error toast when the export request fails", async () => {
    mockedExport.mockRejectedValue(new Error("boom"));
    renderPage();

    fireEvent.click(await screen.findByText("dashboard.export_stats"));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("dashboard.error_export", "error"),
    );
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  /** 见 `NotificationsPage.test.tsx` 里同名的那条 —— 同一个缺陷,另一条 tab 条。 */
  it("tab 用 aria-pressed 报告选中,而不是只靠颜色", async () => {
    renderPage();

    await waitFor(() =>
      // The trends panel's range / dimension toggles live in their own role="group"s.
      expect(screen.getAllByRole("button", { pressed: true }).filter((b) => !b.closest('[role="group"]')).length).toBe(1)
    );
  });
});

/**
 * 导出正在进行时,按钮要说出来 —— 而且不能被点第二下。
 *
 * `Button` 从写出来就有 `loading`(禁用 + `aria-busy`),全站 21 处在用。
 * 这一处没接:一次导出要走完整的服务端统计再下载,而按钮在这期间看起来和空闲时
 * **逐字节相同**,也接受点击。点三下就下三个文件。
 *
 * 缺的不是一个组件,是既有的 prop 没接上。
 */
describe("导出按钮在进行中说话,而且不接受第二下", () => {
  it("点击之后按钮进入 busy 并被禁用", async () => {
    // 永不 resolve:这就是「还在导出」。
    (ledgerApi.exportStats as jest.Mock).mockReturnValue(new Promise(() => {}));
    renderPage();

    const button = await screen.findByText("dashboard.export_stats");
    fireEvent.click(button);

    const control = button.closest("button")!;
    await waitFor(() => expect(control).toBeDisabled());
    // `aria-busy` 是读屏那一半 —— 禁用只说「现在不能点」,不说「正在做事」。
    expect(control).toHaveAttribute("aria-busy", "true");
  });

  it("连点三下只发一次请求", async () => {
    (ledgerApi.exportStats as jest.Mock).mockReturnValue(new Promise(() => {}));
    renderPage();

    const button = await screen.findByText("dashboard.export_stats");
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(ledgerApi.exportStats).toHaveBeenCalledTimes(1));
  });

  it("失败之后按钮回到可用 —— 不能把自己锁死", async () => {
    (ledgerApi.exportStats as jest.Mock).mockRejectedValue(new Error("500"));
    renderPage();

    const button = await screen.findByText("dashboard.export_stats");
    fireEvent.click(button);

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("dashboard.error_export", "error")
    );
    // `finally` 那一半。少了它,一次失败就让导出永远点不动了。
    await waitFor(() => expect(button.closest("button")!).not.toBeDisabled());
  });
});
