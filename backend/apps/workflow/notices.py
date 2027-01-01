"""The notices of a flow as jobs (apps/scheduler/jobs.py): `*_later` is called in the transaction of the change, the
function of the same name does it in the worker. Who is told is worked out then: a role's holders, a deity's officers."""
from apps.scheduler.jobs import enqueue
from apps.workflow.models import ApprovalNode, ApprovalWorkflow


def announce_later(workflow, node=None) -> None:
    """Tell whoever the flow now waits for. `node`: the one just decided. A co-signature that did not settle it leaves
    the flow where it was, and the others were told when it arrived."""
    waiting = workflow.current_node_id
    if waiting is not None and not (node is not None and node.pk == waiting):
        enqueue("workflow.announce", workflow_id=workflow.pk, node_id=waiting)


def announce(workflow_id, node_id) -> None:
    from apps.workflow.services import WorkflowService  # cycle: services imports this module

    workflow = ApprovalWorkflow._base_manager.get(pk=workflow_id)
    if str(workflow.current_node_id) == str(node_id):  # else it moved on, and that step has a job of its own
        WorkflowService.announce(workflow)


def notify_designated_later(workflow, node, *, kind, category=None, **extra) -> None:
    enqueue("workflow.notify_designated", workflow_id=workflow.pk, node_id=node.pk, kind=kind, category=category,
            extra=extra)


def notify_designated(workflow_id, node_id, kind, category, extra) -> None:
    from apps.workflow.services import WorkflowService  # cycle: services imports this module

    WorkflowService.notify_designated(
        ApprovalWorkflow._base_manager.get(pk=workflow_id), ApprovalNode.objects.get(pk=node_id),
        kind=kind, category=category, **extra)
