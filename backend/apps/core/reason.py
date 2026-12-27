"""The optional `{"reason": "…"}` body of archive / delete actions, checked at the door.

The reason lands in `archive_reason` / `delete_reason`, both `CharField(500)` (apps/core/archive.py,
apps/core/soft_delete.py). Read raw with `request.data.get("reason", "")`, a non-string reason or a JSON
array body was a 500 and an over-long one was cut or refused by the database; through this it is a 400 problem.
"""
from rest_framework import serializers


class ReasonSerializer(serializers.Serializer):
    reason = serializers.CharField(max_length=500, allow_blank=True, default="")


def read_reason(request, serializer_class=ReasonSerializer) -> str:
    """The validated reason ("" when absent); raises the 400 validation problem otherwise."""
    body = serializer_class(data=request.data)
    body.is_valid(raise_exception=True)
    return body.validated_data["reason"]
