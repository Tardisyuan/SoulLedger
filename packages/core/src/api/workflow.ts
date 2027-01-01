import { api } from "./client";
import type { components } from "./generated/schema";
import type { PaginatedResponse } from "./users";

type Schemas = components["schemas"];

/*
 * `Required<…>` on a ModelSerializer's component: the schema has no request/response split, so a writable field
 * with a default reads as optional, yet the serializer sends every field it lists.
 */

/**
 * ApprovalWorkflowListSerializer — the element type of GET /workflows/. `number` = 审批编号(`WF-0582`);
 * `soul` is the pk, `soul_name` the name; `is_overdue` is the same rule as the `?overdue=` filter.
 */
export type ApprovalWorkflowListItem = Required<Schemas["ApprovalWorkflowList"]>;

/**
 * ApprovalWorkflowSerializer — GET /workflows/{id}/ and every action that answers with the flow.
 * `end_reason`: RETURN_LIMIT / SOUL_DEVOURED / CROSS_CANCELLED / BRANCH_SKIPPED / CASE_REOPENED / READING_CHANGED / TERM_SERVED, "" otherwise.
 * `current_node_detail` is null when there is no current node. `blocked_reason`: why this officer may not decide the
 * current stop although its role may be theirs (words: `workflow.detail.refusals`); null = no such reason.
 */
export type ApprovalWorkflow = Omit<Required<Schemas["ApprovalWorkflow"]>, "current_node_detail" | "nodes" | "segments" | "blocked_reason"> & {
  readonly blocked_reason?: "signed_elsewhere" | "original_judge" | "upheld_on_review" | null;
  readonly current_node_detail: ApprovalNode | null;
  readonly nodes: ApprovalNode[];
  readonly segments: WorkflowSegment[];
  /** The term the verdict under review gave; null when it gave none, or for another realm. `term_reason` is the judge's
   *  reason for a term over ten times the default. */
  readonly sentence?: {
    sentence_years: number | null;
    default_term_years: number | null;
    is_eternal: boolean;
    term_reason: string;
  } | null;
};

/** `WorkflowSegment.state` as shown: AWAITING_PICK / PICKED (not started) / RUNNING / DONE / SKIPPED. */
export type WorkflowSegmentState = "AWAITING_PICK" | "PICKED" | "RUNNING" | "DONE" | "SKIPPED";

/** WorkflowSegmentSerializer — one realm's run of stations. `go` / `total`: stations that run / all of them;
 *  `version` goes back with pick / adjust (409 `segment_changed`); `picked_by_name` is null for another realm. */
export type WorkflowSegment = Schemas["WorkflowSegment"];

/** WorkflowHistoryEntrySerializer — 选站 / 加减站 records. `kind`: picked / adjusted / default. */
export type WorkflowHistoryEntry = Schemas["WorkflowHistoryEntry"];

/** Why a station was skipped by a person; null when the engine skipped it by routing. */
export type WorkflowSkipKind = "AT_PICK" | "LATER" | "CANCELLED";

/** The refusal codes of pick / adjust / use-default / remind (`segments.SegmentRefused`). */
export type WorkflowSegmentRefusal =
  | "segment_changed"
  | "final_required"
  | "jump_target_required"
  | "unknown_node"
  | "not_allowed"
  | "not_foreign"
  | "segment_closed"
  | "segment_started"
  | "segment_done"
  | "not_picked"
  | "not_awaiting"
  | "node_locked"
  | "node_changed"
  | "one_segment"
  | "nothing_to_change"
  | "conflicting_change"
  | "reason_required"
  | "too_early"
  | "remind_too_soon"
  | "workflow_closed";

/** FlowPreviewStationSerializer — a station of `GET /workflows/flow-preview/`. An unticked one goes into
 *  `skip_node_orders` by its `node_order`; `approver` is null when a role has several people. */
export type FlowPreviewStation = Schemas["FlowPreviewStation"];

/**
 * A station whose rejection (`via: on_fail`) or condition branch (`via: branch`) leads to this one
 * (`JumpSourceSerializer`). `key` is its `node_order` before the flow exists (flow preview), its node id after.
 * While any of them still runs this station cannot be skipped (400 `jump_target_required`).
 */
export type JumpSource = Schemas["JumpSource"];

/** FlowPreviewSerializer — `GET /workflows/flow-preview/`. `foreign`: the realms that follow, which pick their own. */
export type FlowPreview = Schemas["FlowPreview"];

/** CrossJudgmentWorkflowSummarySerializer — the progress line on the cross-realm judgment page (W-4). */
export type CrossJudgmentWorkflowSummary = Omit<Schemas["CrossJudgmentWorkflowSummary"], "segments"> & {
  segments: WorkflowSegment[];
};

/** One signature on a 会签 node (`signatures_json`); `user_name` is null on another realm's station. */
export type NodeSignature = Schemas["NodeSignature"];

/**
 * ApprovalNodeSerializer. `approver` is the deciding user's pk; `approver_username` / `approver_display_name` are
 * null while undecided. `required_verdicts`: `[]` = no constraint. `timeout_action` is `""` when unset.
 * The two JSONField columns still `unknown` in the schema are spelled here: `evidence_json`, `decision_history`
 * (re-opened decisions and timeouts, oldest first). `branches_json` is instantiated (`target` is a node id) and
 * keeps this file's `TemplateBranch`: the schema's clause has `fact: string` and `value: unknown`.
 * `kind` / `skip_kind` are this file's unions, which `enumsMatchTheSchema.test.ts` holds equal to the schema's,
 * so that `domainDisplayContract.test.tsx` still sees these fields as enums.
 */
export type ApprovalNode = Omit<
  Required<Schemas["ApprovalNode"]>,
  "evidence_json" | "decision_history" | "branches_json" | "kind" | "skip_kind"
> & {
  readonly kind: WorkflowNodeKind;
  readonly skip_kind: WorkflowSkipKind | null;
  evidence_json: Record<string, unknown> | null;
  readonly decision_history: Record<string, unknown>[];
  readonly branches_json: TemplateBranch[];
  /** What the timeout does on this flow: `timeout_action`, but ESCALATE where only a person may refuse. Old servers omit it. */
  readonly timeout_effect?: string;
};

/** What a node does (`NodeKind`, backend/apps/workflow/models.py). Absent reads as APPROVAL. */
export type WorkflowNodeKind = "APPROVAL" | "COUNTERSIGN" | "NOTIFY" | "END";

/** What a per-node timeout does (`TimeoutAction`). Fires when the scheduled job `workflow.process_timeouts_for_tenant` (every 5 min) or `process_workflow_timeouts` runs. */
export type WorkflowTimeoutAction = "ESCALATE" | "AUTO_REJECT" | "NOTIFY";

/**
 * A condition clause (`apps/workflow/conditions.py`): a whitelisted case fact
 * compared to a constant. Declarative — nothing is parsed or evaluated as code.
 * `balance` takes an integer and lt/lte/gt/gte/eq; `civilization`, `verdict` and
 * `origin_region` (EUROPE / ASIA / UNKNOWN — a blank `Soul.origin_region` reads
 * as UNKNOWN) take a non-empty list of members and in/not_in.
 */
export type ConditionFact = "balance" | "civilization" | "verdict" | "origin_region";
export type ConditionOp = "lt" | "lte" | "gt" | "gte" | "eq" | "in" | "not_in";
export interface ConditionClause {
  fact: ConditionFact;
  op: ConditionOp;
  value: number | string[];
}

/** A PASS branch: taken when every clause holds; tried before `on_pass`. */
export interface TemplateBranch {
  id?: string;
  when: ConditionClause[];
  /** Template-local id of the target node. */
  target: string;
}

/** A 会签 signer, spelled like a one-person node (label probed for a name, or a ROLE). */
export interface TemplateSigner {
  label: string;
  approver_type: "ACTOR" | "ROLE" | "SYSTEM";
  approver_role: string;
}

/** One node of a WorkflowTemplate (serializers.py `WorkflowTemplateNodeSerializer`). */
export interface WorkflowTemplateNode {
  id?: string;
  node_name: string;
  /** English; blank = show `node_name`. Copied to the `ApprovalNode` when a flow is built. */
  name_en?: string;
  node_type: "TRIAL" | "EVALUATION" | "APPEAL" | "FINAL" | "EXECUTION";
  court_code: string;
  approver_role: string;
  approver_type: "ACTOR" | "ROLE" | "SYSTEM";
  node_order: number;
  on_pass?: string | null;
  on_fail?: string | null;
  position?: { x: number; y: number } | null;
  /** 驳回到: template-local id of an EARLIER node the flow returns to on FAIL. */
  reject_to?: string | null;
  timeout_hours?: number | null;
  timeout_action?: WorkflowTimeoutAction | "" | null;
  timeout_role?: string | null;
  kind?: WorkflowNodeKind;
  signers?: TemplateSigner[];
  /** 会签: approvals needed to pass; null means all signers. */
  threshold?: number | null;
  branches?: TemplateBranch[];
}

/**
 * WorkflowTemplateListSerializer — no node graph; `node_count` is `len(nodes_json)`. `priority` is the template's
 * default urgency (0 / 1 / 2, the scale of `ApprovalWorkflow.priority`). `tenant`: the hall's pk.
 *
 * `nodes_json` never arrives: it is carried only by the locally-built preview of a not-yet-saved predefined
 * template (app/workflow/page.tsx).
 */
export type WorkflowTemplateListItem = Required<Schemas["WorkflowTemplateList"]> & { nodes_json?: WorkflowTemplateNode[] };

/**
 * WorkflowTemplateSerializer — the detail shape. `nodes` is the WORKING COPY: the draft when there is one, else
 * the published graph; a save writes the draft, only `publish` puts it into service. `draft_version` is null
 * when the working copy is the published graph. No `node_count` here: count `nodes`.
 */
export type WorkflowTemplate = Omit<Required<Schemas["WorkflowTemplate"]>, "nodes"> & { nodes: WorkflowTemplateNode[] };

/** GET /workflow/templates/{id}/versions/ — read-only history, newest first. */
export type WorkflowTemplateVersion = Omit<Schemas["WorkflowTemplateVersion"], "nodes"> & {
  readonly nodes: WorkflowTemplateNode[];
};

/** One resolved designation, names and roles only (`apps/workflow/preview.py`). `users` is a sample of at most
 *  10 accounts; `user_count` is exact. */
export type ApproverAssignment = Omit<Schemas["SignerPreview"], "label">;

/** GET /workflow/templates/{id}/approver-preview/?node=… `signers`: 会签 only, each as `_resolve_approver` resolves it. */
export type ApproverPreview = Schemas["ApproverPreview"];

/** One validation issue as `POST publish/` reports it (`apps/workflow/validation.py`). */
export interface TemplateValidationIssue {
  node: string;
  code: string;
  [detail: string]: unknown;
}

/** What a publish would take out of service (409 `replaces_active`). `id` null: the built-in flow. */
export interface ReplacedTemplate {
  id: string | null;
  name: string;
  name_en: string;
}

/** `CaseType.REBIRTH_APPLICATION` — a soul's rebirth application (backend/apps/soul_accounts/rebirth.py). */
export const REBIRTH_APPLICATION_CASE_TYPE = "REBIRTH_APPLICATION";

/** The cap on `rejection_reason_for_soul` (WorkflowNodeActionSerializer, max_length=2000). */
export const REJECTION_REASON_FOR_SOUL_MAX = 2000;

/**
 * Whether a node decision needs `rejection_reason_for_soul`: the workflow is a
 * rebirth application (by its `case_type`, never its name) and a verdict is
 * chosen that is not PASSED / CONFIRMED — `complete_node` treats every other
 * verdict as a rejection. Mirrors `rebirth.requires_reason_for_soul`; the
 * backend still decides, with a 400 `error="rejection_reason_for_soul is required"`.
 */
export function requiresReasonForSoul(caseType: string | null | undefined, verdict: string): boolean {
  return caseType === REBIRTH_APPLICATION_CASE_TYPE && verdict !== "" && verdict !== "PASSED" && verdict !== "CONFIRMED";
}

/** `priority`: 0 普通 / 1 紧急 / 2 特急,不传 = 模板的默认值。`skip_node_orders`: the template's station orders
 *  unticked (W-1); the final review answers 400 `final_required`. */
export type StartWorkflowBody = Schemas["WorkflowStart"];

/** `GET /workflows/case-types/` 的一行。标签用语言包 `workflow.case_types.<value>`。
 *  `builtin` = 有内置流程;false 时本殿若没有存好的模板，就是通用的单节点「审批节点」。 */
export type WorkflowCaseTypeOption = Schemas["WorkflowCaseType"];

/** POST approve_node body. WorkflowNodeActionSerializer gives `notes` / `rejection_reason_for_soul` /
 *  `require_reason` defaults, which the unsplit schema shows as required; only `verdict` is. */
export type NodeDecisionBody = Pick<Schemas["WorkflowNodeAction"], "verdict"> & Partial<Omit<Schemas["WorkflowNodeAction"], "verdict">> & {
  /** 异端审判批准时裁定临终是否悔改;省略 = 不改登记,别的流程忽略。 */
  denial_repented?: boolean | null;
};

export const workflowApi = {
  list: (params?: Record<string, string>) => api.get<PaginatedResponse<ApprovalWorkflowListItem>>("/workflows/", { params }),
  /** 与 `list` 同一组筛选 / 租户划界的 CSV,不分页(`ApprovalWorkflowViewSet.export`);页码参数不要传。 */
  exportCsv: (params?: Record<string, string>) =>
    api.get<Blob>("/workflows/export/", { params, responseType: "blob" }),
  get: (id: string) => api.get<ApprovalWorkflow>(`/workflows/${id}/`),
  /**
   * ApprovalWorkflowViewSet.start — 为任一灵魂手动发起审批(W-11),`workflow.create` 码名。
   * `case_type` 与 `template` 二选一;`reason` 必填。409 `workflow_in_progress` = 该灵魂已有进行中的审批。
   * 通用的 `POST /workflows/` 已关闭(405):它只存一条没有节点的空行。
   */
  start: (body: StartWorkflowBody) => api.post<ApprovalWorkflow>("/workflows/start/", body),
  /** 发起时可选的案件类型(`workflow.create` 码名)。`civilization` 与 `soul` 二选一。 */
  caseTypes: (params: { civilization: string } | { soul: string }) =>
    api.get<WorkflowCaseTypeOption[]>("/workflows/case-types/", { params }),
  /**
   * W-1 选站列表(第四十三批):流程生成之前本域默认流程的各站与接在后面的外域。结案时给 `judgment`;
   * 手动发起时给 `soul` 加 `case_type` 或 `template`(可再带关联的 `judgment`)。`workflow.read` 码名。
   */
  flowPreview: (params: { judgment: string } | { soul: string; case_type?: string; template?: string; judgment?: string }) =>
    api.get<FlowPreview>("/workflows/flow-preview/", { params }),
  /** 推进到下一站:被越过的那一站记 SKIPPED,要写理由并留审计(2026-10-29),400 `reason_required`。 */
  advance: (id: string, body: Schemas["WorkflowReason"]) => api.post<ApprovalWorkflow>(`/workflows/${id}/advance/`, body),
  /**
   * ApprovalWorkflowViewSet.escalate — 越级推进,`workflow.escalate` 码名。
   *
   * 这个方法此前**不存在**。当时 `ROLE_PERMISSIONS` 把 `workflow.escalate` 写成
   * 「realm lead 越过停滞流程的唯一正途」,并为此刻意**不**给 MODERATOR
   * approve/advance —— 而那条正途在界面上一个入口都没有。当时的实拍:
   *
   *   [wf-detail MODERATOR] 可见控件 = [导航, 返回审批列表, 节点(1), 历史]
   *   [wf-detail JUDGE    ] = [… 提交决定, 推进 …]
   *
   * 2026-11-07 起(perm/0036)MODERATOR 不再持有 `workflow.escalate`,默认只有 ADMIN 持有。
   *
   * `reason` 是必填的,后端也这么要求:越级留痕是这条路径存在的全部意义,
   * 没有理由的越级和 advance 没有区别。
   */
  escalate: (id: string, data: { reason: string }) =>
    api.post<ApprovalWorkflow>(`/workflows/${id}/escalate/`, data),
  /** 管理员结束流程(理由必填):走不下去的流程的出口。 */
  terminate: (id: string, data: Schemas["WorkflowReason"]) =>
    api.post<ApprovalWorkflow>(`/workflows/${id}/terminate/`, data),
  /**
   * ApprovalWorkflowViewSet.approve_node (backend/apps/workflow/views.py:190)
   * — a detail action on the *workflow*, not a route on ApprovalNodeViewSet.
   * The node being decided is identified by `node_id` in the POST body
   * (WorkflowNodeActionSerializer only validates `verdict`/`notes`; `node_id`
   * is read separately from `request.data`), not by a URL segment.
   */
  approveNode: (
    workflowId: string,
    nodeId: string,
    data: NodeDecisionBody
  ) => api.post<ApprovalWorkflow>(`/workflows/${workflowId}/approve_node/`, { node_id: nodeId, ...data }),
  /** 选站 / 改选 (W-1b, W-2): the stations of segment `order` to skip; `version` as loaded (409 `segment_changed`).
   *  `reason` has a default (optional), which the unsplit schema shows as required. */
  pickSegment: (id: string, order: number, body: Omit<Schemas["WorkflowPick"], "reason"> & { reason?: string }) =>
    api.post<ApprovalWorkflow>(`/workflows/${id}/segments/${order}/pick/`, body),
  /** 加减站 (W-3b): one segment, stations after the current one; reason required. */
  adjust: (id: string, body: Schemas["WorkflowAdjust"]) =>
    api.post<ApprovalWorkflow>(`/workflows/${id}/adjust/`, body),
  /** 按默认流程走 (W-5b/c): the convening hall's admin; after 3 days at the gate or when the realm has no picker. */
  useDefault: (id: string, order: number, body: Schemas["WorkflowReason"]) =>
    api.post<ApprovalWorkflow>(`/workflows/${id}/segments/${order}/use-default/`, body),
  /** 再提醒一次: once an hour per segment (429 `remind_too_soon` with `retry_after` seconds). */
  remindSegment: (id: string, order: number) =>
    api.post<Schemas["WorkflowRemind"]>(`/workflows/${id}/segments/${order}/remind/`),
  templates: {
    // WorkflowTemplateViewSet is the one view in the project that sets
    // pagination_class = None (backend/apps/workflow/views.py:45), so this
    // list is a bare array while every other viewset list is enveloped.
    list: (params?: Record<string, string>) => api.get<WorkflowTemplateListItem[]>("/workflow/templates/", { params }),
    get: (id: string) => api.get<WorkflowTemplate>(`/workflow/templates/${id}/`),
    create: (data: object) => api.post<WorkflowTemplate>("/workflow/templates/", data),
    update: (id: string, data: object) => api.patch<WorkflowTemplate>(`/workflow/templates/${id}/`, data),
    delete: (id: string) => api.delete<void>(`/workflow/templates/${id}/`),
    /**
     * Put the draft into service. 400 problem `no_draft` or
     * `invalid_draft` with `issues: TemplateValidationIssue[]`. 409 `replaces_active` with
     * `replaces: ReplacedTemplate[]` until `confirm` is true: one flow per case type is in service.
     */
    publish: (id: string, confirm = false) => api.post<WorkflowTemplate>(`/workflow/templates/${id}/publish/`, { confirm }),
    versions: (id: string) => api.get<WorkflowTemplateVersion[]>(`/workflow/templates/${id}/versions/`),
    /** Read-only: who `_resolve_approver` would assign, for a node of the working copy. */
    approverPreview: (id: string, params: { node: string; civilization?: string; tenant?: string }) =>
      api.get<ApproverPreview>(`/workflow/templates/${id}/approver-preview/`, { params }),
  },
};
