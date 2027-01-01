/**
 * 上诉走完之后的复核页(用户 2026-12-29):结论只能改轻,别的官员不能认领;终审官员不能再办案时,管理员接手。
 * 谁能认领、能不能维持由服务端说(`can_claim` / `must_amend`),这里只测页面照着画。
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import AppealReviewPage from "@/app/judgment/appeals/[id]/page";
import { renderWithProviders } from "./support/render";
import { tZh } from "./support/zhBundle";

const mockGet = jest.fn();
const mockClaim = jest.fn();
const mockDecide = jest.fn();
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, zh: "stable", locale: "zh-Hans", hydrated: true, formatDate: String, formatDateTime: String }));
jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: { id: 1, role: "JUDGE", permissions: ["judgment.read", "judgment.execute"], tenant: { code: "CN_DIYU" } }, permissionsReady: true }),
}));
jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  judgmentAppealsApi: { get: (...a: unknown[]) => mockGet(...a), claim: (...a: unknown[]) => mockClaim(...a), decide: (...a: unknown[]) => mockDecide(...a) },
}));

const appeal = (over = {}) => ({
  data: {
    id: "ap1", judgment: "j1", case_number: "CN-1", round: 2, reason: "冤", evidence: "", status: "IN_REVIEW", original_verdict: "FAILED",
    new_verdict: null, current_verdict: "FAILED", judgment_concluded_at: null, decision_note: "", decided_at: null, create_time: "2026-12-01",
    compensations: [], workflow: "w1", workflow_number: "WF-1", workflow_status: "COMPLETED", workflow_name: "申诉", workflow_name_en: "Appeal",
    ladder: { current: null, total: 1, stations: [{ order: 1, node: "n1", name: "终审", name_en: "", is_final: true, state: "AWAITING_FINAL", note: null }] },
    soul: "s1", soul_name: "李", reviewer: 1, reviewer_name: "酆都", claimed_at: null, judgment_notes: "", original_officer_ids: [9], deadline: null,
    can_claim: false, upheld_by_me: false, must_amend: true, ...over,
  },
});
const open = async () => {
  // `use(params)` suspends once.
  await act(async () => {
    renderWithProviders(<AppealReviewPage params={Promise.resolve({ id: "ap1" })} />, { i18n: false });
  });
};

it("终审官员作结论:「维持」与「不通过」不能选,写明原因;没走流程的申诉照旧两样都能选", async () => {
  mockGet.mockResolvedValue(appeal());
  await open();
  fireEvent.click(await screen.findByTestId("appeal-final-decide"));
  expect(await screen.findByTestId("appeal-outcome-UPHELD")).toBeDisabled();
  expect(screen.getByTestId("appeal-must-amend")).toHaveTextContent(tZh("appeals.error.appeal_granted"));
  fireEvent.click(screen.getByTestId("appeal-outcome-AMENDED"));
  const radios = within(screen.getByTestId("appeal-verdicts")).getAllByRole("radio") as HTMLInputElement[];
  expect(radios.filter((r) => !r.disabled).map((r) => r.value)).toEqual(["PASSED"]);
});

it("一次复核:维持可选,没有那句原因", async () => {
  mockGet.mockResolvedValue(appeal({ workflow: null, workflow_status: null, ladder: null, must_amend: false }));
  await open();
  fireEvent.click(await screen.findByTestId("appeal-decide"));
  expect(await screen.findByTestId("appeal-outcome-UPHELD")).toBeEnabled();
  expect(screen.queryByTestId("appeal-must-amend")).toBeNull();
});

it("终审官员不能再办案:能接手的人看到「接手作结论」,不能的看到灰键与原因", async () => {
  mockGet.mockResolvedValue(appeal({ reviewer: 7, can_claim: true }));
  mockClaim.mockResolvedValue({ data: {} });
  await open();
  fireEvent.click(await screen.findByTestId("appeal-take-over"));
  await waitFor(() => expect(mockClaim).toHaveBeenCalledWith("ap1"));
  expect(screen.queryByTestId("appeal-final-decide")).toBeNull();
});

it("放回待认领的走完申诉:不是终审官员的认领键是灰的", async () => {
  mockGet.mockResolvedValue(appeal({ status: "PENDING", reviewer: null, reviewer_name: null }));
  await open();
  expect(await screen.findByTestId("appeal-claim")).toBeDisabled();
  expect(screen.getByTestId("appeal-claim-reason")).toHaveTextContent(tZh("appeals.error.not_final_judge"));
});

it.each([
  ["一次复核", { status: "PENDING", reviewer: null, workflow: null, workflow_status: null, ladder: null }, "appeal-claim"],
  ["走完的申诉", { reviewer: 7 }, "appeal-final"],
])("判过维持原判的人:%s的键是灰的,说的是这条原因", async (_name, over, id) => {
  mockGet.mockResolvedValue(appeal({ upheld_by_me: true, ...over }));
  await open();
  expect(await screen.findByTestId(id === "appeal-final" ? "appeal-final-decide" : id)).toBeDisabled();
  expect(screen.getByTestId(`${id}-reason`)).toHaveTextContent(tZh("appeals.error.upheld_on_review"));
});

describe("作结论被拒", () => {
  const decideAndFail = async (error: unknown) => {
    mockGet.mockResolvedValue(appeal({ workflow: null, workflow_status: null, ladder: null, must_amend: false }));
    mockDecide.mockRejectedValue(error);
    await open();
    fireEvent.click(await screen.findByTestId("appeal-decide"));
    fireEvent.click(await screen.findByTestId("appeal-outcome-UPHELD"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "写了很久的意见" } });
    fireEvent.click(screen.getByTestId("appeal-decide-submit"));
    await waitFor(() => expect(mockDecide).toHaveBeenCalled());
  };

  it.each([
    ["事实不许的裁决", { response: { status: 409, data: { code: "mortal_sin_unrepented" } } }, "appeals.error.mortal_sin_unrepented"],
    ["断网", new Error("offline"), "judgment.claim.refused.generic"],
  ])("%s:弹层不关,意见还在", async (_name, error, key) => {
    await decideAndFail(error);
    expect(await screen.findByTestId("appeal-decide-in-dialog")).toHaveTextContent(tZh(key));
    expect(screen.getByRole("textbox")).toHaveValue("写了很久的意见");
  });

  it("申诉已有结论:弹层关掉", async () => {
    await decideAndFail({ response: { status: 409, data: { code: "appeal_closed" } } });
    await waitFor(() => expect(screen.queryByTestId("appeal-decide-submit")).toBeNull());
  });
});
