/**
 * A terminal WebSocket state has to offer a way out of itself.
 *
 * `WSClient` stops retrying once its budget is spent, and does not retry at
 * all after a 4001 (auth) close. Either way `status` becomes `"failed"` and
 * stays there for the life of the page. `ConnectionStatus` rendered a red dot
 * and the hardcoded English word "Failed", and offered nothing — while
 * `WebSocketContext` had been exporting `reconnect()` the whole time. The only
 * recovery an operator had was to guess that a page reload would help, on a
 * screen whose entire realtime layer had quietly stopped.
 *
 * The other two defects in the same 60 lines, both asserted below: every label
 * was hardcoded English in an app that ships three bundles, and the dots were
 * raw `bg-emerald-500` / `bg-yellow-500` / `bg-red-500`, so they rendered the
 * same colour in both themes while everything around them changed.
 */
import { act, render, renderHook, screen, fireEvent } from "@testing-library/react";

import {
  CONNECTED_HOLD_MS,
  ConnectionBanner,
  ConnectionStatus,
  DROP_GRACE_MS,
  FADE_MS,
  useConnectionBannerShown,
} from "@/src/components/connection-status";

import { mockShowToast } from "./support/mocks";

const mockReconnect = jest.fn();
let mockStatus = "connected";

jest.mock("@/src/contexts/WebSocketContext", () => ({
  useWebSocket: () => ({ status: mockStatus, reconnect: mockReconnect }),
}));

jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: { id: 1, username: "yama" } }),
}));

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ locale: "en", hydrated: true }));

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

describe("clicking a link with no network (2027-01-01)", () => {
  const setOnline = (on: boolean) => Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => on });
  afterEach(() => setOnline(true));
  const click = (el: HTMLElement) => fireEvent.click(el); // false = preventDefault was called

  it("offline: an in-app link is held and says why; a new-tab link and an online click go through", () => {
    setOnline(false);
    const onLink = jest.fn();
    const page = (
      <>
        <ConnectionBanner />
        <a href="/scheduler" onClick={onLink}>in</a>
        <a href="/scheduler" target="_blank" rel="noreferrer">tab</a>
      </>
    );
    const { unmount } = render(page);
    expect(click(screen.getByText("in"))).toBe(false);
    expect(onLink).not.toHaveBeenCalled();
    expect(mockShowToast).toHaveBeenCalledWith("connection.offline_link", "info");
    expect(click(screen.getByText("tab"))).toBe(true);
    unmount();
    setOnline(true);
    render(page);
    click(screen.getByText("in"));
    expect(onLink).toHaveBeenCalledTimes(1);
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  mockStatus = "connected";
});

describe("the connection indicator", () => {
  it("offers a way back when the socket has given up", () => {
    mockStatus = "failed";
    render(<ConnectionStatus />);

    fireEvent.click(screen.getByRole("button", { name: "connection.retry" }));

    expect(mockReconnect).toHaveBeenCalledTimes(1);
  });

  it("offers it from disconnected too, the other terminal state", () => {
    mockStatus = "disconnected";
    render(<ConnectionStatus />);

    expect(screen.getByRole("button", { name: "connection.retry" })).toBeInTheDocument();
  });

  it("does not offer it while the client is still trying on its own", () => {
    // A retry button during automatic reconnection invites the operator to
    // fight the backoff.
    for (const status of ["connected", "connecting", "reconnecting"]) {
      mockStatus = status;
      const { unmount } = render(<ConnectionStatus />);
      expect(screen.queryByRole("button", { name: "connection.retry" })).not.toBeInTheDocument();
      unmount();
    }
  });

  it("announces the state rather than leaving it to a coloured dot", () => {
    mockStatus = "failed";
    render(<ConnectionStatus />);

    // The dot is aria-hidden; without role="status" the link dropping is
    // invisible to a screen reader.
    expect(screen.getByRole("status")).toHaveTextContent("connection.failed");
  });

  it("takes every label from the bundles, not from the source", () => {
    // `t` is stubbed as identity here, so a hardcoded string would show up as
    // itself. All five labels were hardcoded English before this.
    for (const [status, key] of [
      ["connected", "connection.connected"],
      ["connecting", "connection.connecting"],
      ["reconnecting", "connection.reconnecting"],
      ["disconnected", "connection.disconnected"],
      ["failed", "connection.failed"],
    ] as const) {
      mockStatus = status;
      const { unmount } = render(<ConnectionStatus />);
      expect(screen.getByRole("status")).toHaveTextContent(key);
      unmount();
    }
  });

  it("paints the dot from status tokens, so it follows the theme", () => {
    mockStatus = "failed";
    const { container } = render(<ConnectionStatus />);

    const dot = container.querySelector("[aria-hidden='true']");
    expect(dot).toHaveStyle({ backgroundColor: "oklch(var(--color-status-error))" });
    // Assert the absence too: a raw palette class here is exactly what made
    // these three dots theme-blind.
    expect(dot?.className).not.toMatch(/bg-(red|emerald|yellow|green)-\d{3}/);
  });

  it("renders nothing at all when nobody is signed in", () => {
    mockStatus = "failed";
    jest.spyOn(require("@/src/contexts/TenantContext"), "useTenant").mockReturnValue({ user: null });
    const { container } = render(<ConnectionStatus />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("the connection pill (v4 第八批第 4 条: in the toolbar, a 2px rule on its lower edge)", () => {
  // The signed-out case above spies useTenant to null; clearAllMocks does not undo a spy.
  beforeEach(() => jest.restoreAllMocks());
  afterEach(() => jest.useRealTimers());

  const classes = (el: Element) => el.className.split(/\s+/);
  const advance = (ms: number) =>
    act(() => {
      jest.advanceTimersByTime(ms);
    });
  // 第六十批 P1: a drop shows only once it has lasted DROP_GRACE_MS. Most tests below start from one that has.
  const renderPill = () => {
    jest.useFakeTimers();
    const view = render(<ConnectionBanner />);
    advance(DROP_GRACE_MS);
    return view;
  };

  describe("第六十批 P1: the timing", () => {
    it("the numbers are the tokens: grace 1000, hold 3000, in / out 160", () => {
      const { motionTokens } = require("../../../packages/mobile-ui/src/theme.generated") as { motionTokens: Record<string, number> };
      expect([DROP_GRACE_MS, CONNECTED_HOLD_MS, FADE_MS]).toEqual([motionTokens.connectionGrace, motionTokens.connectionHold, motionTokens.connectionChip]);
      expect([DROP_GRACE_MS, CONNECTED_HOLD_MS, FADE_MS]).toEqual([1000, 3000, 160]);
    });

    it("a drop of 1 s or less shows nothing — not the reason, not 「已连上」 after", () => {
      jest.useFakeTimers();
      mockStatus = "reconnecting";
      const { rerender } = render(<ConnectionBanner />);
      expect(screen.queryByTestId("connection-banner")).toBeNull();
      advance(DROP_GRACE_MS - 1);
      expect(screen.queryByTestId("connection-banner")).toBeNull();
      mockStatus = "connected";
      rerender(<ConnectionBanner />);
      expect(screen.queryByTestId("connection-banner")).toBeNull();
      advance(CONNECTED_HOLD_MS + FADE_MS);
      expect(screen.queryByTestId("connection-banner")).toBeNull();
    });

    it("a longer drop opens with 「正在重连…」; 「已连上」 stands 3 s from the reconnect, however long the drop", () => {
      jest.useFakeTimers();
      mockStatus = "reconnecting";
      const { rerender } = render(<ConnectionBanner />);
      advance(DROP_GRACE_MS);
      const pill = screen.getByTestId("connection-banner");
      expect(pill).toHaveTextContent("connection.reconnecting");
      expect(classes(pill)).toEqual(expect.arrayContaining(["animate-content-in", "duration-fast"]));
      // The reconnecting line stays as long as the reconnect takes.
      advance(10_000);
      expect(screen.getByTestId("connection-banner")).toHaveTextContent("connection.reconnecting");
      mockStatus = "connected";
      rerender(<ConnectionBanner />);
      expect(screen.getByTestId("connection-banner")).toHaveTextContent("connection.connected");
      advance(CONNECTED_HOLD_MS - 1);
      expect(classes(screen.getByTestId("connection-banner"))).toContain("opacity-100");
      advance(1);
      expect(classes(screen.getByTestId("connection-banner"))).toContain("opacity-0");
      advance(FADE_MS);
      expect(screen.queryByTestId("connection-banner")).toBeNull();
    });
  });

  it("is a pill in the toolbar's row on desktop — not a bar fixed across the top of the viewport", () => {
    mockStatus = "failed";
    renderPill();
    const pill = screen.getByTestId("connection-banner");
    expect(pill).toHaveAttribute("role", "status");
    expect(pill).toHaveAttribute("aria-live", "polite");
    expect(classes(pill)).toEqual(expect.arrayContaining(["inline-flex", "h-7.5", "rounded-[9999px]"]));
    // Absence: Design E 组's 28px bar (fixed, full width, top of the viewport) is gone on desktop. The only
    // `fixed` left is the ≤ 768 float.
    expect(classes(pill).filter((c) => /^(fixed|inset-x-0|top-0|h-7|absolute)$/.test(c))).toEqual([]);
    expect(classes(pill)).toEqual(expect.arrayContaining(["max-[768px]:fixed", "max-[768px]:left-1/2", "max-[768px]:-translate-x-1/2"]));
  });

  it("draws the 2px rule absolutely, so the toolbar keeps its 52px and nothing below it moves", () => {
    mockStatus = "reconnecting";
    renderPill();
    const rule = screen.getByTestId("connection-rule");
    expect(classes(rule)).toEqual(expect.arrayContaining(["absolute", "inset-x-0", "h-0.5", "max-[768px]:hidden", "bg-[oklch(var(--color-amber))]"]));
  });

  it.each([
    ["reconnecting", "warn", "--color-amber", false],
    ["failed", "neg", "--color-danger", true],
    ["disconnected", "neg", "--color-danger", true],
  ] as const)("%s: tone %s, dot and rule in %s, retry %s", (status, tone, token, retry) => {
    mockStatus = status;
    renderPill();
    const pill = screen.getByTestId("connection-banner");
    expect(pill).toHaveAttribute("data-tone", tone);
    expect(pill).toHaveTextContent(`connection.${status}`);
    expect(classes(screen.getByTestId("connection-rule"))).toContain(`bg-[oklch(var(${token}))]`);
    if (retry) {
      fireEvent.click(screen.getByRole("button", { name: "connection.retry" }));
      expect(mockReconnect).toHaveBeenCalledTimes(1);
    } else {
      expect(screen.queryByRole("button")).toBeNull();
    }
  });

  it("the amber is a mark, never the words: the reason is ink", () => {
    mockStatus = "reconnecting";
    renderPill();
    const pill = screen.getByTestId("connection-banner");
    expect(classes(pill)).toContain("text-[oklch(var(--color-ink))]");
    expect(pill.className).not.toMatch(/text-\[oklch\(var\(--color-(warn|warning)\)\)\]/);
  });

  it("fades in over 160 and fades out over 160 (batch 58 M13)", () => {
    mockStatus = "failed";
    renderPill();
    for (const el of [screen.getByTestId("connection-banner"), screen.getByTestId("connection-rule")]) {
      expect(classes(el)).toEqual(expect.arrayContaining(["animate-content-in", "transition-opacity", "duration-fast", "ease-exit"]));
      expect(classes(el)).not.toContain("duration-base");
    }
  });

  it("once connected: says 「已连接」 for 3 s, then fades out over 160 (batch 58 M13)", () => {
    jest.useFakeTimers();
    mockStatus = "failed";
    const { rerender } = renderPill();
    mockStatus = "connected";
    rerender(<ConnectionBanner />);
    const pill = screen.getByTestId("connection-banner");
    expect(pill).toHaveAttribute("data-tone", "ok");
    expect(pill).toHaveTextContent("connection.connected");
    expect(pill).not.toHaveTextContent("connection.failed");
    expect(screen.queryByRole("button")).toBeNull();
    expect(classes(screen.getByTestId("connection-rule"))).toContain("bg-[oklch(var(--color-status-success))]");
    act(() => {
      jest.advanceTimersByTime(2999);
    });
    expect(classes(screen.getByTestId("connection-banner"))).toContain("opacity-100");
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(classes(screen.getByTestId("connection-banner"))).toContain("opacity-0");
    act(() => {
      jest.advanceTimersByTime(159);
    });
    expect(screen.getByTestId("connection-banner")).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId("connection-banner")).toBeNull();
  });

  it("drops again during the hold: back to the reason at once, not faded", () => {
    jest.useFakeTimers();
    mockStatus = "failed";
    const { rerender } = renderPill();
    mockStatus = "connected";
    rerender(<ConnectionBanner />);
    act(() => {
      jest.advanceTimersByTime(3050);
    });
    mockStatus = "failed";
    rerender(<ConnectionBanner />);
    const pill = screen.getByTestId("connection-banner");
    expect(pill).toHaveAttribute("data-tone", "neg");
    expect(classes(pill)).toContain("opacity-100");
    act(() => {
      jest.advanceTimersByTime(5000);
    });
    expect(screen.getByTestId("connection-banner")).toHaveAttribute("data-tone", "neg");
  });

  describe("离线(v3:navigator.onLine === false,随 offline / online 事件)", () => {
    const setOnline = (on: boolean) => {
      Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => on });
      act(() => {
        window.dispatchEvent(new Event(on ? "online" : "offline"));
      });
    };
    afterEach(() => setOnline(true));

    it("socket 连着也出胶囊:离线 · 当前内容可能不是最新版本,灰点,没有按钮", () => {
      jest.useFakeTimers();
      mockStatus = "connected";
      renderPill();
      expect(screen.queryByTestId("connection-banner")).toBeNull();

      setOnline(false);
      advance(DROP_GRACE_MS);
      const pill = screen.getByTestId("connection-banner");
      expect(pill).toHaveTextContent("connection.offline");
      // Absence: the socket reason is not what an offline pill says.
      expect(pill).not.toHaveTextContent("connection.connected");
      expect(pill).toHaveAttribute("data-tone", "offline");
      expect(classes(screen.getByTestId("connection-rule"))).toContain("bg-[oklch(var(--color-faint-text))]");
      // Design 第八批: offline has no button — queries refetch on `online`; a socket that gave up shows 重连 then.
      expect(screen.queryByRole("button")).toBeNull();

      setOnline(true);
      act(() => {
        jest.advanceTimersByTime(3000 + 160);
      });
      expect(screen.queryByTestId("connection-banner")).toBeNull();
    });

    it("the shell's hook says the same as the pill", () => {
      mockStatus = "connected";
      const { result } = renderHook(() => useConnectionBannerShown());
      expect(result.current).toBe(false);
      setOnline(false);
      expect(result.current).toBe(true);
    });
  });

  it("is not there while connected or still connecting", () => {
    for (const s of ["connected", "connecting"]) {
      mockStatus = s;
      const { container, unmount } = render(<ConnectionBanner />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });
});
