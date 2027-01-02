/**
 * A sheet on its way down shows what it showed and takes no touch (packages/mobile-ui/src/feedback.tsx `Sheet`).
 * Its own file: the shared stand-in removes the sheet at once, and what is asked here is the slide before it is gone.
 */
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { BottomSheetModal } from "@gorhom/bottom-sheet";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { Sheet } from "@soulledger/mobile-ui/src/feedback";

jest.mock("@gorhom/bottom-sheet", () => {
  const React = jest.requireActual("react");
  const Pass = ({ children }: { children: unknown }) => children;
  return {
    __esModule: true,
    BottomSheetModal: React.forwardRef(function Modal({ children }: { children: unknown }, ref: unknown) {
      React.useImperativeHandle(ref, () => ({ present: () => {}, dismiss: () => {} })); // still sliding
      return children;
    }),
    BottomSheetScrollView: Pass,
    BottomSheetBackdrop: () => null,
    useBottomSheetInternal: () => ({}),
    useGestureEventsHandlersDefault: () => ({}),
    ANIMATION_SOURCE: {},
  };
});

jest.mock("react-native-safe-area-context", () => ({ ...jest.requireActual("react-native-safe-area-context"), useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

const decided = jest.fn();
/** As the decision screens do: the content and what 确认 does are read from the state 取消 clears. */
function Case() {
  const [asking, setAsking] = useState<"reject" | null>("reject");
  return (
    <Sheet open={asking !== null} onClose={() => setAsking(null)} edge="black" closeLabel="close">
      <Text testID="title">{asking === "reject" ? "reject it" : "uphold it"}</Text>
      <Pressable testID="cancel" onPress={() => setAsking(null)} />
      <Pressable testID="confirm" onPress={() => decided(asking === "reject" ? "rejected" : "upheld")} />
    </Sheet>
  );
}

it("取消, then a quick 确认: nothing is decided, and the title does not turn into the other decision", () => {
  render(<Case />);
  fireEvent.press(screen.getByTestId("cancel"));
  expect(screen.getByTestId("title").props.children).toBe("reject it");
  fireEvent.press(screen.getByTestId("confirm"));
  expect(decided).not.toHaveBeenCalled();
});

it("while it is up, 确认 works", () => {
  render(<Case />);
  fireEvent.press(screen.getByTestId("confirm"));
  expect(decided).toHaveBeenCalledWith("rejected");
});

it("tells the caller only about a close it did not ask for: the end of its own must not close what it opened next", () => {
  const slidOut = () => act(() => screen.UNSAFE_getByType(BottomSheetModal).props.onDismiss());
  const onClose = jest.fn();
  const sheet = (open: boolean) => (
    <Sheet open={open} onClose={onClose} edge="black" closeLabel="close">
      <Text>x</Text>
    </Sheet>
  );
  render(sheet(true));
  screen.rerender(sheet(false));
  slidOut();
  expect(onClose).not.toHaveBeenCalled();
  screen.rerender(sheet(true));
  slidOut(); // a drag, the scrim
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("takes the touch itself from the moment it closes, before the native view hears `pointerEvents`", () => {
  const takes = () => screen.UNSAFE_getAllByType(View).filter((v) => v.props.onStartShouldSetResponderCapture).map((v) => v.props.onStartShouldSetResponderCapture());
  render(<Case />);
  expect(takes()).toEqual([false]);
  fireEvent.press(screen.getByTestId("cancel"));
  expect(takes()).toEqual([true]);
});
