/**
 * 案卷台(Design 第三十批 第 2 步):摞的规则(来源、分组、概览行、来源 chip、J / K)与键盘。
 * 键盘是这张台的界面本身,所以按界面测:J / K 挪当前行、↵ 打开卷宗、/ 进搜索、打字时不接。
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Judgment } from "@soulledger/core/api/judgment";
import { judgmentApi } from "@soulledger/core/api/judgment";
import { dossiersApi } from "@soulledger/core/api/dossiers";
import { CaseDesk } from "@/src/components/desk/CaseDesk";
import { deadlineText, deskTag, heldBeforeClaim, matchesSearch, onDeskCount, overviewParts, sourceChips, sourceLabel, sourceOf, step, zongbuCivilizations } from "@/src/components/desk/deskRules";
import { renderWithProviders } from "./support/render";

const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();
const mockShowToast = jest.fn();
/** The address bar's query: `?case=<id>` is the phone's 「打开一件」 (fe-mobile 3.2). */
let mockSearch = "";
let mockUserId = 7;

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: mockBack }),
  usePathname: () => "/desk",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: { id: mockUserId, role: "JUDGE", permissions: ["judgment.read", "judgment.execute"] } }),
}));
jest.mock("@/src/contexts/ToastContext", () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));
jest.mock("@soulledger/core/api/judgment", () => ({
  ...jest.requireActual("@soulledger/core/api/judgment"),
  judgmentApi: {
    claim: jest.fn().mockResolvedValue({ data: {} }),
    release: jest.fn().mockResolvedValue({ data: {} }),
  },
}));

// 案台读两个端点:摞是 `GET /dossiers/desk/`,摊开的一份是 `GET /dossiers/{id}/`(此前 9 个请求,见 caseDeskRequests.test.tsx)。
jest.mock("@soulledger/core/api/dossiers", () => ({
  ...jest.requireActual("@soulledger/core/api/dossiers"),
  dossiersApi: { desk: jest.fn(), get: jest.fn(), list: jest.fn() },
}));

/** An echo `t`: the key, then `k=v` for each variable — enough to tell which branch a rule took. */
const t = (key: string, vars?: Record<string, string>) => (vars ? `${key}(${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(",")})` : key);

function row(id: string, over: Partial<Judgment> = {}): Judgment {
  return {
    id,
    case_number: `CN-2026-${id}`,
    soul: `s-${id}`,
    soul_name: `魂${id}`,
    civilization: "CHINESE",
    judge: null,
    judge_name: null,
    court: "第一殿",
    evidence_json: {},
    confession: "",
    verdict: null,
    notes: "",
    is_final: false,
    created_at: "2026-11-01T00:00:00Z",
    concluded_at: null,
    ...over,
  } as Judgment;
}

describe("deskRules", () => {
  it("reads the source off the row, and a row without one is the queue", () => {
    expect(sourceOf(row("1", { source: "city_god" }))).toBe("city_god");
    expect(sourceOf(row("1", { source: "cross" }))).toBe("cross");
    expect(sourceOf(row("1"))).toBe("queue");
    // The second line writes 城隍初审 for a case the city god sent on (user 2026-11-13), not the chip's 城隍送来.
    expect(sourceLabel(t, row("1", { source: "city_god" }))).toBe("officer_app.desk.sources.city_god");
  });

  it("an open heresy trial holds the seal only: not 候审, and the deadline keeps running (2026-12-31)", () => {
    const tried = row("1", { conclude_refusal: "heresy_trial_open", deadline_remaining_seconds: 86_400 });
    expect(heldBeforeClaim(tried)).toBe(false);
    expect(deadlineText(t, tried)).toBe("queue.deadline.days(n=1)");
    expect(heldBeforeClaim(row("1", { conclude_refusal: "at_city_god" }))).toBe(true);
  });

  it("writes 无超期 unmarked when nothing is overdue, and 超期 N marked when something is", () => {
    expect(overviewParts(t, 7, 0, 22)).toEqual([
      { text: "officer_app.desk.overview.today(n=7)" },
      { text: "officer_app.desk.overview.no_overdue" },
      { text: "officer_app.desk.overview.month_done(pct=22)" },
    ]);
    expect(overviewParts(t, 7, 1, null)).toEqual([{ text: "officer_app.desk.overview.today(n=7)" }, { text: "officer_app.desk.overview.overdue(n=1)", neg: true }]);
    // An empty desk still says 无超期.
    expect(overviewParts(t, 0, 0, null)).toEqual([{ text: "officer_app.desk.overview.today(n=0)" }, { text: "officer_app.desk.overview.no_overdue" }]);
    // Nothing loaded yet: nothing written (not 「今日 0 件」).
    expect(overviewParts(t, null, null, null)).toEqual([]);
    expect(onDeskCount({ mine: 2, deferred: 1, unclaimed: 4 })).toBe(7);
    expect(onDeskCount(null)).toBeNull();
  });

  it("总簿: a global admin sees the four realms, a hall-bound admin only their own", () => {
    expect(zongbuCivilizations(null)).toEqual(["CHINESE", "EUROPEAN", "EGYPTIAN", "GREEK"]);
    expect(zongbuCivilizations({ code: "EG_DUAT", civilization: "EGYPTIAN" })).toEqual(["EGYPTIAN"]);
    // An envelope cached before `civilization` existed: the hall code's prefix decides.
    expect(zongbuCivilizations({ code: "GR_HADES" })).toEqual(["GREEK"]);
    // Unrecognised: the server scopes anyway, so the four columns stay (the others read 0).
    expect(zongbuCivilizations({ code: "XX_NOWHERE" })).toHaveLength(4);
  });

  it("draws a chip only for a source with cases, and sends the elsewhere ones away", () => {
    const chips = sourceChips(t, {
      total: 9,
      sources: { queue: 6, city_god: 3, cross: 0 },
      elsewhere: { appeal: 2, city_god_review: 1, cross_judgment: null, capture_due: 0, rebirth_application: 4 },
    });
    expect(chips.map((c) => [c.kind, c.key, c.count])).toEqual([
      ["filter", "all", 9],
      ["filter", "queue", 6],
      ["filter", "city_god", 3],
      ["link", "appeal", 2],
      ["link", "city_god_review", 1],
      ["link", "rebirth_application", 4],
    ]);
    // The seventh source (user 2026-11-13): rebirth applications leave for their own page.
    expect(chips.find((c) => c.key === "rebirth_application")).toMatchObject({ kind: "link", href: "/rebirth-applications" });
    // Two city-god chips (user 2026-11-13): 城隍送来 filters, 城隍初审中 leaves for /city-god-cases.
    expect(chips.find((c) => c.key === "city_god")?.label).toBe("officer_app.desk.chips.city_god");
    expect(chips.find((c) => c.key === "city_god_review")).toMatchObject({ kind: "link", href: "/city-god-cases" });
    expect(chips.some((c) => c.key === "cross" || c.key === "cross_judgment" || c.key === "capture_due")).toBe(false);
    expect(sourceChips(t, null)).toEqual([]);
  });

  it("tags overdue over returned over the group's own", () => {
    expect(deskTag(t, row("1", { is_overdue: true, deadline_remaining_seconds: -9 * 86400, retrial_of: "x" }), "mine").text).toBe("officer_app.desk.tag.overdue(n=9)");
    expect(deskTag(t, row("1", { retrial_of: "x" }), "mine").text).toBe("officer_app.desk.tag.returned");
    expect(deskTag(t, row("1", { is_overdue: true, deadline_remaining_seconds: -86400 }), "deferred").text).toBe("officer_app.desk.groups.deferred");
    expect(deskTag(t, row("1", { deadline_remaining_seconds: 5 * 86400 }), "unclaimed")).toMatchObject({ text: "queue.deadline.days(n=5)", deadline: true });
  });

  it("steps J / K within the stack and stops at both ends", () => {
    const ids = ["a", "b", "c"];
    expect(step(ids, null, 1)).toBe("a");
    expect(step(ids, null, -1)).toBe("c");
    expect(step(ids, "a", 1)).toBe("b");
    expect(step(ids, "c", 1)).toBe("c");
    expect(step(ids, "a", -1)).toBe("a");
    expect(step([], "a", 1)).toBeNull();
  });

  it("searches name and case number", () => {
    expect(matchesSearch(row("0021", { soul_name: "赵志强" }), "志强")).toBe(true);
    expect(matchesSearch(row("0021"), "cn-2026-0021")).toBe(true);
    expect(matchesSearch(row("0021"), "王")).toBe(false);
  });
});

const mockDesk = dossiersApi.desk as jest.Mock;
const mockDossier = dossiersApi.get as jest.Mock;

const COUNTS = { mine: 1, deferred: 0, unclaimed: 2, others: 1, total: 4, overdue: 0, returned: 0, sources: { queue: 2, city_god: 1, cross: 1 }, elsewhere: { appeal: 1, city_god_review: null, cross_judgment: 0, capture_due: null, rebirth_application: null } };

describe("CaseDesk", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearch = "";
    const groups: Record<string, Judgment[]> = {
      mine: [row("1", { soul_name: "赵志强" })],
      deferred: [],
      unclaimed: [row("2", { soul_name: "哪吒", source: "city_god" }), row("3", { soul_name: "沉香", source: "cross" })],
      others: [row("4", { soul_name: "窦娥", claimed_by_name: "崔判官" })],
    };
    // The server's order (QueueGroup.CHOICES), not the desk's: the desk orders the groups itself.
    mockDesk.mockImplementation((source?: string) => {
      const pick = (rows: Judgment[]) => rows.filter((r) => !source || (r.source ?? "queue") === source);
      return Promise.resolve({
        data: {
          groups: ["mine", "unclaimed", "others", "deferred"].map((group) => ({ group, total: pick(groups[group]).length, rows: pick(groups[group]) })),
          counts: COUNTS,
          month_done_pct: 22,
        },
      });
    });
    mockDossier.mockImplementation((id: string) =>
      Promise.resolve({
        data: {
          id,
          version: 1,
          phase: "UNCLAIMED",
          judgment: row(id),
          citations: [],
          soul: { id: `s-${id}`, name: "赵志强", current_state: "JUDGING", diyu_station: "", is_residing: false, birth_date: { year: 1982, month: 8, day: 7 }, death_date: { year: 2026, month: 10, day: 22 }, origin_location: "洛阳", records: [] },
          soul_redacted: false,
          whereabouts: { hall: "CN_DIYU", residing: false, realm_code: null, since: null, spine: { civ: "cn", at: "hall", n: 1 } },
          actions: { claim: true, release: false, conclude: false, refusals: {} },
        },
      }),
    );
  });

  const current = () => document.querySelector('[data-desk-row][aria-current="true"]')?.getAttribute("data-testid");

  it("groups the stack 我认领 / 待定 / 待认领 / 他人手上 and writes 无超期 in the overview", async () => {
    renderWithProviders(<CaseDesk />);
    await screen.findByText("赵志强", { selector: "button span" });
    const order = [...document.querySelectorAll("[data-testid^='desk-group-']")].map((el) => el.getAttribute("data-testid"));
    // 待定 is empty and not drawn; 他人手上 is last.
    expect(order).toEqual(["desk-group-mine", "desk-group-unclaimed", "desk-group-others"]);
    const overview = await screen.findByTestId("desk-overview");
    await waitFor(() => expect(overview).toHaveTextContent("无超期"));
    expect(overview).toHaveTextContent("今日 3 件");
    expect(overview).not.toHaveTextContent("超期 0");
    // The row's second line: 城隍初审 for a case the city god sent on; the chip says 城隍送来.
    expect(within(screen.getByTestId("desk-row-2")).getByText(/城隍初审/)).toBeInTheDocument();
    expect(screen.getByTestId("desk-source-city_god")).toHaveTextContent("城隍送来");
    expect(screen.getByTestId("desk-source-appeal")).toHaveAttribute("href", "/judgment/appeals");
    expect(screen.queryByTestId("desk-source-city_god_review")).not.toBeInTheDocument();
    // 第 3 步:摊开那一份的脊是定稿的那一种(地府十殿一线),不再是占位的空条。
    expect(within(screen.getByTestId("desk-spine")).getByRole("img", { name: "地府 · 十殿一线" })).toBeInTheDocument();
  });

  it("moves with J and K, opens with Enter, and announces the move", async () => {
    renderWithProviders(<CaseDesk />);
    await screen.findByTestId("desk-row-1");
    expect(current()).toBe("desk-row-1");
    fireEvent.keyDown(window, { key: "j" });
    expect(current()).toBe("desk-row-2");
    expect(screen.getByTestId("desk-announce")).toHaveTextContent("第 2 / 4 件 · 哪吒");
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "k" });
    expect(current()).toBe("desk-row-2");
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(mockPush).toHaveBeenCalledWith("/judgment/2");
  });

  it("takes / to the search box and ignores J and Enter while typing there", async () => {
    renderWithProviders(<CaseDesk />);
    await screen.findByTestId("desk-row-1");
    fireEvent.keyDown(window, { key: "/" });
    const search = screen.getByTestId("desk-search");
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "j" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(current()).toBe("desk-row-1");
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.change(search, { target: { value: "沉香" } });
    expect(screen.queryByTestId("desk-row-1")).not.toBeInTheDocument();
    expect(current()).toBe("desk-row-3");
  });

  it("claims the current 待认领 case with C, and only that one", async () => {
    renderWithProviders(<CaseDesk />);
    await screen.findByTestId("desk-row-1");
    // On 我认领: C does nothing.
    fireEvent.keyDown(window, { key: "c" });
    expect(judgmentApi.claim).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "j" });
    await act(async () => {
      fireEvent.keyDown(window, { key: "c" });
    });
    expect(judgmentApi.claim).toHaveBeenCalledWith("2");
  });

  describe("on a phone, opening a case is a navigation (?case=)", () => {
    const realMatchMedia = window.matchMedia;
    const phone = (matches: boolean) => {
      window.matchMedia = ((q: string) => ({ matches: q === (matches ? "(max-width: 768px)" : "(min-width: 769px)"), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    };
    afterEach(() => {
      window.matchMedia = realMatchMedia;
    });
    const desk = () => screen.getByTestId("case-desk");

    it("pushes ?case=<id> when a row is tapped at 393, so system back returns to the stack", async () => {
      phone(true);
      renderWithProviders(<CaseDesk />);
      fireEvent.click(await screen.findByTestId("desk-row-3"));
      expect(mockPush).toHaveBeenCalledWith("/desk?case=3");
      // Absence: not a replace (that would leave nothing for back to return to), and the open state is not local —
      // with the address unchanged (the mock did not navigate) the desk is still the stack.
      expect(mockReplace).not.toHaveBeenCalled();
      expect(desk()).not.toHaveAttribute("data-open");
    });

    it("the stack's name is the page's level-one heading on a phone only: the dossier with the <h1> is not drawn there", async () => {
      for (const narrow of [true, false]) {
        phone(narrow);
        const view = renderWithProviders(<CaseDesk />);
        await screen.findByTestId("desk-row-3");
        const title = document.getElementById("desk-title");
        expect(title?.getAttribute("role")).toBe(narrow ? "heading" : null);
        expect(title?.getAttribute("aria-level")).toBe(narrow ? "1" : null);
        view.unmount();
      }
    });

    it("leaves the address alone on a desktop click", async () => {
      phone(false);
      renderWithProviders(<CaseDesk />);
      fireEvent.click(await screen.findByTestId("desk-row-3"));
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockReplace).not.toHaveBeenCalled();
      expect(current()).toBe("desk-row-3");
    });

    it("derives the open case from the address, and ‹ 案卷台 goes back the step it pushed", async () => {
      phone(true);
      const view = renderWithProviders(<CaseDesk />);
      fireEvent.click(await screen.findByTestId("desk-row-2"));
      mockSearch = "case=2";
      view.rerender(<CaseDesk />);
      expect(desk()).toHaveAttribute("data-open");
      expect(current()).toBe("desk-row-2");
      fireEvent.click(screen.getByTestId("desk-back"));
      expect(mockBack).toHaveBeenCalledTimes(1);
      expect(mockReplace).not.toHaveBeenCalled();
    });

    it("a deep link to ?case= opens that case; ‹ 案卷台 replaces instead of leaving the desk", async () => {
      mockSearch = "case=3";
      renderWithProviders(<CaseDesk />);
      await screen.findByTestId("desk-row-3");
      expect(desk()).toHaveAttribute("data-open");
      expect(current()).toBe("desk-row-3");
      fireEvent.click(screen.getByTestId("desk-back"));
      expect(mockBack).not.toHaveBeenCalled();
      expect(mockReplace).toHaveBeenCalledWith("/desk", { scroll: false });
    });

    it("moving to the next case while one is open swaps the address, without another history entry", async () => {
      mockSearch = "case=2";
      renderWithProviders(<CaseDesk />);
      await screen.findByTestId("desk-row-2");
      fireEvent.keyDown(window, { key: "j" });
      expect(mockReplace).toHaveBeenCalledWith("/desk?case=3", { scroll: false });
      expect(mockPush).not.toHaveBeenCalled();
    });
  });

  it("filters the stack by source through the API, and keeps the unfiltered chips", async () => {
    renderWithProviders(<CaseDesk />);
    fireEvent.click(await screen.findByTestId("desk-source-cross"));
    await waitFor(() => expect(mockDesk).toHaveBeenCalledWith("cross"));
    await waitFor(() => expect(screen.queryByTestId("desk-row-1")).not.toBeInTheDocument());
    expect(screen.getByTestId("desk-row-3")).toBeInTheDocument();
    // The group heading counts the filtered group; the chips still count every source.
    expect(screen.getByTestId("desk-source-queue")).toHaveTextContent("2");
  });

  describe("the source chip lives in the address (?source=), remembered per officer", () => {
    const KEY = (id: number) => `soulledger.desk.filters.${id}`;
    beforeEach(() => {
      localStorage.clear();
      mockUserId = 7;
      window.history.replaceState(null, "", "/");
    });
    afterEach(() => window.history.replaceState(null, "", "/"));

    it("opens on the address's source in the very first request", async () => {
      mockSearch = "source=cross";
      localStorage.setItem(KEY(7), JSON.stringify({ source: "queue" }));
      renderWithProviders(<CaseDesk />);
      expect(await screen.findByTestId("desk-source-cross")).toHaveAttribute("aria-pressed", "true");
      expect(mockDesk.mock.calls[0]).toEqual(["cross"]);
      // The address wins: the stored source is never asked for.
      expect(mockDesk).not.toHaveBeenCalledWith("queue");
    });

    it("drops a source the address made up", async () => {
      mockSearch = "source=bogus";
      renderWithProviders(<CaseDesk />);
      expect(await screen.findByTestId("desk-source-all")).toHaveAttribute("aria-pressed", "true");
      expect(mockDesk).not.toHaveBeenCalledWith("bogus");
    });

    it("without one in the address, takes this officer's last source, not another officer's", async () => {
      localStorage.setItem(KEY(7), JSON.stringify({ source: "city_god" }));
      localStorage.setItem(KEY(8), JSON.stringify({ source: "cross" }));
      renderWithProviders(<CaseDesk />);
      await waitFor(() => expect(screen.getByTestId("desk-source-city_god")).toHaveAttribute("aria-pressed", "true"));
      expect(mockDesk).toHaveBeenCalledWith("city_god");
      expect(mockDesk).not.toHaveBeenCalledWith("cross");
    });

    it("a click writes the address (replace, no history entry) and this officer's memory", async () => {
      const push = jest.spyOn(window.history, "pushState");
      renderWithProviders(<CaseDesk />);
      fireEvent.click(await screen.findByTestId("desk-source-cross"));
      await waitFor(() => expect(window.location.search).toBe("?source=cross"));
      expect(JSON.parse(localStorage.getItem(KEY(7)) ?? "null")).toEqual({ source: "cross" });
      expect(localStorage.getItem(KEY(8))).toBeNull();
      expect(push).not.toHaveBeenCalled();
      // Back to 全部: the parameter and the memory are cleared, not left at the old source.
      fireEvent.click(screen.getByTestId("desk-source-cross"));
      await waitFor(() => expect(window.location.search).toBe(""));
      expect(localStorage.getItem(KEY(7))).toBeNull();
      push.mockRestore();
    });

    it("opening and closing a case on a phone keeps ?source=", async () => {
      const realMatchMedia = window.matchMedia;
      window.matchMedia = ((q: string) => ({ matches: q === "(max-width: 768px)", media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
      try {
        mockSearch = "source=cross";
        window.history.replaceState(null, "", "/desk?source=cross");
        const view = renderWithProviders(<CaseDesk />);
        fireEvent.click(await screen.findByTestId("desk-row-3"));
        expect(mockPush).toHaveBeenCalledWith("/desk?source=cross&case=3");
        mockSearch = "source=cross&case=3";
        window.history.replaceState(null, "", "/desk?source=cross&case=3");
        view.rerender(<CaseDesk />);
        // A deep-link-shaped open (nothing pushed by this render): ‹ 案卷台 replaces, dropping only ?case=.
        view.unmount();
        renderWithProviders(<CaseDesk />);
        fireEvent.click(await screen.findByTestId("desk-back"));
        expect(mockReplace).toHaveBeenCalledWith("/desk?source=cross", { scroll: false });
      } finally {
        window.matchMedia = realMatchMedia;
      }
    });
  });

  it("keeps the in-place chips in one group and puts the › destinations behind 更多来源, same href and count", async () => {
    renderWithProviders(<CaseDesk />);
    const group = await screen.findByTestId("desk-sources");
    // The in-place filters are the pressed-state group; the menu trigger is not one of them.
    expect(within(group).getAllByRole("button").map((b) => b.getAttribute("data-testid"))).toEqual([
      "desk-source-all",
      "desk-source-queue",
      "desk-source-city_god",
      "desk-source-cross",
    ]);
    expect(screen.getByTestId("desk-source-all")).toHaveAttribute("aria-pressed", "true");
    // The phone row's link (CSS hides it at >= 769) and the desktop menu say the same thing.
    expect(screen.getByTestId("desk-source-appeal")).toHaveAttribute("href", "/judgment/appeals");
    const more = screen.getByTestId("desk-sources-more");
    expect(group).not.toContainElement(more);
    expect(more).toHaveTextContent("更多来源");
    expect(more).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.click(more);
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    // appeal is the only elsewhere count above zero; the null and 0 ones are not listed.
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("申诉");
    expect(items[0]).toHaveTextContent("1");
    fireEvent.click(items[0]);
    expect(mockPush).toHaveBeenCalledWith("/judgment/appeals");
  });

  it("draws the spine's 「now」 from the dossier's whereabouts, not from the court's text", async () => {
    mockDossier.mockImplementation((id: string) =>
      Promise.resolve({
        data: {
          id, version: 1, phase: "HEARING", citations: [], soul_redacted: false, actions: { claim: false, release: false, conclude: false, refusals: {} },
          // The court says 第一殿; the server says the soul stands in the fifth hall. The server wins.
          judgment: row(id, { court: "第一殿" }),
          soul: { id: `s-${id}`, name: "赵志强", current_state: "JUDGING", diyu_station: "", is_residing: false, records: [] },
          whereabouts: { hall: "CN_DIYU", residing: false, realm_code: null, since: null, spine: { civ: "cn", at: "hall", n: 5 } },
        },
      }),
    );
    renderWithProviders(<CaseDesk />);
    await waitFor(() => expect(screen.getByTestId("desk-spine")).toHaveAttribute("data-now", JSON.stringify({ civ: "cn", at: "hall", n: 5 })));
    // Absence: not the first hall the court's text names.
    expect(screen.getByTestId("desk-spine").getAttribute("data-now")).not.toContain('"n":1');
  });

  it("says the soul is unreadable when the server withholds it", async () => {
    mockDossier.mockImplementation((id: string) =>
      Promise.resolve({
        data: {
          id, version: 1, phase: "UNCLAIMED", citations: [], judgment: row(id), soul: null, soul_redacted: true, whereabouts: null,
          actions: { claim: false, release: false, conclude: false, refusals: { claim: "permission_denied" } },
        },
      }),
    );
    renderWithProviders(<CaseDesk />);
    await screen.findByTestId("desk-row-1");
    // 本世 and 最近 both say so — the server decided (`soul_redacted`), the page no longer guesses from permissions.
    expect(await screen.findAllByText("没有读名册的权限")).toHaveLength(2);
  });

  /** One unclaimed case on the desk, the same row in its dossier (the open case reads the dossier's once it lands). */
  const heldDesk = (j: Judgment) => {
    mockDesk.mockResolvedValue({
      data: { groups: [{ group: "unclaimed", total: 1, rows: [j] }], counts: { ...COUNTS, mine: 0, unclaimed: 1, others: 0 }, month_done_pct: null },
    });
    mockDossier.mockResolvedValue({
      data: {
        id: j.id, version: 1, phase: "UNCLAIMED", judgment: j, citations: [], soul: null, soul_redacted: true, whereabouts: null,
        actions: { claim: false, release: false, conclude: false, refusals: {} },
      },
    });
  };

  it.each([
    ["held in 枉死城 until a date", { untimely: true, held_until: "2999-03-02" }, /^‖ 暂不能认领 · .*2999.* 起可认领$/],
    ["barred from the hall", { civilization: "EGYPTIAN", duat_stage: "NAMELESS" as const }, /^⊘ 到不了殿，不能认领$/],
  ])("第六十一批 二: the open case's 办理人 for a case nobody can claim -- %s -- is not 「还没有人认领」", async (_label, over, text) => {
    heldDesk(row("9", { soul_name: "陈某", ...over }));
    renderWithProviders(<CaseDesk />);
    await waitFor(() => expect(mockDossier).toHaveBeenCalled());
    const handler = await screen.findByTestId("desk-handler-held");
    expect(handler.textContent).toMatch(text);
    expect(screen.queryByText("还没有人认领")).toBeNull();
  });

  it("第六十一批 二: a held_until already past is claimable again -- 办理人 says 还没有人认领, whatever the phase says", async () => {
    heldDesk(row("9", { soul_name: "陈某", civilization: "EGYPTIAN", duat_stage: "EMBALMING", held_until: "2000-01-01" }));
    renderWithProviders(<CaseDesk />);
    await screen.findByText("还没有人认领");
    expect(screen.queryByTestId("desk-handler-held")).toBeNull();
    // 70 天过了,行上也不再写「木乃伊制作中」。
    expect(screen.queryByText(/木乃伊/)).toBeNull();
  });

  describe("picking a case with the mouse animates the dossier (J / K do not; batch 66)", () => {
    const realAnimate = (Element.prototype as { animate?: unknown }).animate;
    const realMatchMedia = window.matchMedia;
    let animate: jest.Mock;
    beforeEach(() => {
      animate = jest.fn();
      (Element.prototype as { animate?: unknown }).animate = animate;
    });
    afterEach(() => {
      (Element.prototype as { animate?: unknown }).animate = realAnimate;
      window.matchMedia = realMatchMedia;
    });

    const shown = () => document.querySelector('[data-desk-row][aria-current="true"]')?.getAttribute("data-testid");

    it("fades the dossier in on a click, not on J / K or the first paint", async () => {
      window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
      renderWithProviders(<CaseDesk />);
      await screen.findByTestId("desk-row-2");
      expect(animate).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: "j" });
      await waitFor(() => expect(shown()).toBe("desk-row-2"));
      fireEvent.keyDown(window, { key: "k" });
      await waitFor(() => expect(shown()).toBe("desk-row-1"));
      expect(animate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("desk-row-2"));
      await waitFor(() => expect(animate).toHaveBeenCalledTimes(1));
      expect(animate.mock.instances[0]).toBe(screen.getByTestId("desk-case"));
      expect(animate.mock.calls[0][0][0]).toEqual({ opacity: 0, transform: "translateY(8px)" });
    });

    it("does not animate when the system asks for reduced motion", async () => {
      window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
      renderWithProviders(<CaseDesk />);
      await screen.findByTestId("desk-row-2");
      screen.getByTestId("desk-case").scrollTop = 400;
      fireEvent.click(screen.getByTestId("desk-row-2"));
      await waitFor(() => expect(shown()).toBe("desk-row-2"));
      expect(animate).not.toHaveBeenCalled();
      expect(screen.getByTestId("desk-case").scrollTop).toBe(0); // the new case starts at its top all the same
    });
  });
});
