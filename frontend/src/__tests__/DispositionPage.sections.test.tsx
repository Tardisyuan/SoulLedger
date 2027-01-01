/**
 * /disposition 的三段(规范 v1 第三类 A·07):待执行 → 执行中 → 期满。
 *
 * 段由服务端决定:每段一次 `?section=` 查询,段标上的数是服务端的 `count`,不是本页行数;
 * 期满由服务端的期满检查写下,前端不再从 `term_start + 年限` 推算 —— 过了终点而检查还没跑到
 * 的行仍在「执行中」(条满、期满未释放),**不许**被前端挪进期满。期满段带 `soul_reborn=false`。
 * 此外:待执行有判决列(字形 ✓ ✕ ◇ ↺),行尾动作只在待执行与期满(规则 15),永恒画虚线框。
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import DispositionPage from "@/app/disposition/page";
import { dispositionApi } from "@soulledger/core/api";
import { termState } from "@/src/lib/dispositionTerm";
import type { Disposition } from "@soulledger/core/api";
import zh from "@soulledger/core/messages/zh-Hans.json";
import en from "@soulledger/core/messages/en.json";
import egy from "@soulledger/core/messages/egy.json";
import { renderWithProviders, createTestQueryClient } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  dispositionApi: { list: jest.fn(), execute: jest.fn(), archive: jest.fn() },
  PAGE_SIZE: 20,
}));

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ params: "colon", formatDate: (v: string) => v, formatDateTime: (v: string) => v, locale: "zh-Hans", hydrated: true }));
jest.mock("@/src/contexts/ToastContext", () => ({ useToast: () => ({ showToast: mockShowToast }) }));
const mockShowToast = jest.fn();
const mockTenant = {
  user: { id: 1, username: "yama", role: "JUDGE", tenant: null, permissions: ["disposition.read", "disposition.execute"] },
};
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => mockTenant }));
jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));

const NOW = Date.UTC(2026, 8, 25);
const year = new Date(NOW).getUTCFullYear();

function row(over: Partial<Disposition> & { id: string }): Disposition {
  return {
    soul: `s-${over.id}`, soul_name: `Soul ${over.id}`, judgment: "j", destination_realm: "R", realm_name: "救济门",
    is_eternal: false, is_executed: true, executed_at: "2026-01-01T00:00:00Z", memory_reset: "NONE",
    sentence_years: 3, term_start: { year: year - 1, month: 1, day: 1 }, term_end: { year: year + 2, month: 1, day: 1 },
    notes: "", created_at: "2026-06-18", verdict: "PURGATORY", expired_at: null,
    ...over,
  };
}

describe("termState:期限条的读数,不再判期满", () => {
  it("用服务端的 term_end 作终点,带比例与余下天数", () => {
    const running = termState(row({ id: "c" }), NOW);
    expect(running.kind).toBe("running");
    if (running.kind !== "running") throw new Error("unreachable");
    expect(running.end).toEqual({ year: year + 2, month: 1, day: 1 });
    // 起算去年 1 月 1 日,终点后年 1 月 1 日,现在是 9 月底:走了约 1.73 / 3。
    expect(running.fraction).toBeGreaterThan(0.5);
    expect(running.fraction).toBeLessThan(0.66);
    expect(running.daysLeft).toBeGreaterThan(365);
  });

  it("过了终点也只是画满、标 overdue —— 期满是服务端说了算", () => {
    const past = termState(row({ id: "b", term_start: { year: year - 5, month: 1, day: 1 }, term_end: { year: year - 2, month: 1, day: 1 } }), NOW);
    expect(past).toMatchObject({ kind: "running", fraction: 1, daysLeft: 0, overdue: true });
  });

  it("永恒、缺期限、缺起算各有其读数", () => {
    expect(termState(row({ id: "d", is_eternal: true }), NOW)).toEqual({ kind: "eternal" });
    expect(termState(row({ id: "e", sentence_years: null }), NOW)).toEqual({ kind: "no_term" });
    expect(termState(row({ id: "f", term_start: null, term_end: null }), NOW)).toEqual({ kind: "no_start", years: 3 });
  });

  it("旧载荷没有 term_end 时才以起算 + 年限兜底", () => {
    expect(termState(row({ id: "g", term_end: undefined }), NOW)).toMatchObject({ end: { year: year + 2 } });
  });
});

describe("处置页按服务端分三段", () => {
  const BY_SECTION: Record<string, { count: number; results: Disposition[] }> = {
    pending: {
      count: 4,
      results: [
        row({ id: "p", is_executed: false, executed_at: null, verdict: "FAILED" }),
        row({ id: "q", is_executed: false, executed_at: null, verdict: null }),
        row({ id: "forever", is_executed: false, executed_at: null, verdict: "FAILED", is_eternal: true, sentence_years: null, term_end: null }),
      ],
    },
    executing: {
      count: 17,
      // 服务端 `ordering=term_end` 的顺序:期满近 → 远,没有期满日的在后(彼此按建档先后)。
      results: [
        // 终点已过、期满检查还没跑:仍是执行中。
        row({ id: "overdue", term_start: { year: year - 5, month: 1, day: 1 }, term_end: { year: year - 2, month: 1, day: 1 } }),
        row({ id: "far", term_end: { year: year + 30, month: 1, day: 1 }, sentence_years: 31 }),
        row({ id: "nostart", term_start: null, term_end: null }),
        row({ id: "eternal", is_eternal: true, sentence_years: null, term_end: null }),
      ],
    },
    expired: {
      count: 2,
      results: [row({ id: "x", expired_at: "2026-06-01T00:00:00Z", term_end: { year, month: 6, day: 1 }, after_term: { code: "REBIRTH", tenant_code: null } })],
    },
  };

  beforeEach(() => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    (dispositionApi.list as jest.Mock).mockImplementation(async (params: Record<string, string>) => ({
      data: { next: null, previous: null, section_counts: {}, ...BY_SECTION[params.section] },
    }));
  });
  afterEach(() => jest.restoreAllMocks());

  function renderPage() {
    return renderWithProviders(<DispositionPage />, { i18n: false });
  }
  const names = (testId: string) =>
    screen.getAllByTestId(testId).map((r) => within(r).getByRole("link", { name: /^Soul / }).textContent);

  it("每段一次 section 查询;期满段藏起已转世的灵魂", async () => {
    renderPage();
    await screen.findByText("Soul p");
    const calls = (dispositionApi.list as jest.Mock).mock.calls.map(([p]) => p);
    expect(calls).toEqual(
      expect.arrayContaining([
        { section: "pending", page: "1" },
        { section: "executing", ordering: "term_end", page: "1" },
        { section: "expired", soul_reborn: "false", page: "1" },
      ])
    );
    // 没有一次不带 section 的查询:分段不在前端做。
    expect(calls.every((p) => typeof p.section === "string")).toBe(true);
  });

  it("永恒的处置同样能执行:没有这个按钮,灵魂永远停在「已处置」(走查 2026-12-30)", async () => {
    renderPage();
    const line = (await screen.findByText("Soul forever")).closest<HTMLElement>('[data-testid="disposition-pending-row"]')!;
    expect(within(line).getByText("disposition.term_eternal")).toBeInTheDocument();
    fireEvent.click(within(line).getByRole("button", { name: "disposition.execute" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "disposition.execute" }));
    await waitFor(() => expect(dispositionApi.execute).toHaveBeenCalledWith("forever"));
  });

  it("段标的数是服务端的 count,不是本页行数", async () => {
    renderPage();
    await screen.findByText("Soul p");
    const count = (s: string) => within(screen.getByTestId(`disposition-section-${s}`)).getByTestId("section-count").textContent;
    expect(count("pending")).toBe("4");
    expect(count("executing")).toBe("17");
    expect(count("expired")).toBe("2");
  });

  it("行按服务端的段落位;过了终点的行不被前端挪进期满", async () => {
    renderPage();
    await screen.findByText("Soul p");
    expect(names("disposition-pending-row")).toEqual(["Soul p", "Soul q", "Soul forever"]);
    // 执行中照服务端的顺序画(`ordering=term_end`),前端不再重排。
    expect(names("disposition-running-row")).toEqual(["Soul overdue", "Soul far", "Soul nostart", "Soul eternal"]);
    expect(names("disposition-expired-row")).toEqual(["Soul x"]);
    const [overdue] = screen.getAllByTestId("disposition-running-row");
    expect(within(overdue).getByRole("meter")).toHaveAttribute("aria-valuenow", "100");
    expect(within(overdue).getByText("disposition.term_overdue")).toBeInTheDocument();
    expect(within(overdue).queryByText("disposition.days_left:0")).toBeNull();
  });

  it("待执行的判决列带字形;没有审判的写未记录", async () => {
    renderPage();
    await screen.findByText("Soul p");
    const [p, q] = screen.getAllByTestId("disposition-pending-row");
    expect(within(p).getByText("✕", { exact: false })).toBeInTheDocument();
    expect(within(p).queryByText("◇", { exact: false })).toBeNull();
    expect(within(q).queryByText(/[✓✕◇↺]/)).toBeNull();
  });

  it("待执行有「执行」、期满有「安排轮回」(去灵魂页),执行中没有任何按钮", async () => {
    renderPage();
    await screen.findByText("Soul p");
    const [pending] = screen.getAllByTestId("disposition-pending-row");
    expect(within(pending).getByRole("button", { name: "disposition.execute" })).toBeInTheDocument();

    const [expired] = screen.getAllByTestId("disposition-expired-row");
    expect(within(expired).getByRole("link", { name: "disposition.arrange_reincarnation" })).toHaveAttribute("href", "/souls/s-x");
    expect(within(expired).getByText(/^disposition\.expired_on:/)).toBeInTheDocument();

    for (const r of screen.getAllByTestId("disposition-running-row")) {
      expect(within(r).queryAllByRole("button")).toEqual([]);
      expect(within(r).queryByRole("link", { name: "disposition.arrange_reincarnation" })).toBeNull();
    }
  });

  it("没服满就结束的写「提前结束」与实际那天,不写将来的期满日(复查 3 小2)", async () => {
    const results = [row({ id: "early", expired_at: "2026-06-01T12:00:00Z", term_end: { year: year + 90, month: 6, day: 1 }, term_reason: "屡犯" })];
    (dispositionApi.list as jest.Mock).mockImplementation(async (params: Record<string, string>) => ({
      data: { next: null, previous: null, section_counts: {}, count: 1, results: params.section === "pending" ? [] : results },
    }));
    renderPage();
    const [expired] = await screen.findAllByTestId("disposition-expired-row");
    expect(within(expired).getByText(/^disposition\.ended_early_on:/)).not.toHaveTextContent(String(year + 90));
    expect(within(expired).queryByText(/^disposition\.expired_on:/)).toBeNull();
    // 执行中的一段写出长刑期的理由(小1)。
    expect(within(screen.getAllByTestId("disposition-running-row")[0]).getByTestId("disposition-term-reason")).toHaveTextContent("屡犯");
  });

  it("期满但还不能转世的:没有「安排轮回」,写明卡在哪(走查 2026-12-30)", async () => {
    const expiredAt = "2026-06-01T00:00:00Z";
    const results = [
      row({ id: "next", expired_at: expiredAt, after_term: { code: "NEXT_STOP", tenant_code: "EG_DUAT" } }),
      row({ id: "ask", expired_at: expiredAt, after_term: { code: "REQUEST_PENDING", tenant_code: null } }),
      row({ id: "away", expired_at: expiredAt, after_term: null, soul_state: "LOST" }),
    ];
    (dispositionApi.list as jest.Mock).mockImplementation(async (params: Record<string, string>) => ({
      data: { next: null, previous: null, section_counts: {}, count: 3, results: params.section === "expired" ? results : [] },
    }));
    renderPage();
    await screen.findByText("Soul next");
    const [next, ask, away] = screen.getAllByTestId("disposition-expired-row");
    expect(within(next).getByTestId("disposition-after-term")).toHaveTextContent("disposition.after_term.NEXT_STOP");
    expect(within(ask).getByTestId("disposition-after-term")).toHaveTextContent("disposition.after_term.REQUEST_PENDING");
    expect(within(away).queryByTestId("disposition-after-term")).toBeNull();
    expect(away.querySelector('[data-soul-state-badge="LOST"]')).not.toBeNull();
    expect(screen.queryByRole("link", { name: "disposition.arrange_reincarnation" })).toBeNull();
  });

  it("执行成功:处置与灵魂两处缓存都失效(灵魂的状态与界域跟着变)", async () => {
    (dispositionApi.execute as jest.Mock).mockResolvedValue({ data: {} });
    const client = createTestQueryClient();
    const spy = jest.spyOn(client, "invalidateQueries");
    renderWithProviders(<DispositionPage />, { client, i18n: false });
    await screen.findByText("Soul p");
    const [pending] = screen.getAllByTestId("disposition-pending-row");
    fireEvent.click(within(pending).getByRole("button", { name: "disposition.execute" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "disposition.execute" }));
    await waitFor(() => expect(dispositionApi.execute).toHaveBeenCalledWith("p"));
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ["souls"] }));
    expect(spy).toHaveBeenCalledWith({ queryKey: ["dispositions"] });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ["judgments"] });
  });

  it("只有服完的处置能归档,而且要写理由(走查 2027-01-01)", async () => {
    (dispositionApi.archive as jest.Mock).mockResolvedValue({ data: {} });
    renderPage();
    await screen.findByText("Soul x");
    for (const id of ["disposition-pending-row", "disposition-running-row"])
      for (const r of screen.getAllByTestId(id)) expect(within(r).queryByRole("button", { name: /^common\.row_actions/ })).toBeNull();
    const [expired] = screen.getAllByTestId("disposition-expired-row");
    fireEvent.click(within(expired).getByRole("button", { name: /^common\.row_actions/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "records.archive.confirm" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "records.archive.confirm" }));
    expect(dispositionApi.archive).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "已转世" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "records.archive.confirm" }));
    await waitFor(() => expect(dispositionApi.archive).toHaveBeenCalledWith("x", "已转世"));
  });

  it.each(["soul_not_disposed", "soul_lost", "plan_in_progress"])("执行被拒 %s:说的是这一条,不是笼统的「执行失败」", async (code) => {
    mockShowToast.mockClear();
    (dispositionApi.execute as jest.Mock).mockRejectedValueOnce({ response: { status: 409, data: { code } } });
    renderPage();
    await screen.findByText("Soul p");
    const [pending] = screen.getAllByTestId("disposition-pending-row");
    fireEvent.click(within(pending).getByRole("button", { name: "disposition.execute" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "disposition.execute" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(`disposition.execute_refused.${code}`, "error"));
  });

  it("失踪的灵魂刑期停着:写它的状态,不写还剩几天", async () => {
    (dispositionApi.list as jest.Mock).mockImplementation(async (params: Record<string, string>) => ({
      data: { next: null, previous: null, section_counts: {}, count: 1, results: params.section === "executing" ? [row({ id: "gone", soul_state: "LOST" })] : [] },
    }));
    renderPage();
    const line = (await screen.findByText("Soul gone")).closest<HTMLElement>('[data-testid="disposition-running-row"]')!;
    expect(line.querySelector('[data-soul-state-badge="LOST"]')).not.toBeNull();
    expect(within(line).queryByText(/^disposition\.days_left/)).toBeNull();
  });

  it("期满与逾期是状态,不用警示色:字形 ◐ + 墨色(2026-10-03 用户定)", async () => {
    const { container } = renderPage();
    await screen.findByText("Soul p");
    expect(container.innerHTML).not.toContain("color-warning");
    const [expired] = screen.getAllByTestId("disposition-expired-row");
    expect(within(expired).getByText("◐", { exact: false })).toBeInTheDocument();
    const rows = screen.getAllByTestId("disposition-running-row");
    const overdue = rows.find((r) => r.textContent?.includes("Soul overdue"))!;
    const far = rows.find((r) => r.textContent?.includes("Soul far"))!;
    expect(within(overdue).getByText("◐", { exact: false })).toBeInTheDocument();
    expect(within(far).queryByText("◐", { exact: false })).toBeNull();
  });

  it("原审的审批流程没走完:「执行」置灰,旁边写原因;走完的照常可点(2026-10-29)", async () => {
    const waiting: Record<string, Disposition[]> = {
      pending: [
        row({ id: "w", is_executed: false, executed_at: null, flow_waiting: "approval_in_progress" }),
        row({ id: "r", is_executed: false, executed_at: null, flow_waiting: "approval_rejected" }),
        row({ id: "e", is_executed: false, executed_at: null, flow_waiting: "weighing_in_progress" }),
        row({ id: "ok", is_executed: false, executed_at: null, flow_waiting: null }),
      ],
    };
    (dispositionApi.list as jest.Mock).mockImplementation(async (params: Record<string, string>) => ({
      data: { next: null, previous: null, section_counts: {}, count: (waiting[params.section] ?? []).length,
              results: waiting[params.section] ?? [] },
    }));
    renderPage();
    await screen.findByText("Soul w");
    const rows = screen.getAllByTestId("disposition-pending-row");
    const byName = (name: string) => rows.find((r) => r.textContent?.includes(`Soul ${name}`))!;
    const execute = (r: HTMLElement) => within(r).getByRole("button", { name: "disposition.execute" });

    expect(execute(byName("w"))).toBeDisabled();
    expect(within(byName("w")).getByTestId("disposition-flow-waiting")).toHaveTextContent("disposition.flow_waiting.approval_in_progress");
    expect(execute(byName("r"))).toBeDisabled();
    expect(within(byName("r")).getByTestId("disposition-flow-waiting")).toHaveTextContent("disposition.flow_waiting.approval_rejected");
    // 埃及的码沿用称心那一组文案。
    expect(within(byName("e")).getByTestId("disposition-flow-waiting")).toHaveTextContent("judgment.weighing.errors.weighing_in_progress");
    expect(execute(byName("ok"))).toBeEnabled();
    expect(within(byName("ok")).queryByTestId("disposition-flow-waiting")).toBeNull();
  });

  it("永恒画虚线框不画进度;缺起算写缺什么", async () => {
    renderPage();
    await screen.findByText("Soul p");
    const rows = screen.getAllByTestId("disposition-running-row");
    const eternal = rows.find((r) => r.textContent?.includes("Soul eternal"))!;
    const nostart = rows.find((r) => r.textContent?.includes("Soul nostart"))!;
    expect(within(eternal).queryByRole("meter")).toBeNull();
    expect(eternal.querySelector('[data-term-bar="eternal"]')?.className).toContain("border-dashed");
    expect(within(eternal).getAllByText("disposition.term_eternal").length).toBeGreaterThan(0);
    expect(within(nostart).queryByRole("meter")).toBeNull();
    expect(within(nostart).getByText("disposition.start_unrecorded")).toBeInTheDocument();
  });

  // 三段是三个查询:只有一段出错时,交给 QueryError 的是那一段的 error(`firstError`)。
  const failExecuting = (status: number) =>
    (dispositionApi.list as jest.Mock).mockImplementation(async (params: Record<string, string>) => {
      if (params.section === "executing") throw Object.assign(new Error("x"), { response: { status } });
      return { data: { next: null, previous: null, section_counts: {}, ...BY_SECTION[params.section] } };
    });

  it("只有中间一段 403:权限卡,不是「出错了」,也没有重试", async () => {
    failExecuting(403);
    renderPage();
    expect(await screen.findByTestId("permission-denied")).toBeInTheDocument();
    expect(document.querySelector("[data-query-error]")).toBeNull();
    expect(screen.queryByRole("button", { name: "error.retry" })).toBeNull();
  });

  it("只有中间一段 500:仍是「出错了」+ 重试,重试三段都重取", async () => {
    failExecuting(500);
    renderPage();
    const retry = await screen.findByRole("button", { name: "error.retry" });
    expect(document.querySelector("[data-query-error]")).not.toBeNull();
    expect(screen.queryByTestId("permission-denied")).toBeNull();
    const before = (dispositionApi.list as jest.Mock).mock.calls.length;
    fireEvent.click(retry);
    await waitFor(() => expect((dispositionApi.list as jest.Mock).mock.calls.length).toBe(before + 3));
  });
});

describe("默认刑期的标注(2026-10-29 用户定:去掉「可改」)", () => {
  it("三份语言包只写默认几年,不写可改", () => {
    expect(zh.disposition.term_default).toBe("默认 {{n}} 年");
    expect(en.disposition.term_default).toBe("Default {{n}} years");
    expect(egy.disposition.term_default).toBe("Tepy: Renpet {{n}}");
    for (const text of [zh.disposition.term_default, en.disposition.term_default, egy.disposition.term_default]) {
      expect(text).not.toMatch(/可改|changed|Semawy/);
    }
  });
});
