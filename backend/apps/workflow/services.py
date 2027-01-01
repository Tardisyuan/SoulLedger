"""
Workflow service — creates ApprovalWorkflow instances from judgment verdicts.
Routes to civilization-specific approval templates.
"""
import logging

from django.db import DatabaseError, transaction

from apps.audit.models import AuditAction
from apps.audit.signals import write_audit_row
from apps.authentication.models import User
from apps.core.problems import Refusal
from apps.core.tenant import is_admin
from apps.judgment import claims
from apps.judgment.models import Judgment, case_civilization
from apps.realms.cosmology import no_appeal_code
from apps.soul_accounts import rebirth
from apps.souls.models import Civilization
from apps.workflow import cosign, countersign, decision_codes, stand_in, subjects
from apps.workflow.models import (
    ApprovalNode,
    ApprovalWorkflow,
    ApprovalWorkflowStatus,
    CaseType,
    NodeKind,
    NodeStatus,
    NodeType,
    VerdictRefusedError,
    WorkflowTemplate,
)
from apps.workflow.node_shape import normalize_template_node

logger = logging.getLogger(__name__)

#: 五逆不经各殿、直入阿鼻(docs/11 §3.3):十殿流程跳过的站序。站序就是殿号(内置模板与种子行都是,
#: `templates.py` 的十殿表);改了站序的自定义模板,这几站不一定是一至八殿。
FIVE_HEINOUS_SKIPPED_COURTS = tuple(range(1, 9))
FIVE_HEINOUS_SKIP_REASON = "五逆不经各殿、直入阿鼻(docs/11 §3.3):一至八殿自动跳过 · FIVE_HEINOUS"


class WorkflowInProgressError(Exception):
    """``start_workflow(exclusive=True)`` found a live workflow of the same case type on the soul; ``.workflow`` is it."""

    def __init__(self, workflow):
        super().__init__(f"Soul already has workflow {workflow.pk} in status {workflow.status}")
        self.workflow = workflow


class NoAppealError(ValueError):
    """An APPEAL workflow where the hall's judgment is the last word: Minos's (docs/02_希腊冥府审判与人物详解.md §5.2,
    user 2026-10-27), the Hall of Two Truths' (user 2027-01-01). `code` is `cosmology.no_appeal_code`'s, the soul-side
    refusal's too. A ``ValueError`` so every caller that already refuses an invalid case type refuses this one too."""

    def __init__(self, code):
        super().__init__("This hall's judgment is the last word: it has no appeal flow.")
        self.code = code


class OriginFlowOpenError(ValueError):
    """An APPEAL workflow while the original judgment's own approval flow is still running (user 2026-10-29,
    review B). Same code as the soul's refusal (`apps/judgment/appeals.py::appeal_refusal`)."""

    code = "origin_flow_open"

    def __init__(self):
        super().__init__("The original judgment's approval flow has not finished; an appeal waits for it.")


# 模板表住在 `apps/workflow/templates.py`,这里重导出。
#
# 它们本来就在这个文件里,占了前 461 行 —— 而这个文件是 1125 行,是仓库里最大的
# 生产文件。拆走的是数据,留下的是逻辑;两者的改动理由不同(加一个文明要动表,
# 改审批人解析要动类)。
#
# **重导出是为了不动 64 处 import**,不是说表住在这里。要改表请去 templates.py。
from apps.workflow.templates import (  # noqa: F401
    NODE_LABEL_SEPARATOR,
    PRESET_NODES_THAT_NAME_NO_ACTOR,
    TEMPLATE_NODES_WITHOUT_AN_APPROVER,
    VALID_CASE_TYPES_BY_CIVILIZATION,
    WORKFLOW_TEMPLATES,
    _designates_nobody,
    _named_person,
    formal_template,
)


class WorkflowService:
    """
    Creates approval workflow instances from concluded judgments.
    Routes to civilization-specific templates.
    """

    @classmethod
    def _resolve_approver(cls, node_def: dict, civilization: str, tenant_id) -> dict:
        """Turn the person a template node names into approver columns.

        Returns the kwargs ``ApprovalNode.objects.create`` should get:
        ``{"approver_type": "ACTOR", "approver_actor": <Actor>}`` when the named
        actor is on this tenant's bench, and ``{"approver_type": "SYSTEM"}``
        otherwise.

        Or ``{"approver_type": "ROLE", "approver_role": …}`` when the node
        names no person but *does* carry a role somebody typed into the editor —
        see "the role a node carries" below.

        **The node is normalized first** (``normalize_template_node``), so this
        reads one spelling whichever the caller holds — a raw
        ``WORKFLOW_TEMPLATES`` entry, a row the API serializer wrote, or an
        already-normalized dict from the loops below. It matters most here:
        reading the label is what makes preset-built nodes approvable at all
        (below), and reading it under a key half the rows lack would re-break
        that in silence, because every test of it in
        ``tests/test_workflow_preset_approvers.py`` hands this the other shape.

        **The name comes from the ``actor`` key, or failing that from the node's
        own label.** The second half is not a convenience either: nodes built
        from a *preset* have no ``actor`` key at all — ``workflow-templates.ts``
        writes ``name/court/type/order``, /workflow saves that as
        ``WorkflowTemplate.nodes_json``, and ``create_from_judgment`` prefers a
        stored template over ``WORKFLOW_TEMPLATES``. Reading only the ``actor``
        key therefore made *every* preset-built node ``SYSTEM``, and since
        ``7b30fa6`` a ``SYSTEM`` node can be decided by nobody: a workflow
        created from a preset was stuck from birth, while its labels named
        Christ and Michael, both of whom the cast supplies. Measured in
        ``a01dde3``::

            1.'基督 · 私审判' SYSTEM None   2.'米迦勒 · 引领入光' SYSTEM None
            3.'基督 · 公审判' SYSTEM None

        The label is probed the way ``tests/test_workflow_template_cast.py``
        probes it — the part before 「 · 」, or the whole string when there is no
        separator (see ``_named_person``). That file asserts that every preset
        node names somebody the cast can supply; the assertion is only worth
        something if this resolves the same substring, so the two probes are
        compared in ``tests/test_workflow_preset_approvers.py`` instead of being
        written the same way twice and hoped over.

        **A node recorded as naming nobody is not probed at all**, whichever of
        the two tables records it (see ``_designates_nobody``). 「四十二判官 ·
        否定告白」 is a forty-two-member bench and 「十殿联审」 is ten kings
        sitting jointly; ``approver_actor`` is a single FK, so resolving either
        would file a joint session as one being's decision — a quieter and worse
        error than the stuck flow this fallback fixes. The exclusion is checked
        against an ``Actor`` deliberately created to answer to an excused label,
        so it is a rule rather than an accident of who is currently seeded.

        Falling back to ``SYSTEM`` is the fail-closed direction, not a
        convenience: since ``can_approve`` became ``approve_node``'s only gate,
        a ``SYSTEM`` node cannot be decided by anyone and has to go through the
        audited ``escalate``. The alternative — creating the node as ``ACTOR``
        with ``approver_actor=NULL`` — looks like it designates someone and
        designates no one, which is the exact shape the guard was written to
        refuse.

        Lookup is over every name the cast records, scoped to the workflow's own
        tenant and civilization: the four name columns first, then the aliases
        on ``powers_json["aliases"]`` — see
        ``apps/actors/models.py::resolve_actor_by_any_name``. The columns have
        to be plural because the cast is spelled two ways: the Chinese kings'
        ``name`` is the Chinese (秦广王) while the Egyptian gods' is the English
        (``Osiris``), with the Chinese in ``name_zh``.

        The alias pass is the part that is *recorded* rather than lucky. Until
        ``EGYPTIAN_ACTOR_ALIASES`` existed, a template naming 「欧西里斯」 —
        what the heart-weighing template called itself until workflow/0038, while the
        seeder spells the same god 「奥西里斯」 — resolved to nobody, and the reason the
        node worked at all was that the ``actor`` key beside it happened to say
        ``"Osiris"``. That correspondence was an inference living in a comment.
        It is now a row in the database, and this is what reads it.

        The alias pass runs in Python, not as a ``powers_json`` lookup. JSON
        containment lookups are backend-specific (they are unsupported on
        SQLite, which is what the test suite runs on), and the candidate set is
        one civilization's cast for one tenant — tens of rows. ``seeding.py``
        makes the same choice for ``assessor_index`` and says the same thing.

        The tenant scope matters because ``Actor.name`` is not globally unique —
        it is unique per ``(name, civilization)`` per tenant, and an unscoped
        ``.get()`` would raise MultipleObjectsReturned the first time two
        tenants seed the same pantheon.

        **The role a node carries is the last thing tried, not the first.**
        A node saved from /workflow can set ``approver_type="ROLE"`` with an
        ``approver_role`` — and a non-empty ``approver_role`` is one of exactly
        two things ``designates_approver`` accepts, so discarding it would hand
        the user back the un-approvable node ``a01dde3`` measured, arriving
        through a different key. It is tried *after* the name because naming a
        person is the more specific designation and because ``"ROLE"`` is what
        ``WorkflowEditor.getTemplateNodes`` defaults **every** node to
        (``approver_type ?? "ROLE"``, ``approver_role`` usually ``""``) — an
        empty role is a default, not a decision, and honouring the default
        ahead of the label would have unpicked ``61adf11`` for every template
        the editor has ever saved. An empty role designates nobody, so it falls
        through to ``SYSTEM`` exactly as before.
        """
        node_def = normalize_template_node(node_def)
        node_name = node_def["node_name"]
        actor_name = node_def.get("actor")
        excused = not actor_name and _designates_nobody(node_name)
        if not actor_name and not excused:
            actor_name = _named_person(node_name)

        if actor_name:
            from apps.actors.models import Actor, resolve_actor_by_any_name

            actor = resolve_actor_by_any_name(
                Actor._base_manager.filter(
                    civilization=civilization, tenant_id=tenant_id, is_deleted=False
                ),
                actor_name,
            )
            if actor is not None:
                return {"approver_type": "ACTOR", "approver_actor": actor}

        role = node_def.get("approver_role") or ""
        if node_def.get("approver_type") == "ROLE" and role:
            return {"approver_type": "ROLE", "approver_role": role}

        return {"approver_type": "SYSTEM"}

    @classmethod
    def validate_civilization_case_type(cls, civilization: str, case_type: str) -> str | None:
        """
        Validate that case_type is appropriate for the given civilization.

        Args:
            civilization: The civilization code
            case_type: The case type to validate

        Returns:
            Error message if invalid, None if valid
        """
        if case_type == CaseType.APPEAL and (code := no_appeal_code(civilization)):
            return str(NoAppealError(code))
        valid_types = VALID_CASE_TYPES_BY_CIVILIZATION.get(civilization, set())
        if case_type not in valid_types:
            return (
                f"Case type '{case_type}' is not valid for civilization '{civilization}'. "
                f"Valid types: {', '.join(sorted(t.value for t in valid_types))}"
            )
        return None

    @classmethod
    def _generic_template(cls, civilization: str) -> dict:
        """The one-node flow a pair with no template of its own falls back to.

        It exists so that "no template" is a flow nobody can *read* anything
        into rather than a flow nobody can *move*: 审批节点 designates nobody
        (it is listed in ``TEMPLATE_NODES_WITHOUT_AN_APPROVER``) and so has to
        go through the audited ``escalate``, which is a visible cost. A
        node-less workflow, by contrast, is silently stuck — see
        ``_resolve_template``.
        """
        return {
            "name": f"{civilization} 审批流程",
            "name_en": f"{civilization} approval flow",
            "nodes": [
                {"name": "审批节点", "name_en": "Approval step", "court": civilization, "type": NodeType.TRIAL,
                 "order": 1},
            ],
        }

    @classmethod
    def _resolve_template(
        cls, civilization: str, case_type: str, tenant
    ) -> tuple[dict, int | None]:
        """The template for this pair, and the priority it declares (if any).

        **BOTH ENTRY POINTS RESOLVE A TEMPLATE THROUGH THIS METHOD, AND THAT IS
        THE POINT OF IT EXISTING.** They used to resolve one in two different
        ways, and the difference was not a nuance:

        * ``create_from_judgment`` looked in the database first, then in
          ``WORKFLOW_TEMPLATES``, then fell back to a generic single node;
        * ``create_appeal_workflow`` looked *only* in ``WORKFLOW_TEMPLATES``
          and had no fallback at all.

        ``WORKFLOW_TEMPLATES`` carried an ``APPEAL`` entry for the Chinese
        only, so a European or Egyptian appeal raised through the second door
        got an ``ApprovalWorkflow`` with **zero nodes**: ``status=PENDING``,
        ``current_node=None``, and therefore un-advanceable (``advance_to_next``
        finds nothing), un-approvable (``approve_node`` 404s on "Node not
        found") and un-escalatable (``escalate`` needs a next node too). A row
        that can only be deleted.

        Two independent causes, and both are closed here rather than one:
        the *structural* one is that a second lookup existed at all, and the
        *content* one is that the hardcoded table had no European or Egyptian
        appeal to find. ``WORKFLOW_TEMPLATES`` now carries both — ported from
        the presets, which were already sourced — so those two appeals get
        their own flows rather than a generic 审批节点 that moves but says
        nothing.

        This was a latent defect, not an outage: ``create_appeal_workflow`` has
        no production caller anywhere in the backend (only tests reach it). It
        is repaired because the two doors are meant to answer the same question
        the same way — the same reason ``d392f3a`` gave that method the
        case-type validation this one already ran.

        **The second element is the template's own priority**, or ``None`` when
        the template that won has nothing to say about it. Only a stored
        ``WorkflowTemplate`` row can say anything: ``WORKFLOW_TEMPLATES`` and
        the generic fallback are code, and a hardcoded urgency there would be a
        default nobody could see or change. ``None`` is not ``0`` —
        ``_resolve_priority`` distinguishes "this template asks for normal" from
        "this template does not say", and only the first outranks a floor.

        A DB template only wins if it actually defines nodes. Without that
        check an active template with ``nodes_json=[]`` shadows the hardcoded
        default and yields a workflow with no steps — which is exactly what
        happened: seven empty templates left over from testing sat on
        CHINESE/ROUTINE, so every Chinese routine judgment silently got an
        empty shell instead of 十殿审判流程. An unconfigured template should
        fall through to something that works, not override it.

        The query is scoped to ``tenant``. ``WorkflowTemplate`` is a genuinely
        per-tenant resource (``WorkflowTemplateViewSet`` enforces DataScope +
        tenant on every other path, and the model even used to carry a
        ``unique_workflow_template_tenant_name`` constraint) — it is not a
        shared/global resource the way ``Menu`` or the RBAC Permission/Role
        tables turned out to be. Without this filter, a tenant with no custom
        template for the pair could silently pick up another tenant's active
        template instead of falling through to the hardcoded default.

        **The returned template always has at least one node.** That is the
        invariant the callers rely on to be unable to build a node-less
        workflow, and ``tests/test_workflow_appeal_nodes.py`` asserts it over
        every ``(civilization, case_type)`` pair the validator admits — not
        only the ones that happen to have entries today.
        """
        # THE SAVEPOINT IS LOAD-BEARING, AND SO IS THE NARROWED EXCEPT.
        #
        # This used to be a bare `except Exception: pass` around the query.
        # `apps/judgment/services.py` wraps its steps 1-4 in
        # `transaction.atomic()` and step 3 calls `create_from_judgment`, which
        # calls this **before** its own inner atomic -- so this query runs
        # inside the judgment's transaction. On PostgreSQL a failed statement
        # poisons that transaction, and swallowing the failure only defers the
        # report to an unrelated line. Reproduced on a PostgreSQL clone:
        #
        #     inner except swallowed: DataError
        #     FOLLOW-UP QUERY RAISED TransactionManagementError:
        #         An error occurred in the current transaction.
        #
        # The error surfaces against a statement that had nothing to do with
        # the fault -- the same shape as `apps/perm/migrations/0017`, where a
        # missing column was reported as "current transaction is aborted"
        # against an innocent line. On SQLite the swallow is a genuine no-op,
        # which is why the whole suite is blind to it.
        #
        # `atomic()` here opens a savepoint: a failure rolls back to it and the
        # outer transaction stays usable. `DatabaseError` rather than
        # `Exception`, because a TypeError or an AttributeError in this block is
        # a bug in this code and must not be turned into "fall back to the
        # built-in template" -- that fallback would produce a workflow with the
        # wrong nodes and no indication anything went wrong.
        try:
            with transaction.atomic():
                db_template = (
                    WorkflowTemplate.objects.filter(
                        civilization=civilization,
                        case_type=case_type,
                        is_active=True,
                        tenant=tenant,
                    )
                    .exclude(nodes_json=[])
                    .first()
                )
            if db_template and db_template.nodes_json:
                return cls.stored_template(db_template)
        except DatabaseError:
            logger.warning(
                "Stored workflow template lookup failed for "
                "(%s, %s); falling back to the built-in template",
                civilization,
                case_type,
                exc_info=True,
            )

        # The formal flow (return rules, European / Greek ROUTINE, default approver role), docs-others X-2.
        template = formal_template(civilization, case_type)
        if template and template["nodes"]:
            return template, None

        return cls._generic_template(civilization), None

    @staticmethod
    def stored_template(db_template: WorkflowTemplate) -> tuple[dict, int | None]:
        """A stored template in the shape ``_resolve_template`` returns.

        `version_id` is which published version `nodes_json` is a copy of
        (None for a row that predates versioning and was written through the
        ORM). The workflow records it; see `ApprovalWorkflow.template_version`.
        """
        return (
            {
                "name": db_template.name,
                "name_en": db_template.name_en,
                "nodes": db_template.nodes_json,
                "version_id": db_template.published_version_id,
            },
            db_template.priority,
        )

    @classmethod
    def _resolve_priority(
        cls, explicit: int | None, template_priority: int | None, floor: int
    ) -> int:
        """Which of the two priorities wins, in one place.

        **Explicitly passed instance-level priority > template default > the
        entry point's floor.** The case that forces the argument to be
        ``int | None`` rather than ``int`` is the first ``>``: with a
        ``priority: int = 0`` signature, "the caller asked for normal" and "the
        caller said nothing" arrive as the same value, so honouring the
        template would have silently overridden every explicit ``0`` and
        honouring the argument would have made the template column dead on
        arrival. Only ``None`` distinguishes them, so ``None`` is the default
        and ``0`` means somebody chose it.

        The same reasoning is why ``views.ApprovalWorkflowViewSet``
        ``.create_from_judgment`` no longer reads
        ``request.data.get("priority", 0)``: that call turned *every* request
        that omitted the field into an explicit 0, which would have won here
        and left the template column with no effect whatsoever through the one
        endpoint that creates workflows. It now reads ``WorkflowFromJudgmentSerializer``,
        whose ``priority`` defaults to ``None``, so an absent field arrives as
        ``None`` and a sent ``0`` still arrives as ``0``.

        ``floor`` is the entry point's own answer when nobody else has one: 0
        for ``create_from_judgment``, 1 for ``create_appeal_workflow``. The
        second is not a new decision — that method's signature has always
        defaulted to 1, on the reading that raising an appeal is itself the
        urgent act — and keeping it means this change does not quietly
        de-prioritise every appeal ever created.
        """
        if explicit is not None:
            return explicit
        if template_priority is not None:
            return template_priority
        return floor

    @classmethod
    def _create_nodes(cls, workflow: ApprovalWorkflow, template: dict, civilization: str, *, segment=None,
                      enter: bool = True, order_offset: int = 0, tenant_id=None):
        """Create ``template``'s nodes on ``workflow``; return the first one.

        第四十三批: ``segment`` is the realm's segment the nodes belong to; ``tenant_id`` is that realm (approvers
        resolve on its bench, not the workflow's); ``order_offset`` puts a later realm's stations after the ones
        already there; ``enter=False`` leaves entering to the caller (``start_workflow`` applies the pick first).

        Shared by both entry points for the same reason ``_resolve_template``
        is: the two loops were near-identical — same fields, same verdicts, same
        approver resolution — differing only in which template they were handed
        and in whether they ran at all. A duplicate is where the next divergence
        goes, and the divergence that had already happened was the whole defect.

        Nodes are normalized first, because ``template["nodes"]`` is one of two
        shapes — a stored ``nodes_json`` is what the API serializer wrote,
        ``WORKFLOW_TEMPLATES`` and the fallback are ``name/court/type/order`` —
        and this read only the second, so ``node_def["name"]`` raised KeyError
        (a 500 from ``apps/judgment/services.py:189``) for every template a user
        had actually saved. ``apps/workflow/node_shape.py`` has the rest.

        Raises:
            ValueError: if the template produced no nodes at all. By
                construction ``_resolve_template`` cannot return an empty one,
                so this is a guard against a *future* caller passing a template
                from somewhere else — it is the last place a node-less workflow
                could still be built, and it refuses inside the caller's
                transaction so nothing half-built is left behind.
        """
        first_node = None
        # Template-local node id -> the row it produced, so the routing edges
        # below can be resolved after every node exists. A template names its
        # targets by its OWN ids; the ApprovalNode pks do not exist until this
        # loop runs, which is why routing cannot be wired inside it.
        by_template_id: dict[str, ApprovalNode] = {}
        routing_defs: list[tuple[ApprovalNode, dict]] = []

        tenant_id = tenant_id or workflow.tenant_id
        for position, raw_node_def in enumerate(template["nodes"], start=1):
            node_def = normalize_template_node(raw_node_def, position)
            node = ApprovalNode.objects.create(
                workflow=workflow,
                segment=segment,
                node_name=node_def["node_name"],
                node_name_en=node_def.get("name_en") or "",
                node_order=order_offset + node_def["node_order"],
                node_type=node_def["node_type"],
                court_code=node_def["court_code"],
                status=NodeStatus.PENDING,
                # `[]` = no constraint (2026-10-29). All five verdicts here made `complete_node`'s check unable to
                # refuse anything. A node written through `/nodes/` may still carry a list of its own.
                required_verdicts=[],
                # Was a hardcoded `approver_type="SYSTEM"`, which is why all 30
                # nodes in the live database designate nobody and why the
                # identity check `773ef24` added could not refuse a single one
                # of them. Backfilling the existing rows
                # (0011_backfill_ten_court_approvers) without fixing this would
                # have closed the hole for exactly as long as it took someone
                # to create the next workflow.
                # Merged, not spread side by side: `_kind_columns` overrides the
                # approver for 结束 (SYSTEM whatever its label says).
                **{
                    **cls._resolve_approver(node_def, civilization, tenant_id),
                    **cls._timeout_columns(node_def),
                    **cls._kind_columns(node_def, civilization, tenant_id),
                },
            )
            if first_node is None:
                first_node = node
            template_id = node_def.get("id")
            if template_id:
                by_template_id[str(template_id)] = node
            if (
                node_def.get("on_pass") or node_def.get("on_fail")
                or node_def.get("reject_to") or node_def.get("branches")
            ):
                routing_defs.append((node, node_def))

        # ── Wire the routing edges ─────────────────────────────────────
        #
        # Second pass, because an edge can point forwards or backwards and the
        # target may not have been created yet on the first.
        #
        # An edge naming an id this template does not define is DROPPED, not
        # raised on. A template is user-authored data that can outlive the node
        # it referenced — deleting a node in the editor leaves any edge into it
        # dangling — and refusing to instantiate the whole workflow would turn
        # a stale reference into an un-judgeable soul. A dropped edge falls back
        # to the order-based default, which is the behaviour the flow had before
        # anyone drew the edge.
        for node, node_def in routing_defs:
            updates = []
            for field in ("on_pass", "on_fail", "reject_to"):
                target_id = node_def.get(field)
                target = by_template_id.get(str(target_id)) if target_id else None
                if target is not None and target.pk != node.pk:
                    setattr(node, field, target)
                    updates.append(field)
            # Condition branches name their target by template id too. Same
            # rule as the edges above: a branch into a node this template does
            # not define is dropped, and the PASS then takes the default.
            branches = [
                {
                    "id": str(b.get("id") or ""),
                    "when": list(b.get("when") or []),
                    "target": str(by_template_id[str(b["target"])].pk),
                }
                for b in node_def.get("branches") or []
                if isinstance(b, dict) and str(b.get("target")) in by_template_id
                and by_template_id[str(b["target"])].pk != node.pk
            ]
            if branches:
                node.branches_json = branches
                updates.append("branches_json")
            if updates:
                node.save(update_fields=updates)

        if first_node is None:
            raise ValueError(
                f"template {template.get('name')!r} defines no nodes; an "
                f"approval workflow with no nodes cannot be advanced, approved "
                f"or escalated. Use WorkflowService._resolve_template, which "
                f"always answers with at least one node."
            )

        if not enter:
            return first_node

        from django.utils import timezone

        # `_enter`, so a flow that opens with 通知 sends it and moves on.
        workflow._enter(first_node, timezone.now())
        workflow.save()
        return first_node

    @staticmethod
    def _timeout_columns(node_def: dict) -> dict:
        """The template's 超时 settings as `ApprovalNode` columns.

        Copied at creation like everything else, so a workflow keeps the
        timeouts of the version it started on. A node with hours but no
        action (or the reverse) gets neither: the publish validator refuses
        that shape, and a half-set timeout on an unvalidated row must not fire
        an action nobody chose.
        """
        hours = node_def.get("timeout_hours")
        action = node_def.get("timeout_action") or ""
        if not hours or not action:
            return {}
        return {
            "timeout_hours": int(hours),
            "timeout_action": action,
            "timeout_role": node_def.get("timeout_role") or "",
        }

    @classmethod
    def _kind_columns(cls, node_def: dict, civilization: str, tenant_id) -> dict:
        """会签 / 通知 / 结束 as `ApprovalNode` columns.

        Each 会签 signer goes through `_resolve_approver` — the same resolver,
        with the signer's label standing where a node's label stands — so a
        signer resolves exactly as a one-person node with that label would, and
        the approver preview can show each one by calling the same method.
        """
        kind = node_def.get("kind") or NodeKind.APPROVAL
        if kind not in NodeKind.values:
            kind = NodeKind.APPROVAL
        columns: dict = {"kind": kind}
        if kind == NodeKind.END:
            columns.update(approver_type="SYSTEM", approver_actor=None, approver_role="")
        if kind == NodeKind.COUNTERSIGN:
            columns["signers_json"] = [
                cls.resolve_signer(signer, civilization, tenant_id)
                for signer in node_def.get("signers") or []
                if isinstance(signer, dict)
            ]
            threshold = node_def.get("threshold")
            columns["threshold"] = int(threshold) if threshold else None
        return columns

    @classmethod
    def signer_def(cls, signer: dict) -> dict:
        """A 会签 signer spelled as a template node, for `_resolve_approver`."""
        return {
            "node_name": signer.get("label") or "",
            "actor": signer.get("actor"),
            "approver_type": signer.get("approver_type") or "ROLE",
            "approver_role": signer.get("approver_role") or "",
        }

    @classmethod
    def resolve_signer(cls, signer: dict, civilization: str, tenant_id) -> dict:
        assignment = cls._resolve_approver(cls.signer_def(signer), civilization, tenant_id)
        actor = assignment.get("approver_actor")
        return {
            "label": signer.get("label") or "",
            "approver_type": assignment["approver_type"],
            "approver_actor_id": str(actor.pk) if actor is not None else None,
            "approver_role": assignment.get("approver_role", ""),
        }

    @staticmethod
    def judgment_case_type(civilization: str, is_appeal: bool = False) -> str:
        """The case type a concluded judgment's workflow runs when the caller names none (also what the W-1
        station list previews for a conclusion, `GET /workflows/flow-preview/?judgment=`)."""
        if is_appeal:
            return CaseType.APPEAL
        if civilization == Civilization.EGYPTIAN:
            return CaseType.HEART_WEIGHING
        return CaseType.ROUTINE  # Chinese and European default

    @classmethod
    def create_from_judgment(
        cls,
        judgment: Judgment,
        case_type: str | None = None,
        is_appeal: bool = False,
        priority: int | None = None,
        skip_node_orders=(),
        picked_by=None,
    ) -> ApprovalWorkflow | None:
        """
        Create an ApprovalWorkflow instance from a Judgment.

        Args:
            judgment: The concluded judgment
            case_type: Override case type (auto-detected from judgment if not provided)
            is_appeal: Whether this is an appeal workflow
            priority: Workflow priority (0=normal, 1=urgent, 2=critical).
                **None means "not specified"**, which is not the same as 0:
                an unspecified priority falls through to the template's own
                ``WorkflowTemplate.priority`` and only then to 0, while an
                explicit 0 wins over the template. See ``_resolve_priority``
                for why the parameter had to stop defaulting to 0 for the
                template column to mean anything at all.

        Returns:
            Created ApprovalWorkflow or None if no template matches

        Raises:
            ValueError: If case_type is not valid for the civilization
        """
        soul = judgment.soul
        civilization = case_civilization(judgment)  # the case's hall, not the residence (review 2026-11-01 #12)

        if case_type is None:
            case_type = cls.judgment_case_type(civilization, is_appeal)

        # 五逆不经各殿、直入阿鼻(docs/11 §3.3;用户 2026-10-29):十殿流程自动跳过一至八殿,从九殿起。
        from apps.judgment.models import ChineseOffence

        ruled = {}
        if (civilization == Civilization.CHINESE and case_type == CaseType.ROUTINE and not is_appeal
                and judgment.offence == ChineseOffence.FIVE_HEINOUS):
            ruled = {"orders": FIVE_HEINOUS_SKIPPED_COURTS, "reason": FIVE_HEINOUS_SKIP_REASON}

        # Validation, template, nodes and events: `start_workflow`.
        return cls.start_workflow(
            soul, case_type=case_type, tenant=judgment.tenant, judgment=judgment,
            is_appeal=is_appeal, priority=priority, skip_node_orders=skip_node_orders, picked_by=picked_by,
            ruled_skips=ruled,
        )

    @classmethod
    def start_workflow(
        cls,
        soul,
        *,
        case_type: str,
        tenant,
        template: tuple[dict, int | None] | None = None,
        judgment: Judgment | None = None,
        is_appeal: bool = False,
        priority: int | None = None,
        notes: str = "",
        exclusive: bool = False,
        skip_node_orders=(),
        picked_by=None,
        ruled_skips=None,
        manually_started: bool = False,
    ) -> ApprovalWorkflow:
        """Build a workflow for ``soul``: row, nodes, WORKFLOW_CREATED event, and the after-commit notification.

        The one door both ``create_from_judgment`` and ``POST /workflows/start/`` (W-11, manual start for any
        soul) go through, so the two cannot drift the way ``create_appeal_workflow`` once did (see
        ``_resolve_template``).

        ``template`` is a ``stored_template(...)`` pair the caller already picked and checked; ``None``
        resolves one from ``(civilization, case_type, tenant)``.

        ``ruled_skips`` (``{"orders": …, "reason": …}``) are stations skipped by a rule, not by the judge (五逆直入
        阿鼻): skipped at pick with ``reason`` in ``skip_reason``; see ``segments.build_local``.

        ``manually_started``: the ``start`` door. Such a flow does not act on the judgment it names
        (``ApprovalWorkflow.decides_judgment``).

        ``exclusive`` refuses with ``WorkflowInProgressError`` when the soul already has a workflow **of the same
        case type** that is not in ``TERMINAL_WORKFLOW_STATUSES`` (user, 2026-10-17: different case types may
        run side by side, e.g. a SPECIAL review beside a pending REBIRTH_APPLICATION). The soul row is locked first, so two clicks serialise and the second
        sees the first's workflow. **SQLite ignores ``select_for_update``** — the suite cannot exercise this
        race; only a real PostgreSQL run can. The judgment path does not pass it: a concluded judgment has
        always been allowed a workflow beside, say, a soul's pending rebirth application.

        第四十三批: the workflow's own realm is segment 1, built with ``skip_node_orders`` (template station
        orders the judge unticked) skipped at pick. When ``judgment`` carries a cross-realm judgment that has not
        ended, each participating realm gets a segment after it, waiting for that realm to pick
        (``apps/workflow/segments.py``); each realm is told after commit.

        Raises:
            ValueError: case_type not valid for the soul's civilization, or a node-less template.
            WorkflowInProgressError: ``exclusive`` and the soul already has a live workflow of this case type.
            segments.SegmentRefusedError: a skipped station is unknown or is the final review.
            subjects.SubjectRefusedError: the soul is not one this case type may be started for.
        """
        from apps.souls.models import Soul
        from apps.workflow.models import TERMINAL_WORKFLOW_STATUSES

        # A judgment's flow runs under that case's hall (review 2026-11-01 #12), the same `tenant` it is filed in.
        civilization = case_civilization(judgment) if judgment is not None else soul.civilization
        validation_error = cls.validate_civilization_case_type(civilization, case_type)
        if validation_error:
            if case_type == CaseType.APPEAL and (code := no_appeal_code(civilization)):
                raise NoAppealError(code)
            raise ValueError(validation_error)
        if case_type == CaseType.APPEAL:
            from apps.judgment.weighing import origin_flow_open

            # The judgment it names, or — named none — any original judgment of the soul (review B).
            if origin_flow_open(judgment=judgment) if judgment is not None else origin_flow_open(soul=soul):
                raise OriginFlowOpenError()

        # DB first, then the hardcoded table, then a generic one-node flow — see `_resolve_template`.
        if template is None:
            template = cls._resolve_template(civilization, case_type, tenant)
        template, template_priority = template
        priority = cls._resolve_priority(priority, template_priority, floor=0)

        exclusive = exclusive or case_type in subjects.SUBJECT_RULES
        with transaction.atomic():
            if exclusive:
                subjects.lock_case(soul, case_type)
                locked = Soul.lock(soul.pk)
                if locked.is_deleted:
                    raise Soul.DoesNotExist("A soft-deleted soul cannot start a workflow.")
                live = (
                    ApprovalWorkflow.objects.filter(soul=soul, case_type=case_type)
                    .exclude(status__in=TERMINAL_WORKFLOW_STATUSES)
                    .first()
                )
                if live is not None:
                    raise WorkflowInProgressError(live)
                if refused := subjects.refusal(locked, case_type):
                    raise refused

            workflow, cross = cls._build(
                soul, template, civilization, case_type=case_type, tenant=tenant, judgment=judgment,
                is_appeal=is_appeal, priority=priority, notes=notes, skip_node_orders=skip_node_orders,
                picked_by=picked_by, ruled_skips=ruled_skips, manually_started=manually_started,
            )

        # The notification half, after commit, not "outside the atomic block above": `conclude_judgment(create_workflow=True)` calls
        # this from inside the judgment's own transaction. A notification INSERT that fails there is swallowed
        # by the event bus but marks that transaction for rollback, so the conclusion is lost silently
        # (same defect as `eff2a32c`; tests/test_dispatch_notifications_after_commit.py). Outside any
        # transaction `on_commit` runs at once.
        transaction.on_commit(lambda: cls.announce(workflow, created=True))
        if cross is not None:
            from apps.workflow import segments

            transaction.on_commit(lambda: segments.notify_pick_tasks(workflow.pk))
        return workflow

    @classmethod
    def _build(cls, soul, template: dict, civilization: str, *, case_type: str, tenant, judgment=None,
               is_appeal: bool = False, priority: int = 0, notes: str = "", skip_node_orders=(), picked_by=None,
               ruled_skips=None, manually_started: bool = False, segmented: bool = True):
        """The workflow row, its nodes, entering the first one, and the WORKFLOW_CREATED event: ``(workflow, cross)``.

        CALL INSIDE THE CALLER'S TRANSACTION; the after-commit notification is the caller's (``announce``). Shared by
        ``start_workflow`` (validated, template resolved, ``exclusive`` checked) and the rebirth application
        (``apps/soul_accounts/rebirth.py``, ``segmented=False``: its flow has no realm segment, as before 2026-11-26).
        ``cross`` is the open cross-realm judgment whose segments were added, or None.
        """
        from django.utils import timezone

        from apps.workflow import segments

        workflow = ApprovalWorkflow.objects.create(
            judgment=judgment,
            soul=soul,
            workflow_name=template["name"],
            workflow_name_en=template.get("name_en") or "",
            case_type=case_type,
            priority=priority,
            status=ApprovalWorkflowStatus.PENDING,
            is_appeal=is_appeal,
            notes=notes,
            tenant=tenant,
            template_version_id=template.get("version_id"),
            manually_started=manually_started,
        )
        # Create nodes, and refuse a template that has none — see `_create_nodes`. Inside the transaction, so a
        # refusal leaves no half-built workflow behind.
        if segmented:
            first = segments.build_local(workflow, template, civilization, skip_node_orders, user=picked_by,
                                         ruled=ruled_skips)
        else:
            first = cls._create_nodes(workflow, template, civilization, enter=False)
        cross = segments.open_cross_for(judgment)
        if cross is not None:
            segments.add_foreign(workflow, cross)
        first.refresh_from_db()
        entry = first if first.status == NodeStatus.PENDING else workflow.get_next_node()
        workflow._enter(entry, timezone.now())
        workflow.save()
        # The WORKFLOW_CREATED row is part of the workflow's record: same transaction.
        cls.record_events(workflow, created=True)
        return workflow, cross

    @staticmethod
    def push_target(workflow) -> dict:
        """The officer-App item this workflow is: a rebirth application (by the application's id) or an approval."""
        from apps.workflow.models import CaseType

        if workflow.case_type == CaseType.REBIRTH_APPLICATION:
            from apps.soul_accounts.models import RebirthApplication

            app = RebirthApplication.objects.filter(workflow=workflow).first() or RebirthApplication.objects.filter(
                appeal_workflow=workflow).first()
            if app is not None:
                return {"kind": "rebirth", "id": str(app.pk)}
        return {"kind": "approval", "id": str(workflow.pk)}

    @staticmethod
    def notice_target(workflow) -> dict:
        """`related_resource` / `related_id` for a notification about this workflow. A rebirth application's workflow
        names the application (what the officer App's rebirth item is keyed by); an approval id would land on 404."""
        target = WorkflowService.push_target(workflow)
        if target["kind"] == "rebirth":
            return {"related_resource": "rebirth_application", "related_id": target["id"]}
        return {"related_resource": "workflow", "related_id": str(workflow.id)}

    @staticmethod
    def terminate(workflow, user=None, reason: str = "") -> bool:
        """`ApprovalWorkflow.terminate` and its event, one transaction: no event row, no termination."""
        from apps.events.services import EventService

        with transaction.atomic():
            if not workflow.terminate(user=user, reason=reason):
                return False
            EventService.log_workflow_terminated(workflow, reason, actor=getattr(user, "username", None) or "system")
            if workflow.judgment is not None and workflow.decides_judgment:
                claims.tell_holder(workflow.judgment, workflow.judgment.concluded_by_id, user,
                                   "judgment_flow_ended_for_you", reason)
        return True

    @staticmethod
    def record_events(workflow, created: bool = False, node=None) -> None:
        """Write the workflow's own events onto the soul's timeline (WORKFLOW_CREATED / _APPROVED / _REJECTED).

        CALL INSIDE THE TRANSACTION of the change it records. The event row is part of the business record: if it
        cannot be written, `AuditHandler` raises (`propagate_errors`) and the approval / rejection / creation
        rolls back with it. The notification half is `announce`, which runs after commit.
        A refusal that returned the flow (驳回到) is logged by `ApprovalWorkflow._return_to` instead: by now its node
        is PENDING again.
        """
        from apps.events.services import EventService

        if created:
            EventService.log_workflow_created(workflow)
        elif node is not None:
            from apps.workflow.models import NodeStatus

            if node.status == NodeStatus.APPROVED:
                EventService.log_workflow_approved(workflow, node=node)
            elif node.status == NodeStatus.REJECTED:
                EventService.log_workflow_rejected(workflow, node=node)

    @staticmethod
    def announce(workflow, created: bool = False, node=None) -> None:
        """Tell whoever the workflow moved on to that a node is waiting for them (push + in-app notification).
        BEST-EFFORT, AFTER COMMIT. The timeline events are `record_events`, written inside the transaction.
        (`created` / `node` are kept so callers pass the same arguments to both halves.)

        WHY THIS EXISTS AS OF 2026-08-30. `apps/events/services.py` has carried
        `log_workflow_created`, `log_workflow_approved`, `log_workflow_rejected`
        and `notify_workflow_assigned` since M12 Phase 2, and **`apps/workflow/`
        imported nothing from `apps/events/` at all**. Excluding tests, the four
        were definitions with no callers; `RealtimeEventPublisher.publish_workflow`
        and `event_bus.publish_workflow` had none either.

        The visible consequence was a hole in the record: `EventType.WORKFLOW_*`
        never appeared in `SoulEvent`, so a soul's timeline ran from
        JUDGMENT_CONCLUDED straight to DISPOSITION_CREATED with the ten-court
        approval chain -- the part with the names and the verdicts in it --
        absent. And no approver was ever told a node was waiting.

        Six tests in `tests/test_workflow_events.py` and
        `test_event_bus_integration.py` called these methods directly and
        passed. That is the shape this repo keeps finding: **a test exercising a
        function that production never calls.** The tests were honest about the
        function; nothing was checking that anybody called it.

        Called from the two places a workflow's state actually changes: here,
        and `approve_node` in views.py. Deliberately NOT from `complete_node` in
        models.py -- that method is invoked inside a `select_for_update` block,
        and an event emitted there would be published from inside a lock the
        caller might still roll back.
        """
        from apps.events.services import EventService

        # Whoever the now-current node names. `None` after a terminal decision,
        # which is the correct time to tell nobody.
        current = workflow.current_node
        if node is not None and current is not None and node.pk == current.pk:
            # A 会签 signature that did not settle the node: the flow has not
            # moved, and the remaining signers were told when it arrived.
            return
        if current is None:
            return
        # Everyone the node designates (its actor's accounts, its role's holders, the signers still owed), once each:
        # an account can answer to more than one of them.
        assignees = list({u.pk: u for u in WorkflowService.designated_users(current, workflow.tenant_id)}.values())
        # 官员端 App 的「有 N 件待你处理」。没有设备的人在 `send_to_user` 里被跳过。
        from apps.officer_app.push import notify_users

        notify_users(assignees, target=WorkflowService.push_target(workflow))
        for assignee in assignees:
            EventService.notify_workflow_assigned(assignee, workflow)

    @staticmethod
    def designated_users(node, tenant_id):
        """The active accounts `node` designates: its actor's users, or its role's holders in the hall the stop is in
        (a segment's: its own realm's); with none of those, who stands in (`stand_in.deciders`). None for SYSTEM."""
        if node.kind == NodeKind.COUNTERSIGN:
            # The slots that have not signed yet — the people still owed.
            owed = [u.pk for _index, slot in countersign.open_slots(node)
                    for u in stand_in.deciders(node, **countersign.named(slot))]
            return User.objects.filter(pk__in=owed)
        return stand_in.deciders(node, **countersign.named(
            {"approver_type": node.approver_type, "approver_actor_id": node.approver_actor_id,
             "approver_role": node.approver_role}))

    @classmethod
    def notify_designated(cls, workflow, node, *, kind: str, category: str | None = None, **extra) -> int:
        """Tell everyone `node` designates; return how many were told.

        Used by the timeout processor (reminders, escalations). Called after
        commit, never inside `complete_node`'s lock — same rule as `announce`.
        `kind` is a variant of `workflow_assigned` in apps/notifications/messages.py;
        `extra` fills its placeholders beyond soul / workflow / node.
        """
        from apps.events.services import EventService
        from apps.notifications import messages

        params = {"soul": workflow.soul.name, "workflow": workflow.workflow_name, "node": node.node_name,
                  "workflow_en": workflow.workflow_name_en, "node_en": node.node_name_en,
                  **extra, "kind": kind}
        if category:
            params["category"] = category  # 超时的转交 / 提醒走「审批超时」类
        title, message = messages.render(messages.DEFAULT_LOCALE, kind, params)
        told = 0
        target = cls.notice_target(workflow)
        for user in cls.designated_users(node, workflow.tenant_id):
            EventService.notify_user(
                user=user,
                title=title,
                message=message,
                notification_type="WORKFLOW_ASSIGNED",
                **target,
                params=params,
            )
            told += 1
        return told

    @classmethod
    def get_workflow_stats(cls, workflow: ApprovalWorkflow) -> dict:
        """Get statistics about a workflow's progress."""
        nodes = workflow.nodes.all()
        total = nodes.count()
        # `pending` is derived from `total`, not counted independently.
        # ESCALATED was in neither bucket, so completed + pending did not sum
        # to total -- measured: {'total_nodes': 3, 'completed_nodes': 0,
        # 'pending_nodes': 2} with one escalated node. It was latent only
        # because nothing assigned ESCALATED, and something does now
        # (ApprovalWorkflow.escalate_current_node). Deriving it means a status
        # added later cannot reopen the same gap.
        pending = nodes.filter(status=NodeStatus.PENDING).count()
        approved = total - pending

        return {
            "total_nodes": total,
            "completed_nodes": approved,
            "pending_nodes": pending,
            "progress_percent": (approved / total * 100) if total > 0 else 0,
        }


# ── 一个站的决定(`POST /workflows/{id}/approve_node/`)────────────────────────


class DecisionRefusedError(Refusal):
    """`decide` refused before anything was written; the handler answers `problem(status, code, str(exc), **extra)`."""


def decide(workflow: ApprovalWorkflow, user, verdict: str, *, node_id=None, notes: str = "",
           soul_reason: str = "", denial_repented: bool | None = None) -> None:
    """A person's decision on a node: who may decide it, whether it is the stop the flow stands on, owed co-signatures,
    the reasons a refusal needs — then `complete_node` and the soul's timeline, in one transaction; the announcement
    after it commits. Raises `DecisionRefusedError`, and lets the end-of-flow hooks' refusals through (the view
    answers those, as for `advance` and `escalate`). The timeout processor decides without a person and calls
    `complete_node` itself.

    THE CHECKS RUN UNDER THE ROW LOCKS `complete_node` TAKES (workflow, then node — its order): who the node names
    (a timeout re-routes it, `timeouts.py`), which stop is current and who still owes a co-signature all change under
    a concurrent request. Checked before the lock, a stale pass reached `complete_node`, whose own re-check answered
    False and left the caller a bare 400 "Failed to complete node". Only the unlocked `status != PENDING` fast path
    stays before the lock (400 with the `decision_codes` code); a decision that lands between it and the lock is
    answered 409 `already_handled` under the lock, as before.
    """
    node = workflow.nodes.filter(id=node_id).first() if node_id else workflow.get_current_node()
    if not node:
        raise DecisionRefusedError("Node not found", "", status=404)
    if node.status != NodeStatus.PENDING:
        code, extra = decision_codes.block_for(node, user)
        raise DecisionRefusedError("Node already processed", code, **extra)

    passing = verdict in rebirth.PASSING_VERDICTS
    with transaction.atomic():
        workflow._lock_and_reload()
        node = ApprovalNode.objects.select_for_update().get(pk=node.pk)
        if node.status != NodeStatus.PENDING:
            raise _lost_race(node)
        # Approver identity. `workflow.approve` (the view's CodenamePermission) answers "may this user approve
        # things", not "this node": every JUDGE and ADMIN holds the codename, and without this any of them could
        # decide a node reserved for 阎罗王 and have their name written into `node.approver`. `can_approve` is the
        # only gate; a node that designates nobody is refused too (no approver anyone could be), with its own
        # message because it is fixed by configuring the node. Both point at `escalate`, which leaves an AuditLog.
        if not node.can_approve(user):
            if not node.designates_approver:
                raise DecisionRefusedError(
                    "这一站没有指定审批人，谁都不能审。请用「越级推进」把流程推到下一站，并在模板里给这一站配上审批人。",
                    "no_approver", status=403)
            code = decision_codes.block_for(node, user)[0]
            raise DecisionRefusedError(decision_codes.SAID.get(code, "只有该节点指定的审批人可以审批。"), code, status=403)
        if not workflow.is_current(node):
            # Only the stop the flow stands on (2026-10-18). After the identity check: someone who is not this
            # stop's approver is told so first.
            raise DecisionRefusedError("This is not the current step.", "not_current", status=409)
        if node.cosigners_json and cosign.blocks_approval(node, user, passing):
            raise DecisionRefusedError("被加签的人还没有全部签完,你的批准暂不能生效。", "cosigners_pending", status=409)
        # 转生申请:驳回必须附一段给灵魂看的理由(2026-09-17 用户决定)。节点 notes 是内部备注。
        for_soul = rebirth.requires_reason_for_soul(workflow, verdict)
        if for_soul and not soul_reason.strip():
            said = "驳回转生申请必须填写给灵魂的驳回理由(rejection_reason_for_soul);内部备注写在 notes。"
            raise DecisionRefusedError(said, "reason_required",
                                       errors=[{"field": "rejection_reason_for_soul", "code": "required",
                                                "detail": said}])
        # 驳回必须写理由(2027-01-01 起每个入口一样)。转生申请的理由由上面那道检查负责。
        if not passing and not notes.strip() and not for_soul:
            raise DecisionRefusedError("驳回必须写理由。", "reason_required")

        standing_in = _stands_in(node, user)  # asked before: the decision itself fills the stop

        if denial_repented is not None and passing and workflow.case_type == CaseType.HERESY_TRIAL:
            subjects.record_repentance(workflow, denial_repented)  # before the last stop ends the trial and reads it

        # 决定与给灵魂的理由同一事务(申请状态的同步在 `complete_node` 的 `_finish` 里,也在这个事务里)。
        try:
            success = workflow.complete_node(node.id, verdict, notes, user=user)
        except VerdictRefusedError as exc:
            # The node declares `required_verdicts` and this verdict is not in it (`verdict_not_accepted`), or it is
            # SKIPPED (`skipped_not_a_verdict`): a 400 that says which verdicts the node does accept.
            raise DecisionRefusedError(str(exc), exc.code, required_verdicts=node.required_verdicts) from exc
        if success:
            if for_soul:
                rebirth.record_reason_for_soul(workflow, soul_reason.strip())
            # The decision on the soul's timeline: same transaction, so a failed event row rolls the decision back
            # and the real error reaches this request.
            node.refresh_from_db()
            WorkflowService.record_events(workflow, node=node)
            if standing_in:
                write_audit_row(
                    tenant=workflow.tenant, user=user, action=AuditAction.EXECUTE, resource="workflow.stand_in",
                    resource_id=str(workflow.pk), description=f"代办:{node.node_name} — 殿里没有能办这一站的人"[:500],
                    changes={"node": str(node.pk), "node_name": node.node_name, "verdict": verdict})
    if not success:
        # Under the locks only a refusal `complete_node` makes itself lands here (a countersign user holding no
        # unsigned slot, a verdict-free path it declines).
        node.refresh_from_db()
        if node.status != NodeStatus.PENDING:
            raise _lost_race(node)
        raise DecisionRefusedError("Failed to complete node")
    # Whoever the workflow moved on to hears about it.
    node.refresh_from_db()
    WorkflowService.announce(workflow, node=node)


def _stands_in(node, user) -> bool:
    """`user`, who may decide `node`, does so for want of anybody the stop names (`stand_in`), not as that officer."""
    if not is_admin(user) or cosign.is_pending_cosigner(node, user):
        return False
    slots = [slot for _index, slot in countersign.open_slots(node)] if node.kind == NodeKind.COUNTERSIGN else [
        {"approver_type": node.approver_type, "approver_actor_id": node.approver_actor_id,
         "approver_role": node.approver_role}]
    at_home = user.tenant_id == stand_in.hall_of(node)
    return not any(countersign.matches(s, user) and (at_home or s.get("approver_type") == "ACTOR") for s in slots)


def _lost_race(node) -> DecisionRefusedError:
    """Another decision was recorded between the unlocked check and the lock: the loser must find out."""
    return DecisionRefusedError(f"Its verdict is {node.verdict or node.status}. Your decision was not recorded.",
                                "already_handled", status=409, handled_by=decision_codes.handled_by(node),
                                node_status=node.status)
