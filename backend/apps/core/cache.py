"""The two Django caches (config/settings.py `CACHES`; review 2026-11-16 ADVICE-redis-cache 4.1).

  default  STATE: locks, counters, lockouts, one-time markers, reset codes, idempotency keys, version keys.
           Losing a key is a security or correctness problem, so it is never cleared, never evicted, and a
           Redis outage FAILS CLOSED: the error reaches `apps.core.problems.exception_handler`, which answers 503
           `unavailable` (a login cannot be guessed at while the lockout counter is unreachable).
  data     PURE CACHE: may be cleared or evicted at any time; costs one recomputation. Its backend is
           `FailOpenRedisCache`: an outage reads as a miss and a write is dropped, so the request goes on.

Put a new key in `data` only if deleting it at a random moment is harmless.
"""
import logging
import time

from django.core.cache import caches
from django.core.cache.backends.base import DEFAULT_TIMEOUT
from django.core.cache.backends.redis import RedisCache
from django.utils.connection import ConnectionProxy
from django.utils.functional import cached_property

logger = logging.getLogger(__name__)

#: `from apps.core.cache import data_cache` -- the `data` alias, resolved per use like `django.core.cache.cache`.
data_cache = ConnectionProxy(caches, "data")

#: Seconds a FailOpenRedisCache leaves Redis alone after a failure, instead of paying a timeout on every call.
RETRY_COOLDOWN = 5.0


def _redis_errors():
    from redis.exceptions import RedisError

    return (RedisError, OSError)


_clients: dict = {}


class SharedPoolRedisCache(RedisCache):
    """`RedisCache` on one connection pool per process. Django builds a cache object per thread or async context, so
    under daphne every request built its own pool and opened (and dropped) its own connection to Redis. redis-py's
    pool is thread-safe and notices a fork."""

    @property
    def _pool_key(self):
        return tuple(self._servers), repr(sorted(self._options.items()))

    @cached_property
    def _cache(self):
        return _clients.setdefault(self._pool_key, self._class(self._servers, **self._options))


#: {pool key: monotonic time until which Redis is left alone}. Per process, like the pool: kept on the cache object,
#: every request after an outage began paid the timeout again.
_down_until: dict = {}


class FailOpenRedisCache(SharedPoolRedisCache):
    """`RedisCache` whose failures are misses: get -> default, writes -> dropped (logged, then quiet for
    RETRY_COOLDOWN). Only for the `data` alias; state must not fail open."""

    def _guard(self, fallback, method, *args, **kwargs):
        if time.monotonic() < _down_until.get(self._pool_key, 0.0):
            return fallback
        try:
            return getattr(super(), method)(*args, **kwargs)
        except _redis_errors() as e:
            _down_until[self._pool_key] = time.monotonic() + RETRY_COOLDOWN
            logger.warning("data cache unavailable (%s: %s); serving uncached for %ss", type(e).__name__, e,
                           RETRY_COOLDOWN)
            return fallback

    def get(self, key, default=None, version=None):
        return self._guard(default, "get", key, default, version)

    def get_many(self, keys, version=None):
        return self._guard({}, "get_many", keys, version)

    def has_key(self, key, version=None):
        return self._guard(False, "has_key", key, version)

    def set(self, key, value, timeout=DEFAULT_TIMEOUT, version=None):
        return self._guard(None, "set", key, value, timeout, version)

    def add(self, key, value, timeout=DEFAULT_TIMEOUT, version=None):
        return self._guard(False, "add", key, value, timeout, version)

    def incr(self, key, delta=1, version=None):
        """None when Redis is down; `ValueError` when the key is gone, as in Django. `decr` comes through here."""
        return self._guard(None, "incr", key, delta, version)

    def set_many(self, data, timeout=DEFAULT_TIMEOUT, version=None):
        return self._guard(list(data), "set_many", data, timeout, version)

    def delete(self, key, version=None):
        return self._guard(False, "delete", key, version)

    def delete_many(self, keys, version=None):
        return self._guard(None, "delete_many", keys, version)

    def touch(self, key, timeout=DEFAULT_TIMEOUT, version=None):
        return self._guard(False, "touch", key, timeout, version)


def count_in_window(cache, key, timeout, sliding=True):
    """One more in a window -> the new count. Sliding: each one pushes the end back; else it runs from the first. `add` + `incr`, atomic in Redis: a read, then `set(n + 1)`, let
    parallel failures all read the same n and spend one try between them."""
    cache.add(key, 0, timeout=timeout)
    try:
        n = cache.incr(key)
    except ValueError:  # expired between the two calls
        cache.add(key, 1, timeout=timeout)
        n = 1
    # n == 1 also in a fixed window: Django's `incr` is EXISTS then INCR, and a key that expires between the two is
    # made anew without a TTL -- a count that never ends, i.e. a lockout for good.
    if sliding or n == 1:
        cache.touch(key, timeout)
    return n


def claim_try(cache, key, limit, timeout):
    """One of `limit` tries in a window, taken before the thing that is tried -> the count, or None when they are
    spent. A spent window is not extended. `give_back` returns it when the try should not count."""
    if cache.get(key, 0) >= limit:
        return None
    n = count_in_window(cache, key, timeout)
    if n <= limit:
        return n
    give_back(cache, key)  # parallel tries all read the count before any of them took one
    return None


def give_back(cache, key, n=1):
    try:
        left = cache.incr(key, -n)
    except ValueError:  # the window ended meanwhile
        return
    if left < 0:  # it ended between `incr`'s two steps: a fresh key with no end. 0 stays: deleting it could lose a try taken meanwhile
        cache.delete(key)
