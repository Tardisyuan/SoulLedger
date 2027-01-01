"""CSV export of "the rows this list shows", for list pages that gained an 导出 button.

The shape every export here shares (see `apps/audit/views.py::export`, which this
follows): the caller passes the queryset the list would return **after** its own
tenant scope and filters, so file and screen cannot drift; more than
`EXPORT_MAX_ROWS` rows is a 400, never a truncated file; free-text cells go
through `csv_safe`; the export itself is written to the audit log.

Cells come from the list **serializer**, not from model fields: whatever the list
hides from this caller (a field permission, a field the list never sends) is
blank in the file too. Headings, enum cells and hall names are in the reader's language, after a BOM so Excel
reads the file as UTF-8 (`csv_file`, which the exports that write their own rows use too).

A column that shows a field of the **soul** (its name on a case, a dispatch, a
workflow) names that Soul field as a third element, and the Soul field rules
blank it as they blank the soul's own export (audit 2026-11-11 P-11): the column
stays, the cell is empty.
"""
import csv

from django.apps import apps
from django.http import HttpResponse
from rest_framework.exceptions import ValidationError

from apps.core import export_labels
from apps.core.csv_safe import csv_safe
from apps.core.field_permissions import hidden_fields, withhold
from apps.core.locale import locale_from_request
from apps.core.pagination import total_order
from apps.core.tenant import request_tenant

#: Every export's ceiling, the audit export included. Design batch 28 W5 greys the
#: button above 1 万 rows and says so (`common.export_too_many`); the server holds
#: the same line, so pages without a row count cannot export more than the UI promises.
EXPORT_MAX_ROWS = 10_000
_CHUNK = 500
#: Columns that carry a hall by its code: the file prints the hall's own name.
HALL_COLUMNS = {"From", "To", "Initiating Hall", "Tenant"}


def _cell(value):
    if isinstance(value, dict) and "year" in value:  # a historical date (`souls.dates.to_representation`)
        if value["year"] is None:
            return ""
        parts = [str(abs(value["year"])), *(f"{value[k]:02d}" for k in ("month", "day") if value.get(k))]
        return "-".join(parts) + (" BCE" if value["year"] < 0 else "")
    # csv_safe is for text; applied to a negative number it would prefix an apostrophe.
    return csv_safe(value) if isinstance(value, str) else ("" if value is None else value)


def refuse_if_too_many(qs):
    """400 when more than `EXPORT_MAX_ROWS` rows would be written. For the hand-written exports too."""
    if qs.count() > EXPORT_MAX_ROWS:
        raise ValidationError({"detail": f"More than {EXPORT_MAX_ROWS} rows match; narrow the filters."})


def csv_file(request, *, columns, filename, resource):
    """`(response, write)`: the CSV response with its heading row, and the function that adds one row of cells.

    `columns` are the English headings (`export_labels.HEADINGS`)."""
    locale = locale_from_request(request)
    response = HttpResponse("\ufeff", content_type="text/csv")
    response["Content-Disposition"] = f"attachment; filename={filename}"
    writer = csv.writer(response)
    writer.writerow([export_labels.heading(name, locale) for name in columns])
    halls = {}
    if HALL_COLUMNS & set(columns):
        Tenant = apps.get_model("tenants", "Tenant")  # noqa: N806  core does not import the business apps
        halls = {hall.code: csv_safe(hall.hall_name_in(locale)) for hall in Tenant.objects.all()}

    def write(cells, civilization=None):
        writer.writerow([
            halls.get(value, value) if name in HALL_COLUMNS
            else export_labels.court(value, locale) if name == "Court"
            else (name == "Category" and export_labels.category(value, locale, civilization))
            or export_labels.cell(value, column=name, resource=resource, locale=locale, civilization=civilization)
            for name, value in zip(columns, cells, strict=True)
        ])

    return response, write


def export_csv(request, *, qs, serializer_class, columns, filename, resource):
    """`columns` is [(header, serializer_key) or (header, serializer_key, soul_field), ...]. Returns the CSV response."""
    qs = total_order(qs)  # tied rows in one order, whichever database answers (apps/core/pagination.py)
    refuse_if_too_many(qs)
    soul_hidden = hidden_fields(request.user, "Soul", {c[2] for c in columns if len(c) > 2})
    blank = {c[1] for c in columns if len(c) > 2 and c[2] in soul_hidden}

    response, write = csv_file(request, columns=[c[0] for c in columns], filename=filename, resource=resource)
    written, chunk = 0, []

    def flush():
        nonlocal written
        data = serializer_class(chunk, many=True, context={"request": request}).data
        for row in data:
            row = withhold(row, blank)
            write([_cell(row.get(key)) for _, key, *_ in columns],
                  row.get("civilization") or row.get("judgment_civilization"))
        written += len(chunk)
        chunk.clear()

    for obj in qs.iterator(chunk_size=_CHUNK):
        chunk.append(obj)
        if len(chunk) >= _CHUNK:
            flush()
    if chunk:
        flush()

    record_export(request, resource=resource, rows=written)
    return response


def record_export(request, *, resource, rows):
    """The audit row every CSV export leaves: who, which filters (`query`), how many rows.

    Called by `export_csv` and by the older exports that stream their own columns (souls,
    audit log, ledger stats and journal), so all of them write the same row. Tenant is the
    request's, else the caller's own (`force_authenticate` skips the middleware).
    """

    from apps.audit.models import AuditAction
    from apps.audit.signals import write_audit_row
    from apps.authentication.impersonation import is_impersonation, refuse
    from apps.core.client_ip import get_client_ip

    # 代看(只读)期间不导出:导出会以被看者的名义写审计行,也把数据带出系统。认证层按路径已拦,这里是所有 CSV 导出共用的第二道。
    if is_impersonation(getattr(request, "auth", None)):
        raise refuse("impersonation_read_only", "查看中，不能导出。")
    user = request.user if request.user.is_authenticated else None
    tenant_id = getattr(request_tenant(request), "pk", None)
    # The audit signals' own write: the master of the hall the row names, asked with the hall id alone.
    # `AuditLog.objects.create(user=...)` asked the router on the User assignment -- NoShardContext for SYSTEM_ADMIN
    # while civilizations write to their shards, so an export was a 500.
    write_audit_row(
        tenant_id=tenant_id,
        user_id=getattr(user, "pk", None),
        action=AuditAction.EXPORT,
        resource=resource,
        changes={"query": request.query_params.dict(), "rows": rows},
        description=f"Exported {rows} {resource} rows"[:500],
        ip_address=get_client_ip(request),
        user_agent=request.META.get("HTTP_USER_AGENT", "")[:500],
    )
