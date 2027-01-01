/** Design batch 68 六: a row that leaves a list fades for `rowOut` (160) in its place, then is gone; 80 under reduce motion. */
import { act, render, screen } from "@testing-library/react-native";
import { AccessibilityInfo, Animated, Text } from "react-native";

import { RowOut, useLeavingRows, withLeaving } from "@soulledger/mobile-ui/src/leavingRows";
import { motion } from "@soulledger/mobile-ui/src/theme";

function List({ rows }: { rows: string[] | null }) {
  return useLeavingRows(rows, (r) => r).map(({ key, item, leaving }) => (
    <RowOut key={key} leaving={leaving}>
      <Text testID="row">{item}</Text>
    </RowOut>
  ));
}
const drawn = () => screen.queryAllByTestId("row", { includeHiddenElements: true }).map((n) => n.props.children);
const reachable = () => screen.queryAllByTestId("row", { includeHiddenElements: false }).map((n) => n.props.children);
const wait = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it("keeps its place for 160, out of reach, then goes", async () => {
  expect(motion.rowOut).toBe(160);
  render(<List rows={["a", "b", "c"]} />);
  screen.rerender(<List rows={["a", "c"]} />);
  expect(drawn()).toEqual(["a", "b", "c"]);
  expect(reachable()).toEqual(["a", "c"]);
  await wait(159);
  expect(drawn()).toEqual(["a", "b", "c"]);
  await wait(1);
  expect(drawn()).toEqual(["a", "c"]);
});

it("it fades to nothing over that time (one fade, started); seen on an iOS 27 simulator 2027-01-01", () => {
  const start = jest.fn();
  const timing = jest.spyOn(Animated, "timing").mockReturnValue({ start, stop: jest.fn(), reset: jest.fn() } as never);
  render(<List rows={["a", "b"]} />);
  expect(timing).not.toHaveBeenCalled();
  screen.rerender(<List rows={["a"]} />);
  expect(timing).toHaveBeenCalledTimes(1);
  expect(timing.mock.calls[0][1]).toMatchObject({ toValue: 0, duration: 160 });
  expect(start).toHaveBeenCalledTimes(1);
});

it("the last row fades too; one that comes back is a row again", async () => {
  render(<List rows={["a"]} />);
  screen.rerender(<List rows={[]} />);
  expect(drawn()).toEqual(["a"]);
  screen.rerender(<List rows={["a"]} />);
  await wait(500);
  expect(reachable()).toEqual(["a"]);
});

it("another list is not a list whose rows left", () => {
  render(<List rows={["a", "b"]} />);
  screen.rerender(<List rows={["x"]} />);
  expect(drawn()).toEqual(["x"]);
  screen.rerender(<List rows={null} />);
  expect(drawn()).toEqual([]);
});

it("two neighbours leave in their order", () => {
  const rows = (...keys: string[]) => keys.map((key) => ({ key, item: key, leaving: false }));
  expect(withLeaving(rows("a", "b", "c", "d"), rows("d", "new")).map((r) => r.key)).toEqual(["a", "b", "c", "d", "new"]);
});

it("reduce motion: an 80 fade", async () => {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  render(<List rows={["a", "b"]} />);
  await wait(0);
  screen.rerender(<List rows={["a"]} />);
  await wait(79);
  expect(drawn()).toEqual(["a", "b"]);
  await wait(1);
  expect(drawn()).toEqual(["a"]);
});
