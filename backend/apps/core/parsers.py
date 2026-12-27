"""The JSON parser: a request body must be a JSON object.

Views read `request.data.get(...)`; a top-level array, string, number or `null` made that an AttributeError and a
500. No endpoint takes anything but an object (2026-12-27 survey: no view iterates `request.data`, every documented
request body in the schema is an object), so the refusal lives here, once. An endpoint that ever needs a top-level
array sets `parser_classes = [rest_framework.parsers.JSONParser, ...]` on its view.

The `ParseError` goes through `apps.core.problems.exception_handler` like DRF's own malformed-JSON one, with its own code.
"""
from rest_framework.exceptions import ParseError
from rest_framework.parsers import JSONParser


class JSONObjectParser(JSONParser):
    def parse(self, stream, media_type=None, parser_context=None):
        data = super().parse(stream, media_type, parser_context)
        if not isinstance(data, dict):
            raise ParseError("The JSON body must be an object.", code="json_body_not_an_object")
        return data
