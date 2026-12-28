/**
 * v4 概览的四张卡(第七批 S04):主卡的读数来自 hall-stats、趋势卡的十字线与提示、待经手的三类行、认领下一件;
 * 本殿文明的冥界图缩略(去 /realms 的链接,不发接口请求)。
 * 失败不说「已清空」(errorIsNotAnEmptyState 同一条约定)。
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { crossTenantJudgmentsApi, judgmentApi, judgmentAppealsApi, officerAppApi } from "@soulledger/core/api";
import { HallOverview } from "@/src/components/dashboard/HallOverview";
import { StatCard } from "@/src/components/dashboard/StatCard";
import { renderWithProviders } from "./support/render";
import { tZh } from "./support/zhBundle";
import { formatListDate } from "@soulledger/core/domain/dates";

const mockPush = jest.fn();
const mockShowToast = jest.fn();
let mockPerms: string[] = ["judgment.read", "cross_judgment.read"];
type MockUser = { id: number; username: string; display_name: string; tenant?: { code: string; civilization?: string } };
const OFFICER: MockUser = { id: 7, username: "cui", display_name: "崔判官" };
let mockUser: MockUser = OFFICER;

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@soulledger/core/api", () => ({
  judgmentApi: { hallStats: jest.fn(), list: jest.fn(), next: jest.fn(), claim: jest.fn() },
  judgmentAppealsApi: { list: jest.fn() },
  crossTenantJudgmentsApi: { list: jest.fn() },
  officerAppApi: { stats: jest.fn() },
}));
let mockViewing: object | null = null;
jest.mock("@/src/components/impersonation/useImpersonation", () => ({ useImpersonation: () => mockViewing }));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ zh: "per-call", locale: "zh-Hans", hydrated: true }));
jest.mock("@/src/contexts/TenantContext", () => require("./support/mocks").tenantMock({ user: () => mockUser }));
// 缩略图本身(compact 模式)在 UnderworldMapLayout.test 里测;这里只看概览给它什么、包在哪里。
jest.mock("@/src/components/realms/UnderworldMap", () => ({
  UnderworldMap: (p: { civilization: string; label: string; compact?: boolean }) => (
    <div data-testid="map-thumb" data-civ={p.civilization} data-label={p.label} data-compact={String(!!p.compact)} />
  ),
}));
jest.mock("@/src/contexts/ToastContext", () => ({ useToast: () => ({ showToast: mockShowToast }) }));
jest.mock("@/src/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => mockPerms.includes(p) }),
}));

const hallStats = judgmentApi.hallStats as jest.Mock;
const list = judgmentApi.list as jest.Mock;
const next = judgmentApi.next as jest.Mock;
const claim = judgmentApi.claim as jest.Mock;
const appeals = judgmentAppealsApi.list as jest.Mock;
const joint = crossTenantJudgmentsApi.list as jest.Mock;
const myStats = officerAppApi.stats as jest.Mock;
const MINE = { concluded_this_month: 5, concluded_total: 41, open_claims: 2, appeals_reviewed: 9, appeals_in_review: 1 };

const weeks = Array.from({ length: 12 }, (_, i) => ({
  week_start: `2026-${String(8 + Math.floor(i / 4)).padStart(2, "0")}-${String(1 + (i % 4) * 7).padStart(2, "0")}`,
  concluded: 20 + i,
  previous_quarter: 10 + i,
}));
const STATS = {
  timezone: "Asia/Shanghai",
  pending: 24,
  overdue: 3,
  concluded_this_month: 138,
  month_done_pct: 62,
  avg_days: 2.4,
  returned_this_month: 4,
  weeks,
};
const page = <T,>(results: T[]) => ({ data: { count: results.length, results } });

function renderIt() {
  return renderWithProviders(<HallOverview />, { i18n: false });
}

beforeEach(() => {
  jest.clearAllMocks();
  // 「从 0 滚上来」一个会话一次(`useCountUpOnce`):每条都从「本会话还没进过概览」开始。
  sessionStorage.clear();
  mockPerms = ["judgment.read", "cross_judgment.read"];
  mockUser = OFFICER;
  hallStats.mockResolvedValue({ data: STATS });
  myStats.mockResolvedValue({ data: MINE });
  mockViewing = null;
  list.mockResolvedValue(
    page([
      { id: "j1", case_number: "DY-2026-0391", deadline_remaining_seconds: 3600 },
      { id: "j2", case_number: "DY-2026-0392", deadline_remaining_seconds: 2 * 86_400 + 60 },
      { id: "j3", case_number: "DY-2026-0393", deadline_remaining_seconds: -86_400 - 60 },
    ]),
  );
  appeals.mockResolvedValue(page([{ id: "a1", soul_name: "赵小满", deadline: "2026-12-01T00:00:00Z" }]));
  joint.mockResolvedValue(page([{ id: "c1", initiating_tenant_display_name: "欧洲米诺斯庭" }]));
});

describe("主卡", () => {
  it("今日待审、过期限、本月已结、三个读数,都来自 hall-stats", async () => {
    renderIt();
    const hero = await waitFor(() => {
      const el = document.querySelector("[data-overview-hero]") as HTMLElement;
      expect(within(el).getByText("24")).toBeInTheDocument();
      return el;
    });
    expect(hero).toHaveTextContent("崔判官 · 今日待审");
    expect(hero).toHaveTextContent("件 · 其中 3 件已过期限");
    expect(hero).toHaveTextContent("本月已结 62%");
    expect(hero).toHaveTextContent("138");
    expect(hero).toHaveTextContent("2.4 日");
    expect(hero).toHaveTextContent("退回重审");
    expect(hero.querySelector("[data-done-ring]")).not.toBeNull();
  });

  it("进页:大数字是 88 的一档、看得见的那层从 0 滚到实际值;环从满偏移扫到实际;已过期限的数是金属色", async () => {
    renderIt();
    const hero = await waitFor(() => {
      const el = document.querySelector("[data-overview-hero]") as HTMLElement;
      expect(el.querySelector(".v4-roll")).not.toBeNull();
      return el;
    });
    const pending = hero.querySelector("[data-overview-pending]") as HTMLElement;
    expect(pending).toHaveClass("text-display-xl");
    // 第四十五批第七节:88 的主角数字是墨,不是文明色(文明色只在顶线、印、行程脊、焦点环)。
    expect(pending).toHaveClass("text-[oklch(var(--color-ink))]");
    expect(pending.className).not.toMatch(/main-ink/);
    // 滚动的那层不给读屏;终值在 sr-only 里,所以整格的文字仍是 24,不是 0 或某个中间值。
    const roll = pending.querySelector(".v4-roll") as HTMLElement;
    expect(roll).toHaveAttribute("aria-hidden", "true");
    expect(roll.style.getPropertyValue("--roll-n")).toBe("24");
    expect(pending).toHaveTextContent(/^24$/);
    const ring = hero.querySelector("[data-done-ring]") as SVGElement;
    expect(ring).toHaveClass("v4-ring-sweep");
    expect(Number(ring.style.getPropertyValue("--ring-c"))).toBeCloseTo(2 * Math.PI * 26, 0);
    const overdue = hero.querySelector("[data-overdue-count]") as HTMLElement;
    expect(overdue).toHaveTextContent(/^3$/);
    expect(overdue.className).toContain("--color-danger");
  });

  it("本月既没结也没待审:不写百分比,不画进度环;两个 0 写成句子,不是大号的 0(第三十批)", async () => {
    hallStats.mockResolvedValue({ data: { ...STATS, pending: 0, concluded_this_month: 0, month_done_pct: null, avg_days: null } });
    renderIt();
    const hero = await waitFor(() => {
      const el = document.querySelector("[data-overview-hero]") as HTMLElement;
      expect(el).toHaveTextContent("件 · 其中 3 件已过期限");
      return el;
    });
    expect(hero).not.toHaveTextContent("本月已结 %");
    expect(hero.querySelector("[data-done-ring]")).toBeNull();
    const pending = hero.querySelector("[data-overview-pending]") as HTMLElement;
    expect(pending).toHaveAttribute("data-zero");
    expect(pending).toHaveTextContent(tZh("overview.zero.pending"));
    expect(pending).not.toHaveClass("text-display-xl");
    expect(hero.querySelector(".v4-roll")).toBeNull();
    expect(hero).toHaveTextContent(tZh("overview.zero.concluded"));
  });

  it("没有超期:写「无超期」,不写一个金属色的 0;本月没有退回重审:写成一句话", async () => {
    hallStats.mockResolvedValue({ data: { ...STATS, overdue: 0, returned_this_month: 0 } });
    renderIt();
    const hero = await waitFor(() => {
      const el = document.querySelector("[data-overview-hero]") as HTMLElement;
      expect(el).toHaveTextContent(tZh("overview.count_unit_none"));
      return el;
    });
    expect(hero.querySelector("[data-overdue-count]")).toBeNull();
    expect(hero).toHaveTextContent(tZh("overview.zero.returned"));
  });

  it("认领下一件:别人的不认领就进不去 —— 先认领再进审判台", async () => {
    next.mockResolvedValue({ data: { judgment: { id: "j9", claimed_by: 3 } } });
    claim.mockResolvedValue({ data: {} });
    renderIt();
    fireEvent.click(await screen.findByRole("button", { name: "认领下一件" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/judgment/j9"));
    expect(claim).toHaveBeenCalledWith("j9");
  });

  it("认领下一件:已是自己的不再认领;队列空了只说一句,不跳转", async () => {
    next.mockResolvedValueOnce({ data: { judgment: { id: "j8", claimed_by: 7 } } });
    renderIt();
    fireEvent.click(await screen.findByRole("button", { name: "认领下一件" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/judgment/j8"));
    expect(claim).not.toHaveBeenCalled();

    next.mockResolvedValueOnce({ data: { judgment: null } });
    mockPush.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "认领下一件" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("队列已清空。新的案子到了会出现在这里。", "info"));
    expect(mockPush).not.toHaveBeenCalled();
  });
});

describe("从 0 滚上来:一个会话只滚一次(第六十六批)", () => {
  const heroOf = async () =>
    waitFor(() => {
      const el = document.querySelector("[data-overview-hero]") as HTMLElement;
      expect(el.querySelector("[data-done-ring]")).not.toBeNull();
      return el;
    });

  it("第二次进概览:直接是终值,不滚、环不扫;数没变的格不挂变更提示", async () => {
    const first = renderIt();
    expect((await heroOf()).querySelector(".v4-roll")).not.toBeNull();
    first.unmount();

    renderIt();
    const hero = await heroOf();
    const pending = hero.querySelector("[data-overview-pending]") as HTMLElement;
    expect(pending).toHaveTextContent(/^24$/);
    expect(hero.querySelector(".v4-roll")).toBeNull();
    expect(hero.querySelector("[data-done-ring]")).not.toHaveClass("v4-ring-sweep");
    expect(hero.querySelector(".animate-row-changed")).toBeNull();
  });

  it("会话里数变了:再进时不从 0 重滚,变了的那格挂「行变更」提示,没变的不挂", async () => {
    const first = renderIt();
    await heroOf();
    first.unmount();

    hallStats.mockResolvedValue({ data: { ...STATS, pending: 30 } });
    renderIt();
    const hero = await waitFor(() => {
      const el = document.querySelector("[data-overview-hero]") as HTMLElement;
      expect(el.querySelector("[data-overview-pending]")).toHaveTextContent(/^30$/);
      return el;
    });
    expect(hero.querySelector(".v4-roll")).toBeNull();
    await waitFor(() => expect(hero.querySelector("[data-overview-pending]")).toHaveClass("animate-row-changed"));
    expect(hero.querySelector("[data-done-ring]")).not.toHaveClass("animate-row-changed");
  });

  it("sessionStorage 读不到(隐私模式等):照第一次滚", async () => {
    const getItem = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    try {
      sessionStorage.setItem("soulledger.countup.overview", JSON.stringify({ pending: 24 }));
      renderIt();
      expect((await heroOf()).querySelector(".v4-roll")).not.toBeNull();
    } finally {
      getItem.mockRestore();
    }
  });
});

describe("KPI 条(StatCard)", () => {
  const bar = () => document.querySelector("[data-kpi-card] [aria-hidden] > div") as HTMLElement;
  const card = (value: number) => <StatCard id="ALIVE" label="在世" value={value} total={100} barClass="bg-x" isLoading={false} />;

  it("本会话第一次走条,之后直接是终值;数变了那一格挂变更提示", async () => {
    const first = renderWithProviders(card(40), { i18n: false });
    expect(bar()).toHaveClass("kpi-fill");
    await waitFor(() => expect(sessionStorage.getItem("soulledger.countup.kpi.ALIVE")).not.toBeNull());
    first.unmount();

    const again = renderWithProviders(card(40), { i18n: false });
    expect(bar()).not.toHaveClass("kpi-fill");
    expect(document.querySelector("[data-kpi]")).not.toHaveClass("animate-row-changed");
    again.rerender(card(41));
    await waitFor(() => expect(document.querySelector("[data-kpi]")).toHaveClass("animate-row-changed"));
    expect(bar()).not.toHaveClass("kpi-fill");
  });
});

describe("近 12 周结案", () => {
  it("本周与上季同期取最后一周;十字线默认停在本周,左右键移一周", async () => {
    renderIt();
    const card = await waitFor(() => {
      const el = document.querySelector("[data-overview-trend]") as HTMLElement;
      expect(el.querySelector("[data-trend-tip]")).not.toBeNull();
      return el;
    });
    expect(card).toHaveTextContent("本周31");
    expect(card).toHaveTextContent("上季同期21");
    // 第四十六批第二节:「本周已结」的数字是墨,不是文明色。
    const week = card.querySelector("[data-overview-week-concluded]") as HTMLElement;
    expect(week).toHaveTextContent(/^31$/);
    expect(week).toHaveClass("text-[oklch(var(--color-ink))]");
    expect(week.className).not.toMatch(/main-ink/);
    const tip = card.querySelector("[data-trend-tip]") as HTMLElement;
    expect(tip).toHaveTextContent(`第 12 周 · ${formatListDate(weeks[11].week_start)}`);
    expect(tip).toHaveTextContent("本季 31");
    expect(tip).toHaveTextContent("上季 21");
    fireEvent.keyDown(within(card).getByRole("slider"), { key: "ArrowLeft" });
    expect(tip).toHaveTextContent(`第 11 周 · ${formatListDate(weeks[10].week_start)}`);
    expect(tip).toHaveTextContent("本季 30");
  });

  it("本季墨 2px 实线、上季 faint 1.5px 虚线,都不读文明色(第四十七批 12)", async () => {
    renderIt();
    const current = await waitFor(() => {
      const el = document.querySelector('[data-series="current"]');
      expect(el).not.toBeNull();
      return el as SVGElement;
    });
    const previous = document.querySelector('[data-series="previous"]') as SVGElement;
    expect(current.getAttribute("stroke-dasharray")).toBeNull();
    expect(previous.getAttribute("stroke-dasharray")).toBe("4 4");
    expect(current.getAttribute("stroke-width")).toBe("2");
    expect(previous.getAttribute("stroke-width")).toBe("1.5");
    expect(current.getAttribute("style")).toContain("--color-ink)");
    expect(previous.getAttribute("style")).toContain("--color-faint-text)");
    for (const el of [current, previous]) expect(el.getAttribute("style")).not.toMatch(/main-ink|metal/);
  });
});

describe("待经手", () => {
  it("退回重审带期限;申诉右栏空着(它的 deadline 是申诉期);会审邀请写待回复", async () => {
    renderIt();
    const card = await waitFor(() => {
      const el = document.querySelector("[data-overview-todo]") as HTMLElement;
      expect(el).toHaveTextContent("退回重审 · DY-2026-0391");
      return el;
    });
    const rows = within(card).getAllByRole("link");
    expect(rows.map((r) => r.textContent)).toEqual([
      "◆退回重审 · DY-2026-0391今天到期",
      "◆退回重审 · DY-2026-03922 日后到期",
      "◆退回重审 · DY-2026-0393超 2 日",
      "◆申诉 · 赵小满",
      "◆跨域审判邀请 · 欧洲米诺斯庭待回复",
    ]);
    expect(rows[3]).toHaveAttribute("href", "/judgment/appeals/a1");
    expect(rows[4]).toHaveAttribute("href", "/cross-judgments/c1");
    // 第四十六批第二节:「◆」是墨;要强调只靠形状和位置。
    const marks = card.querySelectorAll("[data-overview-todo-mark]");
    expect(marks).toHaveLength(5);
    for (const m of Array.from(marks)) {
      expect(m).toHaveClass("text-[oklch(var(--color-ink))]");
      expect(m.className).not.toMatch(/main-ink/);
    }
  });

  it("没有会审权限不取、不画会审邀请", async () => {
    mockPerms = ["judgment.read"];
    renderIt();
    const card = await waitFor(() => {
      const el = document.querySelector("[data-overview-todo]") as HTMLElement;
      expect(el).toHaveTextContent("申诉 · 赵小满");
      return el;
    });
    expect(joint).not.toHaveBeenCalled();
    expect(card).not.toHaveTextContent("跨域审判邀请");
  });

  it("一样都没有:已清空;取失败:说加载失败,不说已清空", async () => {
    list.mockResolvedValue(page([]));
    appeals.mockResolvedValue(page([]));
    joint.mockResolvedValue(page([]));
    const { unmount } = renderIt();
    expect(await screen.findByText("已清空")).toBeInTheDocument();
    unmount();

    appeals.mockRejectedValue(new Error("boom"));
    renderIt();
    expect(await screen.findByRole("alert")).toHaveTextContent("加载失败");
    expect(screen.queryByText("已清空")).toBeNull();
  });
});

describe("冥界图缩略", () => {
  it("本殿文明的图,compact,整张是去 /realms 的链接", async () => {
    mockPerms = ["judgment.read", "realms.read"];
    mockUser = { ...OFFICER, tenant: { code: "CN_DIYU" } };
    renderIt();
    const thumb = await screen.findByTestId("map-thumb");
    expect(thumb).toHaveAttribute("data-civ", "CHINESE");
    expect(thumb).toHaveAttribute("data-compact", "true");
    expect(thumb).toHaveAttribute("data-label", "地府");
    const link = thumb.closest("a")!;
    expect(link).toHaveAttribute("href", "/realms");
    expect(link).toHaveAttribute("data-overview-map");
    // In the hero card (first screen, left of the demo tour panel), not at the foot of the right column.
    const hero = document.querySelector("[data-overview-hero]")!;
    expect(hero.contains(link)).toBe(true);
    expect(document.querySelector("[data-overview] > [data-overview-map]")).toBeNull();
    // Between the buttons and the three figures: the figures still come after it.
    const figures = hero.lastElementChild!;
    expect(link.compareDocumentPosition(figures) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("用户资料里的文明优先于租户代码前缀", async () => {
    mockPerms = ["judgment.read", "realms.read"];
    mockUser = { ...OFFICER, tenant: { code: "NEW_HALL", civilization: "GREEK" } };
    renderIt();
    expect(await screen.findByTestId("map-thumb")).toHaveAttribute("data-civ", "GREEK");
  });

  it("没有 realms.read、没有殿、认不出文明:都不画", async () => {
    mockPerms = ["judgment.read"];
    mockUser = { ...OFFICER, tenant: { code: "CN_DIYU" } };
    const { unmount } = renderIt();
    await screen.findByText("24");
    expect(screen.queryByTestId("map-thumb")).toBeNull();
    unmount();

    mockPerms = ["judgment.read", "realms.read"];
    for (const user of [OFFICER, { ...OFFICER, tenant: { code: "NEW_HALL" } }]) {
      mockUser = user;
      const r = renderIt();
      await screen.findByText("24");
      expect(screen.queryByTestId("map-thumb")).toBeNull();
      expect(document.querySelector("[data-overview-map]")).toBeNull();
      r.unmount();
    }
  });
});

describe("我的数", () => {
  const mine = () => document.querySelector("[data-overview-mine]") as HTMLElement;

  it("本人的五个数在自己的卡里,写明只数本人;主卡的本月结案标成本殿的,两个数不混", async () => {
    renderIt();
    await waitFor(() => expect(mine()).toHaveTextContent("41"));
    const card = mine();
    expect(card).toHaveTextContent("我的数");
    expect(card).toHaveTextContent("只数本人的，所有殿合在一起");
    for (const [label, n] of [["本月结案", "5"], ["累计结案", "41"], ["认领未结", "2"], ["已有结论", "9"], ["复核中", "1"]]) {
      expect(within(card).getByText(label).nextSibling).toHaveTextContent(new RegExp(`^${n}$`));
    }
    // 认领未结去案卷台(那里第一组就是我认领的)。
    expect(card.querySelector("[data-overview-mine-open]")).toHaveAttribute("href", "/desk");
    // 本殿的 138 不在我的数里;主卡里那一格叫「本殿本月结案」,不借用 App「我的数」的「本月结案」。
    expect(card).not.toHaveTextContent("138");
    const hero = document.querySelector("[data-overview-hero]") as HTMLElement;
    await waitFor(() => expect(hero).toHaveTextContent("138"));
    expect(within(hero).getByText("本殿本月结案").nextSibling).toHaveTextContent(/^138$/);
    expect(within(hero).queryByText("本月结案")).toBeNull();
    expect(hero).not.toHaveTextContent("41");
  });

  it("五个都是 0:写一句话,不画五个 0", async () => {
    myStats.mockResolvedValue({ data: { concluded_this_month: 0, concluded_total: 0, open_claims: 0, appeals_reviewed: 0, appeals_in_review: 0 } });
    renderIt();
    await waitFor(() => expect(mine()).toHaveTextContent("还没有数"));
    expect(within(mine()).queryByText("累计结案")).toBeNull();
  });

  it("取失败:说没取到并能重试,不画旧数也不说还没有数", async () => {
    myStats.mockRejectedValueOnce(new Error("x"));
    renderIt();
    await waitFor(() => expect(within(mine()).getByRole("alert")).toHaveTextContent("数没取到"));
    expect(mine()).not.toHaveTextContent("还没有数");
    fireEvent.click(within(mine()).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mine()).toHaveTextContent("41"));
    expect(myStats).toHaveBeenCalledTimes(2);
  });

  it("代看时不取、不画(接口拒代看令牌,数也不是被代看的人的)", async () => {
    mockViewing = { username: "someone" };
    renderIt();
    await waitFor(() => expect(document.querySelector("[data-overview-hero]")).toHaveTextContent("138"));
    expect(mine()).toBeNull();
    expect(myStats).not.toHaveBeenCalled();
  });
});
