"""A malformed request body is the caller's mistake: 400 with a problem body, never a 500.

Each case below was a 500 (an uncaught exception in the view) on 64ecc5598, measured with this file before the
fix: a non-UUID `cascade_id`, an `entity_type` that is a dict, a menu id that is not a number, a `codename` that
is a list, a `following` that is not a number, `user_ids` holding a non-number. `{"refresh": null}` on the soul
logout answered 204 after minting a brand-new refresh token and blacklisting it.
"""
import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken

from apps.perm.models import Permission
from tests.conftest import sign_in

User = get_user_model()


@pytest.fixture
def admin_client(db):
    admin = User.objects.create_user(username="mb_sysadmin", password="x", role="SYSTEM_ADMIN", tenant=None)
    return sign_in(APIClient(), admin)


@pytest.fixture
def custom_permission(db):
    return Permission.objects.create(codename="zz.malformed", name="zz", category="system")


CASES = {
    "restore_cascade_id_not_uuid": ("/api/v1/recycle-bin/restore/", {"cascade_id": "x"}),
    "hard_delete_entity_type_dict": ("/api/v1/recycle-bin/hard-delete/", {"entity_type": {"a": 1}, "id": 1}),
    "hard_delete_menu_id_not_int": ("/api/v1/recycle-bin/hard-delete/", {"entity_type": "menu", "id": "abc"}),
    "batch_activate_ids_not_int": ("/api/v1/users/batch_activate/", {"user_ids": ["abc"]}),
    "batch_deactivate_ids_not_int": ("/api/v1/users/batch_deactivate/", {"user_ids": ["abc"]}),
    "batch_activate_too_many": ("/api/v1/users/batch_activate/", {"user_ids": list(range(1, 202))}),
}


@pytest.mark.django_db
@pytest.mark.parametrize("name", list(CASES))
def test_admin_endpoints_answer_400(admin_client, name):
    url, body = CASES[name]
    resp = admin_client.post(url, body, format="json")
    assert resp.status_code == 400, (name, resp.status_code, resp.content)
    assert resp["Content-Type"].startswith("application/problem+json")


@pytest.mark.django_db
def test_permission_rename_to_a_list_answers_400(admin_client, custom_permission):
    resp = admin_client.put(f"/api/v1/perm/permissions/{custom_permission.pk}/", {"codename": ["a"]}, format="json")
    assert resp.status_code == 400, resp.content
    custom_permission.refresh_from_db()
    assert custom_permission.codename == "zz.malformed"


@pytest.mark.django_db
@pytest.mark.parametrize("following", ["abc", 0, -1, ["1"]])
def test_follow_toggle_with_a_malformed_target_answers_400(cn_tenant, following):
    user = User.objects.create_user(username="mb_follower", password="x", role="ADMIN", tenant=cn_tenant)
    resp = sign_in(APIClient(), user).post("/api/v1/social/follows/toggle/", {"following": following}, format="json")
    assert resp.status_code == 400, resp.content


@pytest.mark.django_db
@pytest.mark.parametrize("refresh", [None, "", ["x"], {"a": 1}])
def test_soul_logout_without_a_token_string_answers_400_and_blacklists_nothing(refresh):
    resp = APIClient().post("/api/v1/soul-auth/logout/", {"refresh": refresh}, format="json")
    assert resp.status_code == 400, resp.content
    assert not BlacklistedToken.objects.exists()


@pytest.mark.django_db
def test_soul_logout_with_a_dead_token_still_answers_204():
    """Unchanged: a string that is not a valid token is still not an oracle."""
    resp = APIClient().post("/api/v1/soul-auth/logout/", {"refresh": "not-a-jwt"}, format="json")
    assert resp.status_code == 204
