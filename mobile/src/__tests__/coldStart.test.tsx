/**
 * The cold start (补足 C18): the ground, then the brand mark written in nine strokes at once
 * (描 0.6s · 停 0.3s, user decision 2026-10-01), then it recedes.
 */
import { readFileSync } from "fs";
import { join } from "path";

import { act, fireEvent, render, screen } from "@testing-library/react-native";
import * as SplashScreen from "expo-splash-screen";
import sharp from "sharp";
import { AccessibilityInfo, StyleSheet } from "react-native";
import { Path } from "react-native-svg";

import { SafeAreaProvider } from "react-native-safe-area-context";

import { LOGIN_MARK, MARK_HEIGHT, MARK_WIDTH, SHAPE, STROKES, VIEWBOX, pathLength } from "@soulledger/mobile-ui/src/brandMark";
import { ColdStart, coldStart } from "../coldStart";
import type { SessionState } from "../session";
import { brand, motion, splash as SPLASH } from "@soulledger/mobile-ui/src/theme";
import { PROFILE } from "./stubApi";

// Every other suite gets jest.setup's inert double; this one tests the real thing.
jest.unmock("../coldStart");

let mockScheme: "light" | "dark" | null = "light";
jest.mock("react-native/Libraries/Utilities/useColorScheme", () => ({
  __esModule: true,
  default: () => mockScheme,
}));

/** The cold start is hidden from assistive tech; queries must ask for it. */
const H = { includeHiddenElements: true };
// Captured at import, before any beforeEach can clear the double: coldStart.tsx sets it at module load.
const splashOptionsAtLoad = jest.mocked(SplashScreen.setOptions).mock.calls.slice();
const flat = (el: { props: { style?: unknown } }) => StyleSheet.flatten(el.props.style as never) as Record<string, unknown>;
const signedIn = (overrides: Record<string, unknown> = {}): SessionState =>
  ({ status: "signedIn", profile: { ...PROFILE, ...overrides } }) as never;

describe("the cold start (补足 C18)", () => {
  const hide = SplashScreen.hideAsync as jest.Mock;
  let reduced = false;
  beforeEach(() => {
    coldStart.played = false;
    reduced = false;
    mockScheme = "light";
    hide.mockClear();
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockImplementation(async () => reduced);
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });
  const layout = () => fireEvent(screen.getByTestId("cold-start-skip", H), "layout", { nativeEvent: { layout: { width: 390, height: 844 } } });

  it("hides the native splash only once its own first frame is laid out; usable 480 after the mark is written and held, gone at 720", async () => {
    render(<ColdStart session={{ status: "signedOut" }} />);
    await act(async () => {});
    expect(screen.getByTestId("cold-start", H)).toBeTruthy();
    expect(hide).not.toHaveBeenCalled();
    layout();
    expect(hide).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(motion.coldStartDraw + motion.coldStartHold + motion.coldStartInteractive - 1));
    expect(screen.getByTestId("cold-start", H).props.pointerEvents).toBe("auto");
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByTestId("cold-start", H).props.pointerEvents).toBe("none");
    act(() => jest.advanceTimersByTime(motion.coldStart - motion.coldStartInteractive));
    expect(screen.queryByTestId("cold-start", H)).toBeNull();
  });

  it("the native splash goes when the cold start is over even if its layer was never laid out (iOS 27.3, 2026-12-28)", async () => {
    render(<ColdStart session={signedIn()} />);
    await act(async () => {});
    expect(screen.getByTestId("cold-start", H)).toBeTruthy();
    act(() => jest.advanceTimersByTime(motion.coldStartDraw + motion.coldStartHold + motion.coldStart - 1));
    expect(hide).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.queryByTestId("cold-start", H)).toBeNull();
    expect(hide).toHaveBeenCalledTimes(1);
  });

  it("the native splash goes at once — no fade of its own under the receding mark", () => {
    // Its default is a 400ms fade: under the lifting mark that read as two marks, offset.
    // Android reads only `duration`; iOS reads `fade`.
    expect(splashOptionsAtLoad).toEqual([[{ duration: 0, fade: false }]]);
  });

  it("frame 0 is the native splash's picture: its ground, no mark yet — every stroke undrawn", async () => {
    const plugins = require("../../app.json").expo.plugins as unknown[];
    const [, splash] = plugins.find((p) => Array.isArray(p) && p[0] === "expo-splash-screen") as [string, Record<string, never>];
    // The ground alone, each scheme its own canvas (Design v4 第六十一批 一): the mark is written by JS, so the native
    // splash carries none.
    expect(splash).toMatchObject({
      image: "./assets/splash-blank.png",
      backgroundColor: SPLASH.light.ground,
      dark: { image: "./assets/splash-blank.png", backgroundColor: SPLASH.dark.ground },
    });
    const { data, info } = await sharp(join(__dirname, "../../assets/splash-blank.png")).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    expect(data.some((v, k) => k % 4 === 3 && v > 0)).toBe(false);
    render(<ColdStart session={signedIn()} />);
    await act(async () => {});
    expect(flat(screen.getByTestId("cold-start-skip", H)).backgroundColor).toBe(splash.backgroundColor);
    // The Path elements themselves: the native one below them drops `animatedProps`.
    const strokes = screen.UNSAFE_getAllByType(Path).filter((el) => el.props.testID === "cold-start-stroke");
    expect(strokes).toHaveLength(STROKES.length);
    // Reanimated's jest mock never re-runs animated props, so the tree shows the first frame:
    // each dash pushed back by its whole stroke.
    strokes.forEach((el, i) => {
      const length = pathLength(STROKES[i][0]);
      expect(el.props.strokeDasharray).toEqual([length, length]);
      expect(el.props.animatedProps.strokeDashoffset).toBeCloseTo(length);
    });
    expect(flat(screen.getByTestId("cold-start-mark-layer", H))).toMatchObject({ opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] });
    expect(screen.queryByTestId("cold-start-seal", H)).toBeNull();
  });

  it("the mark's outline is the icon's own: SHAPE is soulledger-mark.svg's paths, its triangle cut folded in", () => {
    const svg = readFileSync(join(__dirname, "../../assets/brand/soulledger-mark.svg"), "utf8");
    const hole = svg.match(/<mask[\s\S]*?<path d="([^"]+)"/)![1];
    const shapes = [...svg.match(/<g fill="currentColor"[^>]*>([\s\S]*)<\/g>/)![1].matchAll(/<path d="([^"]+)"/g)].map((m) => m[1]);
    expect(SHAPE).toEqual([shapes[0], `${shapes[1]} ${hole}`, shapes[2]]);
    expect(VIEWBOX).toBe(svg.match(/viewBox="([^"]+)"/)![1]);
  });

  it("pathLength agrees with the browser's getTotalLength for every stroke", () => {
    // Chrome, 2026-10-01, on these exact centre lines.
    const browser = [1060.31, 377.13, 118.19, 153.89, 288.36, 173.3, 150.82, 239, 252];
    expect(STROKES.map(([d]) => pathLength(d))).toEqual(browser.map((b) => expect.closeTo(b, 0)));
    expect(() => pathLength("M0 0A10 10 0 0 0 5 0")).toThrow(/half-circle/);
    expect(() => pathLength("M0 0S1 1 2 2")).toThrow(/unsupported/);
  });

  it("the strokes write over coldStartDraw; after the hold the mark recedes by 480 — up 8, to 0.96, out — and the ground fades 480 → 720", async () => {
    // The curve is read off the calls that build it. Signed in: the 本世 page has no mark to land on.
    const R = jest.requireMock("react-native-reanimated") as Record<string, (...a: unknown[]) => unknown>;
    const timing = jest.spyOn(R, "withTiming");
    const delay = jest.spyOn(R, "withDelay");
    render(<ColdStart session={signedIn()} />);
    await act(async () => {});
    const recede = { duration: motion.coldStartInteractive, easing: expect.anything() };
    expect(timing.mock.calls).toEqual(expect.arrayContaining([[-8, recede], [0.96, recede], [0, recede]]));
    expect(timing.mock.calls).toContainEqual([1, { duration: motion.coldStartDraw, easing: expect.anything() }]);
    expect(timing.mock.calls).toContainEqual([0, { duration: motion.coldStart - motion.coldStartInteractive, easing: expect.anything() }]);
    const written = motion.coldStartDraw + motion.coldStartHold;
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual([written, written, written, written + motion.coldStartInteractive]);
    timing.mockRestore();
    delay.mockRestore();
  });

  describe("signed out: the mark lands on the sign-in page's mark (user 2026-11-21)", () => {
    const R = jest.requireMock("react-native-reanimated") as Record<string, (...a: unknown[]) => unknown>;
    const metrics = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };
    const play = async () => {
      render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ColdStart session={{ status: "signedOut" }} />
        </SafeAreaProvider>,
      );
      await act(async () => {});
    };

    it("after the hold it shrinks to LOGIN_MARK.size and moves to inset + LOGIN_MARK.top, centred, over 480 — still opaque; then the ground fades 480 → 720", async () => {
      const timing = jest.spyOn(R, "withTiming");
      const delay = jest.spyOn(R, "withDelay");
      await play();
      layout();
      // The cold start's mark is 112 wide, centred in the 844-tall layer; the page's sits 47 + 16 down, 66 wide.
      const centre = 47 + LOGIN_MARK.top + (LOGIN_MARK.size * MARK_HEIGHT) / MARK_WIDTH / 2;
      const move = { duration: motion.coldStartInteractive, easing: expect.anything() };
      expect(timing.mock.calls).toContainEqual([expect.closeTo(centre - 844 / 2, 6), move]);
      expect(timing.mock.calls).toContainEqual([expect.closeTo(LOGIN_MARK.size / 112, 6), move]);
      expect(timing.mock.calls).toContainEqual([0, { duration: motion.coldStart - motion.coldStartInteractive, easing: expect.anything() }]);
      // No recede: it does not lift 8, shrink to 0.96 or fade on its own — the ground's fade takes it onto the page's mark.
      expect(timing.mock.calls.map(([to]) => to)).not.toEqual(expect.arrayContaining([-8]));
      expect(timing.mock.calls.map(([to]) => to)).not.toEqual(expect.arrayContaining([0.96]));
      expect(timing.mock.calls.filter(([to, c]) => to === 0 && (c as { duration: number }).duration === motion.coldStartInteractive)).toEqual([]);
      const written = motion.coldStartDraw + motion.coldStartHold;
      expect(delay.mock.calls.map(([ms]) => ms)).toEqual([written, written, written + motion.coldStartInteractive]);
      expect(motion.coldStartInteractive).toBeLessThanOrEqual(480); // 第六十批: one moving part, at most 480
      timing.mockRestore();
      delay.mockRestore();
    });

    it("nothing moves until its own height is known: the target is measured against the laid-out layer", async () => {
      const timing = jest.spyOn(R, "withTiming");
      await play();
      expect(timing.mock.calls.map(([, c]) => (c as { duration: number }).duration)).toEqual([motion.coldStartDraw]);
      timing.mockRestore();
    });

    it("reduce motion: unchanged — nothing plays", async () => {
      reduced = true;
      await play();
      expect(screen.queryByTestId("cold-start", H)).toBeNull();
    });
  });

  it("a tap skips to the end", async () => {
    render(<ColdStart session={{ status: "signedOut" }} />);
    await act(async () => {});
    fireEvent.press(screen.getByTestId("cold-start-skip", H));
    expect(screen.queryByTestId("cold-start", H)).toBeNull();
  });

  it("reduce motion: nothing plays — the splash hides and the app is there", async () => {
    reduced = true;
    render(<ColdStart session={{ status: "signedOut" }} />);
    await act(async () => {});
    expect(screen.queryByTestId("cold-start", H)).toBeNull();
    expect(hide).toHaveBeenCalledTimes(1);
  });

  it("the civilization's welcome is due: that plays instead, never both", async () => {
    const first = signedIn({ welcomed_civilizations: [] });
    render(<ColdStart session={first} />);
    await act(async () => {});
    expect(screen.queryByTestId("cold-start", H)).toBeNull();
    expect(hide).toHaveBeenCalledTimes(1);
  });

  it("waits on a booting session, but only so long", async () => {
    render(<ColdStart session={{ status: "booting" }} />);
    await act(async () => {});
    expect(screen.queryByTestId("cold-start", H)).toBeNull();
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("cold-start", H)).toBeTruthy();
  });

  it("once per process: a remount (sign out, sign in) is not a cold start", async () => {
    const { unmount } = render(<ColdStart session={{ status: "signedOut" }} />);
    await act(async () => {});
    fireEvent.press(screen.getByTestId("cold-start-skip", H));
    unmount();
    render(<ColdStart session={signedIn()} />);
    await act(async () => {});
    expect(screen.queryByTestId("cold-start", H)).toBeNull();
  });
});

describe("第六十一批 一: the cold start's ground and mark follow the scheme", () => {
  beforeEach(() => {
    coldStart.played = false;
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockImplementation(async () => false);
  });
  const strokeColours = () =>
    new Set(screen.UNSAFE_getAllByType(Path).filter((el) => el.props.testID === "cold-start-stroke").map((el) => el.props.stroke));

  it("the token values are Design's: light canvas + deeper gold, dark canvas + brand gold -- not the brand's dark ground", () => {
    expect(SPLASH).toEqual({ light: { ground: "#F8F8F6", mark: "#8A6A24" }, dark: { ground: "#111113", mark: "#ECAA3D" } });
    expect(SPLASH.light.ground).not.toBe(brand.ground);
    expect(SPLASH.dark.ground).not.toBe(brand.ground);
  });

  it.each(["light", "dark"] as const)("%s: the JS frame paints app.json's ground for that scheme and its mark, never the other scheme's", async (scheme) => {
    mockScheme = scheme;
    const plugins = require("../../app.json").expo.plugins as unknown[];
    const [, native] = plugins.find((p) => Array.isArray(p) && p[0] === "expo-splash-screen") as [string, { backgroundColor: string; dark: { backgroundColor: string } }];
    const nativeGround = scheme === "dark" ? native.dark.backgroundColor : native.backgroundColor;
    render(<ColdStart session={{ status: "signedOut" }} />);
    await act(async () => {});
    expect(flat(screen.getByTestId("cold-start-skip", H)).backgroundColor).toBe(nativeGround);
    expect(nativeGround).toBe(SPLASH[scheme].ground);
    const other = scheme === "dark" ? "light" : "dark";
    expect(strokeColours()).toEqual(new Set([SPLASH[scheme].mark]));
    expect(strokeColours().has(SPLASH[other].mark)).toBe(false);
  });
});
