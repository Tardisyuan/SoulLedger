"""One address can hold thousands of souls (a phone carrier's): refreshing is counted per account, not per address."""
import pytest
from django.core.cache import cache

from apps.authentication.throttles import RefreshThrottle
from apps.authentication.tokens import RefreshToken
from apps.soul_accounts.me_views import SoulRefreshView

URL = "/api/v1/auth/refresh/"


@pytest.fixture
def two_a_minute(monkeypatch):
    cache.clear()
    monkeypatch.setattr(RefreshThrottle, "THROTTLE_RATES", {"refresh": "2/minute"})
    yield
    cache.clear()


def _token(django_user_model, name):
    return str(RefreshToken.for_user(django_user_model.objects.create_user(username=name, password="x", role="JUDGE")))


def test_one_account_is_stopped_and_its_neighbour_is_not(db, two_a_minute, client, django_user_model):
    mine, theirs = _token(django_user_model, "r_one"), _token(django_user_model, "r_two")
    codes = [client.post(URL, {"refresh": mine}, content_type="application/json").status_code for _ in range(3)]
    assert codes[2] == 429 and 429 not in codes[:2]
    assert client.post(URL, {"refresh": theirs}, content_type="application/json").status_code == 200


def test_a_forged_token_spends_the_address_not_the_account_it_names(db, two_a_minute, client, django_user_model):
    mine = _token(django_user_model, "r_three")
    head, body, _ = mine.split(".")
    for _ in range(3):
        last = client.post(URL, {"refresh": f"{head}.{body}.{'A' * 43}"}, content_type="application/json").status_code
    assert last == 429
    assert client.post(URL, {"refresh": mine}, content_type="application/json").status_code == 200


def test_the_soul_side_uses_the_same_limit():
    assert SoulRefreshView.throttle_classes == [RefreshThrottle]
