"""The optional `{"reason": "…"}` body of archive / delete actions, checked at the door.

The reason lands in `archive_reason` / `delete_reason`, both `CharField(500)` (apps/core/archive.py,
apps/core/soft_delete.py). Read raw with `request.data.get("reason", "")`, a non-string reason or a JSON
array body was a 500 and an over-long one was cut or refused by the database; through this it is a 400 problem.
"""
from rest_framework import serializers

from apps.core.problems import Problem


class StrictTextField(serializers.CharField):
    """A CharField that refuses a number instead of turning it into text (DRF's CharField takes `5` as "5",
    so `{"reason": 0}` passed as the reason "0")."""

    def to_internal_value(self, data):
        if not isinstance(data, str):
            self.fail("invalid")
        return super().to_internal_value(data)


class ReasonSerializer(serializers.Serializer):
    reason = StrictTextField(max_length=500, allow_blank=True, default="")


def read_reason(request, serializer_class=ReasonSerializer) -> str:
    """The validated reason ("" when absent); raises the 400 validation problem otherwise."""
    body = serializer_class(data=request.data)
    body.is_valid(raise_exception=True)
    return body.validated_data["reason"]


def require_reason(request) -> str:
    """`read_reason` for an action that may not go unexplained: 400 `reason_required` when it is absent or blank."""
    reason = read_reason(request).strip()
    if not reason:
        raise Problem(400, "reason_required", "A reason is required.")
    return reason
