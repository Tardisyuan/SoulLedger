/** The Apps' one way to send: a second press while the first is out does nothing (packages/mobile-ui/src/useSubmit.ts). */
import { act, renderHook } from "@testing-library/react-native";

import { useSubmit } from "@soulledger/mobile-ui/src/useSubmit";

function held() {
  let finish!: (v: string) => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<string>((res, rej) => ((finish = res), (fail = rej)));
  return { work: jest.fn(() => promise), finish, fail };
}

it("two presses before the screen redraws send once", async () => {
  const { result } = renderHook(() => useSubmit());
  const call = held();
  let first!: Promise<string | undefined>;
  let second!: Promise<string | undefined>;
  // One `act`: both presses read the same render, as two quick taps do.
  await act(async () => {
    first = result.current.run(call.work);
    second = result.current.run(call.work);
  });
  expect(call.work).toHaveBeenCalledTimes(1);
  expect(result.current.busy).toBe(true);
  await act(async () => call.finish("sent"));
  expect(await first).toBe("sent");
  expect(await second).toBeUndefined();
  expect(result.current.busy).toBe(false);
});

it("says which row is sending, and a press on another row waits its turn", async () => {
  const { result } = renderHook(() => useSubmit<"a" | "b">());
  const a = held();
  const b = held();
  await act(async () => void result.current.run(a.work, "a"));
  expect(result.current.running).toBe("a");
  await act(async () => void result.current.run(b.work, "b"));
  expect(b.work).not.toHaveBeenCalled();
  expect(result.current.running).toBe("a");
  await act(async () => a.finish(""));
  expect(result.current.running).toBeNull();
});

it("a failure reaches the caller and the next press goes out", async () => {
  const { result } = renderHook(() => useSubmit());
  const call = held();
  let caught: unknown;
  await act(async () => void result.current.run(call.work).catch((e: unknown) => (caught = e)));
  await act(async () => call.fail(new Error("no")));
  expect(caught).toEqual(new Error("no"));
  expect(result.current.busy).toBe(false);
  const again = jest.fn(async () => undefined);
  await act(async () => void (await result.current.run(again)));
  expect(again).toHaveBeenCalledTimes(1);
});
