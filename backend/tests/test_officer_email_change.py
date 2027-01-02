"""An officer changing their own e-mail proves it with the password, and the old address is told.

The address is where a reset link goes: whoever held an open session could point it at their own mailbox, verify it,
reset the password and keep the account, and nobody heard (security review 2027-01-02).
"""
import pytest
from django.core import mail
from django.core.cache import cache
from rest_framework.test import APIClient

from apps.audit.models import AuditLog
from apps.core.problems import field_errors
from tests.conftest import sign_in

PROFILE = "/api/v1/auth/profile/"
PASSWORD = "Str0ng-pass-phrase!"


@pytest.fixture(autouse=True)
def _clean():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def officer(django_user_model, cn_tenant):
    return django_user_model.objects.create_user(
        username="mover", email="old@example.com", password=PASSWORD, role="JUDGE", tenant=cn_tenant)


@pytest.fixture
def client(officer):
    return sign_in(APIClient(), officer)


def _change(client, **body):
    return client.patch(PROFILE, {"email": "new@example.com", **body}, format="json")


@pytest.mark.django_db
@pytest.mark.parametrize("body, code", [({}, "required"), ({"current_password": "nope"}, "wrong_password")])
def test_without_the_right_password_nothing_changes_and_nobody_is_told(client, officer, body, code):
    res = _change(client, **body)
    assert res.status_code == 400 and "current_password" in field_errors(res)
    assert [e["code"] for e in res.data["errors"]] == [code]
    officer.refresh_from_db()
    assert officer.email == "old@example.com"
    assert mail.outbox == []


@pytest.mark.django_db
def test_the_old_address_is_told_and_it_is_written_down(client, officer, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        res = _change(client, current_password=PASSWORD)
    assert res.status_code == 200 and "current_password" not in res.data
    officer.refresh_from_db()
    assert officer.email == "new@example.com" and officer.check_password(PASSWORD)
    (letter,) = mail.outbox
    assert letter.to == ["old@example.com"]
    assert "ne***@example.com" in letter.body and "new@example.com" not in letter.body
    assert AuditLog.objects.filter(user=officer, changes__email_changed_by_self=True).count() == 1


@pytest.mark.django_db
def test_the_first_address_has_nobody_to_tell_but_still_needs_the_password(client, officer, django_capture_on_commit_callbacks):
    officer.email = ""
    officer.save(update_fields=["email"])
    assert _change(client).status_code == 400
    with django_capture_on_commit_callbacks(execute=True):
        assert _change(client, current_password=PASSWORD).status_code == 200
    assert mail.outbox == []


@pytest.mark.django_db
def test_guesses_here_spend_the_login_budget(client):
    for _ in range(5):
        assert _change(client, current_password="nope").status_code == 400
    res = _change(client, current_password=PASSWORD)
    assert res.status_code == 429 and res.data["code"] == "login_locked"


@pytest.mark.django_db
def test_other_fields_need_no_password(client, officer):
    res = client.patch(PROFILE, {"display_name": "New Name", "email": "OLD@example.com"}, format="json")
    assert res.status_code == 200
    officer.refresh_from_db()
    assert officer.display_name == "New Name"
