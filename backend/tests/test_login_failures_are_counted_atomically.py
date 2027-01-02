"""Parallel failures each spend a try. The soul login read the count and wrote back n + 1, so 40 wrong passwords sent at
once were counted as 9 to 13 and the lock came late (measured 2026-12-31)."""
import threading
import time
from unittest import mock

from django.core.cache import cache

from apps.core.cache import count_in_window
from apps.soul_accounts import me_views

N = 40


class SlowRead:
    """The real cache, whose `get` answers late: every parallel reader holds the same old count, as over a network."""

    def get(self, *args):
        value = cache.get(*args)
        time.sleep(0.05)
        return value

    def __getattr__(self, name):
        return getattr(cache, name)


def _at_once(fn):
    gate, errors = threading.Barrier(N), []

    def run():
        gate.wait()
        try:
            fn()
        except Exception as e:  # noqa: BLE001 -- reported by the assert below
            errors.append(e)

    threads = [threading.Thread(target=run) for _ in range(N)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []


def test_a_parallel_burst_of_soul_logins_gets_no_more_tries_than_one_after_another(monkeypatch):
    monkeypatch.setattr(me_views, "cache", SlowRead())
    keys = me_views._rate_keys("203.0.113.7", "ATOMIC0001")
    cache.delete_many(list(keys))
    taken = []
    _at_once(lambda: taken.append(me_views.take_try(keys)))
    # A refused one gives back what it took, so a burst can be granted fewer than the limit, never more.
    assert 1 <= taken.count(True) <= me_views.CODE_ATTEMPTS
    assert [cache.get(k) for k in keys] == [taken.count(True)] * 3
    cache.delete_many(list(keys))


def test_a_key_that_expires_between_the_two_calls_starts_again_and_keeps_an_end():
    store = mock.Mock()
    store.incr.side_effect = ValueError
    assert count_in_window(store, "k", 9) == 1
    store.touch.assert_called_once_with("k", 9)


def test_a_fixed_window_keeps_its_first_end_but_never_loses_it():
    """Django's `incr` is EXISTS then INCR: a key that expired between them comes back as 1 with no TTL at all."""
    store = mock.Mock()
    store.incr.side_effect = [1, 2]
    assert [count_in_window(store, "k", 9, sliding=False) for _ in range(2)] == [1, 2]
    store.touch.assert_called_once_with("k", 9)
