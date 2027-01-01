/**
 * app/workflow/[id]/page.tsx — 推进 asks for a reason (2026-10-29).
 *
 * The backend marks the stop moved past SKIPPED and writes an audit row, so `POST advance/` now requires
 * `reason` (400 `reason_required`). The button opens a reason field; an empty reason is stopped before the
 * request, and the reason is what is sent.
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
  workflowApi: Record<"get" | "advance", jest.Mock>;
};

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "w1" }),
  useRouter: () => ({ push: jest.fn() }),
}));

let mockUser: { id: number; username: string; role: string; permissions: string[] } | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, zh: "stable", tf: (_k: string, f: string) => f, formatDateTime: (v: string) => `dt(${v})`, formatDate: (v: string) => v, locale: "zh-Hans", hydrated: true }));
jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

function node(id: string, order: number) {
  return {
    id, workflow: "w1", node_name: `第${order}站`, node_type: "TRIAL", court_code: "", node_order: order,
    approver_type: "ROLE", approver_role: "JUDGE", status: "PENDING", decided_at: null, notes: "",
  };
}

function workflow(current: string) {
  const nodes = [node("n1", 1), node("n2", 2)];
  return {
    data: {
      id: "w1", workflow_name: "两站", case_type: "ROUTINE", soul: "s1", soul_name: "张三", priority: 0,
      status: "IN_PROGRESS", is_appeal: false, cross_civilization: false, created_at: "2026-10-29T00:00:00Z",
      completed_at: null, judgment: null, current_node: current,
      current_node_detail: nodes.find((n) => n.id === current), nodes, updated_at: "2026-10-29T00:00:00Z",
    },
  };
}

function renderPage() {
  return renderWithProviders(<WorkflowDetailPage />, { i18n: false });
}

const reasonField = () => document.getElementById("advance-reason");
const advanceButtons = () => screen.getAllByRole("button", { name: tZh("workflow.detail.advance") });

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { id: 2, username: "judge", role: "JUDGE", permissions: ["workflow.read", "workflow.approve", "workflow.advance"] };
  workflowApi.get.mockResolvedValue(workflow("n1"));
  workflowApi.advance.mockResolvedValue(workflow("n2"));
});

it("the advance button opens a reason field instead of advancing", async () => {
  renderPage();
  fireEvent.click((await screen.findAllByRole("button", { name: tZh("workflow.detail.advance") }))[0]);
  expect(reasonField()).not.toBeNull();
  expect(workflowApi.advance).not.toHaveBeenCalled();
});

it("an empty reason is stopped before the request", async () => {
  renderPage();
  fireEvent.click((await screen.findAllByRole("button", { name: tZh("workflow.detail.advance") }))[0]);
  fireEvent.click(advanceButtons()[1]);
  expect(mockShowToast).toHaveBeenCalledWith(tZh("workflow.detail.advance_needs_reason"), "error");
  expect(workflowApi.advance).not.toHaveBeenCalled();
});

it("the reason is sent with the advance", async () => {
  renderPage();
  fireEvent.click((await screen.findAllByRole("button", { name: tZh("workflow.detail.advance") }))[0]);
  fireEvent.change(reasonField() as HTMLElement, { target: { value: " 审批人休假 " } });
  fireEvent.click(advanceButtons()[1]);
  await waitFor(() => expect(workflowApi.advance).toHaveBeenCalledWith("w1", { reason: "审批人休假" }));
});

// 2026-12-30: whoever sealed the case does not push its flow on (backend 403 `own_sealed_case`).
describe("a case this reader sealed", () => {
  const ALL = ["workflow.read", "workflow.approve", "workflow.advance", "workflow.escalate"];
  const serve = (sealed_by_me: boolean) => {
    mockUser = { id: 2, username: "judge", role: "JUDGE", permissions: ALL };
    workflowApi.get.mockResolvedValue({ data: { ...workflow("n1").data, sealed_by_me } });
    renderPage();
  };

  it("shows neither 推进 nor 越级, and says why", async () => {
    serve(true);
    expect(await screen.findByTestId("workflow-own-sealed")).toHaveTextContent(tZh("workflow.detail.refusals.own_sealed_case"));
    for (const key of ["advance", "escalate"]) {
      expect(screen.queryByRole("button", { name: tZh(`workflow.detail.${key}`) })).toBeNull();
    }
  });

  it("another's case keeps both, without the line", async () => {
    serve(false);
    expect(await screen.findByRole("button", { name: tZh("workflow.detail.advance") })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: tZh("workflow.detail.escalate") })).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-own-sealed")).toBeNull();
  });
});

// 2026-12-30: 「历史」 left out every decision a return had re-opened, so its count disagreed with the soul's record.
it("the history tab draws the rounds a return re-opened, and counts what it draws", async () => {
  const first = {
    ...node("n1", 1), status: "COMPLETED", verdict: "PASSED", decided_at: "2026-10-29T03:00:00Z", approver: 7, approver_display_name: "孟判官",
    decision_history: [
      { round: 1, status: "COMPLETED", verdict: "PASSED", notes: "第一轮准了", decided_at: "2026-10-29T01:00:00Z", approver_id: 7, approver_name: "孟判官" },
      { event: "TIMEOUT", at: "2026-10-29T01:30:00Z" },
    ],
  };
  const second = {
    ...node("n2", 2),
    decision_history: [{ round: 1, status: "REJECTED", verdict: "REJECTED", notes: "证据不足", decided_at: "2026-10-29T02:00:00Z", approver_id: 8, approver_name: "陆判官" }],
  };
  workflowApi.get.mockResolvedValue({ data: { ...workflow("n2").data, nodes: [first, second], current_node_detail: second } });
  renderPage();
  const tab = (await screen.findAllByText(new RegExp(`^${tZh("workflow.detail.history")}`)))[0].closest("button")!;
  expect(tab).toHaveTextContent("3");
  fireEvent.click(tab);
  const rows = screen.getByText(/证据不足/).closest("ol")!.querySelectorAll("li");
  expect([...rows].map((li) => li.getAttribute("data-round"))).toEqual(["1", "1", null]);
  expect(rows[0]).toHaveTextContent("第一轮准了");
  expect(rows[1]).toHaveTextContent("陆判官");
  expect(rows[1]).toHaveTextContent(tZh("workflow.history.round", { n: "1" }));
  expect(rows[2]).not.toHaveTextContent(tZh("workflow.history.round", { n: "1" }));
});

it("the term under review and the judge's reason for a long one are on the page", async () => {
  const held = workflow("n1");
  workflowApi.get.mockResolvedValue({
    data: { ...held.data, sentence: { sentence_years: 401, default_term_years: 40, is_eternal: false, term_reason: "屡犯" } },
  });
  renderPage();
  const row = await screen.findByTestId("workflow-sentence");
  expect(row).toHaveTextContent(tZh("judgment.placement.term_years", { n: "401" }));
  expect(row).toHaveTextContent(tZh("disposition.term_reason", { reason: "屡犯" }));
});
