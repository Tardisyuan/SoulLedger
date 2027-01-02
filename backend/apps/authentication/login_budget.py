"""The password budget per client address: `LOGIN_MAX_ATTEMPTS` wrong passwords in `LOGIN_WINDOW_SECONDS`.

One budget for every place an officer's password is checked (sign-in, change password, change e-mail, the phone's
fingerprint sign-in, two-step setup): a stolen session gets no extra guesses.

A try is taken BEFORE the password is checked and given back when it was right. Counting only after the check let
parallel guesses all read the same count and pass. `cache` is passed in: the callers' tests replace theirs.
"""
import math
import time

from apps.core.cache import claim_try, give_back

LOGIN_MAX_ATTEMPTS = 5
LOGIN_WINDOW_SECONDS = 900


def _keys(ip):
    return f"login_rate:{ip}", f"login_rate_until:{ip}"


def seconds_until(cache, until_key) -> int:
    """What a refusal says: the end of the window or delay; the whole window when it is not known."""
    until = cache.get(until_key)
    return max(1, math.ceil(until - time.time())) if until else LOGIN_WINDOW_SECONDS


def take(cache, ip) -> int | None:
    """One try. None: go on and check the password. A number: the budget is spent, for that many seconds."""
    rate_key, until_key = _keys(ip)
    if claim_try(cache, rate_key, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_SECONDS) is None:
        return seconds_until(cache, until_key)
    return None


def wrong(cache, ip) -> int:
    """The password was wrong: the try stays spent. -> tries left."""
    rate_key, until_key = _keys(ip)
    cache.set(until_key, time.time() + LOGIN_WINDOW_SECONDS, timeout=LOGIN_WINDOW_SECONDS)
    return max(0, LOGIN_MAX_ATTEMPTS - cache.get(rate_key, 0))


def right(cache, ip, tries=1) -> None:
    """The password was right: `tries` go back. Never the whole count: an attacker with one account of their own
    signed in between guesses at somebody else's and started from zero each time."""
    give_back(cache, _keys(ip)[0], tries)
