/**
 * 卷宗的「判」抽屉(第三十批 八.6):与网页同样四个判决(用户 2026-11-13)、各文明的叫法、置灰同网页、
 * 按住 1 秒才落印(短按不发)、发出去的内容、服务端拒绝时照它回的那句写出。按住的手势本身要上设备看(CLAUDE.md)。
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import zh from "@soulledger/core/messages/zh-Hans.json";
import { SEAL_MOTION } from "@soulledger/core/config/motion";
import { AccessibilityInfo, Animated, StyleSheet } from "react-native";

import { HOLD_TO_SEAL_MS, SEAL_LIFT, SealSheet } from "../screens/sealSheet";
import { verdictFailure } from "../screens/swipe";
import { NO_SEAL, appealable, barredBy, passBarredBy, sealPayload, sealReady } from "../verdict";
import { renderOfficer } from "./harness";

import * as Haptics from "expo-haptics";

jest.mock("expo-haptics", () => ({
  ...jest.requireActual("expo-haptics"),
  impactAsync: jest.fn(async () => {}),
  notificationAsync: jest.fn(async () => {}),
}));

const mockConclude = jest.fn();
jest.mock("@soulledger/core/api/judgment", () => ({
  ...jest.requireActual("@soulledger/core/api/judgment"),
  judgmentApi: {
    conclude: (...a: unknown[]) => mockConclude(...a),
    negativeConfessions: jest.fn(async () => ({ items: [] })),
  },
}));

const CASE = { id: "j-1", case_number: "DY-1", soul: "s-1", soul_name: "李青竹", civilization: "CHINESE", court: "第五殿", conclude_refusal: "", admitted_balance: {} };

function open(over: Record<string, unknown> = {}) {
  const sealed = jest.fn();
  renderOfficer(<SealSheet open judgment={{ ...CASE, ...over } as never} onClose={() => {}} onSealed={sealed} />);
  return sealed;
}

beforeEach(() => jest.clearAllMocks());

describe("the four verdicts", () => {
  it("offers all four, numbered, PURGATORY named per civilization", () => {
    open({ civilization: "EUROPEAN" });
    for (const v of ["PASSED", "FAILED", "PURGATORY", "RETRY"]) expect(screen.getByTestId(`seal-option-${v}`)).toBeTruthy();
    expect(screen.getByTestId("seal-option-PURGATORY")).toHaveTextContent(/炼狱/);
    expect(screen.getByTestId("seal-option-RETRY")).toHaveTextContent(/重审/);
    screen.unmount();
    open({ civilization: "GREEK" });
    expect(screen.getByTestId("seal-option-PURGATORY")).toHaveTextContent(/普通/);
    screen.unmount();
    open({ civilization: "CHINESE" });
    expect(screen.getByTestId("seal-option-PURGATORY")).toHaveTextContent(/存疑/);
    expect(screen.getByTestId("seal-option-PURGATORY")).not.toHaveTextContent(/炼狱/);
  });

  it("bars 通过 for 五逆 and, on a weighed 埃及 case, the side the scale ruled out -- 存疑 / 重审 stay open", () => {
    open({ offence: "FIVE_HEINOUS" });
    expect(screen.getByTestId("seal-option-PASSED").props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId("seal-option-FAILED").props.accessibilityState.disabled).toBe(false);
    screen.unmount();
    open({ civilization: "EGYPTIAN", admitted_balance: { weighing: { weighed_verdict: "PASSED" } } });
    expect(screen.getByTestId("seal-option-FAILED").props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId("seal-option-PASSED").props.accessibilityState.disabled).toBe(false);
    expect(screen.getByTestId("seal-option-PURGATORY").props.accessibilityState.disabled).toBe(false);
    expect(screen.getByTestId("seal-option-RETRY").props.accessibilityState.disabled).toBe(false);
  });

  it("rules: what is ready and what is sent", () => {
    expect(sealReady("CHINESE", NO_SEAL)).toBe(false);
    expect(sealReady("CHINESE", { ...NO_SEAL, notes: "判词", verdict: "PURGATORY" })).toBe(true);
    expect(sealReady("GREEK", { ...NO_SEAL, notes: "判词", verdict: "PASSED" })).toBe(false); // the account first
    expect(sealReady("GREEK", { ...NO_SEAL, notes: "判词", verdict: "PASSED", account: "GORGIAS" })).toBe(true);
    expect(sealReady("CHINESE", { ...NO_SEAL, notes: "判词", verdict: "FAILED" })).toBe(false); // a reason first
    // The verdict's words are required (2026-12-31): blank ones leave the seal grey.
    expect(sealReady("CHINESE", { ...NO_SEAL, verdict: "PURGATORY", notes: "  " })).toBe(false);
    // 存疑 / 重审 carry no account or reasons (backend fail_reasons.check refuses reasons on them).
    expect(sealPayload("GREEK", { ...NO_SEAL, notes: "判词", verdict: "RETRY", account: "GORGIAS" })).toEqual({ verdict: "RETRY", notes: "判词" });
    expect(sealPayload("CHINESE", { ...NO_SEAL, verdict: "PURGATORY", notes: "  待查  " })).toEqual({ verdict: "PURGATORY", notes: "待查" });
    expect(passBarredBy({ offence: "FIVE_HEINOUS" })).toBe("judgment.detail.passed_barred_five_heinous");
    expect(passBarredBy({ offence: "MURDER" })).toBeNull();
    // 服务端算好的(异端成立、重审次数用完……)照样置灰。
    expect(barredBy({ barred_verdicts: { RETRY: "retry_needs_lead" } }, "RETRY")).toBe("sentence_plan.errors.retry_needs_lead");
    expect(barredBy({ barred_verdicts: { RETRY: "retry_needs_lead" } }, "FAILED")).toBeNull();
    // 埃及、希腊的判决与「通过」没有申诉:落印说明不提申诉。
    expect(appealable("CHINESE", "FAILED")).toBe(true);
    expect(appealable("CHINESE", "PASSED")).toBe(false);
    expect(appealable("EGYPTIAN", "FAILED")).toBe(false);
  });
});

describe("按住落印", () => {
  it("is greyed until a verdict is chosen; a short press sends nothing; holding 1 s seals", async () => {
    mockConclude.mockResolvedValue({ data: {} });
    const sealed = open();
    expect(screen.getByTestId("seal-hold").props.accessibilityState.disabled).toBe(true);
    fireEvent.press(screen.getByTestId("seal-option-RETRY"));
    // Chosen but not written: still grey, and the sheet says why.
    expect(screen.getByTestId("seal-hold").props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId("seal-note-required")).toHaveTextContent("先写判词，再落印。");
    fireEvent.changeText(screen.getByTestId("seal-notes"), "证词互相矛盾");
    expect(screen.queryByTestId("seal-note-required")).toBeNull();
    fireEvent(screen.getByTestId("seal-hold"), "pressIn");
    fireEvent(screen.getByTestId("seal-hold"), "pressOut");
    fireEvent.press(screen.getByTestId("seal-hold"));
    expect(mockConclude).not.toHaveBeenCalled();
    expect(HOLD_TO_SEAL_MS).toBe(1000); // the Pressable's delayLongPress
    fireEvent(screen.getByTestId("seal-hold"), "longPress");
    await waitFor(() => expect(mockConclude).toHaveBeenCalledWith("j-1", { verdict: "RETRY", notes: "证词互相矛盾" }));
    await waitFor(() => expect(sealed).toHaveBeenCalled());
  });

  it("sealing twice before the screen redraws sends one verdict", async () => {
    mockConclude.mockResolvedValue({ data: {} });
    const sealed = open();
    fireEvent.press(screen.getByTestId("seal-option-RETRY"));
    fireEvent.changeText(screen.getByTestId("seal-notes"), "判词");
    // One `act`: both holds read the same render, where `busy` is still false.
    await act(async () => {
      fireEvent(screen.getByTestId("seal-hold"), "longPress");
      fireEvent(screen.getByTestId("seal-hold"), "longPress");
    });
    await waitFor(() => expect(sealed).toHaveBeenCalled());
    expect(mockConclude).toHaveBeenCalledTimes(1);
    expect(sealed).toHaveBeenCalledTimes(1);
  });

  it("feels like a seal: a tick as the hold starts, a knock as it lands, the success buzz on the answer", async () => {
    mockConclude.mockResolvedValue({ data: {} });
    open();
    fireEvent.press(screen.getByTestId("seal-option-RETRY"));
    fireEvent.changeText(screen.getByTestId("seal-notes"), "判词");
    fireEvent(screen.getByTestId("seal-hold"), "pressIn");
    expect(Haptics.impactAsync).toHaveBeenLastCalledWith(Haptics.ImpactFeedbackStyle.Light);
    fireEvent(screen.getByTestId("seal-hold"), "longPress");
    expect(Haptics.impactAsync).toHaveBeenLastCalledWith(Haptics.ImpactFeedbackStyle.Heavy);
    await waitFor(() => expect(Haptics.notificationAsync).toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Success));
    expect(Haptics.notificationAsync).not.toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Error);
  });

  // 第五十三批 G1: one seal motion everywhere (SEAL_MOTION). Lifted at 1.18× while held, a 200 ms timing to 1× on the
  // seal's curve when it lands; no spring, no spreading copy (the halo). Mutation seen red: the spring put back.
  it("stamps: the solid seal hangs lifted at 1.18× while held and drops to 1× in 200 ms, with no halo copy", async () => {
    mockConclude.mockResolvedValue({ data: {} });
    open();
    const scale = () => (StyleSheet.flatten(screen.getByTestId("seal-solid", { includeHiddenElements: true }).props.style).transform as { scale: number }[])[0].scale;
    expect(scale()).toBe(1);
    fireEvent.press(screen.getByTestId("seal-option-RETRY"));
    fireEvent.changeText(screen.getByTestId("seal-notes"), "判词");
    fireEvent(screen.getByTestId("seal-hold"), "pressIn");
    expect(SEAL_LIFT).toBe(SEAL_MOTION.scaleFrom);
    expect(scale()).toBe(1.18);
    const timing = jest.spyOn(Animated, "timing");
    const spring = jest.spyOn(Animated, "spring");
    fireEvent(screen.getByTestId("seal-hold"), "longPress");
    // jest does not run the frames, so ask what was started.
    expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 1, duration: 200, useNativeDriver: true }));
    expect(spring).not.toHaveBeenCalled();
    expect(screen.queryByTestId("seal-ink", { includeHiddenElements: true })).toBeNull();
    timing.mockRestore();
    spring.mockRestore();
    await act(async () => {});
  });

  // The `.start()` sat inside the line's comment (2026-12-26 to 2027-01-02): the seal stood still for the whole second.
  it("fills while held: the one-second timing is started, not only made", () => {
    open();
    fireEvent.press(screen.getByTestId("seal-option-RETRY"));
    fireEvent.changeText(screen.getByTestId("seal-notes"), "判词");
    const start = jest.fn();
    const timing = jest.spyOn(Animated, "timing").mockReturnValue({ start, stop: jest.fn(), reset: jest.fn() } as never);
    fireEvent(screen.getByTestId("seal-hold"), "pressIn");
    expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 1, duration: 1000 }));
    expect(start).toHaveBeenCalledTimes(1);
    timing.mockRestore();
  });

  it("reduce motion: no lift while held, and the seal fades in over 120 ms when it lands", async () => {
    const rm = jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    mockConclude.mockResolvedValue({ data: {} });
    open();
    await act(async () => {});
    const scale = () => (StyleSheet.flatten(screen.getByTestId("seal-solid", { includeHiddenElements: true }).props.style).transform as { scale: number }[])[0].scale;
    fireEvent.press(screen.getByTestId("seal-option-RETRY"));
    fireEvent.changeText(screen.getByTestId("seal-notes"), "判词");
    fireEvent(screen.getByTestId("seal-hold"), "pressIn");
    expect(scale()).toBe(1);
    const timing = jest.spyOn(Animated, "timing");
    fireEvent(screen.getByTestId("seal-hold"), "longPress");
    expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 1, duration: SEAL_MOTION.reduced.durationMs }));
    expect(timing).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ duration: SEAL_MOTION.durationMs }));
    timing.mockRestore();
    rm.mockResolvedValue(false);
    await act(async () => {});
  });

  it("a refusal buzzes as an error", async () => {
    mockConclude.mockRejectedValue({ response: { status: 400, data: { detail: "不行" } } });
    open();
    fireEvent.press(screen.getByTestId("seal-option-RETRY"));
    fireEvent.changeText(screen.getByTestId("seal-notes"), "判词");
    fireEvent(screen.getByTestId("seal-hold"), "longPress");
    await waitFor(() => expect(Haptics.notificationAsync).toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Error));
    expect(Haptics.notificationAsync).not.toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Success);
  });

  it("a refusal the app has no words for is shown as the server said it, and nothing is sealed", async () => {
    mockConclude.mockRejectedValue({ response: { status: 400, data: { detail: "未受洗的灵魂不入炼狱。", code: "purgatory_unbaptized" } } });
    const sealed = open({ civilization: "EUROPEAN" });
    fireEvent.press(screen.getByTestId("seal-option-PURGATORY"));
    fireEvent.changeText(screen.getByTestId("seal-notes"), "判词");
    fireEvent(screen.getByTestId("seal-hold"), "longPress");
    await waitFor(() => expect(mockConclude).toHaveBeenCalledWith("j-1", { verdict: "PURGATORY", notes: "判词" }));
    await act(async () => {});
    expect(sealed).not.toHaveBeenCalled();
    expect(screen.getByTestId("seal-sheet")).toBeTruthy();
  });

  it("the failure line: the server's own sentence for a refusal the app has no words for; translated for known codes", () => {
    const t = (key: string) => key;
    const refused = (data: object) => ({ response: { status: 400, data } });
    expect(verdictFailure(t, refused({ detail: "未受洗的灵魂不入炼狱。", code: "purgatory_unbaptized" }))).toBe("未受洗的灵魂不入炼狱。");
    expect(verdictFailure(t, refused({ detail: "Not allowed." }))).toBe("Not allowed.");
    expect(verdictFailure(t, refused({ detail: "x", code: "fail_reason_required" }))).toBe("judgment.fail_reason_errors.fail_reason_required");
    expect(verdictFailure(t, refused({ detail: "English.", code: "heresy_trial_open" }))).toBe("judgment.claim.heresy_trial_open");
    expect(verdictFailure(t, new Error("network"))).toBe("officer_app.state.error_title");
  });

  it("shows the dashed seal before it is set", () => {
    open();
    expect(screen.getByTestId("seal-pending")).toBeTruthy();
  });
});

describe("what the seal note promises (用户 2026-11-14)", () => {
  const flow = zh.officer_app.seal.hold_note_flow;
  const final = zh.officer_app.seal.hold_note;
  const retry = zh.officer_app.seal.hold_note_retry;

  // FAILED opens RejectFields, which settles asynchronously: flush it before the test ends.
  it("an original case goes to approval after the seal; it does not claim the seal cannot be undone", async () => {
    open({ kind: "ORIGINAL" });
    fireEvent.press(screen.getByTestId("seal-option-FAILED"));
    await act(async () => {});
    expect(screen.getByText(flow)).toBeTruthy();
    expect(screen.queryByText(final)).toBeNull();
  });

  it("a rehearing verdict (重审 anywhere, 存疑 in 地府) opens a new case; a reopened case is final at once", async () => {
    open({ kind: "ORIGINAL" });
    fireEvent.press(screen.getByTestId("seal-option-RETRY"));
    expect(screen.getByText(retry)).toBeTruthy();
    expect(screen.queryByText(flow)).toBeNull();
    expect(screen.queryByText(final)).toBeNull();
    fireEvent.press(screen.getByTestId("seal-option-PURGATORY"));
    expect(screen.getByText(retry)).toBeTruthy();
    screen.unmount();
    open({ kind: "REOPEN" });
    fireEvent.press(screen.getByTestId("seal-option-FAILED"));
    await act(async () => {});
    expect(screen.getByText(final)).toBeTruthy();
    expect(screen.queryByText(flow)).toBeNull();
  });

  it("欧洲的炼狱 is a destination, so it goes to approval like any other", () => {
    open({ kind: "ORIGINAL", civilization: "EUROPEAN" });
    fireEvent.press(screen.getByTestId("seal-option-PURGATORY"));
    expect(screen.getByText(flow)).toBeTruthy();
  });
});
