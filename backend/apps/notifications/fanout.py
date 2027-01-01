"""One notice to many people, as one job (apps/scheduler/jobs.py): the request writes one row, the worker writes the
notices. Who already has this job's notice gets none again, so a retry finishes the round instead of repeating it."""
from apps.notifications import messages
from apps.scheduler import jobs


def notify_later(users=None, *, halls=None, codename=None, notification_type, params, kind=None,
                 related_resource=None, related_id=None, visible=None) -> None:
    """Call it in the business transaction. To `users` (rows or ids), or to whoever holds `codename` in `halls` (rows
    or ids) when the job runs. `visible`: only to those whose data scope sees this row. `kind`: the text
    (`messages.MESSAGES`), when the type and `params` do not already name it."""
    ids = None if users is None else sorted({getattr(u, "pk", u) for u in users} - {None})
    halls = None if halls is None else sorted({getattr(h, "pk", h) for h in halls} - {None})
    if not ids and not halls:
        return
    jobs.enqueue(
        "notifications.fan_out", users=ids, halls=halls, codename=codename, notification_type=notification_type,
        kind=kind or messages.kind_for(notification_type, params), params=params, related_resource=related_resource,
        related_id=None if related_id is None else str(related_id),
        visible=None if visible is None else [visible._meta.label, str(visible.pk)],
    )


def fan_out(users, halls, codename, notification_type, kind, params, related_resource, related_id, visible):
    """The job. People who left since are not told."""
    from django.apps import apps

    from apps.authentication.models import User
    from apps.events.services import EventService
    from apps.perm.checker import holders
    from apps.perm.data_scope import visible_to  # cycle: data_scope reads the business apps' models

    if users is None:
        users = [u.pk for u in holders(halls, codename)]
    people = User.objects.filter(pk__in=users, is_active=True).select_related("tenant").order_by("pk")
    if visible is not None:
        row, cache = apps.get_model(visible[0])._base_manager.filter(pk=visible[1]).first(), {}
        people = [u for u in people if row is not None and visible_to(u, row, cache)]
    title, body = messages.render(messages.DEFAULT_LOCALE, kind, params)
    for user in people:
        EventService.notify_user(user=user, title=title, message=body, notification_type=notification_type,
                                 related_resource=related_resource, related_id=related_id, params=params)
