/**
 * app/workflow/[id]/page.tsx -- 加签: while an added signer owes a signature, the approver's passing
 * verdict is held (the server answers 409 `cosigners_pending`). The page greys 提交判决 for the
 * passing verdicts, says why with the ◇ line (the officer App's `wait_cosigner` key) and lists the
 * owed signer as ◐. A refusal and a signed co-signer are not held.
 */
import { fireEvent, screen } from "@testing-library/react";
import WorkflowDetailPage from "@/app/workflow/[id]/page";
import { tZh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  workflowApi: { get: jest.fn(), approveNode: jest.fn(), advance: jest.fn(), escalate: jest.fn() },
}));
const { workflowApi } = jest.requireMock("@soulledger/core/api") as { workflowApi: Record<"get" | "approveNode", jest.Mock> };

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "w1" }),
  useRouter: () => ({ push: jest.fn() }),
}));

let mockUser: { id: number; username: string; role: string; permissions: string[] } | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, zh: "stable", tf: (_k: string, f: string) => f, formatDateTime: (v: string) => `dt(${v})`, formatDate: (v: string) => v, locale: "zh-Hans", hydrated: true }));
jest.mock("@/src/contexts/ToastContext", () => ({ useToast: () => ({ showToast: jest.fn() }) }));

const NODE = {
  id: "n1",
  workflow: "w1",
  node_name: "判官初审",
  node_type: "EVALUATION",
  court_code: "第一殿",
  node_order: 1,
  approver_type: "ROLE",
  approver_role: "JUDGE",
  status: "PENDING",
  decided_at: null,
  notes: "",
};

function workflow(node: Record<string, unknown>) {
  return {
    data: {
      id: "w1",
      workflow_name: "转生配额审批",
      case_type: "OTHER",
      soul: "s1",
      soul_name: "张三",
      priority: 0,
      status: "IN_PROGRESS",
      is_appeal: false,
      cross_civilization: false,
      created_at: "2026-10-09T00:00:00Z",
      completed_at: null,
      judgment: null,
      current_node: "n1",
      can_approve: true,
      current_node_detail: { ...NODE, ...node },
      nodes: [{ ...NODE, ...node }],
      updated_at: "2026-10-09T00:00:00Z",
    },
  };
}

const OWED = { cosigners: [{ user_id: 2, name: "孟判官", signed: false }], waiting_on_cosigner: { id: 2, name: "孟判官" } };

function renderPage() {
  return renderWithProviders(<WorkflowDetailPage />, { i18n: false });
}

const pick = async (key: "approve" | "refuse") => fireEvent.click(await screen.findByLabelText(tZh(`workflow.detail.decision.other.${key}`)));
const submitButton = () => screen.getByRole("button", { name: tZh("workflow.detail.submit_decision") });

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { id: 1, username: "judge", role: "JUDGE", permissions: ["workflow.read", "workflow.approve"] };
});

describe("an added signer owes a signature", () => {
  beforeEach(() => workflowApi.get.mockResolvedValue(workflow(OWED)));

  it("lists the signer as ◐ pending and says why approving is held", async () => {
    renderPage();
    const list = await screen.findByTestId("cosigners");
    expect(list).toHaveTextContent(`◐ 孟判官 · ${tZh("officer_app.detail.cosigner_pending")}`);
    expect(screen.getByTestId("wait-cosigner")).toHaveTextContent(`◇ ${tZh("officer_app.detail.wait_cosigner", { name: "孟判官" })}`);
  });

  it("greys the submit button for an approval and sends nothing", async () => {
    renderPage();
    await pick("approve");
    expect(submitButton()).toBeDisabled();
    expect(submitButton()).toHaveAttribute("aria-describedby", "wait-cosigner");
    fireEvent.click(submitButton());
    expect(workflowApi.approveNode).not.toHaveBeenCalled();
  });

  it("does not hold a refusal", async () => {
    renderPage();
    await pick("refuse");
    expect(submitButton()).toBeEnabled();
  });
});

describe("nothing owed", () => {
  it("a signed co-signer is a tick and the button is free", async () => {
    workflowApi.get.mockResolvedValue(workflow({ cosigners: [{ user_id: 2, name: "孟判官", signed: true }], waiting_on_cosigner: null }));
    renderPage();
    expect(await screen.findByTestId("cosigners")).toHaveTextContent("✓ 孟判官");
    expect(screen.queryByTestId("wait-cosigner")).toBeNull();
    await pick("approve");
    expect(submitButton()).toBeEnabled();
  });

  it("a node with no co-signers shows neither the list nor the line", async () => {
    workflowApi.get.mockResolvedValue(workflow({}));
    renderPage();
    await pick("approve");
    expect(screen.queryByTestId("cosigners")).toBeNull();
    expect(screen.queryByTestId("wait-cosigner")).toBeNull();
    expect(submitButton()).toBeEnabled();
  });
});

// 2026-10-23: `required_verdicts` is a list, not a number; the progress showed 「1 / PASSED,FAILED」, or 「1 / 」 for `[]`.
describe("会签 progress and the verdicts a node accepts", () => {
  const SIGNED = [{ signer: 7, user_name: "甲", verdict: "PASSED", passed: true, at: "2026-10-09T00:00:00Z" }];

  it("counts passing signatures against the threshold, never the verdict list", async () => {
    workflowApi.get.mockResolvedValue(workflow({ kind: "COUNTERSIGN", signers_json: [7, 8, 9], threshold: 2, required_verdicts: ["PASSED", "FAILED"], signatures_json: SIGNED }));
    renderPage();
    expect(await screen.findByText("1 / 2")).toBeTruthy();
    expect(screen.queryByText(/PASSED/)).toBeNull();
  });

  it("a null threshold is all the signers, and [] verdicts still show a number", async () => {
    workflowApi.get.mockResolvedValue(workflow({ kind: "COUNTERSIGN", signers_json: [7, 8, 9], threshold: null, required_verdicts: [], signatures_json: SIGNED }));
    renderPage();
    expect(await screen.findByText("1 / 3")).toBeTruthy();
  });

  // 2026-12-30: two actions, not four verdicts; which value goes out follows the node's list, as in the officer App.
  const values = () => screen.getAllByRole("radio").map((r) => (r as HTMLInputElement).value);

  it("offers two actions carrying values the node accepts, never the four raw verdicts", async () => {
    workflowApi.get.mockResolvedValue(workflow({ required_verdicts: ["CONFIRMED", "REJECTED"] }));
    const first = renderPage();
    await screen.findAllByRole("radio");
    expect(values()).toEqual(["CONFIRMED", "REJECTED"]);
    first.unmount();
    workflowApi.get.mockResolvedValue(workflow({ required_verdicts: ["PASSED", "FAILED"] }));
    const second = renderPage();
    await screen.findAllByRole("radio");
    expect(values()).toEqual(["PASSED", "FAILED"]);
    second.unmount();
    workflowApi.get.mockResolvedValue(workflow({ required_verdicts: [] }));
    renderPage();
    await screen.findAllByRole("radio");
    expect(values()).toEqual(["PASSED", "REJECTED"]);
    for (const v of ["passed", "failed", "confirmed", "rejected", "skipped"]) {
      expect(screen.queryByLabelText(tZh(`workflow.verdicts.${v}`))).toBeNull();
    }
  });

  it("a node that takes only a pass offers no refusal", async () => {
    workflowApi.get.mockResolvedValue(workflow({ required_verdicts: ["PASSED"] }));
    renderPage();
    await screen.findAllByRole("radio");
    expect(values()).toEqual(["PASSED"]);
  });
});

// 2026-12-30: what a refusal does, from the server's `refusal_outcome` — which stop it goes back to and when it ends.
describe("the line under the two actions", () => {
  const OUTCOME = { kind: "RETURN", node_name: "初审", node_name_en: "First hearing", returns_used: 1, returns_max: 2, reopens_case: false };
  const serve = (over: Record<string, unknown>) => {
    const base = workflow({});
    workflowApi.get.mockResolvedValue({ data: { ...base.data, case_type: "ROUTINE", judgment: "j1", ...over } });
    renderPage();
  };
  const line = () => screen.findByTestId("decision-consequence");

  it("names the stop, which return this is and the limit", async () => {
    serve({ refusal_outcome: OUTCOME });
    expect(await line()).toHaveTextContent(tZh("workflow.detail.decision.returns", { action: "退回", node: "初审", nth: "2", max: "2" }));
    expect(screen.getByLabelText(tZh("workflow.detail.decision.judgment.approve"))).toBeTruthy();
    expect(screen.getByLabelText(tZh("workflow.detail.decision.judgment.refuse"))).toHaveAttribute("aria-describedby", "decision-consequence");
  });

  it("says the flow ends once the returns are used up, and that the case is heard again", async () => {
    serve({ refusal_outcome: { ...OUTCOME, kind: "END", node_name: null, node_name_en: null, returns_used: 2, reopens_case: true } });
    const said = await line();
    expect(said).toHaveTextContent(tZh("workflow.detail.decision.ends_limit", { action: "退回", max: "2" }));
    expect(said).toHaveTextContent(tZh("workflow.detail.decision.reopens"));
    expect(said).not.toHaveTextContent("初审");
  });

  it("an appeal's actions are named for the appeal, and no outcome draws no line", async () => {
    serve({ case_type: "APPEAL", refusal_outcome: null });
    expect(await screen.findByLabelText(tZh("workflow.detail.decision.appeal.approve"))).toBeTruthy();
    expect(screen.getByLabelText(tZh("workflow.detail.decision.appeal.refuse"))).toBeTruthy();
    expect(screen.queryByLabelText(tZh("workflow.detail.decision.judgment.refuse"))).toBeNull();
    expect(screen.queryByTestId("decision-consequence")).toBeNull();
  });
});
