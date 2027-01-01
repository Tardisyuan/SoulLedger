/**
 * app/ledger/page.tsx —— 功过总账(规范 v2 补足 B10):四柱、整月不分页的日记账与逐行结余,
 * 以及加载 / 空 / 失败三屏。
 *
 * 真 I18nProvider(zh-Hans),不用回显键的替身:断言落在操作员读到的字上,
 * 一个缺失的键会作为原样的 key 出现在屏上并让断言红。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AxiosError, AxiosHeaders } from "axios";
import type { LedgerJournal } from "@soulledger/core/api";
import LedgerPage from "@/app/ledger/page";
import { ledgerApi } from "@soulledger/core/api";
import { currentMonth, formatMonth, runningBalances, shiftMonth, signed } from "@/src/lib/ledgerJournal";
import { saveBlob } from "@/src/lib/saveBlob";
import { tZh } from "./support/zhBundle";
import { createTestQueryClient, testProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  ledgerApi: { journal: jest.fn(), journalMonth: jest.fn(), exportJournal: jest.fn() },
  // The real classifier: the test feeds it the backend's real 400 shape.
  isMonthTooLarge: jest.requireActual("@soulledger/core/api/ledger").isMonthTooLarge,
}));
jest.mock("@/src/lib/saveBlob", () => ({ saveBlob: jest.fn() }));

type MockUser = { id: number; role?: string; permissions?: string[] };
let mockUser: MockUser | null = { id: 1, role: "VIEWER", permissions: ["ledger.read", "ledger.export"] };
jest.mock("@/src/contexts/TenantContext", () => require("./support/mocks").tenantMock({ user: () => mockUser }));

const mockedJournal = ledgerApi.journalMonth as jest.Mock;
const mockedJournalPage = ledgerApi.journal as jest.Mock;
const mockedExport = ledgerApi.exportJournal as jest.Mock;
const mockedSave = saveBlob as jest.Mock;

const row = (id: string, day: string, type: "MERIT" | "DEMERIT", weight: number, soul = "沈青梧") => ({
  id,
  soul_id: `soul-${soul}`,
  soul_name: soul,
  civilization: "CHINESE",
  record_type: type,
  category: type === "MERIT" ? "CHARITY" : "DECEPTION",
  description: `${id} 事目`,
  weight,
  statute_clause: type === "MERIT" ? "救濟門#7:賑濟窮民百錢" : "",
  recorded_at: `${day}T09:12:00Z`,
  day,
});

const JOURNAL: LedgerJournal = {
  month: "2026-06",
  opening: 18420,
  received: 3912,
  disbursed: 2640,
  closing: 19692,
  soul_count: 33,
  record_count: 214,
  totals_whole_hall: false,
  categories: [
    { category: "CHARITY", merit: 1480, demerit: 0 },
    { category: "DECEPTION", merit: 0, demerit: 980 },
  ],
  page: 1,
  page_size: 20,
  // 一页装得下:页面会按 count / page_size 把整月取全,这里只有这三行。
  count: 3,
  results: [
    row("a", "2026-06-16", "MERIT", 40, "周慕云"),
    row("b", "2026-06-16", "DEMERIT", 120, "Marguerite Vey"),
    row("c", "2026-06-15", "DEMERIT", 25),
  ],
};

function renderPage() {
  const client = createTestQueryClient();
  const Wrapper = testProviders({ client, i18n: true }).wrapper;
  return render(<LedgerPage />, { wrapper: Wrapper });
}

beforeEach(() => {
  mockUser = { id: 1, role: "VIEWER", permissions: ["ledger.read", "ledger.export"] };
  mockedJournal.mockReset();
  mockedJournalPage.mockReset();
  mockedExport.mockReset();
  mockedSave.mockReset();
});

describe("pure helpers", () => {
  it("formats signed figures with a real minus and a bare zero", () => {
    expect([signed(3912), signed(-2640), signed(0)]).toEqual(["+3,912", "−2,640", "0"]);
  });

  it("steps months across the year boundary in UTC", () => {
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(currentMonth(new Date(2026, 6, 1, 0, 30))).toBe("2026-07");
  });

  it("walks the balance back from the closing, newest row first", () => {
    // +40, −120, −25 arrive newest first; the newest row's balance is the closing.
    expect(runningBalances(JOURNAL.results, 19692)).toEqual([19692, 19652, 19772]);
  });

  it("names the month in the reader's language", () => {
    expect(formatMonth("2026-12", "zh-Hans")).toBe("2026年12月");
    expect(formatMonth("2026-01", "en")).toBe("January 2026");
  });

  it("stops at a withheld weight or closing instead of treating null as 0 (P-02)", () => {
    const [a, b, c] = JOURNAL.results;
    expect(runningBalances([a, { ...b, weight: null }, c], 19692)).toEqual([19692, 19652, null]);
    expect(runningBalances(JOURNAL.results, null)).toEqual([null, null, null]);
  });
});

describe("the four pillars", () => {
  it("prints 旧管 + 新收 − 开除 = 实在, uncoloured, with s1 only under 实在 (B10)", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    renderPage();
    const pillars = await screen.findByTestId("four-pillars");
    // 手机上月份控件在抽屉里,页面上由这一行说是哪个月。
    expect(screen.getByTestId("ledger-month")).toHaveTextContent(formatMonth(currentMonth(), "zh-Hans"));
    const cells = Array.from(pillars.querySelectorAll("[data-pillar]"));
    expect(cells.map((c) => c.getAttribute("data-pillar"))).toEqual(["opening", "received", "disbursed", "closing"]);
    expect(cells.map((c) => c.querySelector("dd")?.textContent)).toEqual(["+18,420", "+3,912", "−2,640", "+19,692"]);
    expect(cells[3].className).toContain("bg-[oklch(var(--color-surface-1))]");
    expect(cells.slice(0, 3).some((c) => c.className.includes("surface-1"))).toBe(false);
    // 收入、支出只写数字,不上色:四个数字都是 ink。
    expect(pillars.innerHTML).not.toMatch(/--color-(karma|success|danger|warning)/);
    expect(screen.getByTestId("ledger-formula")).toHaveTextContent("旧管 + 新收 − 开除 = 实在 · 33 户 · 本期 214 条");
  });

  it("says the totals are the whole hall only when the entries are narrowed to a data scope", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    const { unmount } = renderPage();
    await screen.findByTestId("four-pillars");
    expect(screen.queryByTestId("ledger-totals-whole-hall")).toBeNull();
    unmount();
    mockedJournal.mockResolvedValue({ data: { ...JOURNAL, totals_whole_hall: true } });
    renderPage();
    expect(await screen.findByTestId("ledger-totals-whole-hall")).toHaveTextContent("合计为全殿");
  });

  it("asks for the current month first and the chosen month after stepping back", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    renderPage();
    await screen.findByTestId("four-pillars");
    expect(mockedJournal).toHaveBeenLastCalledWith({ month: currentMonth() });
    fireEvent.click(screen.getByRole("button", { name: "上一月" }));
    await waitFor(() =>
      expect(mockedJournal).toHaveBeenLastCalledWith({ month: shiftMonth(currentMonth(), -1) })
    );
  });
});

describe("the journal", () => {
  it("is one flat table with a running balance and a footer that says everything is shown", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    renderPage();
    const journal = await screen.findByTestId("ledger-journal");
    expect(within(journal).getAllByTestId("row-balance").map((b) => b.textContent)).toEqual([
      "+19,692",
      "+19,652",
      "+19,772",
    ]);
    expect(within(journal).getByTestId("journal-foot")).toHaveTextContent("本月 3 条 · 已全部显示");
    // v1 的按日小计与本页合计不再有。
    expect(within(journal).queryByTestId("day-subtotal")).toBeNull();
    expect(within(journal).queryByTestId("page-total")).toBeNull();
    expect(journal.innerHTML).not.toMatch(/--color-(karma|success|danger)/);
  });

  it("makes the whole row one link to that soul's 乙 · 功过", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    renderPage();
    const link = await screen.findByRole("link", { name: "周慕云" });
    expect(link).toHaveAttribute("href", "/souls/soul-周慕云#soul-karma");
    expect(link.className).toContain("after:inset-0");
    // 一行只有一个链接 —— 不再有行尾「查看 →」。
    const rowEl = link.closest("[data-journal-row]")!;
    expect(within(rowEl as HTMLElement).getAllByRole("link")).toHaveLength(1);
  });

  it("puts the basis into the summary when recorded, and nothing when not", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    const { container } = renderPage();
    await screen.findByTestId("ledger-journal");
    const rows = container.querySelectorAll("[data-journal-row]");
    expect(rows[0]).toHaveTextContent("a 事目 · 救濟門#7:賑濟窮民百錢");
    expect(rows[1]).toHaveTextContent("b 事目");
    expect(rows[1]).not.toHaveTextContent("·  ·");
  });

  it("does not page: one whole-month request, every row drawn, no pager", async () => {
    mockedJournal.mockResolvedValue({
      data: { ...JOURNAL, count: 4, page_size: 4, results: [...JOURNAL.results, row("d", "2026-06-02", "MERIT", 5, "林晚照")] },
    });
    const { container } = renderPage();
    await screen.findByRole("link", { name: "林晚照" });
    expect(mockedJournal).toHaveBeenCalledTimes(1);
    expect(mockedJournal).toHaveBeenCalledWith({ month: currentMonth() });
    // 分页的 journal 一次都不调:整月不再靠 ⌈N/20⌉ 页拼接。
    expect(mockedJournalPage).not.toHaveBeenCalled();
    expect(container.querySelectorAll("[data-journal-row]")).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "下一页" })).toBeNull();
  });
});

describe("加载中 / 空 / 失败 是三屏", () => {
  it("gives a skeleton on first load, not an empty ledger", async () => {
    mockedJournal.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(await screen.findByTestId("ledger-skeleton")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByTestId("four-pillars")).toBeNull();
  });

  it("says an empty month is empty, with the opening carried to the closing", async () => {
    mockedJournal.mockResolvedValue({
      data: { ...JOURNAL, received: 0, disbursed: 0, closing: 18420, record_count: 0, soul_count: 0, count: 0, results: [], categories: [] },
    });
    renderPage();
    expect(await screen.findByText("本期没有流水")).toBeInTheDocument();
    expect(screen.getByText("2026-06 尚无功过登记;旧管 = 实在 = +18,420。")).toBeInTheDocument();
    expect(screen.queryByTestId("ledger-journal")).toBeNull();
  });

  it("VIEWER under a search: the empty sentence says the opening is withheld, not 0 (P-02)", async () => {
    mockedJournal.mockResolvedValue({
      data: { ...JOURNAL, opening: null, received: null, disbursed: null, closing: null, record_count: 0, soul_count: 0, count: 0, results: [], categories: [] },
    });
    renderPage();
    expect(await screen.findByText("本期没有流水")).toBeInTheDocument();
    expect(screen.getByText("2026-06 尚无功过登记;旧管 = 实在 = 余额未提供 — 本角色不可见。")).toBeInTheDocument();
    expect(screen.queryByText(/旧管 = 实在 = 0/)).toBeNull();
  });

  it("says a failure is a failure, with a retry, and draws no pillars", async () => {
    mockedJournal.mockRejectedValue(new Error("500"));
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("功过总账加载失败");
    expect(screen.queryByTestId("four-pillars")).toBeNull();
  });

  // Design E 组. The body is apps/ledger/views.py's, byte for byte in shape:
  // test_ledger_journal.py pins ("month_too_large", "all").
  const refused = (status: number, data: Record<string, string>) =>
    new AxiosError("refused", "ERR_BAD_REQUEST", undefined, undefined, {
      status, data, statusText: "", headers: {}, config: { headers: new AxiosHeaders() },
    } as never);

  it("over the whole-month cap: its own sentence, no retry, no half a ledger", async () => {
    mockedJournal.mockRejectedValue(refused(400, { code: "month_too_large", field: "all" }));
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("本月记录过多，请缩小筛选");
    expect(alert).not.toHaveTextContent("功过总账加载失败");
    expect(within(alert).queryByRole("button")).toBeNull();
    expect(screen.queryByTestId("four-pillars")).toBeNull();
  });

  it("any other 400 is still the plain failure, with its retry", async () => {
    mockedJournal.mockRejectedValue(refused(400, { code: "invalid_parameter", field: "month" }));
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("功过总账加载失败");
    expect(alert).not.toHaveTextContent("本月记录过多");
  });

  it("does not call the endpoint when there is no user", () => {
    mockUser = null;
    renderPage();
    expect(mockedJournal).not.toHaveBeenCalled();
  });
});

describe("搜索与导出:同一组筛选", () => {
  it("sends 灵魂姓名或 ID as `search` on the same request that carries the pillars, back to page 1", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    renderPage();
    await screen.findByTestId("four-pillars");
    fireEvent.change(screen.getByRole("searchbox", { name: "灵魂姓名或 ID" }), { target: { value: " 沈青梧 " } });
    await waitFor(() =>
      expect(mockedJournal).toHaveBeenLastCalledWith({ month: currentMonth(), search: "沈青梧" })
    );
  });

  it("exports the month with the filters on screen — and without the page", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    mockedExport.mockResolvedValue({ data: "csv" });
    renderPage();
    await screen.findByTestId("four-pillars");
    fireEvent.change(screen.getByRole("searchbox", { name: "灵魂姓名或 ID" }), { target: { value: "周" } });
    await waitFor(() => expect(mockedJournal).toHaveBeenLastCalledWith(expect.objectContaining({ search: "周" })));
    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
    await waitFor(() => expect(mockedSave).toHaveBeenCalledWith("csv", `ledger_journal_${currentMonth()}.csv`));
    expect(mockedExport).toHaveBeenCalledWith({ month: currentMonth(), search: "周" });
  });

  it("no export button without ledger.export (its own code since 2026-10-29), the journal still reads", async () => {
    mockUser = { id: 1, role: "VIEWER", permissions: ["ledger.read"] };
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    renderPage();
    await screen.findByTestId("four-pillars");
    expect(screen.queryByRole("button", { name: "导出 CSV" })).toBeNull();
  });

  it("says so when the export fails, and saves nothing", async () => {
    mockedJournal.mockResolvedValue({ data: JOURNAL });
    mockedExport.mockRejectedValue(new Error("boom"));
    renderPage();
    await screen.findByTestId("four-pillars");
    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
    await waitFor(() => expect(mockedExport).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: "导出 CSV" })).not.toBeDisabled());
    expect(mockedSave).not.toHaveBeenCalled();
  });
});

// ── 记住的筛选(2026-10-15) ─────────────────────────────────────────

describe("remembered filters", () => {
  const KEY = "soulledger.ledger.filters";
  const civChip = () => screen.getByRole("combobox", { name: tZh("souls.filter_civilization") }) as HTMLSelectElement;
  const lastParams = () => mockedJournal.mock.calls[mockedJournal.mock.calls.length - 1][0];

  beforeEach(() => mockedJournal.mockResolvedValue({ data: JOURNAL }));

  it("a stored civilization and category come back on mount and reach the request", async () => {
    localStorage.setItem(KEY, JSON.stringify({ civilization: "EGYPTIAN", category: "CHARITY" }));
    renderPage();
    await waitFor(() => expect(lastParams()).toEqual({ month: currentMonth(), civilization: "EGYPTIAN", category: "CHARITY" }));
    expect(civChip().value).toBe("EGYPTIAN");
  });

  it("neither the month (it defaults to this month) nor the search text is stored", async () => {
    renderPage();
    await screen.findByText("周慕云");
    fireEvent.change(screen.getByRole("searchbox", { name: "灵魂姓名或 ID" }), { target: { value: "周" } });
    fireEvent.click(screen.getByRole("button", { name: tZh("ledger.journal.month_prev") }));
    fireEvent.change(civChip(), { target: { value: "CHINESE" } });
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ civilization: "CHINESE" }));
    expect(localStorage.getItem(KEY)).not.toContain("周");
    expect(localStorage.getItem(KEY)).not.toMatch(/\d{4}-\d{2}/);
  });

  it("the chip's × clears the value and removes it from storage", async () => {
    localStorage.setItem(KEY, JSON.stringify({ civilization: "EGYPTIAN" }));
    renderPage();
    await waitFor(() => expect(civChip().value).toBe("EGYPTIAN"));
    fireEvent.click(screen.getByRole("button", { name: tZh("filter.clear_one", { name: tZh("souls.filter_civilization") }) }));
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
    expect(lastParams()).toEqual({ month: currentMonth() });
  });
});
