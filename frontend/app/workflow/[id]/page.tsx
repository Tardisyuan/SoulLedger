"use client";

import { localNodeName } from "@soulledger/core/domain/localName";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useParams } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  officerAppApi,
  workflowApi,
  requiresReasonForSoul,
  REJECTION_REASON_FOR_SOUL_MAX,
  type NodeDecisionBody,
} from "@soulledger/core/api";
import { todoKeys, workflowKeys } from "@soulledger/core/query_keys";
import { useI18n } from "@/src/contexts/I18nContext";
import { HandledBy } from "@/src/components/ui/HandledBy";
import { useToast } from "@/src/contexts/ToastContext";
import { workflowTitle } from "@/src/components/workflow/workflowTitle";
import Link from "next/link";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { CaseNumber, DomainEnum, DomainText } from "@/src/components/ui/DomainValue";
import { courtLabel } from "@soulledger/core/domain/courts";
import { resolveEnumDisplay } from "@/src/lib/domainDisplay";
import { PageShell } from "@/src/components/ui/PageShell";
import { BackLink } from "@/src/components/ui/BackLink";
import { TAB_BASE, TAB_ON, TAB_OFF } from "@/src/lib/tabClasses";
import { QueryError } from "@/src/components/ui/PageError";
import { Button } from "@/src/components/ui/Button";
import { Badge } from "@/src/components/ui/Badge";
import { SelectField, TextAreaField } from "@/src/components/ui/Field";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { PageSpinner } from "@/src/components/ui/Spinner";
import { FLOW_GLYPH } from "@/src/components/ui/StatusBadge";
import { CaseAttachments } from "@/src/components/judgment/CaseAttachments";
import { WorkflowInfoCard } from "@/src/components/workflow/detail/WorkflowInfoCard";
import { DecisionKeys } from "@/src/components/workflow/detail/DecisionKeys";
import { WorkflowNodeHistory, historyRows } from "@/src/components/workflow/detail/WorkflowNodeHistory";
import { WorkflowLinearPreview } from "@/src/components/workflow/detail/WorkflowLinearPreview";
import { usePermissions } from "@/src/hooks/usePermissions";
import { KIND_GLYPH } from "@/src/components/workflow/workflowValidation";
import { DOMAIN_BADGE, DOMAIN_BADGE_PENDING } from "@/src/lib/soulStateBadge";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { useTenant } from "@/src/contexts/TenantContext";
import { WorkflowSegmentList } from "@/src/components/workflow/segments/WorkflowSegmentList";
import { WorkflowSegmentHistory } from "@/src/components/workflow/segments/WorkflowSegmentHistory";
import { WorkflowGateBanner } from "@/src/components/workflow/segments/WorkflowGateBanner";
import { problemDetail, problemFieldErrors, responseCode, responseStatus } from "@soulledger/core/api/client";
import { useTodoNextAfter } from "@soulledger/core/hooks/useTodoNext";
import { RecentReasons } from "@/src/components/approval/RecentReasons";
import { NextTodoBar } from "@/src/components/approval/NextTodoBar";
import { rememberReason } from "@/src/lib/recentRejectReasons";
import { AddCosignerDialog } from "@/src/components/workflow/detail/AddCosignerDialog";
import { useApprovalRef } from "@/src/components/workflow/detail/useApprovalRef";
import { deadlineDistance, deadlineKeys, decisionStepPosition, nodeDeadline, stopOwnerName } from "@/src/components/workflow/detail/approvalFacts";
import { tenantLabel } from "@/src/lib/domainNames";

/**
 * 审批流 / 节点状态与节点结论的徽章:字形 + 文字 + ink,不靠颜色(规范 v4,用户 2026-11-07;与判决、灵魂状态
 * 同一个 `DOMAIN_BADGE`,第三十批起是中性淡染)。「还要处理」的待办(PENDING)是 warn 淡染,同灵魂的「审判中」。字形在下面两张表。
 * 此前两张表按系统反馈色上色(`statusTokenLayering.test.ts` 记着它们),2026-11-07 一起改成 ink,登记随之删掉。
 */
const STATUS_BADGE: Record<string, string> = {
  PENDING: DOMAIN_BADGE_PENDING,
  APPROVED: DOMAIN_BADGE,
  REJECTED: DOMAIN_BADGE,
  SKIPPED: DOMAIN_BADGE,
  ESCALATED: DOMAIN_BADGE,
  // 通知 / 结束: the engine went through it and nobody decided — SKIPPED's register.
  TRAVERSED: DOMAIN_BADGE,
};

const VERDICT_BADGE: Record<string, string> = {
  PASSED: DOMAIN_BADGE,
  FAILED: DOMAIN_BADGE,
  CONFIRMED: DOMAIN_BADGE,
  REJECTED: DOMAIN_BADGE,
  SKIPPED: DOMAIN_BADGE,
};

/**
 * 规范 v1 §1.2:状态 = 颜色 + 字形(v4 起只剩字形 + 文字)。两张表与上面两张徽章表同键;未知成员给「?」。
 * 判决的 ✓ / ✕ 与灵魂详情「丙 · 审判」同形(src/lib/verdictGlyph.ts)。
 */
const STATUS_GLYPH: Record<string, string> = {
  // 审批流本身的状态(页头徽章)与节点状态共用这张表;与列表同名的状态读 `FLOW_GLYPH`。
  ...FLOW_GLYPH,
  APPEAL: "↺",
  EXCEPTION: "!",
  SKIPPED: "»",
  ESCALATED: "↑",
  TRAVERSED: "→",
};
const VERDICT_GLYPH: Record<string, string> = {
  PASSED: "✓",
  FAILED: "✕",
  CONFIRMED: "✓",
  REJECTED: "✕",
  SKIPPED: "»",
};

// NODE_TYPE_KEYS used to bridge TRIAL -> workflow.node_type.trial by hand,
// because the bundle keys this namespace lowercase. resolveEnumDisplay now
// folds case itself, so the map (and the raw-enum fallback beside every use
// of it) is gone — see src/lib/domainDisplay.ts.

/**
 * 第五十六批 W-1:从上诉详情「查看审批流程 →」带 `#node-<节点 id>` 进来,节点列表滚到那一行,
 * 左侧 3px ink 竖条 + surface-2 浅底。服务端渲染时没有 hash(空串),水合后再读,hash 变了跟着变。
 */
const subscribeHash = (onChange: () => void) => {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
};
const useHash = () => useSyncExternalStore(subscribeHash, () => window.location.hash.slice(1), () => "");

/** Coded refusals with a sentence of their own (`workflow.detail.refusals.<code>`, 2026-10-29): escalating past the
 *  final review (review A), approving a five-heinous case judged PASSED (review J), advancing past the last stop or
 *  past the final review. Others fall back to the server's `error`. */
/** The verdicts that refuse: their notes are the reason the 「最近用过」 rows remember (officer App `refuseVerdictOf`). */
const REFUSING_VERDICTS = ["FAILED", "REJECTED"];
type Verdict = NodeDecisionBody["verdict"];

const CODED_REFUSALS = [
  "escalate_past_final", "five_heinous_must_fail", "no_successor", "final_review_required", "own_sealed_case",
  "signed_elsewhere", "original_judge", "upheld_on_review", "no_approver",
] as const;

function codedRefusal(err: unknown, t: (key: string) => string): string | null {
  const code = responseCode(err);
  return code && (CODED_REFUSALS as readonly string[]).includes(code) ? t(`workflow.detail.refusals.${code}`) : null;
}

export default function WorkflowDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { t, formatDateTime, locale } = useI18n();
  const { showToast } = useToast();
  const { hasPermission, isAdmin } = usePermissions();
  const me = useTenant().user;
  const myTenant = me?.tenant?.code ?? null;

  // Falling back to the raw enum was the §4.6 leak in miniature: a status
  // the bundle didn't cover printed "IN_PROGRESS" at the user.
  const statusLabel = (status?: string | null) =>
    resolveEnumDisplay(t, "workflow.status", status).label ?? t("common.value.unrecorded");

  const [selectedVerdict, setSelectedVerdict] = useState<Verdict | "">("");
  const [notes, setNotes] = useState("");
  const [notesError, setNotesError] = useState("");
  // Rebirth applications only: the reason the SOUL will read. `notes` stays internal.
  const [reasonForSoul, setReasonForSoul] = useState("");
  const [reasonForSoulError, setReasonForSoulError] = useState("");
  const [activeTab, setActiveTab] = useState<"nodes" | "history">("nodes");
  const [escalateOpen, setEscalateOpen] = useState(false);
  const [escalateReason, setEscalateReason] = useState("");
  const [terminateOpen, setTerminateOpen] = useState(false);
  const [terminateReason, setTerminateReason] = useState("");
  const [terminateConfirming, setTerminateConfirming] = useState(false);
  // 推进也要写理由(2026-10-29):后端把被越过的那一站记 SKIPPED 并写审计,与越级推进同一个要求。
  const [advanceOpen, setAdvanceOpen] = useState(false);
  const [advanceReason, setAdvanceReason] = useState("");
  // 「下一件」 shows once this officer's decision on THIS workflow went through (by id: the next one is the same page).
  const [decidedId, setDecidedId] = useState<string | null>(null);
  const decided = decidedId === id;
  const [cosignOpen, setCosignOpen] = useState(false);
  // 异端审判批准时一并裁定临终悔改(2027-01-01);"" = 不改登记。
  const [denialRepented, setDenialRepented] = useState<"" | "YES" | "NO">("");

  // Fetch workflow detail.
  //
  // `workflowKeys.detail(id)`, not `["workflow", id]`. It was the latter, and
  // the WS handler for WORKFLOW_APPROVED / _REJECTED invalidates
  // `["workflows","detail",id]` — singular vs plural, diverging at the FIRST
  // segment, so it matched nothing. An approver sitting on this page, which is
  // the single most likely page to be open when the event fires, saw nothing
  // change.
  const { data: workflow, isLoading, error, refetch } = useQuery({
    queryKey: workflowKeys.detail(id),
    queryFn: () => workflowApi.get(id).then((res) => res.data),
    staleTime: 15_000,
  });
  const queryClient = useQueryClient();
  // 裁决、推进、上呈、结束都让流程列表与待办的数变了,不只这一页。
  const refreshAfterDecision = () => {
    void queryClient.invalidateQueries({ queryKey: workflowKeys.all });
    void queryClient.invalidateQueries({ queryKey: todoKeys.all });
  };

  // Any node that was rejected makes the outcome a rejection, however many
  // others passed: the ten courts divide the decision, they do not vote.
  const hasRejection = (workflow?.nodes ?? []).some(
    (n: { status?: string }) => n.status === "REJECTED"
  );

  // Approve node mutation
  const approveMutation = useMutation({
    mutationFn: (payload: { node_id: string; verdict: Verdict; notes: string; rejection_reason_for_soul?: string; denial_repented?: boolean }) =>
      workflowApi.approveNode(id, payload.node_id, {
        verdict: payload.verdict,
        notes: payload.notes,
        // 不同意要写理由:页面先拦,服务端再拦一次(官员 App 同一个标志)。
        require_reason: true,
        ...(payload.rejection_reason_for_soul !== undefined
          ? { rejection_reason_for_soul: payload.rejection_reason_for_soul }
          : {}),
        ...(payload.denial_repented !== undefined ? { denial_repented: payload.denial_repented } : {}),
      }),
    onSuccess: (_data, payload) => {
      showToast(t("workflow.detail.approve_success"), "success");
      // Only a refusal the server took is remembered (D8).
      if (REFUSING_VERDICTS.includes(payload.verdict)) rememberReason(me?.id, payload.notes);
      setDecidedId(id);
      setSelectedVerdict("");
      setNotes("");
      setNotesError("");
      setReasonForSoul("");
      setReasonForSoulError("");
      setDenialRepented("");
      refreshAfterDecision();
    },
    onError: (err: unknown) => {
      // The backend's one field-shaped refusal here: land it beside the field, not in a toast.
      if (responseStatus(err) === 400 && problemFieldErrors(err).rejection_reason_for_soul) {
        setReasonForSoulError(t("workflow.detail.reason_for_soul_required"));
        return;
      }
      showToast(codedRefusal(err, t) ?? (problemDetail(err) || t("workflow.detail.approve_error")), "error");
    },
  });

  // Advance mutation
  const advanceMutation = useMutation({
    mutationFn: (reason: string) => workflowApi.advance(id, { reason }),
    onSuccess: (response) => {
      // 比对返回体里的 current_node,而不是无条件报成功。
      //
      // 实拍(修改前):mock `POST advance/` 返回 200、body 与 GET 完全相同 ——
      // 界面弹出绿色的「流程已推进」,而节点那一行前后都停在「第1殿」。
      // **操作员得到一次成功回执和一个没动的流程,没有任何提示说它没动。**
      // 后端那条 advance 当时本身就是空操作(C11),所以这不是假设的场景。
      const before = workflow?.current_node ?? null;
      const after = response?.data?.current_node ?? null;
      if (before !== null && after === before) {
        showToast(t("workflow.detail.advance_no_movement"), "error");
      } else {
        showToast(t("workflow.detail.advance_success"), "success");
      }
      setAdvanceReason("");
      setAdvanceOpen(false);
      refreshAfterDecision();
    },
    onError: (err: unknown) => {
      showToast(codedRefusal(err, t) ?? (problemDetail(err) || t("workflow.detail.advance_error")), "error");
    },
  });

  // Escalate mutation —— `workflow.escalate` 的界面入口,此前完全不存在。
  //
  // 当时 `ROLE_PERMISSIONS` 把这个码名写成「realm lead 越过停滞流程的唯一正途」,
  // 并为此刻意**不**给 MODERATOR approve/advance。实拍:MODERATOR 打开这一页,
  // 可见控件只有导航、返回、节点计数与历史 —— 那条正途在界面上一个入口都没有。
  // 2026-11-07 起(perm/0036)MODERATOR 不再持有 `workflow.escalate`,默认只有 ADMIN 持有;
  // 矩阵仍可把它授给别的角色,所以入口按码判。
  const escalateMutation = useMutation({
    mutationFn: (reason: string) => workflowApi.escalate(id, { reason }),
    onSuccess: () => {
      showToast(t("workflow.detail.escalate_success"), "success");
      setEscalateReason("");
      setEscalateOpen(false);
      refreshAfterDecision();
    },
    onError: (err: unknown) => {
      showToast(
        responseCode(err) === "no_pending_node"
          ? t("workflow.detail.escalate_error")
          : codedRefusal(err, t) ?? (problemDetail(err) || t("workflow.detail.escalate_error")),
        "error",
      );
    },
  });

  // 结束流程(管理员):走不下去的流程的出口。理由必填,落审计;确认之后不能再推进或裁决。
  const terminateMutation = useMutation({
    mutationFn: (reason: string) => workflowApi.terminate(id, { reason }),
    onSuccess: () => {
      showToast(t("workflow.detail.terminate_success"), "success");
      setTerminateReason("");
      setTerminateOpen(false);
      setTerminateConfirming(false);
      refreshAfterDecision();
    },
    onError: (err: unknown) => {
      setTerminateConfirming(false);
      showToast(codedRefusal(err, t) ?? (problemDetail(err) || t("workflow.detail.terminate_error")), "error");
    },
  });

  const currentNode = workflow?.current_node_detail;
  const sortedNodes = workflow?.nodes?.slice().sort((a, b) => a.node_order - b.node_order) || [];
  const anchor = useHash();
  const loadedId = workflow?.id;
  useEffect(() => {
    // Once per load or hash, not on every refetch: a WS-driven refresh must not yank the page back.
    if (loadedId && anchor.startsWith("node-")) document.getElementById(anchor)?.scrollIntoView?.({ block: "center" });
  }, [anchor, loadedId]);
  // The to-do item this is, and the row after it in the to-do's order -- read while it still waits on me.
  const waitsOnMe =
    workflow?.status !== "COMPLETED" && workflow?.can_approve === true && currentNode?.kind !== "END" && hasPermission("workflow.approve");
  // Known for every workflow, not only one waiting on me: the requester below is read through it.
  const approvalRef = useApprovalRef(workflow, true);
  const todoNext = useTodoNextAfter(approvalRef?.kind ?? "approval", approvalRef?.id, waitsOnMe || decided);
  const nextItem = decided ? (todoNext?.next ?? null) : null;
  // A rebirth row is named by its application; the page to open is its workflow's.
  const nextRebirth = useQuery({
    queryKey: ["officer-app", "item", "rebirth", nextItem?.target.id ?? ""],
    queryFn: async () => (await officerAppApi.item("rebirth", nextItem!.target.id)).data,
    enabled: approvalRef?.kind === "rebirth" && !!nextItem,
    staleTime: 60_000,
  });
  const nextHref = !nextItem
    ? null
    : approvalRef?.kind === "rebirth"
      ? nextRebirth.data?.workflow_id
        ? `/workflow/${nextRebirth.data.workflow_id}`
        : null
      : `/workflow/${nextItem.target.id}`;
  // 发起人与发起殿: only the officer App's item detail carries them (`facts.requester` / `requester_hall`; the name is
  // null for another hall's person). Same key as the 「下一件」 lookup above: one item, one cache entry.
  const item = useQuery({
    queryKey: ["officer-app", "item", approvalRef?.kind ?? "", approvalRef?.id ?? ""],
    queryFn: async () => (await officerAppApi.item(approvalRef!.kind, approvalRef!.id)).data,
    enabled: !!approvalRef,
    staleTime: 60_000,
    retry: false,
  });
  const facts = item.data?.facts;
  const requester =
    [facts?.requester, facts?.requester_hall ? tenantLabel(t, facts.requester_hall, locale) : null].filter(Boolean).join(" · ") || null;
  // By `case_type` from the serializer — never by the workflow's name.
  const needsReasonForSoul = requiresReasonForSoul(workflow?.case_type, selectedVerdict);
  // Any other refusal: the reason is the notes, and it is required.
  const reasonInNotes = REFUSING_VERDICTS.includes(selectedVerdict) && !needsReasonForSoul;

  // 异端审判批准 = 「否认灵魂不灭」成立;临终是否悔改一并裁定(进不进得了炼狱看它)。
  const rulesOnRepentance = workflow?.case_type === "HERESY_TRIAL" && ["PASSED", "CONFIRMED"].includes(selectedVerdict);

  // 身份带(A1 实例):题「审批实例」,右栏「<流程名> vN · 第 k / n 步」。版本只在跑的是已发布
  // 模板时有;没有当前节点(已结束)就不写步数。
  // Over decision steps only, as the officer App counts (通知 / 结束 are not steps).
  const step = decisionStepPosition(sortedNodes, currentNode?.id);
  const deadline = nodeDeadline(currentNode);
  const distance = deadline ? deadlineDistance(deadline, Date.now(), t) : null;
  // What the clock does here, not what the template asked for: a judgment's flow is never refused by it.
  const timeoutEffect = currentNode?.timeout_effect ?? currentNode?.timeout_action;
  const deadlineLine = deadline ? deadlineKeys(timeoutEffect) : null;
  // 殿名:当前节点的殿(A1「酆都 · 第三殿」);已结束、没有当前节点就写规制司。
  const hall = useHall(courtLabel(t, currentNode?.court_code, locale) || t("plaque.office.rules"));
  usePlaque({
    title: t("plaque.workflow_instance"),
    hall,
    meta: workflow
      ? [
          workflow.template_version_number ? `${workflowTitle(workflow, t, locale)} v${workflow.template_version_number}` : workflowTitle(workflow, t, locale),
          step ? t("plaque.step", { k: String(step.k), n: String(step.n) }) : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : undefined,
  });

  function handleApproveNode() {
    if (!currentNode) return;
    if (!selectedVerdict) {
      showToast(t("workflow.detail.select_verdict"), "error");
      return;
    }
    if (needsReasonForSoul && !reasonForSoul.trim()) {
      setReasonForSoulError(t("workflow.detail.reason_for_soul_required"));
      return;
    }
    if (reasonInNotes && !notes.trim()) {
      setNotesError(t("workflow.detail.decision.reason_required"));
      return;
    }
    approveMutation.mutate({
      node_id: currentNode.id,
      verdict: selectedVerdict,
      notes,
      ...(needsReasonForSoul ? { rejection_reason_for_soul: reasonForSoul.trim() } : {}),
      ...(rulesOnRepentance && denialRepented !== "" ? { denial_repented: denialRepented === "YES" } : {}),
    });
  }

  const backLink = (
    <BackLink href="/workflow">{t("workflow.detail.back_to_list")}</BackLink>
  );

  if (isLoading) return <PageSpinner label={t("workflow.detail.loading")} />;

  // Split from the not-found branch below. `error || !workflow` told an
  // approver whose request 500'd, or who lacked permission on this tenant,
  // that the workflow "was not found" — a claim about the record's existence
  // made on evidence that says nothing about it.
  if (error) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-8">
        <QueryError onRetry={() => refetch()} error={error} />
        <Link href="/workflow" className="text-sm text-[oklch(var(--color-accent-ink))] hover:underline">
          {t("workflow.detail.back_to_list")}
        </Link>
      </div>
    );
  }

  if (!workflow) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-8">
        <div className="text-sm text-[oklch(var(--color-status-error))]">{t("workflow.detail.not_found")}</div>
        <Link href="/workflow" className="text-sm text-[oklch(var(--color-accent-ink))] hover:underline">
          {t("workflow.detail.back_to_list")}
        </Link>
      </div>
    );
  }

  const statusColor = STATUS_BADGE[workflow.status] || STATUS_BADGE.PENDING;
  const segmented = (workflow.segments?.length ?? 0) > 0;
  const gateSegment =
    workflow.awaiting_segment != null ? workflow.segments?.find((seg) => seg.order === workflow.awaiting_segment) ?? null : null;

  /**
   * Hoisted out of the JSX rather than written inline in `actions`, and the
   * reason is a live trap rather than taste. `PageShell` takes a prop called
   * `title`, which is the page's heading — not the HTML attribute. The §4.6
   * rule in `src/__tests__/domainDisplayContract.test.tsx:328` looks for the
   * nearest `title={…}` in a five-line window above a string-form enum render
   * and reds if that title is a `t(…)` call, on the grounds that a translated
   * title cannot carry the raw member. A status badge sitting three lines under
   * `title={…}` in a shell slot is close enough to be read against the wrong
   * `title`. Naming it here puts it outside any such window, and the rule's own
   * `const` guard skips this line.
   */
  const statusBadge = (
    /* Nested rather than given the badge classes directly: `py-0.5` is the 2px
       a 12px badge needs, and `eslint.config.mjs` grants that class to exactly
       one file — `src/components/ui/Badge.tsx` — by name, so a hand-rolled
       badge anywhere else is a spacing violation by construction. That is the
       exemption working: the geometry has one home. `DomainEnum` still renders
       its own span inside, and that span is what carries `title={raw}`. */
    <Badge className={statusColor} glyph={STATUS_GLYPH[workflow.status] ?? "?"}>
      <DomainEnum namespace="workflow.status" value={workflow.status} />
    </Badge>
  );

  // 「待我处理」: the one place civilization colour enters this page (用户 10-02) —
  // a 3 px bar on the current node's row, when this operator is the one who can
  // decide it. Same gate as the 提交判决 button: `workflow.approve` **and** the server's `can_approve`
  // (this node designates me and it is the current stop) — the codename alone marked every holder (rbac-web M-6).
  // 结束节点没有东西可裁决:`can_approve` 只看「是不是当前站、是不是指定的人」,不看节点种类。
  const canDecide = workflow.can_approve === true && currentNode?.kind !== "END";
  const waitingOnMe = workflow.status !== "COMPLETED" && hasPermission("workflow.approve") && canDecide;
  // 「{name} · {time} 处理」 beside the status tag (第五十九批 N14, in place of the old 「最近一步」 panel; the timeline
  // below keeps the verdict and the words): the node decided last, by `decided_at`, and who decided it as the
  // server's `decision_codes.handled_by` reads it -- the approver, else a countersign's latest signer. An approver
  // whose name this reader may not see is written as the node's hall; a node nobody decided (skipped) names no one.
  const lastDecided = sortedNodes
    .filter((n) => n.decided_at)
    .sort((a, b) => new Date(b.decided_at!).getTime() - new Date(a.decided_at!).getTime())[0];
  const lastHandler = lastDecided
    ? lastDecided.approver_display_name || lastDecided.approver_username || lastDecided.signatures_json?.at(-1)?.user_name || null
    : null;
  const lastHandlerHall = lastDecided?.approver != null ? courtLabel(t, lastDecided.court_code, locale) || null : null;
  // What the 历史 tab draws, row for row: every decision, the rounds a return re-opened included, and the 选站 records.
  const historyCount = historyRows(sortedNodes).length + (workflow.history?.length ?? 0);
  const signatures = currentNode?.signatures_json ?? [];
  const stopOwner = stopOwnerName(currentNode, t);
  // 加签: while an added signer owes a signature, a passing verdict is refused (409 cosigners_pending);
  // a refusal never is. Greyed here with the reason beside it, as in the officer App.
  const waitingOn = currentNode?.waiting_on_cosigner?.name ?? null;
  const approveHeld = waitingOn !== null && (selectedVerdict === "PASSED" || selectedVerdict === "CONFIRMED");
  const cosigners = currentNode?.cosigners ?? [];

  return (
    /* v3 A1 实例详情: three columns — nodes 300 · current node · info 320, gap 24.
       Below 1024 they stack in reading order: current node first. */
    <PageShell
      variant="full"
      title={workflowTitle(workflow, t, locale)}
      backLink={backLink}
      actions={
        <div className="flex items-center gap-2">
          {/* 审批编号(`WF-0582`):给人读、给人抄的名字;老后端没有这一列时不占位。 */}
          {workflow.number ? (
            <span data-workflow-number="" className="font-mono text-xs text-[oklch(var(--color-ink-muted))]">
              {workflow.number}
            </span>
          ) : null}
          {statusBadge}
          <HandledBy name={lastHandler} hall={lastHandlerHall} at={lastDecided?.decided_at} />
          {workflow.is_appeal && (
            <Badge className="text-[oklch(var(--color-verdict-retry))] border-[oklch(var(--color-verdict-retry))]" glyph="↺">
              {t("workflow.detail.appeal")}
            </Badge>
          )}
          {/* 灵魂上诉到这条申诉流程的那一轮申诉(2026-10-27):流程走完,结论在申诉页上作。 */}
          {workflow.judgment_appeal && (
            <span data-testid="workflow-judgment-appeal" className="text-sm">
              <CaseNumber
                value={workflow.judgment_appeal.case_number}
                variant="inline"
                href={`/judgment/appeals/${workflow.judgment_appeal.id}`}
              />{" "}
              · {t("appeals.round", { round: String(workflow.judgment_appeal.round) })}
              {/* 流程走完而申诉还没有结论:终审官员下一步在申诉页上作结论。 */}
              {workflow.status === "COMPLETED" && ["PENDING", "IN_REVIEW"].includes(workflow.judgment_appeal.status) && (
                <Link
                  data-testid="workflow-appeal-decide"
                  href={`/judgment/appeals/${workflow.judgment_appeal.id}`}
                  className="ml-2 underline underline-offset-2"
                >
                  {t("appeals.go_decide")}
                </Link>
              )}
            </span>
          )}
        </div>
      }
    >
      <div className="grid grid-cols-1 xl:grid-cols-[300px_minmax(0,1fr)_320px] gap-6">
        {/* ── 1 · 节点 / 历史 ── */}
        <section className="v4-card rounded-panel min-w-0 self-start bg-[oklch(var(--color-surface-1))] border border-[oklch(var(--color-line))] max-xl:order-2">
          {/* Tabs — and these deliberately do NOT go into PageShell's `tabs`
              slot: they partition this column, not the page. The decision form
              beside them belongs to the workflow as a whole and is identical
              under either tab. */}
          <div data-marks="panel" className="flex border-b border-[oklch(var(--color-line))]">
            <button
              type="button"
              aria-pressed={activeTab === "nodes"}
              onClick={() => setActiveTab("nodes")}
              className={`${TAB_BASE} ${activeTab === "nodes" ? TAB_ON : TAB_OFF} h-12 flex-1`}
            >
              {t("workflow.detail.nodes")} ({sortedNodes.length})
            </button>
            <button
              type="button"
              aria-pressed={activeTab === "history"}
              onClick={() => setActiveTab("history")}
              className={`${TAB_BASE} ${activeTab === "history" ? TAB_ON : TAB_OFF} h-12 flex-1`}
            >
              {t("workflow.detail.history")} · <span className="font-mono">{historyCount}</span>
            </button>
          </div>

          {/* 第四十三批:按域分段的流程换成分段列表(W-3a);存量流程没有分段,照旧平铺。 */}
          {activeTab === "nodes" && segmented && <WorkflowSegmentList workflow={workflow} myTenant={myTenant} />}

          {activeTab === "nodes" && !segmented && (
            <>
              <ol>
                {sortedNodes.map((node) => {
                  const isCurrent = workflow.current_node === node.id && workflow.status !== "COMPLETED";
                  // 这次没走到(与分段列表同一条规则):引擎按路由越过的(SKIPPED 而没有 skip_kind),
                  // 或流程已结束时还 PENDING 的。写 –,灰,不当作「已通过 / 已跳过」。
                  const notReached =
                    (node.status === "SKIPPED" && !node.skip_kind) ||
                    (node.status === "PENDING" && (workflow.status === "COMPLETED" || workflow.status === "REJECTED"));
                  const isPast = node.status !== "PENDING" && !notReached;
                  const nodeStatusLabel = notReached ? t("workflow.node_state.not_reached") : statusLabel(node.status);
                  const anchored = anchor === `node-${node.id}`;
                  return (
                    <li
                      key={node.id}
                      id={`node-${node.id}`}
                      aria-current={isCurrent ? "step" : undefined}
                      className={`relative grid grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-x-2 min-h-16 px-3 py-2 border-b last:border-b-0 border-[oklch(var(--color-line))] ${
                        anchored
                          ? "bg-[oklch(var(--color-surface-2))] shadow-[inset_3px_0_0_oklch(var(--color-ink))]"
                          : isCurrent
                            ? "bg-[oklch(var(--color-ink)/0.07)]"
                            : ""
                      } ${
                        isCurrent
                          ? "font-medium text-[oklch(var(--color-ink))]"
                          : isPast
                            ? "text-[oklch(var(--color-ink-muted))]"
                            : "text-[oklch(var(--color-ink-subtle))]"
                      }`}
                      data-node-state={notReached ? "not-reached" : undefined}
                      data-anchored={anchored || undefined}
                    >
                      {isCurrent && waitingOnMe && (
                        <span
                          aria-hidden="true"
                          title={t("workflow.detail.waiting_on_me")}
                          className="absolute inset-y-0 left-0 w-[3px] bg-[oklch(var(--color-metal))]"
                        />
                      )}
                      <span aria-hidden="true" className="text-center">
                        {notReached ? "–" : isPast ? VERDICT_GLYPH[node.verdict ?? ""] ?? STATUS_GLYPH[node.status] ?? "?" : isCurrent ? "◐" : "·"}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-sm break-words">{localNodeName(node, locale, t)}</span>
                        <span className="block text-xs font-normal text-[oklch(var(--color-ink-muted))]">
                          <DomainEnum namespace="workflow.node_type" value={node.node_type} /> · <DomainText value={courtLabel(t, node.court_code, locale)} />
                          {" · "}
                          <span title={node.status}>
                            {nodeStatusLabel}
                          </span>
                        </span>
                      </span>
                      <span className="font-mono text-xs">
                        {notReached ? (
                          ""
                        ) : isPast ? (
                          node.decided_at ? formatDateTime(node.decided_at) : ""
                        ) : isCurrent ? (
                          node.kind === "COUNTERSIGN" && (node.signers_json ?? []).length ? (
                            `${(node.signatures_json ?? []).filter((s) => s.passed).length} / ${node.threshold ?? (node.signers_json ?? []).length}`
                          ) : (
                            t("workflow.detail.current")
                          )
                        ) : (
                          t("workflow.detail.not_reached")
                        )}
                      </span>
                    </li>
                  );
                })}
              </ol>
              <p className="px-3 py-2 text-2xs normal-case tracking-normal text-[oklch(var(--color-ink-subtle))] border-t border-[oklch(var(--color-line))]">
                {t("workflow.detail.row_legend")}
              </p>
            </>
          )}

          {activeTab === "history" && (
            <div className="px-3">
              <WorkflowSegmentHistory workflow={workflow} />
              <WorkflowNodeHistory nodes={sortedNodes} verdictColors={VERDICT_BADGE} verdictGlyphs={VERDICT_GLYPH} statusGlyphs={STATUS_GLYPH} currentNode={workflow.current_node} />
            </div>
          )}
        </section>

        {/* ── 2 · 当前节点 ── */}
        <div className="min-w-0 flex flex-col gap-6 max-xl:order-1">
          {/* 停在外域段门口等它选站(W-5a/b/c):这时没有当前节点,中栏就是这一块。 */}
          {gateSegment && <WorkflowGateBanner workflow={workflow} segment={gateSegment} myTenant={myTenant} />}

          {decided && (
            <NextTodoBar
              todo={todoNext}
              nextTarget={nextHref ? { href: nextHref } : null}
              leave={{ label: t("officer_app.detail.back_to_todo"), target: { href: "/dashboard" } }}
            />
          )}

          {currentNode && workflow.status !== "COMPLETED" && (
            <section className="v4-card rounded-panel flex flex-col gap-4 px-6 py-6 bg-[oklch(var(--color-surface-1))] border border-[oklch(var(--color-line))]">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="font-title text-lg text-[oklch(var(--color-ink))] break-words">
                    <span aria-hidden="true">{KIND_GLYPH[currentNode.kind ?? "APPROVAL"]} </span>
                    {localNodeName(currentNode, locale, t)}
                  </h2>
                  <p className="text-xs text-[oklch(var(--color-ink-muted))]">
                    <DomainText value={courtLabel(t, currentNode.court_code, locale)} /> · <DomainEnum namespace="workflow.node_type" value={currentNode.node_type} />
                    {step && (
                      <>
                        {" · "}
                        <span data-testid="workflow-step-position">{t("plaque.step", { k: String(step.k), n: String(step.n) })}</span>
                      </>
                    )}
                  </p>
                </div>
                {deadline && deadlineLine ? (
                  /* 第五十九批 N11 / 第六十批 P8: 「{time} 截止 · 还有 {left} · 到时<动作>」; once past it, 「已过截止 {late} · 已<动作>」
                     in warning ink -- except a refusal that has already happened: its status tag says so, the line stays --sub. */
                  <span
                    data-testid="workflow-deadline"
                    data-overdue={distance?.overdue ? "" : undefined}
                    className={`font-mono text-xs ${
                      distance?.overdue && timeoutEffect !== "AUTO_REJECT"
                        ? "text-[oklch(var(--color-warning))]"
                        : "text-[oklch(var(--color-ink-muted))]"
                    }`}
                  >
                    {distance?.overdue
                      ? t(deadlineLine.overdue, { late: distance.text })
                      : t(deadlineLine.line, { time: formatDateTime(deadline), left: distance?.text ?? "" })}
                  </span>
                ) : currentNode.timeout_hours ? (
                  <span data-testid="workflow-deadline" className="font-mono text-xs text-[oklch(var(--color-ink-muted))]">
                    {/* The real time it runs out, then the rule it comes from (「24 小时后 · 自动驳回」). */}
                    {deadline && <>{t("workflow.detail.deadline", { time: formatDateTime(deadline) })} · </>}
                    {t("workflow.editor.timeout.summary", {
                      hours: String(currentNode.timeout_hours),
                      action: currentNode.timeout_action ? t(`workflow.editor.timeout.action.${currentNode.timeout_action}`) : "",
                    })}
                  </span>
                ) : null}
              </div>

              {/* 加签人: who the designated approver added, signed (✓) or still owed (◐). */}
              {cosigners.length > 0 && (
                <ul data-testid="cosigners" className="flex flex-col gap-1 text-sm text-[oklch(var(--color-ink))]">
                  {cosigners.map((c) => (
                    <li key={c.user_id}>
                      <span aria-hidden="true">{c.signed ? "✓" : "◐"} </span>
                      {c.name}
                      {c.signed ? null : ` · ${t("officer_app.detail.cosigner_pending")}`}
                    </li>
                  ))}
                </ul>
              )}

              {/* 会签人: who has signed so far (`signatures_json`). Signers not yet
                  signed are not in the API, so they are not drawn. */}
              {signatures.length > 0 && (
                <ul className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] border border-[oklch(var(--color-line))]">
                  {signatures.map((s, i) => (
                    <li key={i} className="flex flex-col gap-1 px-3 py-2 border-l first:border-l-0 border-[oklch(var(--color-line))]">
                      <span className="text-xs text-[oklch(var(--color-ink-muted))]">{s.user_name}</span>
                      <span className="text-sm text-[oklch(var(--color-ink))]">
                        <span aria-hidden="true">{VERDICT_GLYPH[s.verdict] ?? "?"} </span>
                        <DomainEnum namespace="workflow.verdicts" value={s.verdict} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              {!canDecide && (
                <p data-testid="workflow-no-decision" className="text-sm text-[oklch(var(--color-ink-muted))]">
                  {currentNode.kind === "END"
                    ? t("workflow.detail.end_stop")
                    : workflow.blocked_reason
                      ? t(`workflow.detail.refusals.${workflow.blocked_reason}`)
                      : stopOwner
                      ? t("workflow.detail.whose_stop", { who: stopOwner })
                      : t("workflow.detail.not_your_stop")}
                </p>
              )}

              {canDecide && (
              <>
              <DecisionKeys workflow={workflow} node={currentNode} selected={selectedVerdict} onSelect={setSelectedVerdict} />

              {REFUSING_VERDICTS.includes(selectedVerdict) && (
                <RecentReasons userId={me?.id} value={notes} onChange={setNotes} />
              )}

              <TextAreaField
                label={t(reasonInNotes ? "workflow.detail.decision.reason" : "workflow.detail.notes")}
                required={reasonInNotes}
                value={notes}
                onChange={(e) => {
                  setNotes(e.target.value);
                  setNotesError("");
                }}
                rows={3}
                placeholder={t("workflow.detail.notes_placeholder")}
                error={(reasonInNotes && notesError) || undefined}
              />

              {needsReasonForSoul && (
                <TextAreaField
                  label={t("workflow.detail.reason_for_soul")}
                  description={t("workflow.detail.reason_for_soul_hint")}
                  required
                  value={reasonForSoul}
                  onChange={(e) => {
                    setReasonForSoul(e.target.value);
                    setReasonForSoulError("");
                  }}
                  maxLength={REJECTION_REASON_FOR_SOUL_MAX}
                  rows={3}
                  error={reasonForSoulError || undefined}
                />
              )}

              {rulesOnRepentance && (
                <SelectField
                  label={t("souls.denial_repented.label")}
                  description={t("workflow.detail.denial_repented_hint")}
                  value={denialRepented}
                  onChange={(e) => setDenialRepented(e.target.value as "" | "YES" | "NO")}
                  options={(["", "YES", "NO"] as const).map((v) => ({ value: v, label: t(`souls.denial_repented.${v || "UNRECORDED"}`) }))}
                />
              )}

              {waitingOn !== null && (
                <p id="wait-cosigner" data-testid="wait-cosigner" className="text-sm text-[oklch(var(--color-ink-muted))]">
                  <span aria-hidden="true">◇ </span>
                  {t("officer_app.detail.wait_cosigner", { name: waitingOn })}
                </p>
              )}
              </>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {/* 不是本站指定的审批人:后端 403 `not designated`,按钮就不画(`can_approve`,rbac-web M-6)。 */}
                {canDecide && (
                <RequirePermission permissions="workflow.approve">
                  <Button
                    type="button"
                    variant="primary"
                    onClick={handleApproveNode}
                    loading={approveMutation.isPending}
                    disabled={approveHeld}
                    aria-describedby={approveHeld ? "wait-cosigner" : undefined}
                  >
                    {approveMutation.isPending ? t("workflow.detail.processing") : t("workflow.detail.submit_decision")}
                  </Button>
                </RequirePermission>
                )}
                {/* 加签(officer App `CosignSheet`): the approver of this stop adds a same-hall colleague; the server decides. */}
                {canDecide && approvalRef && (
                  <RequirePermission permissions="workflow.approve">
                    <Button type="button" variant="secondary" data-testid="cosign-open" onClick={() => setCosignOpen(true)}>
                      {t("officer_app.detail.cosign")}
                    </Button>
                  </RequirePermission>
                )}
                {!workflow.sealed_by_me && (
                <RequirePermission permissions="workflow.advance">
                  <Button type="button" variant="secondary" onClick={() => setAdvanceOpen((v) => !v)} aria-expanded={advanceOpen}>
                    {t("workflow.detail.advance")}
                  </Button>
                </RequirePermission>
                )}
                {/* 越级推进。`workflow.escalate` 与 approve/advance 是两道互不重叠的门:
                    越级要留痕,所以理由是必填的。默认只有 ADMIN 持有它(MODERATOR 2026-11-07
                    由 perm/0036 收回);矩阵可以把它单独授给不持有 approve/advance 的角色。 */}
                {!workflow.sealed_by_me && (
                <RequirePermission permissions="workflow.escalate">
                  <Button type="button" variant="ghost" onClick={() => setEscalateOpen((v) => !v)} aria-expanded={escalateOpen}>
                    {t("workflow.detail.escalate")}
                  </Button>
                </RequirePermission>
                )}
                {isAdmin && (
                  <Button type="button" variant="ghost" onClick={() => setTerminateOpen((v) => !v)} aria-expanded={terminateOpen}>
                    {t("workflow.detail.terminate")}
                  </Button>
                )}
              </div>

              {/* 自己落印的案子(后端 403 `own_sealed_case`):推进与越级不画,写明为什么。 */}
              {workflow.sealed_by_me && (hasPermission("workflow.advance") || hasPermission("workflow.escalate")) && (
                <p data-testid="workflow-own-sealed" className="text-sm text-[oklch(var(--color-ink-muted))]">
                  {t("workflow.detail.refusals.own_sealed_case")}
                </p>
              )}

              {advanceOpen && (
                <RequirePermission permissions="workflow.advance">
                  <div className="space-y-2 animate-content-in">
                    <TextAreaField
                      id="advance-reason"
                      label={t("workflow.detail.advance_reason_label")}
                      value={advanceReason}
                      onChange={(e) => setAdvanceReason(e.target.value)}
                      placeholder={t("workflow.detail.advance_reason_placeholder")}
                      rows={3}
                    />
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                          if (!advanceReason.trim()) {
                            showToast(t("workflow.detail.advance_needs_reason"), "error");
                            return;
                          }
                          advanceMutation.mutate(advanceReason.trim());
                        }}
                        loading={advanceMutation.isPending}
                      >
                        {advanceMutation.isPending ? t("workflow.detail.advancing") : t("workflow.detail.advance")}
                      </Button>
                    </div>
                  </div>
                </RequirePermission>
              )}

              {escalateOpen && (
                <RequirePermission permissions="workflow.escalate">
                  <div className="space-y-2 animate-content-in">
                    <TextAreaField
                      id="escalate-reason"
                      label={t("workflow.detail.escalate_reason_label")}
                      value={escalateReason}
                      onChange={(e) => setEscalateReason(e.target.value)}
                      placeholder={t("workflow.detail.escalate_reason_placeholder")}
                      rows={3}
                    />
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        onClick={() => {
                          // 空理由在这里就拦住,不发请求。后端也会拒,但让操作员
                          // 从一次往返之后才知道「你得写理由」,是把一次可以立刻
                          // 说清楚的事变成一次失败。
                          if (!escalateReason.trim()) {
                            showToast(t("workflow.detail.escalate_needs_reason"), "error");
                            return;
                          }
                          escalateMutation.mutate(escalateReason.trim());
                        }}
                        loading={escalateMutation.isPending}
                      >
                        {t("workflow.detail.escalate")}
                      </Button>
                    </div>
                  </div>
                </RequirePermission>
              )}

              {isAdmin && terminateOpen && (
                <div className="space-y-2">
                  <TextAreaField
                    id="terminate-reason"
                    label={t("workflow.detail.terminate_reason_label")}
                    required
                    value={terminateReason}
                    onChange={(e) => setTerminateReason(e.target.value)}
                    placeholder={t("workflow.detail.terminate_reason_placeholder")}
                    // 转生申请:灵魂在 App 里读到这一句(走查 2027-01-01 中 18)。
                    description={workflow.case_type === "REBIRTH_APPLICATION" ? t("workflow.detail.terminate_reason_soul_reads") : undefined}
                    rows={3}
                  />
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      onClick={() => {
                        if (!terminateReason.trim()) {
                          showToast(t("workflow.detail.terminate_needs_reason"), "error");
                          return;
                        }
                        setTerminateConfirming(true);
                      }}
                    >
                      {t("workflow.detail.terminate")}
                    </Button>
                  </div>
                </div>
              )}
              <ConfirmDialog
                isOpen={terminateConfirming}
                title={t("workflow.detail.terminate_confirm_title")}
                message={t("workflow.detail.terminate_confirm_message")}
                confirmText={t("workflow.detail.terminate")}
                confirmLoading={terminateMutation.isPending}
                onConfirm={() => terminateMutation.mutate(terminateReason.trim())}
                onCancel={() => setTerminateConfirming(false)}
              />
            </section>
          )}

          {/* 案卷附件(W4):与案卷页同一个组件、同一个案子,放在判决备注 / 理由之下。
              没有关联案子的流程(没有 judgment)没有附件区;权限与案卷页一样看 judgment.*。 */}
          {workflow.judgment && hasPermission("judgment.read") && (
            <section className="v4-card rounded-panel px-6 py-4 bg-[oklch(var(--color-surface-1))] border border-[oklch(var(--color-line))]">
              <CaseAttachments judgmentId={workflow.judgment} canWrite={hasPermission("judgment.execute")} />
            </section>
          )}

          {/* Completed State — coloured by what the nodes decided, not by the
              fact that they are all decided. `complete_node` advances on any
              verdict, so a soul rejected at every court finishes COMPLETED, the
              same status as one approved everywhere; the nodes can tell them
              apart, the status field cannot. */}
          {workflow.status === "COMPLETED" && (
            <section className="v4-card rounded-panel px-6 py-6 bg-[oklch(var(--color-surface-1))] border border-[oklch(var(--color-line))]">
              <h2
                className={`text-2xs uppercase tracking-label ${
                  hasRejection ? "text-[oklch(var(--color-status-error))]" : "text-[oklch(var(--color-status-success))]"
                }`}
              >
                <span aria-hidden="true">{hasRejection ? "✕" : "✓"} </span>
                {hasRejection ? t("workflow.detail.completed_with_rejection") : t("workflow.detail.completed")}
              </h2>
              <p className="py-2 text-sm text-[oklch(var(--color-ink-muted))]">
                {hasRejection ? t("workflow.detail.completed_with_rejection_message") : t("workflow.detail.completed_message")}
              </p>
              {workflow.completed_at && (
                <p className="text-xs text-[oklch(var(--color-ink-subtle))]">
                  {t("workflow.detail.completed_at")}: <span className="font-mono">{formatDateTime(workflow.completed_at)}</span>
                </p>
              )}
            </section>
          )}

          {/* The whole flow, as a line; the current node marked while it runs. */}
          <WorkflowLinearPreview
            nodes={sortedNodes}
            currentNodeId={workflow.status !== "COMPLETED" ? workflow.current_node ?? null : null}
            endLabel={statusLabel("COMPLETED")}
            completed={workflow.status === "COMPLETED"}
            label={t("workflow.detail.nodes")}
          />
        </div>

        {/* ── 3 · 信息 ── */}
        <div className="min-w-0 self-start max-xl:order-3">
          <WorkflowInfoCard workflow={workflow} statusLabel={statusLabel} statusGlyph={STATUS_GLYPH[workflow.status] ?? "?"} requester={requester} />
        </div>
      </div>
      {cosignOpen && approvalRef && <AddCosignerDialog target={approvalRef} onClose={() => setCosignOpen(false)} onAdded={() => void refetch()} />}
    </PageShell>
  );
}
