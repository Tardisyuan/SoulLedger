import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { RecoveryCodesPanel } from "@/src/components/auth/RecoveryCodesPanel";
import { I18nProvider } from "@/src/contexts/I18nContext";
import { ToastProvider } from "@/src/contexts/ToastContext";
import { COPY_RESET_MS, useCopy } from "@/src/hooks/useCopy";
import { zh } from "./support/zhBundle";

const setClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { value, configurable: true });

describe("useCopy", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    setClipboard(undefined);
  });

  it("copies, says so, and goes back to idle", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    const { result } = renderHook(() => useCopy());
    let ok: boolean | undefined;
    await act(async () => void (ok = await result.current.copy("abc")));
    expect(writeText).toHaveBeenCalledWith("abc");
    expect([ok, result.current.state]).toEqual([true, "copied"]);
    act(() => void jest.advanceTimersByTime(COPY_RESET_MS));
    expect(result.current.state).toBe("idle");
  });

  it.each([
    ["the browser refuses", { writeText: () => Promise.reject(new Error("denied")) }],
    ["there is no clipboard (plain http)", undefined],
  ])("reports failure when %s", async (_why, clipboard) => {
    setClipboard(clipboard);
    const { result } = renderHook(() => useCopy());
    let ok: boolean | undefined;
    await act(async () => void (ok = await result.current.copy("abc")));
    expect([ok, result.current.state]).toEqual([false, "failed"]);
  });

  it("with null, stays until reset", async () => {
    setClipboard({ writeText: () => Promise.resolve() });
    const { result } = renderHook(() => useCopy(null));
    await act(async () => void (await result.current.copy("abc")));
    act(() => void jest.advanceTimersByTime(COPY_RESET_MS * 10));
    expect(result.current.state).toBe("copied");
    act(() => result.current.reset());
    expect(result.current.state).toBe("idle");
  });

  it("leaves no timer behind, unmounted after the copy or during it", async () => {
    // React's own scheduler uses timers too: count only the hook's, by its delay.
    const set = jest.spyOn(globalThis, "setTimeout");
    const clear = jest.spyOn(globalThis, "clearTimeout");
    const mine = () => set.mock.results.filter((_, i) => set.mock.calls[i][1] === COPY_RESET_MS).map((r) => r.value);
    setClipboard({ writeText: () => Promise.resolve() });
    const after = renderHook(() => useCopy());
    await act(async () => void (await after.result.current.copy("abc")));
    expect(mine()).toHaveLength(1);
    after.unmount();
    expect(clear).toHaveBeenCalledWith(mine()[0]);

    let settle = () => {};
    setClipboard({ writeText: () => new Promise<void>((r) => (settle = r)) });
    const during = renderHook(() => useCopy());
    const pending = during.result.current.copy("abc");
    during.unmount();
    settle();
    expect(await pending).toBe(true);
    expect(mine()).toHaveLength(1);
    set.mockRestore();
    clear.mockRestore();
  });
});

it("recovery codes: a copy that failed is said, not silent", async () => {
  setClipboard(undefined);
  render(
    <I18nProvider>
      <ToastProvider>
        <RecoveryCodesPanel codes={["aaaa-bbbb"]} username="judge" />
      </ToastProvider>
    </I18nProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: zh("mfa.setup.copy_all") }));
  expect(await screen.findByText(zh("common.value.id_copy_failed"))).toBeInTheDocument();
  expect(screen.queryByText(zh("common.value.copied"))).toBeNull();
});
