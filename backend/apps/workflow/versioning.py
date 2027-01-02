"""Template versions: the only writer of `WorkflowTemplateVersion` and of
`WorkflowTemplate.nodes_json` / `published_version`.

    save_draft(template, nodes)  -> the template's one DRAFT, created or overwritten
    publish(template)            -> DRAFT -> PUBLISHED; old PUBLISHED -> SUPERSEDED;
                                    template.nodes_json := the draft's graph
    working_nodes(template)      -> what the editor should open: the draft, else
                                    the published graph

Why the engine needs no change to honour this: `_resolve_template` reads
`nodes_json`, and only `publish` writes it. A draft is therefore invisible to
every workflow by construction.

Why a workflow in flight is unaffected by a publish: `_create_nodes` copies the
graph into `ApprovalNode` rows at creation and the engine never reads the
template again. `ApprovalWorkflow.template_version` records which version the
copy came from.
"""
from __future__ import annotations

from django.db import transaction
from django.db.models import Max
from django.utils import timezone

from apps.core.problems import Refusal
from apps.workflow.models import (
    TemplateVersionStatus,
    WorkflowTemplate,
    WorkflowTemplateVersion,
)
from apps.workflow.preview import unstaffed_nodes
from apps.workflow.templates import formal_template
from apps.workflow.validation import validate_template_nodes


class PublishRejectedError(Refusal):
    """The draft fails validation (`apps/workflow/validation.py`), or names a station the hall cannot decide
    (`preview.unstaffed_nodes`); nothing was written."""

    code, status = "invalid_draft", 400

    def __init__(self, issues: list[dict]):
        super().__init__(f"{len(issues)} validation issue(s): {issues}", issues=issues)
        self.issues = issues


class NothingToPublishError(Refusal):
    """The template has no draft. Publishing is always of a draft."""

    code = "no_draft"

    def __init__(self):
        super().__init__("该模板没有待发布的草稿。")


class ReplacesActiveError(Refusal):
    """The hall already runs another flow for this case type and nobody confirmed the change; nothing was written.
    `replaces`: what would stop being used -- templates, or the built-in flow (`id` null)."""

    code, status = "replaces_active", 409


def _versions(template: WorkflowTemplate):
    return WorkflowTemplateVersion.objects.filter(template=template)


def draft_of(template: WorkflowTemplate) -> WorkflowTemplateVersion | None:
    return _versions(template).filter(status=TemplateVersionStatus.DRAFT).first()


def working_nodes(template: WorkflowTemplate) -> list:
    """The graph the editor opens: the unpublished draft if there is one."""
    draft = draft_of(template)
    if draft is not None:
        return draft.nodes_json
    return template.nodes_json or []


def _adopt_unversioned(template: WorkflowTemplate) -> None:
    """A template with a live graph and no version row gets its v1 now.

    `0019_backfill_template_v1` did this for every row that existed at deploy.
    Rows written afterwards through the ORM (fixtures, `seed_workflow_templates`,
    a shell) can still arrive with `nodes_json` and no version; without this,
    their first draft would be numbered v1 and the graph that was actually
    running would have no entry in the history at all.
    """
    if template.published_version_id is not None or _versions(template).exists():
        return
    if not template.nodes_json:
        return
    v1 = WorkflowTemplateVersion.objects.create(
        template=template,
        number=1,
        status=TemplateVersionStatus.PUBLISHED,
        nodes_json=template.nodes_json,
        published_at=template.updated_at or timezone.now(),
    )
    WorkflowTemplate._base_manager.filter(pk=template.pk).update(published_version=v1)
    template.published_version = v1


def save_draft(template: WorkflowTemplate, nodes: list, user=None) -> WorkflowTemplateVersion:
    """Write `nodes` as the template's draft. Never touches the published graph.

    "Editing the published version creates a new draft" is this function when
    no draft exists: the new row is numbered one past the highest so far.
    """
    with transaction.atomic():
        # Serialise concurrent saves of one template on its row, so two first
        # saves cannot both compute the same `number`.
        WorkflowTemplate._base_manager.select_for_update().filter(pk=template.pk).first()
        _adopt_unversioned(template)
        draft = draft_of(template)
        if draft is None:
            top = _versions(template).aggregate(m=Max("number"))["m"] or 0
            draft = WorkflowTemplateVersion(template=template, number=top + 1)
        draft.nodes_json = list(nodes)
        draft.status = TemplateVersionStatus.DRAFT
        if user is not None and getattr(user, "is_authenticated", False):
            draft.saved_by = user
        draft.save()
    return draft


def in_service(template: WorkflowTemplate) -> bool:
    return template.is_active and bool(template.nodes_json)


def take_service(template: WorkflowTemplate, *, was_in_service: bool, confirmed: bool) -> None:
    """One template in service per hall, civilization and case type (user 2027-01-01): the others are switched off,
    once whoever does it has seen which. Inside the caller's transaction, after `template` was written."""
    if not in_service(template) or template.tenant_id is None:
        return
    rows = WorkflowTemplate._base_manager.select_for_update().filter(
        tenant_id=template.tenant_id, civilization=template.civilization, case_type=template.case_type,
        is_active=True, is_deleted=False).order_by("pk")
    others = [t for t in rows if t.pk != template.pk and t.nodes_json]
    replaces = [{"id": str(t.pk), "name": t.name, "name_en": t.name_en} for t in others]
    if not others and not was_in_service and (built_in := formal_template(template.civilization, template.case_type)):
        replaces = [{"id": None, "name": built_in["name"], "name_en": built_in["name_en"]}]
    if replaces and not confirmed:
        raise ReplacesActiveError("New cases of this type would stop using: " + ", ".join(r["name"] for r in replaces),
                                  replaces=replaces)
    for other in others:
        other.is_active = False
        other.save(update_fields=["is_active", "updated_at"])


def refuse_unstaffed(template: WorkflowTemplate, nodes: list) -> None:
    """Refuse a graph with a station the template's hall could not decide (2-R13)."""
    if template.tenant_id is None:
        return
    if issues := unstaffed_nodes(nodes, template.civilization, template.case_type, template.tenant):
        raise PublishRejectedError(issues)


def publish(template: WorkflowTemplate, user=None, *, confirmed: bool = False) -> WorkflowTemplateVersion:
    """Make the draft the active version, or refuse and change nothing.

    With a `user` (the API) every station needs somebody in the hall who can decide it, and replacing another flow
    needs `confirmed`. Without one (`seed_workflow_templates`, before a hall has any officer) neither is asked."""
    with transaction.atomic():
        locked = WorkflowTemplate._base_manager.select_for_update().get(pk=template.pk)
        draft = draft_of(locked)
        if draft is None:
            raise NothingToPublishError()
        if issues := validate_template_nodes(draft.nodes_json):
            raise PublishRejectedError(issues)
        if user is not None:
            refuse_unstaffed(locked, draft.nodes_json)

        _versions(locked).filter(status=TemplateVersionStatus.PUBLISHED).update(
            status=TemplateVersionStatus.SUPERSEDED
        )
        draft.status = TemplateVersionStatus.PUBLISHED
        draft.published_at = timezone.now()
        if user is not None and getattr(user, "is_authenticated", False):
            draft.published_by = user
        draft.save()

        was_in_service = in_service(locked)
        locked.nodes_json = draft.nodes_json
        locked.published_version = draft
        locked.save(update_fields=["nodes_json", "published_version", "updated_at"])
        if user is not None:
            take_service(locked, was_in_service=was_in_service, confirmed=confirmed)

    template.refresh_from_db()
    return draft
