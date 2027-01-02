"""The four private file links share one signer (`apps/core/private_media.py`). Links already handed out were signed
by each module's own `TimestampSigner`: they still open, and a link of one kind is not one of another."""
from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.core import signing

from apps.chat import images
from apps.core.private_media import sign_link, unsign_link
from apps.judgment import attachments
from apps.social import media
from apps.soul_accounts import data_export
from apps.soul_accounts.models import DataExportStatus

#: module -> (salt, seconds) as the old code had them, written out: a changed salt kills every link in use.
VIEWER_LINKS = [
    (images, "chat.image", 3600),
    (attachments, "judgment.case_attachment", 600),
    (media, "social.post_media", 3600),
]
EXPORT_SALT, EXPORT_SECONDS = "soul_accounts.data_export", 7 * 24 * 3600


def _old(salt, value):
    return signing.TimestampSigner(salt=salt).sign(value)


def _later(monkeypatch, seconds):
    now = signing.time.time()
    monkeypatch.setattr(signing.time, "time", lambda: now + seconds)


@pytest.mark.parametrize("module,salt,ttl", VIEWER_LINKS)
def test_a_link_signed_by_the_old_code_still_verifies(module, salt, ttl, monkeypatch):
    pk = uuid4()
    plain, with_hall = _old(salt, f"{pk}.7"), _old(salt, f"{pk}.7.3")
    assert module.viewer_from_token(plain, pk) == (7, None)
    assert module.viewer_from_token(with_hall, pk) == (7, 3)
    assert module.viewer_from_token(with_hall, uuid4()) is None
    for other in {s for _, s, _ in VIEWER_LINKS} | {EXPORT_SALT}:
        if other != salt:
            assert module.viewer_from_token(_old(other, f"{pk}.7"), pk) is None
    _later(monkeypatch, ttl - 5)
    assert module.viewer_from_token(plain, pk) == (7, None)
    _later(monkeypatch, 10)
    assert module.viewer_from_token(plain, pk) is None


@pytest.mark.parametrize("module,salt,ttl", VIEWER_LINKS)
def test_a_new_link_is_what_the_old_code_would_have_signed(module, salt, ttl, monkeypatch):
    _later(monkeypatch, 0)  # one clock for both
    row, viewer, hall = SimpleNamespace(pk=uuid4()), SimpleNamespace(pk=7), SimpleNamespace(pk=3)
    assert module.signed_url(row, viewer, hall).endswith(f"/{row.pk}/?t=" + _old(salt, f"{row.pk}.7.3"))


@pytest.mark.django_db
def test_an_export_link_signed_by_the_old_code_still_verifies(cn_tenant, monkeypatch):
    from django.utils import timezone

    from apps.soul_accounts.models import SoulDataExport
    from tests.soul_account_support import ready_soul

    account = ready_soul(cn_tenant, "导出魂")[0]
    export = SoulDataExport.objects.create(account=account, soul=account.soul, status=DataExportStatus.READY, file_path="private/x.zip",
                                           expires_at=timezone.now() + timedelta(days=30))
    token = _old(EXPORT_SALT, f"{export.pk}.{account.pk}")
    assert data_export.export_from_token(token, account) == export
    _later(monkeypatch, 0)
    assert data_export.signed_path(export).endswith("?t=" + _old(EXPORT_SALT, f"{export.pk}.{account.pk}"))
    _later(monkeypatch, EXPORT_SECONDS + 5)
    assert data_export.export_from_token(token, account) is None


@pytest.mark.parametrize("token", [None, "", "x", "a.b:c:d"])
def test_no_token_or_a_broken_one_is_none(token):
    assert unsign_link(token, salt="s", max_age=60) is None
    assert unsign_link(sign_link("a.b", salt="s"), salt="s", max_age=60) == "a.b"
