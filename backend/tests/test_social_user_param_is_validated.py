"""`?user=` on the follow and profile lists is a user pk. Read raw, `?user=abc` reached an integer ORM filter and
raised ValueError — a 500 (2026-12-27). Now a 400 problem naming the parameter; a real id still filters."""
import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from tests.conftest import sign_in

pytestmark = pytest.mark.django_db
User = get_user_model()


@pytest.fixture
def client(cn_tenant):
    user = User.objects.create_user(username="follow_reader", password="x", role="ADMIN", tenant=cn_tenant)
    return sign_in(APIClient(raise_request_exception=False), user), user


@pytest.mark.parametrize("path", ["/api/v1/social/follows/", "/api/v1/social/profiles/"])
@pytest.mark.parametrize("value", ["abc", "1.5", "-1", "0"])
def test_a_malformed_user_param_is_a_400(client, path, value):
    c, _ = client
    resp = c.get(path, {"user": value})
    assert resp.status_code == 400, (resp.status_code, resp.content[:300])
    assert [e.get("field") for e in resp.json()["errors"]] == ["user"], resp.json()


@pytest.mark.parametrize("path", ["/api/v1/social/follows/", "/api/v1/social/profiles/"])
def test_a_real_user_id_still_filters(client, path):
    c, user = client
    assert c.get(path, {"user": user.pk}).status_code == 200
    assert c.get(path).status_code == 200
