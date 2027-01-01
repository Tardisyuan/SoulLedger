/**
 * app/rebirths/page.tsx —「转生登记簿」(第四十批 W-c)。
 *
 * 只发后端已有的筛选(`rebirth_form` 单值、`cycle_count`);「第几世」写「第 n → n+1 世」;
 * 行链到灵魂详情上这一次转生的锚点;没开过号的灵魂不印编号。
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import RebirthsPage from "@/app/rebirths/page";
import { tZh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  reincarnationApi: { list: jest.fn(), quota: jest.fn(), awaiting: jest.fn() },
  menusApi: {
    all: jest.fn().mockResolvedValue({ data: [] }),
    list: jest.fn().mockResolvedValue({ data: { results: [] } }),
  },
}));
const mockedApi = (jest.requireMock("@soulledger/core/api") as { reincarnationApi: { list: jest.Mock; quota: jest.Mock; awaiting: jest.Mock } }).reincarnationApi;
const mockedList = mockedApi.list;
const mockedQuota = mockedApi.quota;

let mockCiv: string | undefined;
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({
    isAdmin: false,
    tenantCode: "CN_DIYU",
    user: { role: "JUDGE", permissions: ["reincarnation.read"], tenant: mockCiv ? { code: "X", display_name: "X", civilization: mockCiv } : undefined },
  }),
}));
jest.mock("@/src/contexts/I18nContext", () => {
  const { tZh: t } = jest.requireActual("./support/zhBundle");
  return {
    useI18n: () => ({
      t,
      tf: (key: string, fallback: string) => (t(key) === key ? fallback : t(key)),
      formatDateTime: (v: string) => `dt(${v})`,
      formatDate: (v: string) => v,
      locale: "zh-Hans",
      hydrated: true,
    }),
  };
});

const row = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  soul: "soul-1",
  soul_name: "周阿满",
  soul_code: null,
  disposition: null,
  target_realm: "CN_HUMAN_HUZHOU",
  rebirth_form: "HUMAN",
  cycle_count: 3,
  previous_realm: "",
  new_identity: "",
  notes: "",
  reincarnated_at: "2026-10-16T11:20:00Z",
  ...over,
});

function renderPage() {
  return renderWithProviders(<RebirthsPage />, { i18n: false });
}

beforeEach(() => {
  mockCiv = undefined;
  mockedList.mockReset();
  mockedList.mockResolvedValue({ data: { count: 1, next: null, previous: null, results: [row()] } });
  mockedApi.awaiting.mockReset();
  mockedApi.awaiting.mockResolvedValue({ data: { count: 0, results: [] } });
  mockedQuota.mockReset();
  mockedQuota.mockResolvedValue({ data: [] });
});

describe("本月配额 (第五十一批 Q-2)", () => {
  it("每道一格,次序固定:满了的加「已满」并换 ink 框,不限的写「已办 · 不限」,0 上限算满", async () => {
    mockedQuota.mockResolvedValue({
      data: [
        { rebirth_form: "ASURA", limit: null, used: 0 },
        { rebirth_form: "ANIMAL", limit: null, used: 0 },
        { rebirth_form: "DIVINE", limit: 20, used: 20 },
        { rebirth_form: "HUMAN", limit: null, used: 412 },
        { rebirth_form: "HUNGRY_GHOST", limit: 40, used: 31, held: 2 },
        { rebirth_form: "HELL_BEING", limit: 0, used: 0 },
      ],
    });
    renderPage();
    const strip = await screen.findByTestId("rebirth-quota-strip");
    const cells = [...strip.querySelectorAll("[data-quota-cell]")];
    expect(cells.map((c) => c.getAttribute("data-quota-cell"))).toEqual(["DIVINE", "HUMAN", "ASURA", "ANIMAL", "HUNGRY_GHOST", "HELL_BEING"]);
    const cell = (form: string) => strip.querySelector(`[data-quota-cell="${form}"]`) as HTMLElement;
    expect(cell("DIVINE")).toHaveAttribute("data-full", "true");
    expect(cell("DIVINE")).toHaveTextContent(tZh("rebirths.quota.full_badge"));
    expect(cell("HELL_BEING")).toHaveAttribute("data-full", "true");
    expect(cell("HUMAN")).toHaveTextContent(tZh("rebirths.quota.used_unlimited", { used: "412" }));
    expect(cell("HUMAN")).not.toHaveAttribute("data-full");
    expect(cell("HUNGRY_GHOST")).toHaveTextContent(
      tZh("rebirths.quota.used_of", { used: "31", limit: "40" }) + tZh("rebirths.quota.held_note", { n: "2" })
    );
    expect(cell("HUMAN")).not.toHaveTextContent("待办"); // 没有占着没办的就不提
    expect(cell("HUNGRY_GHOST")).not.toHaveTextContent(tZh("rebirths.quota.full_badge"));
    // 第三十批:一个都还没办的道写成一句话,不写「0 · 不限」;0 上限的那道是「已满」,照旧写数。
    expect(cell("ASURA")).toHaveTextContent(tZh("rebirths.quota.none_unlimited"));
    expect(cell("ASURA")).not.toHaveTextContent(tZh("rebirths.quota.used_unlimited", { used: "0" }));
    expect(cell("ASURA").querySelector("[data-zero]")).not.toBeNull();
    expect(cell("HELL_BEING").querySelector("[data-zero]")).toBeNull();
  });

  it("配额没拿到时不画这一行,表格照常", async () => {
    mockedQuota.mockRejectedValue(new Error("boom"));
    renderPage();
    await screen.findByRole("link", { name: "周阿满" });
    expect(screen.queryByTestId("rebirth-quota-strip")).toBeNull();
  });
});

describe("已批准、待办转世 (走查 2026-12-30)", () => {
  const waiting = { id: "a1", soul: "soul-9", soul_name: "沈青萝", civilization: "CHINESE", desired_form: "HUMAN", proposed_form: "", needs_soup: true, soup_taken_at: null, decided_at: "2026-12-01T00:00:00Z" };

  it("列出灵魂、是否已饮汤,链到灵魂页去办;提请改道还没回话的写明在等", async () => {
    mockedApi.awaiting.mockResolvedValue({ data: { count: 2, results: [
      waiting,
      { ...waiting, id: "a2", soul: "soul-10", soul_name: "吕西斯", needs_soup: false, proposed_form: "ANIMAL" },
    ] } });
    renderPage();
    const section = await screen.findByTestId("rebirths-awaiting");
    expect(within(section).getByRole("link", { name: "沈青萝" })).toHaveAttribute("href", "/souls/soul-9");
    const [first, second] = within(section).getAllByRole("listitem");
    expect(within(first).getByTestId("awaiting-soup")).toHaveTextContent(tZh("mengpoSoup.not_taken"));
    expect(within(second).queryByTestId("awaiting-soup")).toBeNull();
    expect(within(second).getByTestId("awaiting-consent")).toHaveTextContent(
      tZh("reincarnation.propose.waiting", { form: tZh("reincarnation.forms.ANIMAL") }),
    );
    expect(within(first).queryByTestId("awaiting-consent")).toBeNull();
  });

  it("占着名额的写明几号前办;过了期写已超期", async () => {
    mockedApi.awaiting.mockResolvedValue({ data: { count: 2, results: [
      { ...waiting, seat_held_until: "2020-01-08T00:00:00Z" },
      { ...waiting, id: "a2", seat_held_until: "2999-01-08T00:00:00Z" },
    ] } });
    renderPage();
    const [late, due] = within(await screen.findByTestId("rebirths-awaiting")).getAllByTestId("awaiting-seat");
    expect(late).toHaveTextContent("已超期");
    expect(due).not.toHaveTextContent("已超期");
  });

  it("没有人在等就不画这一栏", async () => {
    renderPage();
    await screen.findByRole("link", { name: "周阿满" });
    await waitFor(() => expect(mockedApi.awaiting).toHaveBeenCalled());
    expect(screen.queryByTestId("rebirths-awaiting")).toBeNull();
  });
});

describe("转生登记簿", () => {
  it("一行:名字链到这一次转生的锚点,第几世写成 3 → 4,形态是译名", async () => {
    renderPage();
    const link = await screen.findByRole("link", { name: "周阿满" });
    expect(link).toHaveAttribute("href", "/souls/soul-1#reincarnation-r1");
    expect(screen.getByText(tZh("rebirths.life_value", { from: "3", to: "4" }))).toBeInTheDocument();
    expect(screen.getByText(tZh("reincarnation.forms.HUMAN"), { selector: "td, td *" })).toBeInTheDocument(); // 筛选下拉里也有这个词
    expect(screen.queryByText("HUMAN")).toBeNull();
    expect(screen.getByText(tZh("rebirths.total", { n: "1" }))).toBeInTheDocument();
    expect(mockedList).toHaveBeenCalledWith({ page: "1" });
  });

  it("界域写译名,没有译名才写代码;从前跨文明转生的写投生到哪殿", async () => {
    mockedList.mockResolvedValue({ data: { count: 2, next: null, previous: null, results: [
      row({ target_realm: "DY_COURT_02_CHUJIANG", target_realm_name: "第二殿" }),
      row({ id: "r2", soul_name: "吕西斯", target_realm: "GR_LETHE", target_realm_name: null, to_hall: { code: "GR_HADES", display_name: "Hades" } }),
    ] } });
    renderPage();
    expect(await screen.findByText("第二殿")).toBeInTheDocument();
    expect(screen.queryByText(/DY_COURT_02/)).toBeNull();
    expect(screen.getByText(/GR_LETHE/)).toHaveTextContent(tZh("rebirths.to_hall", { hall: tZh("organization.halls.GREEK") }));
  });

  it("有编号才印编号", async () => {
    mockedList.mockResolvedValue({ data: { count: 1, next: null, previous: null, results: [row({ soul_code: "S01703320" })] } });
    renderPage();
    await screen.findByRole("link", { name: "周阿满" });
    expect(screen.getByText(/S0/)).toBeInTheDocument();
  });

  it("筛选只发 rebirth_form 与 cycle_count;不是正整数的第几世不发", async () => {
    renderPage();
    await screen.findByRole("link", { name: "周阿满" });
    fireEvent.change(screen.getByRole("combobox", { name: tZh("rebirths.col_form") }), { target: { value: "ANIMAL" } });
    await waitFor(() => expect(mockedList).toHaveBeenLastCalledWith({ page: "1", rebirth_form: "ANIMAL" }));
    fireEvent.change(screen.getByTestId("rebirths-life"), { target: { value: "0" } });
    await waitFor(() => expect(mockedList).toHaveBeenLastCalledWith({ page: "1", rebirth_form: "ANIMAL" }));
    fireEvent.change(screen.getByTestId("rebirths-life"), { target: { value: "3" } });
    await waitFor(() =>
      expect(mockedList).toHaveBeenLastCalledWith({ page: "1", rebirth_form: "ANIMAL", cycle_count: "3" }),
    );
  });

  it("形态筛选有「六道之外」(OTHER,旧记录),选它发 rebirth_form=OTHER", async () => {
    renderPage();
    await screen.findByRole("link", { name: "周阿满" });
    const select = screen.getByRole("combobox", { name: tZh("rebirths.col_form") });
    expect(within(select).getByRole("option", { name: tZh("reincarnation.forms.OTHER") })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "OTHER" } });
    await waitFor(() => expect(mockedList).toHaveBeenLastCalledWith({ page: "1", rebirth_form: "OTHER" }));
  });

  it("没有记录时说还没有", async () => {
    mockedList.mockResolvedValue({ data: { count: 0, next: null, previous: null, results: [] } });
    renderPage();
    expect(await screen.findByText(tZh("rebirths.empty"))).toBeInTheDocument();
  });
});

describe("按文明(v4 第八批第 7 条)", () => {
  it.each([["EUROPEAN", "欧洲"], ["EGYPTIAN", "埃及"]])("%s:直接打开链接看到「没有转世」的说明,不发请求", async (civ, name) => {
    mockCiv = civ;
    renderPage();
    const note = screen.getByTestId("rebirths-not-applicable");
    expect(note).toHaveTextContent(tZh("rebirths.not_applicable.title", { civ: name }));
    expect(note).toHaveTextContent(tZh("rebirths.not_applicable.body"));
    expect(within(note).getByRole("link", { name: tZh("rebirths.not_applicable.back") })).toHaveAttribute("href", "/dashboard");
    // Absence: no register, no quota, no request.
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByTestId("rebirth-quota-strip")).toBeNull();
    expect(mockedList).not.toHaveBeenCalled();
    expect(mockedQuota).not.toHaveBeenCalled();
  });

  it("希腊:没有形态筛选、没有形态一栏;配额条只有「自择一生」一格", async () => {
    mockCiv = "GREEK";
    mockedQuota.mockResolvedValue({ data: [{ rebirth_form: "OTHER", limit: 3, used: 3 }] });
    renderPage();
    expect(await screen.findByText("周阿满")).toBeInTheDocument();
    const cells = (await screen.findByTestId("rebirth-quota-strip")).querySelectorAll("[data-quota-cell]");
    expect(cells).toHaveLength(1);
    expect(cells[0]).toHaveTextContent(tZh("reincarnation.forms_by_civ.gr.OTHER"));
    expect(cells[0]).toHaveAttribute("data-full", "true");
    expect(screen.queryByRole("columnheader", { name: tZh("rebirths.col_form") })).toBeNull();
    expect(screen.queryByText(tZh("reincarnation.forms.HUMAN"))).toBeNull();
    expect(screen.queryByText(tZh("rebirths.all_forms"))).toBeNull();
    // Presence: the register itself is still there.
    expect(screen.getByRole("columnheader", { name: tZh("rebirths.col_soul") })).toBeInTheDocument();
  });

  it("地府照旧:六道配额条与形态一栏都在", async () => {
    mockCiv = "CHINESE";
    renderPage();
    expect(await screen.findByText(tZh("reincarnation.forms.HUMAN"))).toBeInTheDocument();
    expect(mockedQuota).toHaveBeenCalled();
  });
});
