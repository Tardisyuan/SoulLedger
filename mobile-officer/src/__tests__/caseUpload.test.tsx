/** 案卷附件上传(第五十四批 P-1/P-2):入口、进度行、失败重试 / 移除、离线置灰、没认领一行、结案无入口。 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import { OnlineContext } from "@soulledger/mobile-ui/src/online";
import { CaseUpload } from "../screens/caseUpload";
import { JudgmentCase } from "../screens/judgmentCase";
import { OFFICER, httpError, renderOfficer } from "./harness";

const mockPick = jest.fn();
const mockUpload = jest.fn();
jest.mock("../attachmentPicker", () => ({
  pickerAvailable: () => true,
  pickFiles: (...a: unknown[]) => mockPick(...a),
}));
jest.mock("@soulledger/core/api/judgment", () => ({
  ...jest.requireActual("@soulledger/core/api/judgment"),
  judgmentApi: { uploadAttachment: (...a: unknown[]) => mockUpload(...a), attachments: async () => mockAttachmentList() },
}));
jest.mock("@soulledger/core/api/souls", () => ({
  ...jest.requireActual("@soulledger/core/api/souls"),
  soulsApi: { records: async () => ({ data: [] }) },
}));

const mockAttachmentList = () => list;
const list = { items: [], count: 0, total_bytes: 0, max_file_bytes: 20 * 1048576, max_total_bytes: 100 * 1048576, max_count: 30, concluded: false } as never;
const photo = { uri: "file:///a.jpg", name: "a.jpg", type: "image/jpeg", size: 1000 };
const ui = (over: Partial<Parameters<typeof CaseUpload>[0]> = {}) => <CaseUpload judgmentId="j1" list={list} canWrite onUploaded={() => {}} {...over} />;

beforeEach(() => { mockPick.mockReset(); mockUpload.mockReset(); });

it("uploads a picked photo and tells the parent to reload", async () => {
  mockPick.mockResolvedValue([photo]);
  mockUpload.mockResolvedValue({});
  const onUploaded = jest.fn();
  renderOfficer(ui({ onUploaded }));
  fireEvent.press(screen.getByTestId("attach-camera"));
  await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1));
  expect(mockPick).toHaveBeenCalledWith("camera");
  expect(screen.queryByTestId("attach-row-1")).toBeNull();
});

it("a refused file keeps its row with only 移除; a network failure offers 重试", async () => {
  mockPick.mockResolvedValue([photo]);
  mockUpload.mockRejectedValueOnce(httpError(409, { code: "too_many" })).mockRejectedValueOnce(new Error("net"));
  renderOfficer(ui());
  fireEvent.press(screen.getByTestId("attach-library"));
  expect(await screen.findByTestId("attach-remove-1")).toBeTruthy();
  expect(screen.queryByTestId("attach-retry-1")).toBeNull();
  fireEvent.press(screen.getByTestId("attach-remove-1"));
  expect(screen.queryByTestId("attach-row-1")).toBeNull();
  fireEvent.press(screen.getByTestId("attach-library"));
  expect(await screen.findByTestId("attach-retry-2")).toBeTruthy();
});

it("two quick taps on 重试 send the file once", async () => {
  mockPick.mockResolvedValue([photo]);
  mockUpload.mockRejectedValueOnce(new Error("net")).mockReturnValue(new Promise(() => {}));
  renderOfficer(ui());
  fireEvent.press(screen.getByTestId("attach-library"));
  const retry = await screen.findByTestId("attach-retry-1");
  act(() => {
    fireEvent.press(retry);
    fireEvent.press(retry);
  });
  expect(mockUpload).toHaveBeenCalledTimes(2); // the first try, and one retry
});

// 「取消」 comes up where 「重试」 was, so a slower second tap landed on it and the file was gone (emulator 2027-01-02).
it("the second tap of a double tap does not cancel the retry it started; a later one does", async () => {
  mockPick.mockResolvedValue([photo]);
  mockUpload.mockRejectedValueOnce(new Error("net")).mockReturnValue(new Promise(() => {}));
  renderOfficer(ui());
  fireEvent.press(screen.getByTestId("attach-library"));
  fireEvent.press(await screen.findByTestId("attach-retry-1"));
  const signal = () => (mockUpload.mock.calls[1] as [unknown, unknown, { signal: AbortSignal }])[2].signal;
  fireEvent.press(screen.getByTestId("attach-cancel-1"));
  expect(signal().aborted).toBe(false);
  const later = Date.now() + 600;
  const clock = jest.spyOn(Date, "now").mockReturnValue(later);
  fireEvent.press(screen.getByTestId("attach-cancel-1"));
  expect(signal().aborted).toBe(true);
  clock.mockRestore();
});

// The error was read as `(e as …).response` without `?.`: a rejection with no value threw inside the catch, and the
// row stayed 上传中 for good.
it("a rejection with no value at all is a network failure with 重试", async () => {
  mockPick.mockResolvedValue([photo]);
  mockUpload.mockRejectedValueOnce(undefined);
  renderOfficer(ui());
  fireEvent.press(screen.getByTestId("attach-library"));
  expect(await screen.findByTestId("attach-retry-1")).toBeTruthy();
});

it("refuses a wrong type without sending", async () => {
  mockPick.mockResolvedValue([{ ...photo, name: "a.zip", type: "application/zip" }]);
  renderOfficer(ui());
  fireEvent.press(screen.getByTestId("attach-file"));
  expect(await screen.findByTestId("attach-remove-1")).toBeTruthy();
  expect(mockUpload).not.toHaveBeenCalled();
});

it("offline: the three entries are inert and the reason is written", () => {
  renderOfficer(<OnlineContext.Provider value={{ offline: true, back: 0 }}>{ui()}</OnlineContext.Provider>);
  fireEvent.press(screen.getByTestId("attach-camera"));
  expect(mockPick).not.toHaveBeenCalled();
  expect(screen.getByTestId("attach-offline")).toBeTruthy();
});

it("not claimed: one line, no entries; concluded: no entries", () => {
  const a = renderOfficer(ui({ canWrite: false }));
  expect(screen.getByTestId("attach-need-claim")).toBeTruthy();
  expect(screen.queryByTestId("attach-camera")).toBeNull();
  a.unmount();
  renderOfficer(ui({ list: { ...(list as object), concluded: true } as never }));
  expect(screen.getByTestId("attach-concluded")).toBeTruthy();
  expect(screen.queryByTestId("attach-camera")).toBeNull();
});

describe("the entry on the case (RBAC A4): the server's add_attachment wants judgment.execute and nothing else", () => {
  const judgment = { id: "j1", soul: "s1", cycle: 1, summary: "", claimed_by: OFFICER.id } as never;

  it("the claimant who no longer holds judgment.execute gets no entry", async () => {
    renderOfficer(<JudgmentCase data={judgment} onOpenRecord={() => {}} />, { user: { ...OFFICER, permissions: ["judgment.read"] } });
    expect(await screen.findByTestId("attach-need-claim")).toBeTruthy();
    expect(screen.queryByTestId("attach-camera")).toBeNull();
  });

  it("an officer holding judgment.execute gets it", async () => {
    renderOfficer(<JudgmentCase data={{ ...(judgment as object), claimed_by: 999 } as never} onOpenRecord={() => {}} />);
    expect(await screen.findByTestId("attach-camera")).toBeTruthy();
    expect(screen.queryByTestId("attach-need-claim")).toBeNull();
  });

  it("says how many records came in since the case opened, and nothing when none did", async () => {
    const { unmount } = renderOfficer(<JudgmentCase data={{ ...(judgment as object), records_since_opening: 2 } as never} onOpenRecord={() => {}} />);
    expect(await screen.findByTestId("records-since-opening")).toBeTruthy();
    unmount();
    renderOfficer(<JudgmentCase data={{ ...(judgment as object), records_since_opening: 0 } as never} onOpenRecord={() => {}} />);
    expect(await screen.findByTestId("judgment-case")).toBeTruthy();
    expect(screen.queryByTestId("records-since-opening")).toBeNull();
  });
});
