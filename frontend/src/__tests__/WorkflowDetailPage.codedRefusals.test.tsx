/**
 * app/workflow/[id]/page.tsx — coded refusals get a sentence of their own (2026-10-29).
 *
 * 越级推进最多到终审(审查 A,400 `escalate_past_final`);五逆判了通过的案子不能批(审查 J,400
 * `five_heinous_must_fail`)。Other refusals keep the server's `error` text.
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import WorkflowDetailPage from "@/app/workflow/[id]/page";
import { tZh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";
import { mockShowToast } from "./support/mocks";

jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  workflowApi: { get: jest.fn(), approveNode: jest.fn(), advance: jest.fn(), escalate: jest.fn() },
}));
const { workflowApi } = jest.requireMock("@soulledger/core/api") as {
  workflowApi: Record<"get" | "advance" | "escalate" | "approveNode", jest.Mock>;
};

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "w1" }),
  useRouter: () => ({ push: jest.fn() }),
}));

let mockUser: { id: number; username: string; role: string; permissions: string[] } | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, zh: "stable", tf: (_k: string, f: string) => f, formatDateTime: (v: string) => `dt(${v})`, formatDate: (v: string) => v, locale: "zh-Hans", hydrated: true }));
jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

const node = {
  id: "n1", workflow: "w1", node_name: "终审", node_type: "FINAL", court_code: "", node_order: 1,
  approver_type: "ROLE", approver_role: "JUDGE", status: "PENDING", decided_at: null, notes: "",
};
const WORKFLOW = {
  data: {
    id: "w1", workflow_name: "一站", case_type: "ROUTINE", soul: "s1", soul_name: "张三", priority: 0,
    status: "IN_PROGRESS", is_appeal: false, cross_civilization: false, created_at: "2026-10-29T00:00:00Z",
    completed_at: null, judgment: null, current_node: "n1", current_node_detail: node, nodes: [node], can_approve: true,
    updated_at: "2026-10-29T00:00:00Z",
  },
};

function renderPage() {
  return renderWithProviders(<WorkflowDetailPage />, { i18n: false });
}

const refused = (code: string, detail: string) => Promise.reject({ response: { status: 400, data: { code, status: 400, detail } } });

async function escalate() {
  renderPage();
  fireEvent.click((await screen.findAllByRole("button", { name: tZh("workflow.detail.escalate") }))[0]);
  fireEvent.change(document.getElementById("escalate-reason") as HTMLElement, { target: { value: "告假" } });
  fireEvent.click(screen.getAllByRole("button", { name: tZh("workflow.detail.escalate") })[1]);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { id: 2, username: "mod", role: "MODERATOR", permissions: ["workflow.read", "workflow.escalate", "workflow.approve"] };
  workflowApi.get.mockResolvedValue(WORKFLOW);
});

it("escalate_past_final reads as its own sentence, not the server's English", async () => {
  workflowApi.escalate.mockImplementation(() => refused("escalate_past_final", "The final review cannot be escalated past"));
  await escalate();
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("workflow.detail.refusals.escalate_past_final"), "error"));
  expect(mockShowToast).not.toHaveBeenCalledWith("The final review cannot be escalated past", "error");
});

it("advancing with nowhere to go reads as its own sentence, not the server's English", async () => {
  mockUser = { id: 2, username: "judge", role: "JUDGE", permissions: ["workflow.read", "workflow.advance"] };
  workflowApi.advance.mockImplementation(() => refused("no_successor", "No next node available or workflow already completed"));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: tZh("workflow.detail.advance") }));
  fireEvent.change(document.getElementById("advance-reason") as HTMLElement, { target: { value: "走不动" } });
  fireEvent.click(screen.getAllByRole("button", { name: tZh("workflow.detail.advance") })[1]);
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("workflow.detail.refusals.no_successor"), "error"));
  expect(mockShowToast).not.toHaveBeenCalledWith("No next node available or workflow already completed", "error");
});

it("an uncoded refusal still shows the server's error", async () => {
  workflowApi.escalate.mockImplementation(() => refused("something_else", "no"));
  await escalate();
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("no", "error"));
});

it("no_pending_node reads as the page's own sentence, not the server's English", async () => {
  workflowApi.escalate.mockImplementation(() => refused("no_pending_node", "No pending node to escalate past"));
  await escalate();
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("workflow.detail.escalate_error"), "error"));
  expect(mockShowToast).not.toHaveBeenCalledWith("No pending node to escalate past", "error");
});

it("five_heinous_must_fail on approval reads as its own sentence", async () => {
  workflowApi.approveNode.mockImplementation(() => refused("five_heinous_must_fail", "This node does not accept that verdict."));
  renderPage();
  fireEvent.click(await screen.findByLabelText(tZh("workflow.detail.decision.other.approve")));
  fireEvent.click(screen.getByRole("button", { name: tZh("workflow.detail.submit_decision") }));
  await waitFor(() =>
    expect(mockShowToast).toHaveBeenCalledWith(tZh("workflow.detail.refusals.five_heinous_must_fail"), "error"),
  );
});

it.each(["original_judge", "signed_elsewhere", "upheld_on_review"])("%s: the page says why instead of naming the stop's role", async (reason) => {
  workflowApi.get.mockResolvedValue({ data: { ...WORKFLOW.data, can_approve: false, blocked_reason: reason } });
  renderPage();
  expect(await screen.findByTestId("workflow-no-decision")).toHaveTextContent(tZh(`workflow.detail.refusals.${reason}`));
});

it.each(["signed_elsewhere", "upheld_on_review"])("%s: an officer barred from this stop reads why", async (code) => {
  workflowApi.approveNode.mockImplementation(() => refused(code, "You can't approve this step"));
  renderPage();
  fireEvent.click(await screen.findByLabelText(tZh("workflow.detail.decision.other.approve")));
  fireEvent.click(screen.getByRole("button", { name: tZh("workflow.detail.submit_decision") }));
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh(`workflow.detail.refusals.${code}`), "error"));
});

it("a heresy trial's approver rules on the repentance; any other flow is not asked", async () => {
  workflowApi.approveNode.mockImplementation(() => Promise.resolve(WORKFLOW));
  workflowApi.get.mockResolvedValue({ data: { ...WORKFLOW.data, case_type: "HERESY_TRIAL" } });
  const view = renderPage();
  const approve = tZh("workflow.detail.decision.other.approve");
  fireEvent.click(await screen.findByLabelText(approve));
  fireEvent.change(screen.getByLabelText(tZh("souls.denial_repented.label")), { target: { value: "YES" } });
  fireEvent.click(screen.getByRole("button", { name: tZh("workflow.detail.submit_decision") }));
  await waitFor(() => expect(workflowApi.approveNode).toHaveBeenCalledTimes(1));
  expect(workflowApi.approveNode.mock.calls[0][2]).toMatchObject({ verdict: "PASSED", denial_repented: true });
  view.unmount();

  workflowApi.get.mockResolvedValue(WORKFLOW);
  renderPage();
  fireEvent.click(await screen.findByLabelText(approve));
  expect(screen.queryByLabelText(tZh("souls.denial_repented.label"))).toBeNull();
});
