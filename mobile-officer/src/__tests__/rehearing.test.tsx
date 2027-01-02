/** 第三次起的再审要殿管理员同意:判官从 ⋯ 提请,殿管理员在案子页同意或驳回(驳回要理由)。 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import { judgmentMoreItems, mayAskRehearing } from "../rules";
import { JudgmentActionBar } from "../screens/judgmentActions";
import { RehearingBlock } from "../screens/rehearing";
import { OFFICER, renderOfficer } from "./harness";

const mockRequest = jest.fn();
const mockDecide = jest.fn();
jest.mock("@soulledger/core/api/judgment", () => ({
  ...jest.requireActual("@soulledger/core/api/judgment"),
  judgmentApi: {
    requestRehearing: (...a: unknown[]) => mockRequest(...a),
    decideRehearing: (...a: unknown[]) => mockDecide(...a),
  },
}));

const ME = 7;
const CASE = { id: "j-1", case_number: "C-2291", soul_name: "周阿满", is_final: false, claimed_by: ME, claimed_by_name: "钟判官" };
const BARRED = { ...CASE, barred_verdicts: { RETRY: "retry_needs_lead" } };
const PENDING = { state: "PENDING" as const, requested_at: "2027-01-01T09:00:00Z", requested_by_name: "崔判官", reason: "证词不一", decision_note: "" };

beforeEach(() => jest.clearAllMocks());

it("is offered only while 重审 waits for the lead and nothing is pending", () => {
  expect(mayAskRehearing(BARRED)).toBe(true);
  expect(mayAskRehearing({ ...BARRED, rehearing: { state: "REFUSED" } })).toBe(true);
  expect(mayAskRehearing({ ...BARRED, rehearing: PENDING })).toBe(false);
  expect(mayAskRehearing(CASE as never)).toBe(false);
  expect(judgmentMoreItems("mine", true)[0]).toBe("ask_rehearing");
  expect(judgmentMoreItems("deferred", true)).toEqual(["release"]);
});

it("the judge asks from ⋯ with a reason", async () => {
  mockRequest.mockResolvedValue({});
  const onChanged = jest.fn();
  renderOfficer(
    <JudgmentActionBar data={BARRED as never} me={ME} reassignAsked={false} onAsked={() => {}} onChanged={onChanged} onWrite={() => {}} onDesk={() => {}} />,
    { user: { ...OFFICER, permissions: ["judgment.read", "judgment.execute"] } } as never,
  );
  fireEvent.press(await screen.findByTestId("judgment-more"));
  fireEvent.press(await screen.findByTestId("judgment-menu-ask_rehearing"));
  await screen.findByTestId("judgment-ask_rehearing-sheet");
  fireEvent.press(screen.getByTestId("judgment-sheet-confirm"));
  expect(mockRequest).not.toHaveBeenCalled();
  fireEvent.changeText(screen.getByTestId("judgment-reason"), " 证词不一 ");
  fireEvent.press(screen.getByTestId("judgment-sheet-confirm"));
  await waitFor(() => expect(mockRequest).toHaveBeenCalledWith("j-1", "证词不一"));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
});

function block(over: Partial<React.ComponentProps<typeof RehearingBlock>> = {}) {
  const onChanged = jest.fn();
  renderOfficer(<RehearingBlock data={CASE as never} rehearing={PENDING} canDecide held={false} onChanged={onChanged} {...over} />);
  return onChanged;
}

it("the lead reads who asked and why, and agrees", async () => {
  mockDecide.mockResolvedValue({});
  const onChanged = block();
  expect(await screen.findByText(/等殿管理员同意再审：崔判官/)).toBeTruthy();
  expect(screen.getByText(/证词不一/)).toBeTruthy();
  fireEvent.press(screen.getByTestId("rehearing-approve"));
  await waitFor(() => expect(mockDecide).toHaveBeenCalledWith("j-1", true, undefined));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
});

it("agreed: neither button answers until the case is read again", async () => {
  mockDecide.mockResolvedValue({});
  let landed!: () => void;
  const onChanged = jest.fn(() => new Promise<void>((done) => (landed = done)));
  block({ onChanged });
  fireEvent.press(await screen.findByTestId("rehearing-approve"));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  await act(async () => {}); // the send itself has ended; only the reload is out
  fireEvent.press(screen.getByTestId("rehearing-refuse"));
  fireEvent.press(screen.getByTestId("rehearing-approve"));
  await act(async () => {}); // the decision check is asynchronous: a second send would show only now
  expect(mockDecide).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("judgment-rehearing-sheet")).toBeNull();
  await act(async () => landed());
});

it("refusing needs a reason", async () => {
  mockDecide.mockResolvedValue({});
  const onChanged = block();
  fireEvent.press(await screen.findByTestId("rehearing-refuse"));
  await screen.findByTestId("judgment-rehearing-sheet");
  fireEvent.press(screen.getByTestId("judgment-sheet-confirm"));
  expect(mockDecide).not.toHaveBeenCalled();
  fireEvent.changeText(screen.getByTestId("judgment-reason"), "证据已足");
  fireEvent.press(screen.getByTestId("judgment-sheet-confirm"));
  await waitFor(() => expect(mockDecide).toHaveBeenCalledWith("j-1", false, "证据已足"));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
});

it("an answer that came too late reloads the case", async () => {
  mockDecide.mockRejectedValue({ isAxiosError: true, response: { status: 409, data: { code: "request_closed" } } });
  const onChanged = block();
  await act(async () => {
    fireEvent.press(await screen.findByTestId("rehearing-approve"));
  });
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
});

it("anyone else reads it without buttons, and an answer is one line", async () => {
  block({ canDecide: false });
  expect(await screen.findByTestId("judgment-rehearing")).toBeTruthy();
  expect(screen.queryByTestId("rehearing-approve")).toBeNull();
  screen.unmount();
  block({ rehearing: { ...PENDING, state: "REFUSED", decision_note: "证据已足" } });
  expect(await screen.findByText(/没有同意再审。理由：证据已足/)).toBeTruthy();
  expect(screen.queryByTestId("rehearing-approve")).toBeNull();
});
