import { NavigationContainer } from "@react-navigation/native";
import { ToastProvider } from "@soulledger/mobile-ui/src/feedback";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { useState, type ReactNode } from "react";
import { StyleSheet } from "react-native";

import { translate } from "@soulledger/mobile-ui/src/i18n";
import { clearGone } from "../gone";
import { installMobilePlatform } from "@soulledger/mobile-ui/src/platform";
import { ApplicationDetailScreen, ApplicationsScreen, NewApplicationScreen, SeatCard } from "../screens/applications";
import { PastLivesSection } from "../screens/life";
import { SessionContext } from "../session";
import { renderSoul } from "./harness";
import { application, life, PROFILE, stubApi } from "./stubApi";

const mockNavigate = jest.fn();
jest.mock("@react-navigation/native", () => ({
  ...jest.requireActual("@react-navigation/native"),
  useNavigation: () => ({ navigate: mockNavigate, goBack: jest.fn(), addListener: () => () => {}, dispatch: jest.fn() }),
}));

function wrap(children: ReactNode) {
  return renderSoul(
    <NavigationContainer>{children}</NavigationContainer>
  );
}

beforeEach(() => {
  installMobilePlatform();
  mockNavigate.mockReset();
  clearGone();
});

/** The section as the life page holds it: closed until toggled (the page owns which sections are open). */
function PastLives() {
  const [open, setOpen] = useState(false);
  return <PastLivesSection lex="cn" reloadKey={0} open={open} onToggle={() => setOpen((v) => !v)} />;
}

const zh = (key: string, params?: Record<string, string>) => translate("zh-Hans", key, params);

describe("past lives", () => {
  it("renders a past application with NO action at all — not even when the payload says it could be appealed", async () => {
    const calls = stubApi({
      "/me/past-lives/": {
        status: 200,
        data: [
          life(0, {
            rebirth_applications: [application({ cycle: 0, status: "REJECTED", can_appeal: true, rejection_reason: "x" })],
            reincarnation: { cycle_count: 1, rebirth_form: "HUMAN", target_realm: "", reincarnated_at: "2026-01-01T00:00:00Z" },
          }),
        ],
      },
    });
    wrap(<PastLives />);
    fireEvent.press(screen.getByTestId("section-past_lives-toggle"));
    await screen.findByTestId("past-life-0");
    fireEvent.press(screen.getByTestId("past-life-0-toggle"));
    expect(screen.getByText("已驳回")).toBeTruthy();
    // The only buttons are the disclosures that opened the section and this life —
    // they show or hide the record and do nothing to it.
    expect(screen.queryAllByRole("button").map((b) => b.props.testID)).toEqual(["section-past_lives-toggle", "past-life-0-toggle"]);
    expect(screen.getByTestId("past-life-0-toggle").props.accessibilityState).toMatchObject({ expanded: true });
    expect(screen.queryByText("申诉")).toBeNull();
    expect(screen.queryByText("提交申请")).toBeNull();
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("the 已封存 stamp is a row of its own above the sections — never an absolute corner over 功过", async () => {
    stubApi({ "/me/past-lives/": { status: 200, data: [life(0)] } });
    wrap(<PastLives />);
    fireEvent.press(screen.getByTestId("section-past_lives-toggle"));
    await screen.findByTestId("past-life-0");
    fireEvent.press(screen.getByTestId("past-life-0-toggle"));
    const card = screen.getByTestId("sealed-0");
    const stamp = within(card).getByTestId("sealed-stamp-0");
    expect(within(stamp).getByText("已封存")).toBeTruthy();
    // Neither the stamp nor anything between it and the card is taken out of the flow.
    type El = { parent: El | null; props: { style?: unknown } };
    for (let n: El | null = stamp as unknown as El; n && n !== (card as unknown as El); n = n.parent) {
      expect((StyleSheet.flatten(n.props.style as never) as { position?: string } | undefined)?.position).not.toBe("absolute");
    }
    // …and it comes before the first section in the card's order.
    type Host = { type: unknown; props: Record<string, unknown> };
    const ids = (card as unknown as { findAll: (p: (n: Host) => boolean) => Host[] })
      .findAll((n) => typeof n.type === "string" && typeof n.props.testID === "string")
      .map((n) => n.props.testID as string)
      .filter((id) => id === "sealed-stamp-0" || /^section-[a-z_]+$/.test(id));
    expect(ids[0]).toBe("sealed-stamp-0");
    expect(ids.length).toBeGreaterThan(1);
  });
});

describe("applying", () => {
  it("cooling-off: the apply button is disabled, the reason and the end date are shown", async () => {
    stubApi({
      "/me/rebirth-applications/": {
        status: 200,
        data: { can_apply: false, reason: "cooldown", cooldown_until: "2026-10-17T00:00:00Z", results: [] },
      },
    });
    wrap(<ApplicationsScreen />);
    const apply = await screen.findByTestId("apply");
    expect(apply.props.accessibilityState.disabled).toBe(true);
    fireEvent.press(apply);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.getByTestId("eligibility-reason").props.children).toBe("驳回后的冷却期内不能重新申请");
    expect(screen.getByText(/^冷却期至 /)).toBeTruthy();
  });

  it.each(["application_open", "terminal_cosmology", "soul_state", "application_approved"])(
    "can_apply=false (%s) also disables it",
    async (reason) => {
      stubApi({ "/me/rebirth-applications/": { status: 200, data: { can_apply: false, reason, cooldown_until: null, results: [] } } });
      wrap(<ApplicationsScreen />);
      expect((await screen.findByTestId("apply")).props.accessibilityState.disabled).toBe(true);
    }
  );

  it("can_apply=true enables it and opens the form", async () => {
    stubApi({ "/me/rebirth-applications/": { status: 200, data: { can_apply: true, reason: null, cooldown_until: null, results: [] } } });
    wrap(<ApplicationsScreen />);
    const apply = await screen.findByTestId("apply");
    expect(apply.props.accessibilityState.disabled).toBe(false);
    fireEvent.press(apply);
    expect(mockNavigate).toHaveBeenCalledWith("NewApplication");
  });

  // review 2026-11-01: 「当前状态不能申请转生」 alone did not say why. The soul's state (from the profile) says it.
  it.each([
    ["ALIVE", "你还在世"],
    ["JUDGING", "审判还没结束"],
    ["DISPOSED", "还没进入轮回"],
  ])("soul_state while %s: the reason names the state, not only 「当前状态不能申请转生」", async (current_state, words) => {
    stubApi({ "/me/rebirth-applications/": { status: 200, data: { can_apply: false, reason: "soul_state", cooldown_until: null, results: [] } } });
    const session = { state: { status: "signedIn", profile: { ...PROFILE, current_state } } };
    wrap(
      <SessionContext.Provider value={session as never}>
        <ApplicationsScreen />
      </SessionContext.Provider>
    );
    const said = (await screen.findByTestId("eligibility-reason")).props.children as string;
    expect(said).toContain(words);
    expect(said).not.toBe("当前状态不能申请转生");
  });

  it("soul_state without a profile keeps the server's sentence", async () => {
    stubApi({ "/me/rebirth-applications/": { status: 200, data: { can_apply: false, reason: "soul_state", cooldown_until: null, results: [] } } });
    wrap(<ApplicationsScreen />);
    expect((await screen.findByTestId("eligibility-reason")).props.children).toBe("当前状态不能申请转生");
  });

  it("an unknown reason code is shown with its raw value, not dropped", async () => {
    stubApi({ "/me/rebirth-applications/": { status: 200, data: { can_apply: false, reason: "brand_new_rule", cooldown_until: null, results: [] } } });
    wrap(<ApplicationsScreen />);
    expect((await screen.findByTestId("eligibility-reason")).props.children).toBe("出错了(brand_new_rule)");
  });
});

describe("rebirth places this month (2027-01-01)", () => {
  const seat = {
    rebirth_form: "HUMAN", held: null, held_until: null, limit: 4, position: 3, queue_left: 1, grab_left: 2,
    opens_at: "2027-02-01T12:00:00Z", can_grab: true, reason: null,
  };
  const list = (over: object | null) => ({
    status: 200,
    data: { can_apply: false, reason: "application_approved", cooldown_until: null, results: [], seat: over && { ...seat, ...over } },
  });

  it("says the number in line and takes a place", async () => {
    const calls = stubApi({ "/me/rebirth-applications/": list({}), "POST /me/rebirth-applications/seat/": { status: 200, data: { ...seat, held: "GRAB" } } });
    wrap(<ApplicationsScreen />);
    expect((await screen.findByTestId("seat-position")).props.children).toBe("你排在第 3 位");
    fireEvent.press(screen.getByTestId("grab-seat"));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
  });

  it("cannot be pressed before the opening, and says when it opens", async () => {
    stubApi({ "/me/rebirth-applications/": list({ can_grab: false, reason: "rebirth_grab_not_open" }) });
    wrap(<ApplicationsScreen />);
    expect((await screen.findByTestId("grab-seat")).props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId("grab-reason").props.children).toBe("本月还没到开抢时间");
    expect(screen.getByTestId("seat-opens")).toBeTruthy();
  });

  it("waits in the room, says how many are ahead, and goes in by itself", async () => {
    const calls = stubApi({
      "POST /me/rebirth-applications/seat/": [
        { status: 409, data: { code: "rebirth_grab_busy", ahead: 42, retry_after: 1 } },
        { status: 409, data: { code: "rebirth_grab_busy", retry_after: 1 } },
        { status: 200, data: { ...seat, held: "GRAB" } },
      ],
    });
    const onChanged = jest.fn();
    wrap(<SeatCard seat={seat as never} onChanged={onChanged} />);
    fireEvent.press(screen.getByTestId("grab-seat"));
    expect(await screen.findByText(zh("soul_app.seat.waiting", { n: "42", s: "1" }))).toBeTruthy();
    expect(await screen.findByText(zh("soul_app.seat.waiting_gate"), {}, { timeout: 3000 })).toBeTruthy();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(screen.queryByTestId("seat-waiting")).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(3);
  }, 10_000);

  it("told that the places are gone, the card changes where it is and the list is not read again", async () => {
    stubApi({ "POST /me/rebirth-applications/seat/": { status: 409, data: { code: "rebirth_grab_full" } } });
    const onChanged = jest.fn();
    wrap(<ToastProvider><SeatCard seat={seat as never} onChanged={onChanged} /></ToastProvider>);
    fireEvent.press(screen.getByTestId("grab-seat"));
    expect(await screen.findByText(zh("soul_app.seat.grab_left", { n: "0" }))).toBeTruthy();
    expect(screen.getByTestId("grab-seat").props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId("grab-reason").props.children).toBe(zh("soul_app.errors.rebirth_grab_full"));
    expect(screen.getAllByText(zh("soul_app.errors.rebirth_grab_full"))).toHaveLength(1); // no toast saying it again
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("once the open half is over there is no button and no count to take, only the line", () => {
    wrap(<SeatCard seat={{ ...seat, can_grab: false, grab_left: null, opens_at: null, reason: "rebirth_queue_only" } as never} onChanged={jest.fn()} />);
    expect(screen.getByTestId("seat-position")).toBeTruthy();
    expect(screen.getByTestId("seat-reason").props.children).toBe(zh("soul_app.errors.rebirth_queue_only"));
    expect(screen.queryByTestId("grab-seat")).toBeNull();
    expect(screen.queryByTestId("seat-opens")).toBeNull();
    expect(screen.queryByText(zh("soul_app.seat.grab_left", { n: "0" }))).toBeNull();
  });

  it.each([
    ["soup_not_taken", "soup_first"],
    ["waiting_for_hall", "waiting_for_hall"],
  ])("a path without a limit says what is still needed: %s", (reason, key) => {
    const open = { ...seat, limit: null, position: null, queue_left: null, grab_left: null, opens_at: null, can_grab: false, reason };
    wrap(<SeatCard seat={open as never} onChanged={jest.fn()} />);
    expect(screen.getByTestId("seat-next").props.children).toBe(zh(`soul_app.seat.${key}`));
    expect(screen.getByText(zh("soul_app.seat.next_title"))).toBeTruthy();
    expect(screen.queryByTestId("grab-seat")).toBeNull();
  });

  it("leaving the page leaves the waiting room", async () => {
    const calls = stubApi({
      "POST /me/rebirth-applications/seat/": { status: 409, data: { code: "rebirth_grab_busy", ahead: 1, retry_after: 1 } },
    });
    const view = wrap(<SeatCard seat={seat as never} onChanged={jest.fn()} />);
    fireEvent.press(screen.getByTestId("grab-seat"));
    await screen.findByTestId("seat-waiting");
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("a page open at the opening gets its button without asking the server", () => {
    jest.useFakeTimers({ now: Date.parse(seat.opens_at) - 60_000 });
    try {
      const onChanged = jest.fn();
      const shut = { ...seat, can_grab: false, reason: "rebirth_grab_not_open" } as never;
      wrap(<SeatCard seat={shut} onChanged={onChanged} />);
      const off = () => screen.getByTestId("grab-seat").props.accessibilityState?.disabled;
      act(() => jest.advanceTimersByTime(59_000));
      expect(off()).toBe(true);
      act(() => jest.advanceTimersByTime(1_100));
      expect(off()).toBeFalsy();
      expect(onChanged).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("a held place shows no button; nothing approved shows no card", async () => {
    stubApi({ "/me/rebirth-applications/": list({ held: "QUEUE", held_until: "2027-01-08T00:00:00Z", position: null, can_grab: false }) });
    const held = wrap(<ApplicationsScreen />);
    await screen.findByTestId("rebirth-seat");
    expect(screen.getByText("按等候先后，名额已经留给你。")).toBeTruthy();
    expect(screen.queryByTestId("grab-seat")).toBeNull();
    held.unmount();
    stubApi({ "/me/rebirth-applications/": list(null) });
    wrap(<ApplicationsScreen />);
    await screen.findByTestId("eligibility");
    expect(screen.queryByTestId("rebirth-seat")).toBeNull();
  });
});

describe("new application: six paths only for a soul of Diyu", () => {
  function newApplication(home_civilization: string) {
    const session = { state: { status: "signedIn", profile: { ...PROFILE, home_civilization } } };
    return wrap(
      <SessionContext.Provider value={session as never}>
        <NewApplicationScreen />
      </SessionContext.Provider>
    );
  }

  it("a Greek soul sees no path to choose and submits without desired_form", async () => {
    const calls = stubApi({ "POST /me/rebirth-applications/": { status: 201, data: application({ desired_form: "OTHER" }) } });
    newApplication("GREEK");
    expect(screen.queryByTestId("form-HUMAN")).toBeNull();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    fireEvent.press(screen.getByTestId("submit-application"));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("ApplicationDetail", expect.anything()));
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ statement: "" });
  });

  it("a soul of Diyu still has to choose one, and the choice is sent", async () => {
    const calls = stubApi({ "POST /me/rebirth-applications/": { status: 201, data: application() } });
    newApplication("CHINESE");
    expect(screen.getByTestId("submit-application").props.accessibilityState.disabled).toBe(true);
    fireEvent.press(screen.getByTestId("form-ASURA"));
    fireEvent.press(screen.getByTestId("submit-application"));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("ApplicationDetail", expect.anything()));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ desired_form: "ASURA", statement: "" });
  });

  // cq-web 2026-10-30 #4: the rule was `!== GREEK`. A European / Egyptian soul cannot reach this screen today (its
  // 申请 button is disabled by terminal_cosmology), but if it did it must not be asked for a path the server refuses.
  it.each(["EUROPEAN", "EGYPTIAN"])("a %s soul is not asked for a path either", (civ) => {
    newApplication(civ);
    expect(screen.queryByTestId("form-HUMAN")).toBeNull();
    expect(screen.getByTestId("submit-application").props.accessibilityState?.disabled).not.toBe(true);
  });
});

describe("application detail", () => {
  it("shows the current step by ROLE, and an unknown status as unrecognized + raw", async () => {
    stubApi({ "/me/rebirth-applications/a1/": { status: 200, data: application({ status: "ON_HOLD" }) } });
    wrap(<ApplicationDetailScreen id="a1" />);
    await screen.findByTestId("application-detail");
    expect(screen.getByText("评估")).toBeTruthy();
    expect(screen.getByText("判官")).toBeTruthy();
    // The unrecognized status is a badge carrying the raw member, not a guess and not a dotted key.
    const badge = screen.getByTestId("status-badge");
    expect(within(badge).getByText("未识别取值")).toBeTruthy();
    expect(within(badge).getByText("ON_HOLD")).toBeTruthy();
    expect(screen.queryByText(/soul_app\.status/)).toBeNull();
    expect(screen.queryByTestId("appeal")).toBeNull();
    // In the badge row the pill must not shrink, or its glyph and label wrap apart (simulator, round 3).
    expect(StyleSheet.flatten(screen.getByTestId("status-badge-slot").props.style)).toMatchObject({ flexShrink: 0 });
  });

  it("a past cross-civilization decision still names where the soul went", async () => {
    stubApi({
      "/me/rebirth-applications/a1/": {
        status: 200,
        data: application({ cross_civilization: true, target_hall: { code: "GR_HADES", display_name: "Greek Underworld" } }),
      },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    await screen.findByTestId("application-detail");
    expect(screen.getByText("是 · 投生到岔路口的草地")).toBeTruthy();
    expect(screen.queryByText("Greek Underworld")).toBeNull();
  });

  it("rebirth stays home (2027-01-01): an ordinary application says nothing about crossing, an open one that had it says it is off", async () => {
    stubApi({ "/me/rebirth-applications/a1/": { status: 200, data: application({ cross_civilization: false }) } });
    const { unmount } = wrap(<ApplicationDetailScreen id="a1" />);
    await screen.findByTestId("application-detail");
    expect(screen.queryByText("跨文明")).toBeNull();
    unmount();

    stubApi({ "/me/rebirth-applications/a1/": { status: 200, data: application({ cross_civilization: true, target_hall: null }) } });
    wrap(<ApplicationDetailScreen id="a1" />);
    expect(await screen.findByText("已取消，按本文明办理")).toBeTruthy();
  });

  it("a change of path the hall asks for is the soul's to accept or decline, with the hall's reason", async () => {
    const asked = application({
      status: "APPROVED",
      current_step: null,
      path_change: { rebirth_form: "ASURA", reason: "人道本月已满", proposed_at: "2027-01-02T00:00:00Z" },
    });
    const calls = stubApi({
      "GET /me/rebirth-applications/a1/": [
        { status: 200, data: asked },
        { status: 200, data: application({ status: "APPROVED", current_step: null, path_change: null }) },
      ],
      "POST /me/rebirth-applications/a1/path-change/": { status: 200, data: application({ status: "APPROVED", path_change: null }) },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    expect((await screen.findByTestId("path-change-reason")).props.children).toBe("人道本月已满");
    expect(screen.getByTestId("path-change-accept")).toBeTruthy();
    fireEvent.press(screen.getByTestId("path-change-decline"));
    await waitFor(() => expect(screen.queryByTestId("path-change")).toBeNull());
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ accept: false });
  });

  it("the list row says the hall is waiting for an answer, and only that row", async () => {
    const path_change = { rebirth_form: "ASURA", reason: "人道本月已满", proposed_at: "2027-01-02T00:00:00Z" };
    const results = [application({ id: "a1", status: "APPROVED", path_change }), application({ id: "a2", path_change: null })];
    stubApi({ "/me/rebirth-applications/": { status: 200, data: { results, can_apply: false, reason: "already_approved", cooldown_until: null } } });
    wrap(<ApplicationsScreen />);
    expect((await screen.findByTestId("asked-a1")).props.children).toBe("殿里请你改一道转生");
    expect(screen.queryByTestId("asked-a2")).toBeNull();
  });

  it("a 404 says it is no longer there, with no retry and the way back (audit 2026-10-17 #8, 第四十批 O-c)", async () => {
    stubApi({ "/me/rebirth-applications/a1/": { status: 404, data: { detail: "Not found." } } });
    wrap(<ApplicationDetailScreen id="a1" />);
    expect(await screen.findByTestId("application-gone")).toHaveTextContent(/^无权查看或已不存在/);
    expect(screen.getByTestId("application-gone-back")).toHaveTextContent("回到转生申请");
    expect(screen.queryByText("重试")).toBeNull();
    expect(screen.queryByText("这份申请已不存在。")).toBeNull();
  });

  it("back on the list, that application's row is greyed and opens nothing", async () => {
    stubApi({
      "/me/rebirth-applications/a1/": { status: 404, data: { detail: "Not found." } },
      "/me/rebirth-applications/": {
        status: 200,
        data: { can_apply: false, reason: "application_open", cooldown_until: null, results: [application(), application({ id: "a2" })] },
      },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    await screen.findByTestId("application-gone");
    screen.unmount();

    wrap(<ApplicationsScreen />);
    const row = await screen.findByTestId("open-a1");
    expect(row.props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(row);
    expect(mockNavigate).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId("open-a2"));
    expect(mockNavigate).toHaveBeenCalledWith("ApplicationDetail", { id: "a2" });
  });

  it("offers the appeal only when can_appeal, and shows the rejection reason", async () => {
    const calls = stubApi({
      "GET /me/rebirth-applications/a1/": [
        { status: 200, data: application({ status: "REJECTED", can_appeal: true, rejection_reason: "业报未清", current_step: null }) },
        { status: 200, data: application({ status: "APPEALING", can_appeal: false }) },
      ],
      "POST /me/rebirth-applications/a1/appeal/": { status: 200, data: application({ status: "APPEALING" }) },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    expect(await screen.findByText("业报未清")).toBeTruthy();
    // One appeal per application: an empty one cannot be sent, and a written one is asked about first.
    expect(screen.getByTestId("submit-appeal").props.accessibilityState.disabled).toBe(true);
    fireEvent.changeText(screen.getByTestId("appeal-statement"), "请复核");
    fireEvent.press(screen.getByTestId("submit-appeal"));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.press(await screen.findByTestId("appeal-confirm"));
    await screen.findByText("申诉中");
    expect(screen.queryByTestId("appeal")).toBeNull();
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ statement: "请复核" });
  });

  it("while appealing, the FIRST rejection's reason and time are still shown (first_rejection_reason / first_decided_at)", async () => {
    const FIRST = new Date(2026, 7, 19, 16, 40).toISOString();
    stubApi({
      "/me/rebirth-applications/a1/": {
        status: 200,
        data: application({
          status: "APPEALING",
          appeal_statement: "请复核",
          rejection_reason: "",
          decided_at: null,
          first_rejection_reason: "一九八三年之欺瞒未清",
          first_decided_at: FIRST,
          current_step: { node_type: "APPEAL", approver_role: "JUDGE", is_appeal: true },
        }),
      },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    const block = await screen.findByTestId("first-rejection");
    expect(within(block).getByText("首次驳回理由")).toBeTruthy();
    expect(screen.getByTestId("first-rejection-reason").props.children).toBe("一九八三年之欺瞒未清");
    expect(screen.getByTestId("first-rejection-at").props.children).toBe("2026-08-19 16:40");
    // Shown once — not also as a "latest decision" block, which the appeal cleared.
    expect(screen.queryByTestId("rejection")).toBeNull();
    expect(within(screen.getByTestId("step-first-decision")).getByText("2026-08-19 16:40")).toBeTruthy();
  });

  it("第六十一批 四: 已终止 says it cannot be appealed and, with a cooldown, until when; no appeal box", async () => {
    stubApi({
      "/me/rebirth-applications/a1/": {
        status: 200,
        data: application({
          status: "TERMINATED",
          rejection_reason: "材料与名册不符",
          decided_at: "2026-11-20T00:00:00Z",
          current_step: null,
          cooldown_until: new Date(2027, 1, 19, 15, 0).toISOString(),
        }),
      },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    const note = await screen.findByTestId("state-note");
    expect(note.props.children).toBe("殿里终止了这份申请：不再审理，也不能申诉。冷却期到 2027-02-19，之后可以重新申请。");
    expect(screen.getByTestId("status-badge-glyph").props.children).toBe("⊘");
    expect(screen.queryByTestId("appeal")).toBeNull();
    expect(screen.queryByText("已驳回")).toBeNull();
    // The hall's reason is the soul's to read, and it is not called a rejection.
    expect(within(screen.getByTestId("rejection")).getByText("终止理由")).toBeTruthy();
    expect(screen.getByText("材料与名册不符")).toBeTruthy();
  });

  it("第六十一批 四: 暂停审理 says the soul need do nothing, and names the current point", async () => {
    stubApi({ "/me/rebirth-applications/a1/": { status: 200, data: application({ status: "EXCEPTION" }) } });
    wrap(<ApplicationDetailScreen id="a1" />);
    expect((await screen.findByTestId("state-note")).props.children).toBe(
      "审理时遇到一个要人工处理的问题，申请先停在这一步。不需要你做什么；处理好后接着审，到时会通知你。"
    );
    expect(within(screen.getByTestId("step-current")).getByText("暂停审理")).toBeTruthy();
  });

  it("第六十一批 四: 复议中 says it is not the soul's appeal, under ≡", async () => {
    stubApi({ "/me/rebirth-applications/a1/": { status: 200, data: application({ status: "RECONSIDERING" }) } });
    wrap(<ApplicationDetailScreen id="a1" />);
    expect((await screen.findByTestId("state-note")).props.children).toContain("这不是你提起的申诉");
    expect(screen.getByTestId("status-badge-glyph").props.children).toBe("≡");
  });

  it("第六十一批 四: 审批中 has no such sentence", async () => {
    stubApi({ "/me/rebirth-applications/a1/": { status: 200, data: application({ status: "UNDER_REVIEW" }) } });
    wrap(<ApplicationDetailScreen id="a1" />);
    await screen.findByTestId("status-badge");
    expect(screen.queryByTestId("state-note")).toBeNull();
  });

  it("appealed before those columns existed: both say 未记录, nothing is borrowed from another field", async () => {
    stubApi({
      "/me/rebirth-applications/a1/": {
        status: 200,
        data: application({
          status: "APPEALING",
          appeal_statement: "请复核",
          rejection_reason: "",
          decided_at: null,
          current_step: { node_type: "APPEAL", approver_role: "JUDGE", is_appeal: true },
        }),
      },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    await screen.findByTestId("first-rejection");
    expect(screen.getByTestId("first-rejection-reason").props.children).toBe("未记录");
    expect(screen.getByTestId("first-rejection-at").props.children).toBe("未记录");
  });

  it("appeal rejected: the first rejection AND the appeal's own reason, each under its own heading", async () => {
    stubApi({
      "/me/rebirth-applications/a1/": {
        status: 200,
        data: application({
          status: "APPEAL_REJECTED",
          appeal_statement: "请复核",
          rejection_reason: "复核维持原判",
          decided_at: "2026-09-12T00:00:00Z",
          first_rejection_reason: "业报未清",
          first_decided_at: "2026-09-05T00:00:00Z",
          current_step: null,
        }),
      },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    expect(within(await screen.findByTestId("first-rejection")).getByText("业报未清")).toBeTruthy();
    const latest = screen.getByTestId("rejection");
    expect(within(latest).getByText("申诉驳回理由")).toBeTruthy();
    expect(within(latest).getByText("复核维持原判")).toBeTruthy();
    expect(within(latest).queryByText("业报未清")).toBeNull();
  });

  it("never appealed: no first-rejection block (the one rejection is the latest decision)", async () => {
    stubApi({
      "/me/rebirth-applications/a1/": {
        status: 200,
        data: application({ status: "REJECTED", can_appeal: true, rejection_reason: "业报未清", decided_at: "2026-09-05T00:00:00Z", current_step: null }),
      },
    });
    wrap(<ApplicationDetailScreen id="a1" />);
    await screen.findByTestId("rejection");
    expect(screen.queryByTestId("first-rejection")).toBeNull();
  });
});
