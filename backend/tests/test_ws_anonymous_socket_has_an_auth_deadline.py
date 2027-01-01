"""A socket opened without `?token=` gets `AUTH_DEADLINE_SECONDS` to send its auth frame (audit 2026-11-11 A2-05).

Before: accepted and left open with no deadline — it joined no group, but held a connection indefinitely.
The deadline is shortened here; the authenticated socket outliving it proves the timer is cancelled, not just late.
"""
import asyncio

import pytest
from channels.testing import WebsocketCommunicator

from apps.notifications import consumers
from tests.test_ws_first_frame_auth_gates_like_query_token import _make_token, _make_users

DEADLINE = 0.2


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_an_anonymous_socket_is_closed_at_the_deadline(monkeypatch):
    from config.asgi import application

    monkeypatch.setattr(consumers, "AUTH_DEADLINE_SECONDS", DEADLINE)
    comm = WebsocketCommunicator(application, "/ws/notifications/")
    connected, _ = await comm.connect()
    assert connected
    closed = await comm.receive_output(timeout=5)
    assert closed == {"type": "websocket.close", "code": 4001}, closed
    await comm.disconnect()


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_a_socket_that_authenticates_in_time_stays_open(monkeypatch):
    from config.asgi import application

    monkeypatch.setattr(consumers, "AUTH_DEADLINE_SECONDS", DEADLINE)
    judge, _, tenant = await _make_users()
    comm = WebsocketCommunicator(application, "/ws/notifications/")
    connected, _ = await comm.connect()
    assert connected
    await comm.send_json_to({"type": "auth", "token": await _make_token(judge, tenant.code)})
    assert (await comm.receive_json_from(timeout=10))["type"] == "connected"
    await asyncio.sleep(DEADLINE * 3)
    await comm.send_json_to({"type": "heartbeat"})
    assert await comm.receive_json_from(timeout=5) == {"type": "pong"}
    await comm.disconnect()


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
@pytest.mark.parametrize("token_in_query", [True, False])
async def test_an_old_socket_is_closed_with_a_code_the_client_reconnects_on(monkeypatch, token_in_query):
    """The channel layer forgets a group 24 h after the join; a socket older than that hears nothing."""
    from config.asgi import application

    monkeypatch.setattr(consumers, "MAX_AGE_SECONDS", DEADLINE)
    judge, _, tenant = await _make_users()
    token = await _make_token(judge, tenant.code)
    comm = WebsocketCommunicator(application, f"/ws/notifications/{'?token=' + token if token_in_query else ''}")
    connected, _ = await comm.connect()
    assert connected
    if not token_in_query:
        await comm.send_json_to({"type": "auth", "token": token})
    assert (await comm.receive_json_from(timeout=10))["type"] == "connected"
    assert await comm.receive_output(timeout=5) == {"type": "websocket.close", "code": consumers.WS_CLOSE_MAX_AGE}
    assert consumers.WS_CLOSE_MAX_AGE != 4001
    await comm.disconnect()


def test_a_socket_is_closed_before_the_channel_layer_forgets_it(settings):
    from channels_redis.core import RedisChannelLayer

    assert RedisChannelLayer(hosts=["redis://127.0.0.1:1"]).group_expiry > consumers.MAX_AGE_SECONDS
    assert "group_expiry" not in str(settings.CHANNEL_LAYERS), "set there: compare with that value"
