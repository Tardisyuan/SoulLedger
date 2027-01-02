/**
 * A native Modal is a window above the app, so the lock's view under it covers nothing: the lock page is drawn inside
 * every open Modal as well (packages/mobile-ui/src/lockLayer.tsx; security review 2027-01-02).
 */
import { fireEvent, render, screen, within } from "@testing-library/react-native";
import { Text, View } from "react-native";

import { LockView } from "@soulledger/mobile-ui/src/lockView";
import { FadeModal } from "@soulledger/mobile-ui/src/ui";

const onUnlock = jest.fn();
const onClose = jest.fn();
const H = { includeHiddenElements: true };

function Page({ locked, cover = true }: { locked: boolean; cover?: boolean }) {
  return (
    <>
      <FadeModal testID="photo" visible onRequestClose={onClose}>
        <Text>letter</Text>
      </FadeModal>
      {cover ? <LockView locked={locked} mark={<View />} title="LOCKED" unlockLabel="FACE" onUnlock={onUnlock} passwordLabel="PASSWORD" onPassword={jest.fn()} /> : null}
    </>
  );
}

beforeEach(() => jest.clearAllMocks());

it("draws the lock inside an open Modal, last, with a button that works, and takes it away with the lock", () => {
  const { rerender } = render(<Page locked />);
  const modal = within(screen.getByTestId("photo", H));
  expect(modal.getByTestId("app-lock", H)).toBeTruthy();
  const order = JSON.stringify(screen.toJSON());
  expect(order.indexOf("letter")).toBeLessThan(order.indexOf("LOCKED"));
  fireEvent.press(modal.getByTestId("app-lock-bio", H));
  expect(onUnlock).toHaveBeenCalledTimes(1);

  rerender(<Page locked cover={false} />);
  expect(within(screen.getByTestId("photo", H)).queryByTestId("app-lock", H)).toBeNull();
});

it("covers it too on the way to the background", () => {
  render(<Page locked={false} />);
  expect(within(screen.getByTestId("photo", H)).getByTestId("app-lock-cover", H)).toBeTruthy();
});

it("under the lock Android's back key does not close the Modal; without it, it does", () => {
  const { rerender } = render(<Page locked />);
  fireEvent(screen.getByTestId("photo", H), "requestClose");
  expect(onClose).not.toHaveBeenCalled();
  rerender(<Page locked cover={false} />);
  fireEvent(screen.getByTestId("photo", H), "requestClose");
  expect(onClose).toHaveBeenCalledTimes(1);
});
