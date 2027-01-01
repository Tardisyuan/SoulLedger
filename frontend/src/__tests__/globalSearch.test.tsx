/**
 * 全局搜索(规范 v3 A8,docs/design-handoff/v3-pages/A8-search.md,在 archive/docs 分支)。
 *
 * - 六类顺序写死:案件 → 灵魂 → 律条 → 官员(只给能管用户的人)→ 殿(只给打得开殿司管理的人)→ 页面;
 * - 某类 403 整类不出现、也不提示;其它失败只这一类显示「! 加载失败 · 其余几类不受影响 · 重试」,别的照常;
 * - 完整案号那一条排第一、标「案号完全一致」并默认选中 —— 不自动跳;
 * - ↑↓ 跨类连续移动、到头不循环;↵ 打开,⌘↵ 新标签页;Esc 关闭、焦点回到入口;
 * - 没输入时列最近打开的(按用户存在本地);没有记录只有提示行;
 * - 防抖 200ms;每类各自返回各自显示(慢的那类还是骨架,快的已经出结果);
 * - 命中字 600 + 下划线,不用颜色。
 * - v4(第七批 S02):最上面一组「指令」—— 页面经 useShellCommands 登记的,输入时按文字筛;↵ 执行、不跳页;
 *   Tab 换一类;有判决类指令时底栏写「判决类指令只对当前这一件生效」。
 */
import { useMemo } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GlobalSearch } from "@/src/components/layout/GlobalSearch";
import { useShellCommands } from "@/src/lib/shellCommands";
import type { SidebarMenu } from "@/src/hooks/useSidebarMenus";
import { mockShowToast } from "./support/mocks";
import { tZh } from "./support/zhBundle";

jest.mock("@soulledger/core/api", () => ({
  judgmentApi: { list: jest.fn(), statutes: jest.fn() },
  soulsApi: { list: jest.fn() },
  usersApi: { list: jest.fn() },
  tenantsApi: { list: jest.fn() },
}));
const { judgmentApi, soulsApi, usersApi, tenantsApi } = jest.requireMock("@soulledger/core/api") as Record<string, Record<string, jest.Mock>>;

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
let mockUser: { id: number; role?: string; permissions?: string[] } | null = { id: 7, role: "ADMIN" };
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));
jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, zh: "stable", locale: "zh-Hans", formatDate: String, formatDateTime: String, hydrated: true }));

const page = <T,>(results: T[], count = results.length) => ({ data: { count, next: null, previous: null, results } });
const judgment = (id: string, caseNumber: string, soulName: string) => ({
  id, case_number: caseNumber, soul: `s-${id}`, soul_name: soulName, civilization: "CHINESE", court: "第五殿", verdict: null,
});
const soul = (id: string, name: string) => ({
  id, name, civilization: "CHINESE", current_state: "ALIVE", birth_date: null, death_date: null, date_problems: [],
});
const statute = (id: string, title: string, text: string) => ({
  id, code: `CN-${id}`, civilization: "CHINESE", corpus: "YULI", ordinal: 1, polarity: "DEMERIT", payload_json: {},
  display_title: title, display_text: text,
});
const MENUS = [
  { id: 1, name: "灵魂业务", path: "", menu_type: "DIRECTORY", children: [{ id: 2, name: "灵魂管理", path: "/souls", menu_type: "MENU" }] },
  { id: 3, name: "审计日志", path: "/audit", menu_type: "MENU" },
] as unknown as SidebarMenu[];

const forbidden = () => Promise.reject({ response: { status: 403 } });
const broken = () => Promise.reject({ response: { status: 500 } });

function deferred<T>() {
  let resolve!: (_value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function renderSearch() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <GlobalSearch menus={MENUS} />
    </QueryClientProvider>
  );
  const view = render(tree());
  return { ...view, rerender: () => view.rerender(tree()) };
}

const input = () => screen.getByRole("combobox");
const groups = () => Array.from(document.querySelectorAll("[data-search-group]")).map((g) => g.getAttribute("data-search-group"));
const options = () => screen.queryAllByRole("option");
const selected = () => options().find((o) => o.getAttribute("aria-selected") === "true");

async function open() {
  fireEvent.click(screen.getByTestId("global-search-entry"));
  await screen.findByRole("combobox");
}
async function search(text: string) {
  fireEvent.change(input(), { target: { value: text } });
}

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  mockUser = { id: 7, role: "ADMIN" };
  usersApi.list.mockImplementation(async () => page([]));
  tenantsApi.list.mockImplementation(async () => page([]));
  judgmentApi.list.mockImplementation(async () => page([judgment("j1", "CN-2026-0001", "沈魂")]));
  soulsApi.list.mockImplementation(async () => page([soul("s1", "沈魂")]));
  judgmentApi.statutes.mockImplementation(async () => page([statute("t1", "魂之律", "凡魂过奈何桥者,先饮孟婆汤。")]));
});

describe("全局搜索", () => {
  it("四类按 案件 → 灵魂 → 律条 → 页面 的固定顺序出现;每类走自己列表接口的 ?search=", async () => {
    renderSearch();
    await open();
    await search("魂");
    await waitFor(() => expect(options()).toHaveLength(4));
    expect(groups()).toEqual(["judgment", "soul", "statute", "page"]);
    expect(options().map((o) => o.getAttribute("data-option-key"))).toEqual(["judgment:j1", "soul:s1", "statute:t1", "page:2"]);
    expect(judgmentApi.list).toHaveBeenCalledWith({ search: "魂" });
    expect(soulsApi.list).toHaveBeenCalledWith({ search: "魂" });
    expect(judgmentApi.statutes).toHaveBeenCalledWith({ search: "魂" });
    // 页面从菜单里筛:目录本身不是页面,不出现;不匹配的「审计日志」也不出现。
    const pages = (document.querySelector('[data-search-group="page"]') as HTMLElement).textContent;
    expect(pages).toContain("灵魂管理 · /souls");
    expect(pages).not.toContain("灵魂业务");
    expect(pages).not.toContain("/audit");
  });

  it("能管用户的人搜得到官员,打开落在用户页那一行;不能管用户的人不发这个请求", async () => {
    usersApi.list.mockImplementation(async () => page([{ id: 9, username: "lu_pan", role: "JUDGE", tenant: null }]));
    const view = renderSearch();
    await open();
    await search("lu");
    const hit = await waitFor(() => {
      const el = options().find((o) => o.getAttribute("data-option-key") === "user:9");
      if (!el) throw new Error("no officer yet");
      return el;
    });
    expect(hit.textContent).toContain(tZh("users.roles.JUDGE"));
    fireEvent.mouseDown(hit, { button: 0 });
    expect(mockPush).toHaveBeenCalledWith("/users?username=lu_pan");
    view.unmount();

    usersApi.list.mockClear();
    mockUser = { id: 8, role: "JUDGE", permissions: ["judgment.read", "soul.read"] };
    renderSearch();
    await open();
    await search("lu");
    await waitFor(() => expect(soulsApi.list).toHaveBeenLastCalledWith({ search: "lu" }));
    expect(usersApi.list).not.toHaveBeenCalled();
  });

  it("管理员按名称或代号搜得到殿,打开落在殿司管理那一行;不是管理员的不发这个请求", async () => {
    tenantsApi.list.mockImplementation(async () => page([
      { id: 1, code: "CN_W5", display_name: "走查五殿", hall_name: "走查五殿", civilization: "CHINESE", is_active: false },
      { id: 2, code: "GR_W5", display_name: "五组希腊殿", hall_name: "五组希腊殿", civilization: "GREEK", is_active: true },
    ]));
    const view = renderSearch();
    await open();
    await search("走查");
    const hit = await waitFor(() => {
      const found = options().find((o) => o.getAttribute("data-option-key") === "hall:CN_W5");
      if (!found) throw new Error("hall not listed yet");
      return found;
    });
    expect(hit.textContent).toContain("CN_W5");
    expect(hit.textContent).toContain(tZh("tenants.inactive"));
    expect(options().some((o) => o.getAttribute("data-option-key") === "hall:GR_W5")).toBe(false);
    fireEvent.mouseDown(hit, { button: 0 });
    expect(mockPush).toHaveBeenCalledWith("/tenants?hall=CN_W5");
    view.unmount();

    tenantsApi.list.mockClear();
    mockUser = { id: 8, role: "JUDGE", permissions: ["judgment.read", "soul.read"] };
    renderSearch();
    await open();
    await search("走查");
    await waitFor(() => expect(groups()).toContain("soul"));
    expect(tenantsApi.list).not.toHaveBeenCalled();
    expect(groups()).not.toContain("hall");
  });

  it("某类 403:整类不出现,也没有失败行", async () => {
    soulsApi.list.mockImplementation(forbidden);
    renderSearch();
    await open();
    await search("魂");
    await waitFor(() => expect(groups()).toEqual(["judgment", "statute", "page"]));
    expect(screen.queryByTestId("search-group-error")).toBeNull();
    expect(screen.queryByText(tZh("search.group_souls"))).toBeNull();
  });

  // rbac-web L-6:不持码的那几类根本不发(此前每次搜索白发两条 403,再靠 403 藏起来)。
  it("不持 judgment.read:案件与律条不发请求、不出现;持 soul.read 的灵魂照常", async () => {
    mockUser = { id: 7, role: "GUARDIAN", permissions: ["soul.read"] };
    renderSearch();
    await open();
    await search("魂");
    await waitFor(() => expect(soulsApi.list).toHaveBeenCalledWith({ search: "魂" }));
    await waitFor(() => expect(groups()).toEqual(["soul", "page"]));
    expect(judgmentApi.list).not.toHaveBeenCalled();
    expect(judgmentApi.statutes).not.toHaveBeenCalled();
  });

  it("某类失败:只这一类显示「! 加载失败」与重试,其余几类照常;重试成功后换成结果", async () => {
    judgmentApi.statutes.mockImplementationOnce(broken);
    renderSearch();
    await open();
    await search("魂");
    const failed = await screen.findByTestId("search-group-error");
    expect(failed.closest("[data-search-group]")?.getAttribute("data-search-group")).toBe("statute");
    expect(within(failed).getByText(`! ${tZh("search.load_failed")}`)).toBeTruthy();
    expect(within(failed).getByText(tZh("search.others_unaffected"))).toBeTruthy();
    expect(groups()).toEqual(["judgment", "soul", "statute", "page"]);
    expect(options().map((o) => o.getAttribute("data-option-key"))).toEqual(["judgment:j1", "soul:s1", "page:2"]);

    fireEvent.click(within(failed).getByRole("button", { name: tZh("common.retry") }));
    await waitFor(() => expect(screen.queryByTestId("search-group-error")).toBeNull());
    expect(judgmentApi.statutes).toHaveBeenCalledTimes(2);
    expect(options().map((o) => o.getAttribute("data-option-key"))).toContain("statute:t1");
  });

  it("完整案号:那一条排第一、标「案号完全一致」并默认选中,不自动跳", async () => {
    judgmentApi.list.mockImplementation(async () =>
      page([judgment("j9", "CN-2026-0099", "CN-2026-0042 的同名者"), judgment("j42", "CN-2026-0042", "陆晚晴")])
    );
    renderSearch();
    await open();
    await search("cn-2026-0042");
    await waitFor(() => expect(selected()?.getAttribute("data-option-key")).toBe("judgment:j42"));
    expect(options()[0].getAttribute("data-option-key")).toBe("judgment:j42");
    expect(within(options()[0]).getByTestId("search-exact-case").textContent).toBe(tZh("search.exact_case"));
    // 只有那一条带标;另一条没有。
    expect(screen.getAllByTestId("search-exact-case")).toHaveLength(1);
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0].id);
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("键盘:第一条默认选中;↑↓ 跨类连续移动、到头不循环;↵ 打开;⌘↵ / Ctrl↵ 新标签页", async () => {
    const openSpy = jest.spyOn(window, "open").mockImplementation(() => null);
    renderSearch();
    await open();
    await search("魂");
    await waitFor(() => expect(options()).toHaveLength(4));
    const keys = () => selected()?.getAttribute("data-option-key");
    expect(keys()).toBe("judgment:j1");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(keys()).toBe("judgment:j1");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(keys()).toBe("soul:s1");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(keys()).toBe("page:2");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(keys()).toBe("page:2");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(keys()).toBe("statute:t1");

    fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
    expect(openSpy).toHaveBeenCalledWith("/corpus?article=t1", "_blank", "noopener,noreferrer");
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(openSpy).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(input(), { key: "ArrowUp" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mockPush).toHaveBeenCalledWith("/souls/s1");
    openSpy.mockRestore();
  });

  it("断网:↵ 与点选都不跳,说一句,面板与输入都留着、不记进最近打开;联网后再按一次就打开", async () => {
    const online = (on: boolean) => Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => on });
    renderSearch();
    await open();
    await search("魂");
    await waitFor(() => expect(options()).toHaveLength(4));
    try {
      online(false);
      fireEvent.keyDown(input(), { key: "Enter" });
      fireEvent.mouseDown(options()[1]);
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockShowToast).toHaveBeenCalledTimes(2);
      expect(mockShowToast).toHaveBeenCalledWith(tZh("connection.offline_link"), "info");
      expect(input()).toHaveValue("魂");
      expect(JSON.stringify({ ...window.localStorage })).not.toContain("/judgment/j1");
    } finally {
      online(true);
    }
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mockPush).toHaveBeenCalledWith("/judgment/j1");
  });

  it("最近打开:没输入时列出(按用户存),带类型;没有记录只显示提示行", async () => {
    const view = renderSearch();
    await open();
    expect(options()).toHaveLength(0);
    expect(screen.getByText(tZh("search.hint", { example: "CN-2026-0042" }))).toBeTruthy();
    expect(screen.queryByText(tZh("search.group_recent"))).toBeNull();

    await search("魂");
    await waitFor(() => expect(options()).toHaveLength(4));
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mockPush).toHaveBeenCalledWith("/souls/s1");
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());

    await open();
    expect(screen.getByText(tZh("search.group_recent"))).toBeTruthy();
    expect(options().map((o) => o.getAttribute("data-option-key"))).toEqual(["recent:soul:s1"]);
    expect(within(options()[0]).getByText(tZh("search.group_souls"))).toBeTruthy();
    expect(screen.getByText(tZh("search.hint", { example: "CN-2026-0042" }))).toBeTruthy();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mockPush).toHaveBeenLastCalledWith("/souls/s1");

    // 别的用户看不到这一条。
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    mockUser = { id: 8, role: "ADMIN" };
    view.rerender();
    await open();
    expect(options()).toHaveLength(0);
  });

  it("防抖 200ms;每类各自返回各自显示 —— 慢的那类还是骨架,快的已经出结果", async () => {
    jest.useFakeTimers();
    try {
      const slowSouls = deferred<ReturnType<typeof page>>();
      soulsApi.list.mockImplementation(() => slowSouls.promise);
      renderSearch();
      await open();
      await search("魂");
      act(() => { jest.advanceTimersByTime(199); });
      expect(judgmentApi.list).not.toHaveBeenCalled();
      act(() => { jest.advanceTimersByTime(1); });
      await waitFor(() => expect(options().map((o) => o.getAttribute("data-option-key"))).toContain("judgment:j1"));
      expect(judgmentApi.list).toHaveBeenCalledTimes(1);
      const soulGroup = document.querySelector('[data-search-group="soul"]') as HTMLElement;
      expect(within(soulGroup).getAllByTestId("search-skeleton")).toHaveLength(3);
      expect(within(document.querySelector('[data-search-group="judgment"]') as HTMLElement).queryByTestId("search-skeleton")).toBeNull();

      await act(async () => { slowSouls.resolve(page([soul("s1", "沈魂")])); });
      await waitFor(() => expect(screen.queryAllByTestId("search-skeleton")).toHaveLength(0));
      expect(options().map((o) => o.getAttribute("data-option-key"))).toContain("soul:s1");
    } finally {
      jest.useRealTimers();
    }
  });

  it("之后的搜索保留上一次的结果,只出 2px 进度条,不回到骨架", async () => {
    renderSearch();
    await open();
    await search("魂");
    await waitFor(() => expect(options()).toHaveLength(4));
    const slow = deferred<ReturnType<typeof page>>();
    judgmentApi.list.mockImplementation(() => slow.promise);
    await search("沈魂");
    // 防抖之后、请求还在路上的那一段 —— 不是防抖期间。
    await waitFor(() => expect(judgmentApi.list).toHaveBeenCalledWith({ search: "沈魂" }));
    expect(screen.getByTestId("search-progress")).toBeTruthy();
    expect(options().map((o) => o.getAttribute("data-option-key"))).toContain("judgment:j1");
    expect(screen.queryAllByTestId("search-skeleton")).toHaveLength(0);
    await act(async () => { slow.resolve(page([judgment("j1", "CN-2026-0001", "沈魂")])); });
    await waitFor(() => expect(screen.queryByTestId("search-progress")).toBeNull());
  });

  it("Esc 关闭,焦点回到入口按钮;⌘K 打开且焦点在输入框", async () => {
    renderSearch();
    const entry = screen.getByTestId("global-search-entry");
    fireEvent.click(entry);
    await waitFor(() => expect(document.activeElement).toBe(input()));
    fireEvent.keyDown(input(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(entry));

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() => expect(document.activeElement).toBe(input()));
  });

  it("命中字:600 + 下划线,不用颜色", async () => {
    renderSearch();
    await open();
    await search("魂");
    await waitFor(() => expect(options()).toHaveLength(4));
    const hits = Array.from(document.querySelectorAll("[data-search-hit]"));
    expect(hits.length).toBeGreaterThan(3);
    for (const hit of hits) {
      expect(hit.textContent).toBe("魂");
      expect(hit.classList).toContain("font-semibold");
      expect(hit.classList).toContain("underline");
      expect(Array.from(hit.classList).filter((c) => /^(text|bg|decoration)-\[|^(text|bg)-(accent|danger|ink|status)/.test(c))).toEqual([]);
      expect(hit.tagName).not.toBe("MARK");
    }
  });

  it("没有结果:衬线标题「没有找到「…」」和一行说明;读屏播报各类条数", async () => {
    judgmentApi.list.mockImplementation(async () => page([]));
    soulsApi.list.mockImplementation(async () => page([]));
    judgmentApi.statutes.mockImplementation(async () => page([]));
    renderSearch();
    await open();
    await search("无此人");
    const empty = await screen.findByTestId("search-no-results");
    expect(within(empty).getByText(tZh("search.no_results_title", { q: "无此人" })).className).toContain("font-title");
    expect(screen.getByRole("status").textContent).toBe(
      ["search.group_judgments", "search.group_souls", "search.group_statutes", "search.group_users", "search.group_halls", "search.group_pages"]
        .map((g) => tZh("search.announce_group", { group: tZh(g), n: "0" }))
        .join(" · ")
    );
  });

  it("超过 5 条:只列 5 条,组尾「查看全部 N 个灵魂 →」带 ?q= 跳列表页", async () => {
    soulsApi.list.mockImplementation(async () => page(Array.from({ length: 5 }, (_, i) => soul(`s${i}`, `魂${i}`)), 12));
    renderSearch();
    await open();
    await search("魂");
    const viewAll = await screen.findByText(tZh("search.view_all_souls", { n: "12" }));
    const soulGroup = within(document.querySelector('[data-search-group="soul"]') as HTMLElement);
    expect(soulGroup.getAllByRole("option")).toHaveLength(6);
    expect(soulGroup.getByText(tZh("search.count_more", { shown: "5", n: "12" }))).toBeTruthy();
    fireEvent.mouseDown(viewAll.closest('[role="option"]') as HTMLElement, { button: 0 });
    expect(mockPush).toHaveBeenCalledWith("/souls?q=%E9%AD%82");
    // 「查看全部」不进最近打开。
    expect(window.localStorage.getItem("soulledger.search.recent.7")).toBeNull();
  });
});

describe("v4 命令面板:指令", () => {
  function PassCommand({ run }: { run: () => void }) {
    const commands = useMemo(() => [{ id: "pass", label: "通过 · 沈魂", hint: "CN-2026-0001 · 落印即定，不能撤回", verdict: true, run }], [run]);
    useShellCommands(commands);
    return null;
  }

  it("页面登记的指令排在最上;↵ 执行、不跳页、不进最近打开;底栏说明判决只对当前这一件", async () => {
    const run = jest.fn();
    render(<PassCommand run={run} />);
    renderSearch();
    await open();
    expect(input()).toHaveAttribute("placeholder", tZh("cmdk.placeholder"));
    await search("通过");
    await waitFor(() => expect(options()[0]?.getAttribute("data-option-key")).toBe("command:pass"));
    expect(groups()[0]).toBe("command");
    expect(screen.getByText(tZh("cmdk.verdict_scope"))).toBeTruthy();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    expect(window.localStorage.getItem("soulledger.search.recent.7")).toBeNull();
  });

  it("Tab 跳到下一类的第一条,Shift+Tab 回来", async () => {
    render(<PassCommand run={jest.fn()} />);
    renderSearch();
    await open();
    await search("通过");
    // 等的是**结果行**,不是组标题:组标题在骨架(loading)时就画了,那时只有「指令」一组有可跳的行,
    // Tab 按设计不拦(只有一组时焦点照常走)—— 第一次写这条时等的是 groups(),于是在骨架上按了 Tab。
    await waitFor(() =>
      expect(options().map((o) => o.getAttribute("data-option-key"))).toEqual(["command:pass", "judgment:j1", "soul:s1", "statute:t1"]),
    );
    expect(groups()).toEqual(["command", "judgment", "soul", "statute"]);
    expect(selected()?.getAttribute("data-option-key")).toBe("command:pass");
    fireEvent.keyDown(input(), { key: "Tab" });
    expect(selected()?.getAttribute("data-option-key")).toBe("judgment:j1");
    fireEvent.keyDown(input(), { key: "Tab", shiftKey: true });
    expect(selected()?.getAttribute("data-option-key")).toBe("command:pass");
  });

  it("没登记、也不匹配时没有「指令」这一组(断言不在场)", async () => {
    renderSearch();
    await open();
    await search("魂");
    await waitFor(() => expect(options()).toHaveLength(4));
    expect(groups()).not.toContain("command");
    expect(screen.queryByText(tZh("cmdk.verdict_scope"))).toBeNull();
  });
});
