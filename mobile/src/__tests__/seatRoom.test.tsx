/** 抢转生名额的候场页:服务端说什么就画什么,离开就不再问。 */
import { NavigationContainer } from "@react-navigation/native";
import { act, fireEvent, screen } from "@testing-library/react-native";

import { translate } from "@soulledger/mobile-ui/src/i18n";
import { installMobilePlatform } from "@soulledger/mobile-ui/src/platform";
import { SeatRoomScreen } from "../screens/seatRoom";
import { renderSoul } from "./harness";
import { stubApi } from "./stubApi";

const mockGoBack = jest.fn();
let mockParams = { position: 3 as number | null, nextOpening: "2027-04-01T12:00:00Z" as string | null };
jest.mock("@react-navigation/native", () => ({
  ...jest.requireActual("@react-navigation/native"),
  useNavigation: () => ({ navigate: jest.fn(), goBack: mockGoBack, addListener: () => () => {} }),
  useRoute: () => ({ params: mockParams }),
}));

const zh = (key: string, params?: Record<string, string>) => translate("zh-Hans", `soul_app.${key}`, params);
const SEAT = "POST /me/rebirth-applications/seat/";
const OPENS = "2027-03-01T12:00:00Z";
const no = (code: string, more: object = {}) => ({ status: 409, data: { code, ...more } });
const busy = (ahead: number, left: number, wait: number) => no("rebirth_grab_busy", { ahead, left, wait_seconds: wait, retry_after: Math.min(wait, 20) });
const held = { status: 200, data: { held: "GRAB", held_until: "2027-03-08T12:00:00Z" } };

const pass = async (seconds: number) => {
  // In steps: each answer arms the next timer.
  for (let n = 0; n < seconds; n++) await act(async () => void (await jest.advanceTimersByTimeAsync(1000)));
};
const open = async () => {
  const view = renderSoul(<NavigationContainer><SeatRoomScreen /></NavigationContainer>);
  await act(async () => void (await jest.advanceTimersByTimeAsync(50)));
  return view;
};
const text = (id: string) => screen.getByTestId(id).props.children;
const asked = (calls: { method: string }[]) => calls.filter((c) => c.method === "POST").length;

beforeEach(() => {
  installMobilePlatform();
  mockGoBack.mockReset();
  mockParams = { position: 3, nextOpening: "2027-04-01T12:00:00Z" };
  jest.useFakeTimers({ now: Date.parse(OPENS) - 90_000 });
});
afterEach(() => jest.useRealTimers());

it("counts down to the opening without asking again, then shows its turn, then the place", async () => {
  const calls = stubApi({
    [SEAT]: [no("rebirth_grab_prequeue", { opens_at: OPENS, retry_after: 90 }), busy(240, 50, 90), busy(60, 20, 20), held],
  });
  await open();
  expect(text("room-countdown")).toBe("01:30");
  expect(text("room-rule")).toBe(zh("seat.prequeue_rule"));
  await pass(60);
  expect(text("room-countdown")).toBe("00:30");
  expect(asked(calls)).toBe(1);
  await pass(30); // the opening: asked again within a second or so
  expect(text("room-opens")).toBe(zh("seat.numbering"));
  await pass(2);
  expect(text("room-ahead")).toBe(zh("seat.ahead", { n: "240" }));
  expect(text("room-estimate")).toBe(zh("seat.estimate_minutes", { n: "2" }));
  expect(text("room-left")).toBe(zh("seat.left_tight", { n: "50" }));
  expect(screen.getByTestId("room-bar").props.accessibilityValue.now).toBe(0);
  await pass(21);
  expect(text("room-estimate")).toBe(zh("seat.estimate_seconds", { n: "20" }));
  expect(screen.getByTestId("room-bar").props.accessibilityValue.now).toBe(75);
  await pass(21);
  expect(text("room-held")).toBe(zh("seat.held_GRAB"));
  expect(screen.queryByTestId("room-ahead")).toBeNull();
  await pass(30);
  expect(asked(calls)).toBe(4);
  fireEvent.press(screen.getByTestId("room-back"));
  expect(mockGoBack).toHaveBeenCalled();
});

it("keeps what it knows when nginx answers a crowd, and when the connection drops", async () => {
  stubApi({ [SEAT]: [no("rebirth_grab_busy", { retry_after: 3 }), busy(9, 20, 5), no("rebirth_grab_busy", { retry_after: 3 }), { status: 503, data: {} }, busy(4, 12, 5)] });
  await open();
  expect(text("room-gate")).toBe(zh("seat.numbering"));
  await pass(4);
  expect(text("room-ahead")).toBe(zh("seat.ahead", { n: "9" }));
  expect(text("room-left")).toBe(zh("seat.grab_left", { n: "20" }));
  await pass(6);
  expect(text("room-ahead")).toBe(zh("seat.ahead", { n: "9" }));
  expect(screen.queryByTestId("room-lost")).toBeNull();
  await pass(4);
  expect(text("room-ahead")).toBe(zh("seat.ahead", { n: "9" }));
  expect(text("room-lost")).toBe(zh("seat.reconnecting"));
  await pass(6);
  expect(text("room-ahead")).toBe(zh("seat.ahead", { n: "4" }));
  expect(screen.queryByTestId("room-lost")).toBeNull();
});

it("when the places are gone it says so, with the soul's number in the other line", async () => {
  const calls = stubApi({ [SEAT]: no("rebirth_grab_full") });
  await open();
  expect(text("room-full")).toBe(zh("errors.rebirth_grab_full"));
  expect(screen.getByText(zh("seat.still_in_line", { n: "3" }))).toBeTruthy();
  await pass(30);
  expect(asked(calls)).toBe(1);
});

it("a place whose answer was lost on the way is a place", async () => {
  stubApi({ [SEAT]: no("rebirth_seat_held") });
  await open();
  expect(text("room-held")).toBe(zh("seat.held_GRAB"));
});

it("any other refusal is said, and can be tried again", async () => {
  stubApi({ [SEAT]: [no("soup_not_taken"), busy(1, 5, 5)] });
  await open();
  expect(text("room-error")).toBe(zh("errors.soup_not_taken"));
  fireEvent.press(screen.getByText(zh("common.retry")));
  await pass(1);
  expect(text("room-ahead")).toBe(zh("seat.ahead", { n: "1" }));
});

it("stops asking once the page is left", async () => {
  const calls = stubApi({ [SEAT]: busy(9, 20, 5) });
  (await open()).unmount();
  await pass(30);
  expect(asked(calls)).toBe(1);
});
