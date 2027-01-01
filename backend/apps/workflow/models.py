"""
Workflow models — approval workflow engine for soul judgment.
Supports multi-stage approvals across Chinese, European, Egyptian, and Greek civilizations.
"""
import uuid

from django.db import models

from apps.core.models import AuditUserFields
from apps.souls.quoted import quote
from apps.tenants.managers import TenantManager
from apps.workflow import stand_in


class ApprovalWorkflowStatus(models.TextChoices):
    PENDING = "PENDING", "待审批"
    IN_PROGRESS = "IN_PROGRESS", "审批中"
    APPROVED = "APPROVED", "已批准"
    REJECTED = "REJECTED", "已拒绝"
    APPEAL = "APPEAL", "申诉中"
    EXCEPTION = "EXCEPTION", "异常处理"
    COMPLETED = "COMPLETED", "流程完成"
    #: 跨域审判取消让流程中途结束(用户 2026-10-29,审查 C):不是走完、不是通过,不触发任何完成钩子
    #: (`segments.on_cross_cancelled`)。
    CANCELLED = "CANCELLED", "已取消"


#: 走到这里流程就结束了,不再接受任何节点决策。
#:
#: `APPROVED` / `APPEAL` / `EXCEPTION` **不在这里,因为它们在整个代码库里从未被
#: 赋值过** —— 它们不是"终态",是**不可达状态**。枚举成员与迁移保留(删成员要迁移,
#: 存量库里也没有这些值),但 `WorkflowFilter.status` 不再把它们当筛选值提供
#: (`REACHABLE_WORKFLOW_STATUSES`,2026-10-29;此前那三个选项永远匹配不到任何行)。
#: 哪些可达由 `tests/test_workflow_engine_review_fixes.py::test_the_status_filter_offers_only_reachable_states`
#: 钉住,增删任何一个都得有人明确决定。
TERMINAL_WORKFLOW_STATUSES = frozenset({
    "COMPLETED",
    "REJECTED",
    "CANCELLED",
})

#: The states a workflow can actually be in (see above): what the list filter offers.
REACHABLE_WORKFLOW_STATUSES = ("PENDING", "IN_PROGRESS", "COMPLETED", "REJECTED", "CANCELLED")

#: Whether a flow started by hand (`POST /workflows/start/`, `manually_started`) that names a judgment acts on
#: that judgment when it ends — a refusal withdrawing the sentence and opening the case again
#: (`weighing.reweigh_after_rejection`), a completion moving an acquitted soul's plan on
#: (`SentencePlanService.on_origin_flow_completed`) — and holds its disposition until it completes
#: (`weighing.unfinished_flow`). Only the conclusion's own flow (`create_from_judgment`) decides the judgment.
#: Pending a product decision (review item G, 2026-10-29); False is the conservative technical guard.
MANUAL_FLOWS_DECIDE_THE_JUDGMENT = False

#: `end_reason`s the engine writes when it ends a flow REJECTED without anybody refusing anything. Such an ending
#: does not withdraw the judgment's conclusion (`_finish`): nobody judged the case wrong.
#: BRANCH_SKIPPED — the branch the case selects leads to a station that was picked away (`_pass_successor`).
END_REASON_BRANCH_SKIPPED = "BRANCH_SKIPPED"
SYSTEM_END_REASONS = frozenset({END_REASON_BRANCH_SKIPPED, "SOUL_DEVOURED"})
#: An administrator ended the flow on the record (`ApprovalWorkflow.terminate`). CANCELLED, never REJECTED: see there.
END_REASON_TERMINATED = "ADMIN_TERMINATED"
#: The judge who sealed an original case withdrew the seal before any approver acted (`weighing.withdraw_conclusion`,
#: user 2026-11-14). CANCELLED for the same reason as a termination: nobody refused the case.
END_REASON_WITHDRAWN = "SEAL_WITHDRAWN"  # end_reason is varchar(20)
#: A merit or demerit record filed after the seal changed what the verdict was read from; the case went back to the
#: judge (`judgment/late_records.py`, user 2026-12-31). CANCELLED: nobody refused it.
END_REASON_READING_CHANGED = "READING_CHANGED"
#: A purgatory review whose soul served its term out meanwhile and went up (`subjects.end_purgatory_reviews`).
END_REASON_TERM_SERVED = "TERM_SERVED"


def judgment_deciding(queryset):
    """`queryset` of workflows narrowed to those that decide their judgment (`ApprovalWorkflow.decides_judgment`,
    in SQL), for the readers that ask "has this judgment's flow completed"."""
    return queryset if MANUAL_FLOWS_DECIDE_THE_JUDGMENT else queryset.filter(manually_started=False)


def _is_final_review(node) -> bool:
    """A segment's final (`segments.mark_required`) or, on a flow without segments, a FINAL-type stop."""
    return node.kind not in AUTOMATIC_KINDS and (node.is_required or node.node_type == NodeType.FINAL)


class _NowhereToAdvanceError(Exception):
    """`advance_to_next` found no stop to move to: roll back the skip it wrote."""


class VerdictRefusedError(ValueError):
    """`complete_node` does not take this verdict; nothing was written. `code` is the API's refusal code."""

    def __init__(self, message, code):
        super().__init__(message)
        self.code = code


class EscalationRefusedError(ValueError):
    """`escalate_current_node` does not move past this stop; nothing was written. `code` is the API's refusal code.

    越级推进最多推到终审那一站(用户 2026-10-29,审查 A):终审本身不能被越过,越级也不能让流程直接走完。"""

    code = "escalate_past_final"


class FinalReviewRequiredError(EscalationRefusedError):
    """`advance_to_next` does not move past a final review, nor onto 结束 (user 2026-11-06): the case needs a
    decision. Nothing was written. A flow nobody can decide ends through `terminate` instead."""

    code = "final_review_required"

#: How many times one workflow may be sent back by 驳回到 (`ApprovalNode.reject_to`).
#:
#: THE CAP IS WHAT MAKES RETURNING SAFE. Before reject-to, a decided node never
#: became PENDING again, and that one invariant was the whole loop guard — every
#: routing edge was followed at most once per node. A return re-opens nodes on
#: purpose, so the invariant no longer holds on its own: two judges who keep
#: disagreeing would bounce a soul between them forever. With the cap, a flow of
#: N nodes decides at most `(MAX_REJECT_RETURNS + 1) * N` times and then ends.
#: The FAIL that would exceed it ends the workflow REJECTED with
#: `end_reason = "RETURN_LIMIT"`, so the record says why it stopped.
#:
#: Counted PER SEGMENT when the workflow has segments (2026-10-19, 退回规则 rule 4): a realm that spent its
#: three returns does not leave the next realm none. Workflows without segments count per workflow, as before.
#: See `_returns_spent`.
MAX_REJECT_RETURNS = 3


class TimeoutAction(models.TextChoices):
    #: Re-designate the node to `timeout_role` (「转交上级」). It stays PENDING.
    ESCALATE = "ESCALATE", "转交上级"
    #: Decide the node FAILED on nobody's behalf, through `complete_node` — so a
    #: `reject_to` on the node still applies, and so does the cap.
    AUTO_REJECT = "AUTO_REJECT", "自动驳回"
    #: Remind whoever the node designates. It stays PENDING.
    NOTIFY = "NOTIFY", "提醒"


class CaseType(models.TextChoices):
    # Chinese
    ROUTINE = "ROUTINE", "常规审判"
    APPEAL = "APPEAL", "申诉审判"
    CROSS_REALM = "CROSS_REALM", "跨域审判"
    SPECIAL = "SPECIAL", "特案审判"
    # European
    CANONIZATION = "CANONIZATION", "封圣审查"
    PURGATORY_REVIEW = "PURGATORY_REVIEW", "炼狱复核"
    HERESY_TRIAL = "HERESY_TRIAL", "异端审判"
    # Egyptian
    HEART_WEIGHING = "HEART_WEIGHING", "心脏称重"
    DIVINE_TRIAL = "DIVINE_TRIAL", "神判"
    # 灵魂端发起的转生申请(apps/soul_accounts/rebirth.py)。不进
    # VALID_CASE_TYPES_BY_CIVILIZATION / WORKFLOW_TEMPLATES:它不是审判流程,
    # 不能从 create_from_judgment 建,模板也不按文明分(节点按角色,不按神祇)。
    REBIRTH_APPLICATION = "REBIRTH_APPLICATION", "转生申请"


class NodeStatus(models.TextChoices):
    PENDING = "PENDING", "待审批"
    APPROVED = "APPROVED", "已批准"
    REJECTED = "REJECTED", "已拒绝"
    SKIPPED = "SKIPPED", "已跳过"
    ESCALATED = "ESCALATED", "已升级"
    # The flow went through an automatic node — 通知 (NOTIFY) or 结束 (END) —
    # without anybody deciding it. Not APPROVED: nobody approved anything, and
    # `announce` would log a WORKFLOW_APPROVED event for a decision nobody made.
    TRAVERSED = "TRAVERSED", "已经过"


class NodeKind(models.TextChoices):
    """What a node does, as opposed to which stage it is (`NodeType`).

    APPROVAL     one designated approver decides (every node before 0021).
    COUNTERSIGN  会签: `signers_json` each sign; the node passes when
                 `threshold` of them (default: all) have approved and fails
                 as soon as that can no longer happen.
    NOTIFY       通知: tells whoever it designates and moves on at once;
                 nobody decides it.
    END          结束: reaching it completes the workflow. Nodes the flow
                 never reached are marked SKIPPED (`_finish`).
    """
    APPROVAL = "APPROVAL", "审批"
    COUNTERSIGN = "COUNTERSIGN", "会签"
    NOTIFY = "NOTIFY", "通知"
    END = "END", "结束"


#: Kinds the engine passes through without waiting for anybody.
AUTOMATIC_KINDS = frozenset({NodeKind.NOTIFY, NodeKind.END})

#: `_pass_successor`'s answer when the branch the case selects leads to a SKIPPED station: the flow ends REJECTED.
BRANCH_SKIPPED = object()


class SkipKind(models.TextChoices):
    """Why a SKIPPED node was skipped by a person (第四十三批). Null on a node the engine skipped by routing
    (`_skip_jumped`, `_finish`, `advance_to_next`) — those are not choices anybody made about the station."""
    AT_PICK = "AT_PICK", "选站时跳过"
    LATER = "LATER", "中途跳过"
    CANCELLED = "CANCELLED", "跨域审判取消"


#: Skips a later pick / adjust may undo. CANCELLED is final.
RESTORABLE_SKIPS = frozenset({SkipKind.AT_PICK, SkipKind.LATER})


class SegmentState(models.TextChoices):
    """What was decided about a segment's stations. Whether it is running or done is not stored: it is read off
    the nodes and the pointer (`apps/workflow/segments.py::phase`), so it cannot disagree with them."""
    LOCAL_PICKED = "LOCAL_PICKED", "本域(生成时选站)"
    AWAITING_PICK = "AWAITING_PICK", "等待外域选站"
    PICKED = "PICKED", "外域已选站"
    SKIPPED = "SKIPPED", "跨域审判取消,整段跳过"


class NodeType(models.TextChoices):
    TRIAL = "TRIAL", "审判"
    EVALUATION = "EVALUATION", "评估"
    APPEAL = "APPEAL", "申诉"
    FINAL = "FINAL", "终审"
    EXECUTION = "EXECUTION", "执行"


WORKFLOW_NUMBER_KEY = "WF"


def format_workflow_number(seq: int) -> str:
    """`WF-0582`。序号至少四位、不截断(第一万条是 `WF-10000`)。"""
    return f"WF-{seq:04d}"


class ApprovalWorkflow(AuditUserFields, models.Model):
    """
    Complete approval workflow instance for a judgment.
    Contains multiple ApprovalNodes representing each stage of approval.
    """
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    # 审批编号(`WF-0582`,用户 2026-10-17):给人读、给人抄的名字,`id` 仍是 API 与路由的身份。
    # 全局一个序列,不分殿:编号里没有殿的前缀,分殿发号会让跨殿列表里出现两个 `WF-0001`。
    # 由 `save()` 从 `JudgmentCaseCounter` 的 `WF` 行发(与案号同一张计数表、同一种行锁),
    # 所以每条创建路径都有号;永不改、永不复用。存量行由 workflow/0024 按 (created_at, id) 回填。
    number = models.CharField(max_length=32, unique=True, editable=False)

    # Core relations
    judgment = models.OneToOneField(
        "judgment.Judgment",
        on_delete=models.CASCADE,
        related_name="approval_workflow",
        null=True,
        blank=True,
    )
    soul = models.ForeignKey(
        "souls.Soul",
        on_delete=models.DO_NOTHING, db_constraint=False,
        related_name="approval_workflows",
    )
    # The soul's name and its hall's code, kept here to search by when the soul is in another database (apps/souls/quoted.py).
    # Never shown: the name shown is the soul's.
    quoted_name = models.CharField(max_length=255, blank=True, default="", editable=False)
    quoted_hall = models.CharField(max_length=50, blank=True, default="", editable=False)

    # Workflow definition
    workflow_name = models.CharField(
        max_length=255,
        help_text="e.g., 十殿审判流程, 奥西里斯称重"
    )
    # Copied from the template with `workflow_name`, for the same reason: a later rename of the template does not
    # rewrite what a running flow was called. Blank = show `workflow_name`.
    workflow_name_en = models.CharField(max_length=255, blank=True, default="")
    case_type = models.CharField(
        max_length=30,
        choices=CaseType.choices,
        default=CaseType.ROUTINE,
    )
    priority = models.IntegerField(
        default=0,
        help_text="0=normal, 1=urgent, 2=critical"
    )

    # Status
    status = models.CharField(
        max_length=20,
        choices=ApprovalWorkflowStatus.choices,
        default=ApprovalWorkflowStatus.PENDING,
    )

    # Current node tracking
    current_node = models.ForeignKey(
        "ApprovalNode",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="current_for_workflows",
    )

    # Appeal handling
    is_appeal = models.BooleanField(default=False)
    original_workflow = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="appeal_workflows",
    )

    # Cross-civilization coordination
    cross_civilization = models.BooleanField(default=False)
    coordinating_realm = models.ForeignKey(
        "realms.Realm",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
    )

    # The template version this workflow was built from. Null when it was built
    # from `WORKFLOW_TEMPLATES`, the generic fallback, or a template row that has
    # no version (written before versioning, or straight through the ORM).
    #
    # PINNING IS STRUCTURAL, THIS IS THE RECORD OF IT. `_create_nodes` copies
    # every node — with its routing, timeout and countersign settings — into
    # `ApprovalNode` rows at creation, and nothing in the engine reads the
    # template again afterwards. So publishing v2 cannot change a v1 workflow's
    # path; this column says which version that path came from.
    # `test_workflow_template_versions.py::test_in_flight_workflow_finishes_on_its_own_version`
    # holds it.
    template_version = models.ForeignKey(
        "WorkflowTemplateVersion",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="workflows",
    )

    # How many times 驳回到 has sent this workflow back, in all its segments; it
    # numbers the return rounds. The cap (MAX_REJECT_RETURNS) applies to it only
    # on a workflow without segments; with segments it is per segment, see there.
    return_count = models.PositiveIntegerField(default=0)
    # Why a terminal workflow ended when the node's own verdict does not say.
    # Blank for every ordinary ending; "RETURN_LIMIT" when a FAIL would have
    # sent it back past MAX_REJECT_RETURNS.
    end_reason = models.CharField(max_length=20, blank=True, default="")
    # Started by hand (`POST /workflows/start/`), not by a conclusion. A hand-started flow that names a judgment
    # does not decide that judgment (`MANUAL_FLOWS_DECIDE_THE_JUDGMENT`).
    manually_started = models.BooleanField(default=False)

    notes = models.TextField(blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    tenant = models.ForeignKey(
        "tenants.Tenant",
        on_delete=models.CASCADE,
        related_name="approval_workflows",
        null=True,
    )

    all_objects = models.Manager()  # unfiltered; declared first so it's _base_manager
    objects = TenantManager()

    class Meta:
        ordering = ["-created_at"]
        verbose_name = "Approval Workflow"
        verbose_name_plural = "Approval Workflows"
        indexes = [
            models.Index(fields=["tenant", "status"]),
            models.Index(fields=["status"]),
            models.Index(fields=["case_type"]),
        ]

    def __str__(self):
        return f"{self.workflow_name} - {self.soul.name} ({self.status})"

    def save(self, *args, **kwargs):
        """The save and its post_save receivers are ONE transaction. `Model.save` alone is a bare autocommit
        UPDATE, so without this a caller holding no transaction would keep the edit when a receiver raised."""
        from django.db import transaction

        from apps.tenants import global_codes

        if self._state.adding and self.soul_id is not None:
            quote(self)
        alias = global_codes.row_alias(self, kwargs.get("using"))
        with transaction.atomic(using=alias):
            if self._state.adding and not self.number:
                # 号由控制库的 `WF` 计数行发(分库阶段 4 缺口 4b,REGISTRY):行在控制库时发号与写入同一个事务,
                # 写入失败号跟着回滚、不留空号;行在分库时号在控制库先提交,分库写失败留下空号,永不复用。
                self.number = format_workflow_number(global_codes.next_workflow_number(using=alias))
            super().save(*args, **kwargs)

    @property
    def decides_judgment(self) -> bool:
        """Whether this flow's ending acts on its judgment (`_finish`) and holds its disposition
        (`weighing.unfinished_flow`): a judgment's own flow, not one started by hand naming it."""
        return self.judgment_id is not None and (not self.manually_started or MANUAL_FLOWS_DECIDE_THE_JUDGMENT)

    @property
    def has_started(self) -> bool:
        """Whether the flow has left PENDING. `start_workflow` enters its first station in the same transaction
        that creates it, so every flow the engine made has started; only a row written straight through the ORM
        is still PENDING. Once started, its nodes and routing columns are fixed (rbac-be1 H2 / L10, 2026-10-29)."""
        return self.status != ApprovalWorkflowStatus.PENDING

    def get_next_node(self) -> "ApprovalNode | None":
        """Get the next pending node in the workflow."""
        nodes = self.nodes.filter(status=NodeStatus.PENDING).order_by("node_order").first()
        return nodes

    def _fallback_current(self) -> "ApprovalNode | None":
        """The first PENDING node, as the stop when no pointer is set — unless it belongs to a segment still
        waiting for its realm to pick (第四十三批): then the flow stands at that segment's gate, on no node."""
        node = self.get_next_node()
        if node is not None and node.segment_id is not None and WorkflowSegment.objects.filter(
                pk=node.segment_id, state=SegmentState.AWAITING_PICK).exists():
            return None
        return node

    def is_current(self, node: "ApprovalNode") -> bool:
        """Whether `node` is the stop the flow stands on (the first PENDING one when no pointer was ever set)."""
        current = self.current_node_id or getattr(self._fallback_current(), "pk", None)
        return node.pk == current

    def get_current_node(self) -> "ApprovalNode | None":
        """Get the currently active node."""
        if self.current_node:
            return self.current_node
        return self._fallback_current()

    def complete_node(self, node_id: uuid.UUID, verdict: str, notes: str = "", user=None) -> bool:
        """Mark a node as completed and advance to next."""
        from django.db import transaction
        from django.utils import timezone

        with transaction.atomic():
            # The workflow row first (BD-09), then the node. Only the node was
            # locked, and this instance was whatever the caller loaded before
            # the transaction: two decisions on *different* nodes never
            # contended, each picked the next node from rows the other had not
            # committed, and the `save()` below -- which sat outside this block
            # -- let the last writer land a stale state. A stale copy could also
            # pass the terminal check below and overwrite a REJECTED workflow.
            # Same order (workflow, then node) in `escalate_current_node`.
            self._lock_and_reload()
            # Locked and re-checked inside the transaction. The view's
            # `node.status != PENDING` guard runs outside any lock, so two
            # judges deciding the same node both passed it and both wrote.
            # Measured on real PostgreSQL 2026-08-29, with a barrier placed
            # between the guard and this call so both threads were provably
            # inside the window:
            #
            #     A: read node status=PENDING gate_passed=True
            #     B: read node status=PENDING gate_passed=True
            #     complete_node returns: {'B': True, 'A': True}
            #     stored: status=APPROVED verdict=PASSED approver=A
            #
            # B's REJECTION was discarded and B was told it had succeeded.
            # Nothing recorded that a rejection had been overwritten.
            #
            # `apps/souls/models.py` already does exactly this -- takes the
            # row lock, re-reads, re-decides -- and was measured correct under
            # the same experiment. This is that pattern, applied here.
            node = (
                ApprovalNode.objects.select_for_update()
                .filter(id=node_id, workflow=self)
                .first()
            )
            if not node:
                return False
            if self.status in TERMINAL_WORKFLOW_STATUSES:
                # The flow is over. Without this, the PENDING nodes left behind
                # by a refusal are still decidable, and deciding the last one
                # would flip a REJECTED workflow to COMPLETED -- erasing the
                # refusal by walking past it.
                return False
            if node.status != NodeStatus.PENDING:
                # Somebody decided it between the view's check and this lock.
                # Returning False rather than overwriting is the whole point:
                # the second caller has to learn its decision was not recorded.
                return False
            if not self.is_current(node):
                # Only the stop the flow stands on is decided (2026-10-18). Deciding a later one by id let a
                # judge designated further down approve ahead of the flow, which then still stood on the
                # earlier stop; tests/test_workflow_pointer_never_goes_back.py.
                return False

            # A node that declares which verdicts it accepts has that
            # declaration honoured. `required_verdicts` was written at node
            # creation (`services.py`), exposed in the serializer, and read by
            # **nothing** — the only consumer of a verdict is
            # `WorkflowNodeActionSerializer.verdict`, a *fixed* ChoiceField.
            # Measured 2026-08-29: a node with
            # `required_verdicts=["CONFIRMED"]` accepted `"PASSED"` and
            # answered 200, so a template's per-node constraint had no effect
            # at all while its help_text said 「可接受的裁决列表」.
            #
            # An empty list still means "no constraint" — that is the default
            # and most nodes carry it. This only enforces a list somebody
            # actually wrote. Nodes built from a template carry `[]` (2026-10-29): writing all five verdicts on
            # every node made this check unable to refuse anything.
            if verdict == "SKIPPED":
                # SKIPPED is not a verdict (user 2026-10-29, review F): the approval page no longer offers it, and
                # it stays refused here — as a decision it is neither PASSED nor CONFIRMED, so it used to end the
                # whole flow REJECTED.
                raise VerdictRefusedError(
                    "SKIPPED is not a decision; pass or refuse the node, or escalate past it",
                    "skipped_not_a_verdict")
            if node.required_verdicts and verdict not in node.required_verdicts:
                raise VerdictRefusedError(
                    f"Node {node.node_name} accepts {node.required_verdicts}; "
                    f"got {verdict}",
                    "verdict_not_accepted",
                )

            passed = verdict in ["PASSED", "CONFIRMED"]
            if passed and self.decides_judgment:
                # 五逆不能判 PASSED(用户 2026-10-29,审查 J):结案已拒;这里挡住规则之前结成 PASSED 的案子被批过去。
                from apps.judgment.models import ChineseOffence, Judgment, Verdict

                if Judgment.all_objects.filter(pk=self.judgment_id, verdict=Verdict.PASSED,
                                               offence=ChineseOffence.FIVE_HEINOUS).exists():
                    raise VerdictRefusedError(
                        "The judgment is PASSED on one of the five heinous crimes; it cannot be approved",
                        "five_heinous_must_fail")
            now = timezone.now()

            # 会签: one signature is not yet the node's decision. It is
            # recorded, and the node is decided only once the signatures settle
            # it (`countersign.outcome`) — until then the flow stays put. A call
            # with no user (the timeout processor's auto-reject) decides the
            # whole node, as it would for any other kind.
            if node.kind == NodeKind.COUNTERSIGN and user is not None:
                from apps.workflow import countersign

                settled = countersign.sign(node, user, verdict, notes, now)
                if settled is None:
                    return False  # this user holds no unsigned slot
                if settled == countersign.OPEN:
                    node.save(update_fields=["signatures_json"])
                    self.save(update_fields=["updated_at"])
                    return True
                passed = settled == countersign.PASSED
                verdict = "PASSED" if passed else "FAILED"

            # 加签: a co-signer's approval is recorded and the node stays put; the designated
            # approver cannot pass the node while co-signatures are owed. Refusals are never held.
            if node.cosigners_json and user is not None and node.kind != NodeKind.COUNTERSIGN:
                from apps.workflow import cosign

                if cosign.is_pending_cosigner(node, user):
                    if passed:
                        cosign.sign(node, user)
                        node.save(update_fields=["cosigners_json"])
                        self.save(update_fields=["updated_at"])
                        if not cosign.owes_signatures(node):
                            # The last co-signature: the station is its approver's again. Nothing else tells them.
                            transaction.on_commit(lambda: self._tell_approver_signed(node, user))
                        return True
                elif cosign.blocks_approval(node, user, passed):
                    return False

            node.status = NodeStatus.APPROVED if passed else NodeStatus.REJECTED
            node.verdict = verdict
            node.notes = notes
            node.decided_at = now
            if user:
                node.approver = user
            node.save()

            # ── Conditional routing, before either default ─────────────
            #
            # A node may name where the flow goes next, separately for the two
            # outcomes. Both defaults below are unchanged and still run when a
            # node names nothing, which is every node written before these
            # fields existed.
            #
            # THREE CONDITIONS, EACH LOAD-BEARING:
            #
            # * `is not None` — the field is optional and null is the default.
            # * `status == PENDING` — a decided node returns to PENDING only
            #   through 驳回到 (`_return_to`), and that is capped per segment
            #   (MAX_REJECT_RETURNS). So between two returns an edge pointing
            #   backwards is followed at most once per node and then falls
            #   through to the order-based path below, and the number of
            #   returns is bounded: the flow cannot loop forever. (Before
            #   reject-to, "never returns to PENDING" held outright and was the
            #   whole guard; the cap is what keeps it true in bounded form.)
            # * `workflow_id == self.id` — the FK is `"self"`, so nothing in
            #   the schema stops it pointing into another workflow. Following
            #   such an edge would set `current_node` to a row this workflow
            #   does not own, and `complete_node`'s own `filter(workflow=self)`
            #   would then refuse every decision on it: a flow stuck on a node
            #   it cannot act on. Refusing the edge leaves it on the default
            #   path instead, which is recoverable.
            #
            # 驳回到 comes first on a FAIL: `_return_to` re-opens the nodes
            # from the target up to this one and makes the target current, or
            # ends the flow REJECTED once MAX_REJECT_RETURNS is spent. It
            # answers False when the target is not an earlier node of this
            # workflow, and the FAIL then falls through exactly as it would
            # have without the field.
            #
            # A PASS goes to `_pass_successor` — condition branches first,
            # then `on_pass`, then the order-based default — and `_enter` runs
            # any automatic node (通知 / 结束) it lands on.
            if passed:
                self._advance_from(node, now)
            elif (
                node.reject_to_id is not None
                and self._return_to(node.reject_to, node, now)
            ):
                pass
            elif (jump := self._fail_target(node)) is not None:
                self._skip_jumped(node, jump, now)
                self._enter(jump, now)
            else:
                # A refusal ends the workflow. It used to mark the node
                # REJECTED and then advance **unconditionally**, which is why
                # `ApprovalWorkflowStatus.REJECTED` was declared and assigned
                # nowhere in the codebase. Measured before this change:
                #
                #     complete_node(FAILED) -> True
                #     n1.status = REJECTED
                #     workflow.status = IN_PROGRESS, current_node = N2
                #     ...after refusing all three nodes:
                #     workflow.status = COMPLETED, completed_at set
                #
                # A soul refused in every one of the ten courts finished in the
                # same state as one that passed every one of them. The two were
                # not distinguishable from the workflow row, and `REJECTED`
                # -- the state that exists to say which happened -- was
                # unreachable.
                #
                # The nodes after this one keep `PENDING`: they were never
                # reached, and rewriting them to some "skipped" value would
                # claim a decision nobody made. `current_node = None` plus a
                # terminal status is what stops the flow; the guard below
                # refuses any further decision on it.
                self._finish(ApprovalWorkflowStatus.REJECTED, now)
            self.save()

        return True

    def _routable(self, target: "ApprovalNode | None") -> bool:
        """An edge is followed only into a PENDING node of this workflow."""
        return (
            target is not None
            and target.status == NodeStatus.PENDING
            and target.workflow_id == self.id
        )

    def _pass_successor(self, node: "ApprovalNode") -> "ApprovalNode | None":
        """Where a PASS on `node` goes: the first branch whose conditions hold,
        else `on_pass`, else the first PENDING node by order (the behaviour
        every node had before either existed). None means nothing is left.

        A branch whose conditions hold but whose target is no longer PENDING
        is not taken, and neither is any later branch: conditions select one
        branch, and falling through to the *next* matching one would take a
        branch the author wrote for a different case. The default applies —
        except for a SKIPPED target: `BRANCH_SKIPPED`, and the caller ends the
        flow REJECTED. The default there is a station chosen for the other
        cases (the Greek flow's default is Minos, who tries only the doubtful),
        and pick / adjust lock a branch target while its source runs
        (`segments.jump_sources`), so this is only a template changed after
        the flow started (2026-10-19, the same ruling as `_fail_target`).
        """
        if node.branches_json:
            from apps.workflow.conditions import case_facts, matches

            facts = case_facts(self)
            for branch in node.branches_json:
                if matches(branch.get("when") or [], facts):
                    target = self.nodes.filter(pk=branch.get("target")).first()
                    if self._routable(target):
                        return target
                    if target is not None and target.workflow_id == self.id and target.status == NodeStatus.SKIPPED:
                        return BRANCH_SKIPPED
                    break
        if self._routable(node.on_pass):
            return node.on_pass
        return self.get_next_node()

    def _advance_from(self, node: "ApprovalNode", now) -> None:
        successor = self._pass_successor(node)
        if successor is BRANCH_SKIPPED:
            self._finish(ApprovalWorkflowStatus.REJECTED, now, end_reason=END_REASON_BRANCH_SKIPPED)
        elif successor is None:
            self._finish(ApprovalWorkflowStatus.COMPLETED, now)
        else:
            self._skip_jumped(node, successor, now)
            self._enter(successor, now)

    def _skip_jumped(self, source: "ApprovalNode", target: "ApprovalNode", now) -> None:
        """A forward edge in a LINEAR template skips the nodes between: mark them SKIPPED.

        A skipped node stays skipped (2026-09-26 product decision). Left PENDING,
        the order-based default in `_pass_successor` — "the first PENDING node by
        order" — handed the node straight back once the jump target was decided,
        and `approve_node` accepted a decision on it by `node_id` meanwhile.

        Linear only. In a GRAPH template (any 结束 or branch, as in
        `validation._graph_issues`) the order is not the path, so "between by
        order" says nothing about what was skipped; there every node has an
        explicit exit, nothing falls back to the order, and whatever the flow
        never reached is marked SKIPPED when it completes (`_finish`).
        """
        if target.node_order <= source.node_order:
            return
        if any(kind == NodeKind.END or branches for kind, branches in self.nodes.values_list("kind", "branches_json")):
            return
        self.nodes.filter(
            status=NodeStatus.PENDING,
            node_order__gt=source.node_order,
            node_order__lt=target.node_order,
        ).update(status=NodeStatus.SKIPPED, decided_at=now)

    def _enter(self, node: "ApprovalNode", now) -> None:
        """Arrive at `node`: wait there, or run it if nobody decides it.

        通知 tells whoever it designates (after commit — never from inside the
        caller's lock, same rule as `WorkflowService.announce`) and moves on;
        结束 completes the workflow. Each is marked TRAVERSED, so it is not
        PENDING and cannot be entered twice without a return re-opening it —
        which is capped — so the loop below is finite.
        """
        from django.db import transaction

        while True:
            # 第四十三批: a node of a realm's segment that realm has not picked yet is not entered. The flow
            # stops at the segment's gate (no current node) until the pick resumes it (`segments.resume`).
            gate = self._unpicked_segment(node)
            if gate is not None:
                self._stop_at_gate(gate, now)
                return
            if node.kind not in AUTOMATIC_KINDS:
                break
            node.status = NodeStatus.TRAVERSED
            node.decided_at = now
            # No verdict: nobody decided. TRAVERSED is the whole record, and
            # `workflow.verdicts` is the approval picker's vocabulary
            # (tests/test_verdict_names_exist_in_every_bundle.py), so a
            # "NOTIFIED" there would be an option no decision can choose.
            node.verdict = ""
            node.save(update_fields=["status", "decided_at", "verdict"])
            if node.kind == NodeKind.END:
                # 结束 ends its own segment; the realms after it still run (第四十三批). With no later segment —
                # every workflow before segments — it completes the workflow, as it always did.
                later = self._next_segment_entry(node)
                if later is None:
                    self._finish(ApprovalWorkflowStatus.COMPLETED, now)
                    return
                self.nodes.filter(status=NodeStatus.PENDING, segment_id=node.segment_id).update(
                    status=NodeStatus.SKIPPED, decided_at=now)
                node = later
                continue
            notified = node
            transaction.on_commit(lambda n=notified: self._send_notify_node(n))
            successor = self._pass_successor(node)
            if successor is BRANCH_SKIPPED:
                self._finish(ApprovalWorkflowStatus.REJECTED, now, end_reason=END_REASON_BRANCH_SKIPPED)
                return
            if successor is None:
                self._finish(ApprovalWorkflowStatus.COMPLETED, now)
                return
            self._skip_jumped(node, successor, now)
            node = successor
        self._make_current(node, now)

    def _send_notify_node(self, node: "ApprovalNode") -> None:
        from apps.workflow.services import WorkflowService

        WorkflowService.notify_designated(self, node, kind="workflow_node_passed")

    def _make_current(self, node: "ApprovalNode", now) -> None:
        """Point the flow at `node` and start its timeout clock.

        Every assignment of `current_node` to a node goes through here, because
        `activated_at` is what `process_workflow_timeouts` measures from: a path
        that moved the pointer without it would leave that node's timeout
        measured from an earlier visit, or never. `timed_out_at` is cleared for
        the same reason — the timeout fires once per activation.
        """
        self.current_node = node
        self.status = ApprovalWorkflowStatus.IN_PROGRESS
        ApprovalNode.objects.filter(pk=node.pk).update(activated_at=now, timed_out_at=None)
        node.activated_at = now
        node.timed_out_at = None

    # ── Segments (第四十三批): one per realm, run one after another ─────────

    def _unpicked_segment(self, node: "ApprovalNode") -> "WorkflowSegment | None":
        if node.segment_id is None:
            return None
        return WorkflowSegment.objects.filter(pk=node.segment_id, state=SegmentState.AWAITING_PICK).first()

    def _next_segment_entry(self, node: "ApprovalNode") -> "ApprovalNode | None":
        """The first PENDING node of a later segment than `node`'s; None without segments."""
        if node.segment_id is None:
            return None
        order = WorkflowSegment.objects.filter(pk=node.segment_id).values_list("order", flat=True).first()
        from apps.core.shard_reads import with_fanout

        # The later segments by id from every leg (a foreign segment lives in its realm's shard), not
        # `segment__order`: a join through a crossing key a shard refuses (PREP-stage5 M3).
        later = list(with_fanout(WorkflowSegment.objects.filter(workflow_id=self.pk, order__gt=order))
                     .values_list("pk", flat=True))
        return (self.nodes.filter(status=NodeStatus.PENDING, segment_id__in=later)
                .order_by("node_order").first())

    def _stop_at_gate(self, segment: "WorkflowSegment", now) -> None:
        """Stand at `segment`'s gate: no current node, still IN_PROGRESS. The realm is told once on arrival
        (after commit); the daily reminder is `segments.remind_due`."""
        from django.db import transaction

        self.current_node = None
        self.status = ApprovalWorkflowStatus.IN_PROGRESS
        if segment.gate_reached_at is None:
            WorkflowSegment.objects.filter(pk=segment.pk).update(gate_reached_at=now, last_reminded_at=now)
            segment.gate_reached_at = segment.last_reminded_at = now
            from apps.workflow import segments

            transaction.on_commit(lambda: segments.notify_waiting(self.pk, segment.pk))

    def _finish(self, status: str, now, end_reason: str = "") -> None:
        if self.status in TERMINAL_WORKFLOW_STATUSES:
            # Ends once (审计 2026-11-20 §4 #9). Called from other apps (appeals, cross-realm segments), and a second
            # call rewrote the end and re-ran every hook below — a refused flow withdrew its conclusion again. No
            # hook relies on a second call: they are all reached from the first.
            return
        # A completed flow's untouched nodes were routed past (a branch not
        # taken, a node behind a 结束): SKIPPED. A REJECTED flow's stay PENDING —
        # the refusal ended it, not routing (see `complete_node`).
        if status == ApprovalWorkflowStatus.COMPLETED:
            self.nodes.filter(status=NodeStatus.PENDING).update(status=NodeStatus.SKIPPED, decided_at=now)
        self.current_node = None
        self.status = status
        self.completed_at = now
        self.end_reason = end_reason
        # Saved before the hooks below run (2026-10-29): they read the flow back from the database
        # (`sentence_plan.services._origin_flow_open`, `weighing.unfinished_flow`) and used to find it IN_PROGRESS.
        # Same transaction as the caller's, so a hook that refuses still undoes this save.
        self.save(update_fields=["status", "current_node", "completed_at", "end_reason", "updated_at"])
        # A flow that merged a cross-realm judgment ends it: COMPLETED = PASS, REJECTED = FAIL (第四十三批 rule 7).
        # Same transaction; raises `segments.CrossConclusionRefusedError` when the bench cannot conclude yet.
        from apps.workflow import segments

        segments.on_workflow_finished(self, status, end_reason)
        if self.case_type == CaseType.REBIRTH_APPLICATION:
            # The application's status follows its flow here, CANCELLED (`terminate`) included, in the same
            # transaction: every end of a flow comes through `_finish`. Lock order: workflow, node, application.
            from apps.soul_accounts.rebirth import sync_from_workflow

            sync_from_workflow(self.pk)
        if status == ApprovalWorkflowStatus.CANCELLED:
            # Cancelled is neither passed nor refused (review C): no hook below runs for it.
            return
        from apps.judgment import weighing

        if self.manually_started:
            weighing.tell_starter(self)
        if self.case_type == CaseType.APPEAL:
            # A soul's appeal taken up this flow gets its outcome here (apps/judgment/appeals.py, user 2026-10-27).
            from apps.judgment import appeals

            appeals.on_ladder_finished(self, status, end_reason)
            return
        retrial = None
        if (status == ApprovalWorkflowStatus.REJECTED and self.decides_judgment
              and end_reason not in SYSTEM_END_REASONS):
            # A refused original judgment's flow opens the case again (Egyptian weighing 2026-10-27, every
            # civilization 2026-10-29); a no-op for any other flow. Not for an appeal ladder: a refused appeal
            # closes as upheld (above). Not when the engine ended the flow on nobody's refusal
            # (`SYSTEM_END_REASONS`): only a person refusing withdraws the conclusion. RETURN_LIMIT is a person's
            # FAIL past the cap, so it does.
            retrial = weighing.reweigh_after_rejection(self)
        # 封圣审查 / 炼狱复核 / 异端审判: what their end leaves on the soul (user 2026-12-31).
        from apps.workflow import subjects  # cycle: subjects imports this module

        subjects.on_finished(self, status, end_reason, now)
        if status == ApprovalWorkflowStatus.COMPLETED and self.decides_judgment:
            # 地府判无罪没有处置可执行:原审流程走完,那份没有节点的计划就完成 → 灵魂候转世(用户 2026-10-29)。
            from apps.sentence_plan.services import SentencePlanService

            SentencePlanService.on_origin_flow_completed(self.judgment_id)
        if self.decides_judgment:
            weighing.tell_sealer(self, retrial)

    def _tell_approver_signed(self, node, signer) -> None:
        from apps.workflow.services import WorkflowService  # cycle: services imports this module

        WorkflowService.notify_designated(self, node, kind="workflow_cosigners_signed",
                                          by=signer.display_name or signer.username)

    def _fail_target(self, node: "ApprovalNode") -> "ApprovalNode | None":
        """Where `on_fail` jumps, or None (the FAIL then ends the flow REJECTED).

        Only inside `node`'s own segment. A SKIPPED target is no target: the FAIL ends the flow REJECTED. Pick and
        adjust refuse to skip a jump target while a source still runs (`jump_target_required`, 2026-10-19), so this
        only happens when the template changed after the flow started. It used to fall through to the next PENDING
        node of the segment; the user ruled that out (2026-10-19): a rejected case must not land on a station
        nobody chose for rejections."""
        target = node.on_fail
        if target is None or target.workflow_id != self.id or target.segment_id != node.segment_id:
            return None
        if target.status == NodeStatus.SKIPPED:
            return None
        return target if self._routable(target) else None

    def _return_target(self, target: "ApprovalNode", failed: "ApprovalNode") -> "ApprovalNode | None":
        """Where 驳回到 lands, or None for "no target" (2026-10-19, 退回规则 rules 5 and 6).

        Never across segments: a target in another realm's segment is no target. A SKIPPED target (picked away, or
        skipped later) gives way to the nearest earlier node of the same segment that is not SKIPPED; with none,
        no target — the FAIL then falls through to `on_fail` / REJECTED, as a FAIL on a first station does."""
        if (target.workflow_id != self.id or target.segment_id != failed.segment_id
                or target.node_order >= failed.node_order):
            return None
        if target.status != NodeStatus.SKIPPED:
            return target
        return (self.nodes.filter(segment_id=failed.segment_id, node_order__lt=target.node_order)
                .exclude(status=NodeStatus.SKIPPED).order_by("-node_order").first())

    def _returns_spent(self, failed: "ApprovalNode") -> int:
        """Returns already taken where `failed` stands: in its segment, or in the whole workflow without segments.

        Derived, not stored: every return writes one `decision_history` entry carrying its `round` on each node it
        re-opens — always at least the refused node, which is in the segment — and `return_count` keeps numbering
        rounds across the workflow, so a segment's returns are the distinct rounds its nodes record. Timeout entries
        carry no `round` and do not count."""
        if failed.segment_id is None:
            return self.return_count
        rounds = set()
        for history in self.nodes.filter(segment_id=failed.segment_id).values_list("decision_history", flat=True):
            rounds.update(e["round"] for e in history or [] if isinstance(e, dict) and "round" in e)
        return len(rounds)

    def refusal_outcome(self) -> dict | None:
        """What refusing the current node would do, for the page to say before the button is pressed: RETURN to a
        node, JUMP to one (`on_fail`), or END the flow. None when the flow stands on no node. Same order and same
        helpers as the FAIL branch of `complete_node`."""
        node = self.current_node
        if node is None or self.status in TERMINAL_WORKFLOW_STATUSES:
            return None
        spent = self._returns_spent(node)
        back = self._return_target(node.reject_to, node) if node.reject_to_id else None
        if back is not None:
            kind, target = ("RETURN", back) if spent < MAX_REJECT_RETURNS else ("END", None)
        else:
            target = self._fail_target(node)
            kind = "JUMP" if target is not None else "END"
        return {"kind": kind, "node_name": target.node_name if target else None,
                "node_name_en": target.node_name_en if target else None,
                "returns_used": spent, "returns_max": MAX_REJECT_RETURNS,
                # A refused original judgment is withdrawn and heard again (`_finish`).
                "reopens_case": kind == "END" and self.decides_judgment and self.case_type != CaseType.APPEAL}

    def _return_to(self, target: "ApprovalNode", failed: "ApprovalNode", now) -> bool:
        """驳回到: re-open `target`..`failed` and make `target` current.

        Returns False — and changes nothing — when `_return_target` finds no
        target (not an earlier node of this workflow's same segment, or a
        skipped one with nothing before it); the caller then treats the FAIL as
        if no target were set. Returns True when it acted, which includes ending
        the flow REJECTED because the cap is spent (MAX_REJECT_RETURNS, per
        segment — `_returns_spent`).

        Only nodes that were decided are re-opened. A node inside the range the
        flow jumped over (an `on_pass` edge past it) is SKIPPED, or PENDING in a
        flow that jumped before `_skip_jumped` existed, and is left alone. Each re-opened node's decision moves to its
        `decision_history`, so the record of who decided what before the return
        survives the return.
        """
        target = self._return_target(target, failed)
        if target is None:
            return False
        if self._returns_spent(failed) >= MAX_REJECT_RETURNS:
            self._finish(ApprovalWorkflowStatus.REJECTED, now, end_reason="RETURN_LIMIT")
            return True

        self.return_count += 1
        # The refusal on the soul's timeline, while `failed` still carries it: below, every node of the range goes back
        # to PENDING, so `WorkflowService.record_events` (which reads the node's status afterwards) finds nothing to log.
        from apps.events.services import EventService  # registry: this module defines models

        EventService.log_workflow_rejected(self, node=failed)
        # `of=("self",)`: `approver` is a nullable join, and PostgreSQL refuses
        # FOR UPDATE on the nullable side of an outer join
        # (apps/core/lock_join_guard.py raises on it in tests).
        reopened = (
            ApprovalNode.objects.select_for_update(of=("self",))
            .filter(
                workflow=self,
                segment_id=failed.segment_id,
                node_order__gte=target.node_order,
                node_order__lte=failed.node_order,
            )
            .exclude(status__in=(NodeStatus.PENDING, NodeStatus.SKIPPED))
            .select_related("approver")
        )
        for n in reopened:
            n.decision_history = [
                *(n.decision_history or []),
                {
                    "round": self.return_count,
                    "status": n.status,
                    "verdict": n.verdict,
                    "approver_id": n.approver_id,
                    "approver_name": (
                        (n.approver.display_name or n.approver.username) if n.approver_id else None
                    ),
                    "notes": n.notes,
                    "decided_at": n.decided_at.isoformat() if n.decided_at else None,
                    "signatures": n.signatures_json or [],
                    "cosigners": n.cosigners_json or [],
                },
            ]
            n.status = NodeStatus.PENDING
            n.verdict = ""
            n.notes = ""
            n.approver = None
            n.decided_at = None
            n.signatures_json = []
            # 加签 is per round (F-JUDG-05): the last round's co-signatures do not sign the new one.
            n.cosigners_json = []
            n.save(update_fields=[
                "decision_history", "status", "verdict", "notes", "approver", "decided_at",
                "signatures_json", "cosigners_json",
            ])
        target.refresh_from_db()
        self._enter(target, now)
        return True

    def sealed_by(self, user) -> bool:
        """Whether `user` sealed the verdict this flow examines, or may decide no stop of an appeal's flow
        (`stand_in.recused_ids`): nobody pushes their own case past its approvers (`advance` / `escalate`), an
        administrator included."""
        return user.pk is not None and user.pk in {stand_in.concluder_id(self), *stand_in.recused_ids(self)}

    def _lock_and_reload(self):
        """Take this workflow's row lock and re-read it. Call inside atomic()."""
        self.refresh_from_db(from_queryset=ApprovalWorkflow._base_manager.select_for_update())

    def advance_to_next(self, user=None, reason: str = "") -> bool:
        """Move `current_node` on to the next pending node, if there is one.

        This used to be a no-op that reported success. `get_next_node()`
        returns the first PENDING node, and `current_node` *is* the first
        PENDING node -- `_create_nodes` sets it to node 1 and `complete_node`
        resets it to `get_next_node()` after deciding one. So this computed
        `next_node == self.current_node`, assigned it to itself, saved, and
        returned True.

        Measured 2026-08-29: `POST /workflows/{id}/advance/` returned 200 with
        `current_node` unmoved, and `POST /escalate/` wrote an audit row whose
        `skipped_node` and `advanced_to` were the same id -- the record
        carrying its own refutation. Nothing in the product could get past a
        stuck node, while `can_approve` pointed every refusal at `escalate` as
        "the sanctioned way past".

        Excluding the current node is the whole fix. The node we are standing
        on is not somewhere to advance *to*.

        Under the workflow's row lock, re-read (2026-10-29, as `escalate_current_node`): it ran with neither, so
        two advances, or an advance beside a decision, each moved the pointer from a stale copy.

        The next stop is where a PASS on the stop moved past would go (`_pass_successor`: branches, `on_pass`,
        then order), not the next one by order: in a graph template the order is not the path, and advancing by
        order walked into a branch the case does not take. Nowhere to go (the stop is the last, or its branch
        leads to a skipped station) answers False and changes nothing — advance never ends a flow.

        A final review is not moved past, and 结束 is not stepped onto (user 2026-11-06): both raise
        `FinalReviewRequiredError`, nothing written. Standing on 结束 used to leave a flow that nothing could finish.
        """
        from django.db import transaction
        from django.utils import timezone

        with transaction.atomic():
            self._lock_and_reload()
            if self.status in TERMINAL_WORKFLOW_STATUSES:
                return False
            now = timezone.now()
            if self.current_node_id is None:
                # No pointer yet (a hand-built flow): point it at the stop the flow stands on, as before.
                next_node = self._fallback_current()
                if next_node is None or next_node.kind == NodeKind.END:
                    return False  # nothing left, or standing at a gate: only the realm's pick moves it on
            else:
                stuck = ApprovalNode.objects.select_for_update().filter(pk=self.current_node_id).first()
                if stuck is None or stuck.status != NodeStatus.PENDING:
                    return False
                if _is_final_review(stuck):
                    raise FinalReviewRequiredError("The final review cannot be advanced past; decide it instead")
                try:
                    with transaction.atomic():
                        # The stop moved past is SKIPPED, not left PENDING: the order-based default in
                        # `_pass_successor` ("the first PENDING node") handed it straight back once the new stop was
                        # decided, and the flow walked backwards (2026-10-18,
                        # tests/test_workflow_pointer_never_goes_back.py). Same as `_skip_jumped`.
                        stuck.status = NodeStatus.SKIPPED
                        stuck.decided_at = now
                        if user is not None:
                            stuck.approver = user
                        if reason:
                            stuck.notes = reason[:500]
                        stuck.save(update_fields=["status", "decided_at", "approver", "notes"])
                        next_node = self._pass_successor(stuck)
                        if next_node is None or next_node is BRANCH_SKIPPED:
                            raise _NowhereToAdvanceError
                        if next_node.kind == NodeKind.END:
                            raise FinalReviewRequiredError("Advancing here would reach the end undecided; decide it")
                        self._skip_jumped(stuck, next_node, now)
                except _NowhereToAdvanceError:
                    return False

            # `_make_current`, not `_enter`: advance moves the pointer and decides
            # nothing, so it does not run an automatic node either.
            # A stop in a segment its realm has not picked is not pointed at either: the flow waits at the gate.
            gate = self._unpicked_segment(next_node)
            if gate is not None:
                self._stop_at_gate(gate, now)
            else:
                self._make_current(next_node, now)
            self.save(update_fields=["current_node", "status", "updated_at"])
        return True

    def escalate_current_node(self, user=None, reason: str = "") -> bool:
        """Mark the node we are stuck on as escalated, then move past it.

        `escalate` used to call `advance_to_next()` and nothing else, so the
        node it claimed to skip stayed PENDING -- which meant
        `get_next_node()` would hand it straight back, and
        `NodeStatus.ESCALATED` was a declared value that no code ever assigned
        (neither did `SKIPPED`). Recording the skip is what makes the audit
        row true and what stops the flow returning to the same node.

        Escalation goes at most as far as the final review (user 2026-10-29, review A): the final itself is
        refused with `EscalationRefusedError` (`escalate_past_final`), and so is an escalation that would end the
        flow — escalating the last stop used to complete the workflow nobody decided.
        """
        from django.db import transaction
        from django.utils import timezone

        with transaction.atomic():
            self._lock_and_reload()
            # "The node we are stuck on" is `get_current_node()`, not
            # `current_node`: that column is only populated by
            # `_create_nodes`/`complete_node`, and a workflow whose nodes were
            # POSTed to /api/v1/nodes/ has it as None while still having a
            # perfectly real first pending node. Requiring the column made
            # escalate answer "no pending node to escalate past" on exactly
            # the hand-built flows it exists for.
            stuck = self.get_current_node()
            node = (
                ApprovalNode.objects.select_for_update().filter(pk=stuck.pk).first()
                if stuck is not None
                else None
            )
            if node is None or node.status != NodeStatus.PENDING:
                return False
            if _is_final_review(node):
                # The final review is where escalation stops (user 2026-10-29, review A): a segment's final
                # (`segments.mark_required`) or, on a flow without segments, a FINAL-type stop.
                raise EscalationRefusedError("The final review cannot be escalated past; decide it instead")

            node.status = NodeStatus.ESCALATED
            node.decided_at = timezone.now()
            if user is not None:
                node.approver = user
            if reason:
                node.notes = reason[:500]
            node.save(
                update_fields=["status", "decided_at", "approver", "notes"]
            )

            # Routed as a PASS on the escalated node (2026-10-29): branches, `on_pass`, then order. Taking the next
            # node by order walked a graph template into a branch the case does not take. Nothing left completes
            # the flow, as a PASS on the last stop does.
            self._advance_from(node, timezone.now())
            if self.status == ApprovalWorkflowStatus.COMPLETED:
                # A flow with no stop marked final still ends at its last stop: escalating past it would complete
                # the flow nobody decided. Raised inside the atomic block, so the escalation above is undone.
                raise EscalationRefusedError("Escalating past the last stop would complete the flow; decide it instead")
            self.save()
        return True

    def terminate(self, user=None, reason: str = "", end_reason: str = END_REASON_TERMINATED) -> bool:
        """An administrator ends a running flow on the record (user 2026-11-06). False when it had already ended.

        CANCELLED, the state `TERMINAL_WORKFLOW_STATUSES` already gives a flow that ended neither passed nor refused:
        - COMPLETED would release an unapproved disposition and run every completion hook on nobody's decision.
        - REJECTED would withdraw the conclusion at once (`reweigh_after_rejection`), as if a judge had refused it.
        CANCELLED stops holding the soul's rebirth (`origin_flow_open` only counts running flows). The disposition
        stays at `approval_cancelled`, whose way out is the hall lead's `reopen-cancelled`.

        `_finish` runs no outcome hook for CANCELLED, so an appeal ladder is settled here: it closes upheld
        (`on_ladder_finished`: "驳回或被撤掉 = 维持原判"). A rebirth application follows in `_finish` itself (TERMINATED,
        `rebirth._project`), which syncs it for every end, CANCELLED included. A merged cross-realm judgment stays with its convener, who concludes or cancels.
        """
        from django.db import transaction
        from django.utils import timezone

        with transaction.atomic():
            self._lock_and_reload()
            if self.status in TERMINAL_WORKFLOW_STATUSES:
                return False
            now = timezone.now()
            self.nodes.filter(status=NodeStatus.PENDING).update(
                status=NodeStatus.SKIPPED, skip_kind=SkipKind.CANCELLED, skipped_by=user, skip_reason=reason,
                decided_at=now)
            self.segments.filter(state=SegmentState.AWAITING_PICK).update(
                state=SegmentState.SKIPPED, version=models.F("version") + 1)
            if self.case_type == CaseType.REBIRTH_APPLICATION:
                # The soul reads why in the App, like a rejection's reason (walk 2027-01-01, #18).
                from apps.soul_accounts.rebirth import record_reason_for_soul  # cycle: rebirth -> workflow

                record_reason_for_soul(self, reason)
            self._finish(ApprovalWorkflowStatus.CANCELLED, now, end_reason=end_reason)
            if self.case_type == CaseType.APPEAL:
                from apps.judgment import appeals

                appeals.on_ladder_finished(self, self.status, self.end_reason)
        return True


class WorkflowTemplate(AuditUserFields, models.Model):
    """
    Reusable workflow template definition.
    Stores template structure with nodes as JSON for flexibility.
    """
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)

    name = models.CharField(max_length=255, help_text="Template name, e.g., 十殿审判流程")
    description = models.TextField(blank=True, default="")
    # English for a reader of that language; `name` / `description` stay the record. Blank = show the source.
    # Each node in `nodes_json` carries its own `name_en` beside `node_name` (`node_shape.CARRIED_NODE_KEYS`).
    name_en = models.CharField(max_length=255, blank=True, default="")
    description_en = models.TextField(blank=True, default="")

    # Template categorization
    from apps.souls.models import Civilization
    civilization = models.CharField(
        max_length=30,
        choices=Civilization.choices,
        default=Civilization.CHINESE,
    )
    case_type = models.CharField(
        max_length=30,
        choices=CaseType.choices,
        default=CaseType.ROUTINE,
    )

    # The urgency this *procedure* is written for, not the urgency of any one
    # case. Same three values as ApprovalWorkflow.priority above, deliberately:
    # this column is a default for that one, so a second scale would mean
    # translating between them at every read.
    #
    # WHICH ONE WINS IS DECIDED IN ONE PLACE — `WorkflowService._resolve_priority`
    # — and the order is: an explicitly passed instance-level priority, then this
    # template value, then the floor (0 for a judgment, 1 for an appeal). The
    # column exists because 「this procedure is for urgent cases」 was previously
    # sayable only by picking a CaseType member for it, which is the mistake
    # `16d71a1` undid: case_type answers "which kind of case", priority answers
    # "how urgent", and EMERGENCY was the second answer written into the first
    # column. See packages/core/src/config/workflow-templates.ts::CHINESE_EMERGENCY.
    priority = models.IntegerField(
        default=0,
        help_text="Default priority for workflows built from this template: "
                  "0=normal, 1=urgent, 2=critical",
    )

    is_active = models.BooleanField(default=True)

    # Template nodes stored as JSON
    # Each node: { id, node_name, node_type, court_code, approver_role, approver_type, node_order }
    #
    # THIS IS THE PUBLISHED GRAPH, AND ONLY THAT. Since versioning
    # (`WorkflowTemplateVersion`, below) a save from the editor writes a DRAFT
    # version and leaves this column alone; only `versioning.publish()` writes
    # it, in the same transaction that flips `published_version`. The engine
    # (`WorkflowService._resolve_template`) keeps reading this column, so a
    # draft can never reach a workflow — the property "saving writes a draft"
    # is enforced by who writes here, not by a filter somebody could forget.
    # `test_workflow_template_versions.py` asserts the two stay equal.
    nodes_json = models.JSONField(
        default=list,
        help_text="JSON array of template nodes (the published version's)"
    )

    # The version `nodes_json` is a copy of. Null for a template that has never
    # been published — a new template saved from the editor is a draft only,
    # and its `nodes_json` stays `[]`, which `_resolve_template` already skips.
    published_version = models.ForeignKey(
        "WorkflowTemplateVersion",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )

    # Source tracking
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    tenant = models.ForeignKey(
        "tenants.Tenant",
        on_delete=models.CASCADE,
        related_name="workflow_templates",
        null=True,
    )

    all_objects = models.Manager()  # unfiltered; declared first so it's _base_manager
    objects = TenantManager()

    class Meta:
        ordering = ["civilization", "case_type", "name"]
        verbose_name = "Workflow Template"
        verbose_name_plural = "Workflow Templates"

    def __str__(self):
        return f"{self.name} ({self.civilization} - {self.case_type})"


class TemplateVersionStatus(models.TextChoices):
    DRAFT = "DRAFT", "草稿"
    PUBLISHED = "PUBLISHED", "已发布"
    # A version that was published and has since been replaced. Kept, not
    # deleted: in-flight workflows still point at it (`template_version`), and
    # the history view is the only place an operator can see what they ran on.
    SUPERSEDED = "SUPERSEDED", "已替换"


class WorkflowTemplateVersion(models.Model):
    """One numbered snapshot of a template's node graph.

    Lifecycle, enforced by `apps/workflow/versioning.py` (the only writer):

        save   -> the template's DRAFT is created (number = max + 1) or overwritten
        publish-> DRAFT becomes PUBLISHED, the old PUBLISHED becomes SUPERSEDED,
                  and the template's `nodes_json` / `published_version` follow

    At most one DRAFT and one PUBLISHED per template — two partial unique
    constraints, so the rule holds even against a writer that is not
    `versioning.py`. A PUBLISHED or SUPERSEDED row is never edited again:
    "editing the published version" is a save, and a save when there is no
    draft makes a new one.

    No tenant column: a version belongs to its template, and every read goes
    through a template the caller could already see.
    """
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    template = models.ForeignKey(
        WorkflowTemplate,
        on_delete=models.CASCADE,
        related_name="versions",
    )
    number = models.PositiveIntegerField()
    status = models.CharField(
        max_length=12,
        choices=TemplateVersionStatus.choices,
        default=TemplateVersionStatus.DRAFT,
    )
    nodes_json = models.JSONField(default=list)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    saved_by = models.ForeignKey(
        "authentication.User",
        on_delete=models.DO_NOTHING, db_constraint=False,
        null=True,
        blank=True,
        related_name="+",
    )
    published_at = models.DateTimeField(null=True, blank=True)
    published_by = models.ForeignKey(
        "authentication.User",
        on_delete=models.DO_NOTHING, db_constraint=False,
        null=True,
        blank=True,
        related_name="+",
    )

    class Meta:
        ordering = ["template", "-number"]
        constraints = [
            models.UniqueConstraint(
                fields=["template", "number"], name="uniq_wf_tmpl_version_number"
            ),
            models.UniqueConstraint(
                fields=["template"],
                condition=models.Q(status="DRAFT"),
                name="uniq_wf_tmpl_one_draft",
            ),
            models.UniqueConstraint(
                fields=["template"],
                condition=models.Q(status="PUBLISHED"),
                name="uniq_wf_tmpl_one_published",
            ),
        ]

    def __str__(self):
        return f"{self.template_id} v{self.number} ({self.status})"


class WorkflowSegment(models.Model):
    """One realm's run of stations in a workflow (第四十三批). Order 1 is the workflow's own realm; a workflow
    that merged a cross-realm judgment has one more per participating realm, built from that realm's default
    flow and run after the one before it. Workflows built before segments have none and run as they always did.

    `tenant` is the realm that runs (and picks, and adjusts) this segment — for order > 1 another tenant than
    the workflow's. That is the explicit membership `segments.foreign_workflows` grants read access by.
    `version` goes up on every pick / adjust / default pick; a write carrying an older one is refused
    (`segment_changed`) so two people cannot silently overwrite each other's choice.
    """
    workflow = models.ForeignKey(ApprovalWorkflow, on_delete=models.DO_NOTHING, db_constraint=False, related_name="segments")
    order = models.PositiveSmallIntegerField()
    tenant = models.ForeignKey("tenants.Tenant", on_delete=models.CASCADE, related_name="workflow_segments")
    civilization = models.CharField(max_length=30)
    name = models.CharField(max_length=255, help_text="该域默认流程的名字")
    name_en = models.CharField(max_length=255, blank=True, default="")
    state = models.CharField(max_length=20, choices=SegmentState.choices)
    picked_by = models.ForeignKey(
        "authentication.User", on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True, related_name="+")
    picked_at = models.DateTimeField(null=True, blank=True)
    version = models.PositiveIntegerField(default=1)
    # When the flow first stood at this segment's gate unpicked; reminders count days from it.
    gate_reached_at = models.DateTimeField(null=True, blank=True)
    last_reminded_at = models.DateTimeField(null=True, blank=True)
    # The convening hall's one 3-day overdue notice (`workflow_pick_overdue`).
    overdue_notified_at = models.DateTimeField(null=True, blank=True)
    default_node_count = models.PositiveSmallIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        # `workflow_id`: `workflow` is a bare id and ordering by it JOINs the workflow (VERIFY-stage2 item 3).
        ordering = ["workflow_id", "order"]
        constraints = [
            models.UniqueConstraint(fields=["workflow", "order"], name="uniq_wf_segment_order"),
        ]

    def __str__(self):
        return f"{self.workflow_id} #{self.order} ({self.state})"


class ApprovalNode(AuditUserFields, models.Model):
    """
    Individual approval node within a workflow.
    Represents one stage/step in the approval process.
    """
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    workflow = models.ForeignKey(
        ApprovalWorkflow,
        on_delete=models.CASCADE,
        related_name="nodes",
        db_index=False,  # (workflow, …) below serves it
    )

    # Node definition
    node_name = models.CharField(max_length=255)
    # Copied from the template node's `name_en` when the flow is built. Blank = show `node_name`. Lookups
    # (`nodeTypeFor`, the approver's name in a label) read `node_name`, never this.
    node_name_en = models.CharField(max_length=255, blank=True, default="")
    node_order = models.IntegerField()
    node_type = models.CharField(
        max_length=20,
        choices=NodeType.choices,
        default=NodeType.TRIAL,
    )

    # Approver configuration
    approver_type = models.CharField(
        max_length=20,
        choices=[
            ("ACTOR", "角色"),
            ("ROLE", "职能角色"),
            ("SYSTEM", "系统自动"),
        ],
        default="ACTOR",
    )
    approver_actor = models.ForeignKey(
        "actors.Actor",
        on_delete=models.DO_NOTHING, db_constraint=False,
        null=True,
        blank=True,
    )
    approver_role = models.CharField(
        max_length=20,
        blank=True,
        help_text="JUDGE, OVERSEER, etc."
    )

    # Court/Realm configuration
    court_code = models.CharField(
        max_length=50,
        blank=True,
        help_text="第一殿, Hall of Two Truths, etc."
    )
    realm = models.ForeignKey(
        "realms.Realm",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
    )

    # Result configuration
    required_verdicts = models.JSONField(
        default=list,
        help_text="可接受的裁决列表，如 ['PASSED', 'FAILED', 'RETRY']"
    )

    # Node status
    status = models.CharField(
        max_length=20,
        choices=NodeStatus.choices,
        default=NodeStatus.PENDING,
    )
    verdict = models.CharField(max_length=20, blank=True)
    evidence_json = models.JSONField(default=dict)
    notes = models.TextField(blank=True)

    approver = models.ForeignKey(
        "authentication.User",
        on_delete=models.DO_NOTHING, db_constraint=False,
        null=True,
        blank=True,
        related_name="approved_nodes",
    )
    decided_at = models.DateTimeField(null=True, blank=True)

    # ── Conditional routing ────────────────────────────────────────────
    #
    # Where the flow goes after THIS node is decided. Both null — the default,
    # and what every row written before this field existed carries — means the
    # behaviour that was here before:
    #
    #     passed  -> the next PENDING node by `node_order`
    #     refused -> the workflow ends REJECTED
    #
    # so a template that says nothing about routing runs exactly as it did.
    # That is deliberate: every stored `nodes_json` predates this, and a
    # migration that changed how existing flows advance would be a data change
    # wearing a schema change's clothes.
    #
    # WHY `SET_NULL`. Deleting the node a branch points AT must not delete the
    # node that points. Losing a route is repairable by re-pointing it; losing
    # the deciding node is not.
    #
    # CYCLES. `complete_node` only follows an edge to a node that is still
    # `PENDING`, and a decided node returns to PENDING only through 驳回到
    # (`reject_to`, below), which is capped per segment at MAX_REJECT_RETURNS.
    # So at run time a cycle walks each node at most once per return and then
    # falls through to the order-based path — bounded, for cycles nobody drew
    # on purpose too. The PUBLISH validator (`validation.py`) additionally
    # refuses a graph with a node that cannot reach the end, because a cycle
    # the engine escapes only by its fallback is a design error even when it
    # terminates.
    on_pass = models.ForeignKey(
        "self",
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="+",
        help_text="通过后跳转到的节点；为空则按 node_order 取下一个 PENDING",
    )
    on_fail = models.ForeignKey(
        "self",
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="+",
        help_text="否决后跳转到的节点；为空则整个流程判为 REJECTED",
    )

    # ── 驳回到 ──────────────────────────────────────────────────────────
    #
    # On FAIL, send the flow back to this EARLIER node instead of ending it.
    # Every decided node from the target up to and including this one is
    # re-opened (its decision moves into `decision_history`, it becomes
    # PENDING), and the target becomes current. Only an earlier node of the same
    # workflow is honoured — anything else is ignored and the FAIL ends the flow
    # as it would have without the field. Capped per workflow by
    # MAX_REJECT_RETURNS. Checked before `on_fail`; the publish validator
    # refuses a node that sets both.
    reject_to = models.ForeignKey(
        "self",
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="+",
        help_text="驳回时退回到的更早节点；为空则按 on_fail / REJECTED 处理",
    )
    # Decisions this node carried before a return re-opened it, oldest first:
    # {round, status, verdict, approver_id, notes, decided_at}. Also timeout
    # events: {event: "timeout", action, at, ...}. Append-only.
    decision_history = models.JSONField(default=list, blank=True)

    # ── 超时 ────────────────────────────────────────────────────────────
    #
    # Hours after the node became current (`activated_at`) at which
    # `timeout_action` fires — ONLY WHEN `process_workflow_timeouts` RUNS (the
    # management command, or the celery task of the same name). No beat entry
    # schedules it; see `apps/workflow/timeouts.py`. `timed_out_at` marks that
    # the action fired for this activation, so it fires once; a return that
    # re-opens the node clears both clocks.
    timeout_hours = models.PositiveIntegerField(null=True, blank=True)
    timeout_action = models.CharField(
        max_length=12, choices=TimeoutAction.choices, blank=True, default=""
    )
    timeout_role = models.CharField(max_length=20, blank=True, default="")
    activated_at = models.DateTimeField(null=True, blank=True)
    timed_out_at = models.DateTimeField(null=True, blank=True)

    # ── 会签 / 通知 / 结束 / 条件 (0021) ────────────────────────────────
    kind = models.CharField(max_length=12, choices=NodeKind.choices, default=NodeKind.APPROVAL)
    # COUNTERSIGN only. Each signer as `_resolve_approver` resolved it at
    # creation: {label, approver_type, approver_actor_id, approver_role}.
    signers_json = models.JSONField(default=list, blank=True)
    # How many approvals pass the node; null means all of `signers_json`.
    threshold = models.PositiveSmallIntegerField(null=True, blank=True)
    # One entry per signature: {signer, user_id, user_name, verdict, passed, at}.
    signatures_json = models.JSONField(default=list, blank=True)
    # PASS branches, tried in order before `on_pass`:
    # [{id, when: [clause…], target: <ApprovalNode pk as str>}]. See
    # `apps/workflow/conditions.py` — declarative clauses, nothing evaluated.
    branches_json = models.JSONField(default=list, blank=True)
    # 加签 (apps/workflow/cosign.py): colleagues the designated approver added to THIS node,
    # who must sign before the approver's own approval counts.
    # [{user_id, user_name, added_by_id, added_at, signed_at}]
    cosigners_json = models.JSONField(default=list, blank=True)

    # ── 选站 / 加减站 (0026, 第四十三批) ─────────────────────────────────
    # Null `segment` = a workflow built before segments. `is_required` = the segment's final review (or a
    # 结束): no pick or adjust may skip it; only cancelling the cross-realm judgment mid-segment does.
    segment = models.ForeignKey(
        WorkflowSegment, on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True, related_name="nodes")
    skip_kind = models.CharField(max_length=12, choices=SkipKind.choices, null=True, blank=True)
    skipped_by = models.ForeignKey(
        "authentication.User", on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True, related_name="+")
    skip_reason = models.TextField(blank=True, default="")
    is_required = models.BooleanField(default=False)

    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["workflow", "node_order"]
        verbose_name = "Approval Node"
        verbose_name_plural = "Approval Nodes"
        indexes = [
            models.Index(fields=["workflow", "node_order"]),
            models.Index(fields=["status"]),
        ]

    def __str__(self):
        return f"{self.workflow.soul.name} - {self.node_name} ({self.status})"

    @property
    def timeout_effect(self) -> str:
        """What this stop's timeout does when it fires: its `timeout_action`, except that a clock never refuses a flow
        that decides a judgment (`timeouts._fire` says why) -- there AUTO_REJECT goes up instead."""
        if (self.timeout_action == TimeoutAction.AUTO_REJECT and self.workflow.case_type != CaseType.APPEAL
                and (self.workflow.decides_judgment or self.workflow.case_type == CaseType.HERESY_TRIAL)):
            return TimeoutAction.ESCALATE.value
        return self.timeout_action or ""

    @property
    def designates_approver(self) -> bool:
        """True when this node names *who* must decide it.

        A node can carry an ``approver_type`` without naming anyone: ``ACTOR``
        is the field default, so a node POSTed to ``/api/v1/nodes/`` without an
        ``approver_actor`` claims actor-approval and designates nobody. ``ROLE``
        with an empty ``approver_role`` is the same shape. ``SYSTEM`` designates
        nobody by definition.

        This no longer decides *whether* the identity check runs —
        ``can_approve`` is now ``approve_node``'s only gate, and it refuses an
        undesignated node like it refuses everything else it cannot verify.
        What this property still decides is which of two refusals the caller is
        told about: "you are not the approver" and "this node names no approver,
        so nobody is" are different problems with different fixes, and
        collapsing them into one message leaves an operator re-deriving which
        one they hit.
        """
        if self.kind == NodeKind.COUNTERSIGN:
            from apps.workflow import countersign

            return countersign.designates_anybody(self)
        if self.approver_type == "ACTOR":
            return self.approver_actor_id is not None
        if self.approver_type == "ROLE":
            return bool(self.approver_role)
        return False

    def can_approve(self, user) -> bool:
        """Whether ``user`` is the approver this node designates.

        This used to answer ``True`` for *any* user as soon as the node named an
        ``approver_actor``::

            if self.approver_type == "ACTOR" and self.approver_actor:
                return True  # TODO: check user.actor == approver_actor

        — so a node whose approver was 阎罗王 could be decided by anyone who
        reached it, and ``complete_node`` then recorded the decision under that
        caller's name. The TODO had outlived several audits as a note rather
        than a finding. It was also never *called*: ``approve_node`` went
        straight to ``complete_node``, so fixing the comparison alone would have
        left a correct guard that nothing consults. Both halves are closed;
        ``apps/workflow/tests.py`` asserts the refusal through the API, not just
        against this method.

        Fail-closed on every axis. A user with no linked ``Actor`` is refused
        rather than falling back to role or to "cannot tell, allow" — 18 of the
        100 users in the live data have ``actor=NULL``, so an
        allow-when-unknown branch would have been the common case, not the edge
        case. ADMIN gets no bypass while somebody holds the named deity:
        tenant-exemption (``apps/core/tenant.py``) is about which rows a user
        may *see*, and approving in another actor's name is an authorization
        decision, not a visibility one. ONE EXCEPTION (user 2026-12-30): a deity
        nobody acts as, or a stop of ADMIN in a hall that has none, is decided
        by an administrator who reaches the hall (``stand_in.py``) — a FINAL stop can be neither advanced nor escalated,
        so without it no original case ever finished.

        **A node that designates nobody answers False, and that is now a
        refusal rather than a formality.** Until
        ``0011_backfill_ten_court_approvers`` this method's verdict on such a
        node was never acted on: ``approve_node`` consulted it only for nodes
        that named someone, and every node in the live database was ``SYSTEM``.
        Making it the sole gate means an undesignated node cannot be approved by
        anyone at all. That is deliberate and it is the only answer that is not
        a guess: the question this method is asked is "is this user the approver
        this node names", and for a node that names no one the honest answer is
        not "yes, anyone" — it is "there is nobody to be". The alternatives were
        both worse. Falling back to the ``workflow.approve`` codename is what
        the code did before and is precisely the hole being closed: every JUDGE
        and ADMIN holds it. Falling back to role would let the field default
        (``approver_type="ACTOR"``, ``approver_actor=NULL``) silently mean
        "anyone with the right role", which nobody wrote down anywhere.

        Such a node is not stuck, it is *routed*: ``escalate`` moves it past,
        with a written reason and an ``AuditLog`` row naming who overrode what.
        A flow whose steps do not say who decides them should cost a paper
        trail to run, not run silently. ``WorkflowService`` no longer creates
        undesignated nodes where the template names an approver, so this is the
        rare case rather than the normal one — 0 of the 30 nodes in the live
        data are left undesignated after the backfill.
        """
        if self.status != NodeStatus.PENDING:
            return False

        # AnonymousUser has no `actor_id`/`role`; asking with getattr keeps this
        # method total rather than raising AttributeError at the call site.
        if not getattr(user, "is_authenticated", False):
            return False

        # 通知 / 结束 are run by the engine and decided by nobody.
        if self.kind in AUTOMATIC_KINDS:
            return False
        # A segment's stations are decided by its own realm's officers (第四十三批). Without this, a JUDGE of
        # another realm who can read the workflow would satisfy a ROLE node of this one. A tenantless (global)
        # account belongs to no realm and still has to match the node's actor / role below.
        user_tenant_id = getattr(user, "tenant_id", None)
        if self.segment_id is not None and user_tenant_id is not None and user_tenant_id != self.segment.tenant_id:
            return False
        # 申诉流程一律回避原判官与判「维持原判」的复核人(用户 2027-01-01),加签、会签、按角色的站也一样。
        if user.pk in stand_in.recused_ids(self.workflow):
            return False
        # 加签: a co-signer who has not signed yet may act on the node.
        if self.cosigners_json:
            from apps.workflow import cosign

            if cosign.is_pending_cosigner(self, user):
                return True
        # 炼狱复核 / 封圣审查: a different person at every stop (2-R10).
        if user.pk in stand_in.signed_elsewhere(self):
            return False
        # 会签: the user must hold a slot that has not signed yet. The node's
        # own approver columns are not consulted — the signers are the
        # designation.
        if self.kind == NodeKind.COUNTERSIGN:
            from apps.workflow import countersign

            return countersign.open_slot(self, user) is not None

        if self.approver_type == "ACTOR":
            if self.approver_actor_id is None:
                return False  # designates nobody — nobody satisfies it
            if getattr(user, "actor_id", None) == self.approver_actor_id:
                return True
            return stand_in.may_stand_in(self, user, actor_id=self.approver_actor_id)

        if self.approver_type == "ROLE":
            if not self.approver_role:
                return False
            return (getattr(user, "role", None) == self.approver_role
                    or stand_in.may_stand_in(self, user, role=self.approver_role))

        # SYSTEM, and any approver_type added later without a branch here.
        return False
