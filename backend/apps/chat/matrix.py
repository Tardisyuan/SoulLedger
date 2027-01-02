"""后端与 Synapse 之间的唯一一层。除这个文件外没有代码发 HTTP 到 Synapse。

**两种身份,两种用途:**

* **服务账号**(`MATRIX_SERVICE_LOCALPART`)是 admin,**每一个房间都由它创建**。
  Synapse 侧 `config/synapse/soulledger_policy.py` 拒绝其他任何本地用户建房、邀请、
  建别名、发布房间;状态事件由房间的 power level 挡(一律 100,只有服务账号有 100)——
  于是「房间只能经后端创建、形状只能经后端改」不是约定,是服务端的拒绝。
* **灵魂本人**:后端代其发言(私聊请求、经后端发的私聊消息、收件箱里的信)。**不用管理 API
  冒充**,而是用后端自己签的 JWT 正常登录一次 —— 登录凭据的签发者本来就是后端,这条路没有
  额外权力,Synapse 照样按房间的 power level 判它能不能发。所以被节流的私聊请求要先把发起方
  临时提到 50 级(它平时 0 级,Synapse 拒绝 `user_level (0) < send_level (50)`,2026-09-18
  对真 Synapse v1.161 实测),发完降回 0;提权窗口由 `apps/chat/grant.py` 的一次性凭据挡住。

**启动自举**:服务账号用 `registration_shared_secret` 注册成 admin 一次
(`/_synapse/admin/v1/register`),之后一律 JWT 登录。所以除了 compose 里的两个密钥,
运维不需要手工建任何账号。access token 存 Django 缓存(生产是 Redis,多进程共用一张)。

密码从不在这条路径上出现:注册时那一次是随机的、用完即弃,此后没有任何地方需要它
(homeserver 模板里 `password_config.enabled: false`)。
"""
import hashlib
import hmac
import logging
import secrets
import time
import uuid
from urllib.parse import quote

import jwt
import requests
from django.conf import settings
from django.utils.module_loading import import_string

from apps.core import outbound
from apps.core.cache import data_cache as cache  # a pure cache: may be flushed (apps/core/cache.py)

logger = logging.getLogger(__name__)

#: 一次请求最多等多久。Synapse 建房会写好几条事件,比读慢。
TIMEOUT = (5, 20)
#: access token 在 Synapse 里不过期;缓存只是为了少一次登录往返,过期了重新登录即可。
TOKEN_CACHE_SECONDS = 3600
ADMIN_TOKEN_KEY = "chat:matrix:admin_token"
#: 房间 power level 的 `events` 表:只有这一项,其余事件按 `events_default` / `state_default`。
#: 撤回要 100(审计 2026-11-11 A2-02):Matrix 撤回**自己**的事件只看这一项,`redact: 100` 只管撤别人的;
#: 落到 `events_default` 50 时,能说话的灵魂可用自己的令牌把写给殿司 / 对方的信撤空,而正文不落我们的库。
#: 服务账号是 100,仍可撤回。建房(`services._power_levels`)与每次同步(`set_user_levels`)都写它。
ROOM_EVENT_LEVELS = {"m.room.redaction": 100}


class MatrixError(Exception):
    """Synapse 拒绝了,或者根本没答。`errcode` 是 Matrix 的 M_* 码(连不上时为空)。"""

    def __init__(self, message, *, errcode="", status=0):
        super().__init__(message)
        self.errcode = errcode
        self.status = status


class MatrixNotConfiguredError(MatrixError):
    """聊天没打开或缺密钥。视图把它答成 503,而不是 500 —— 这不是故障,是没部署。"""


def login_jwt(localpart, *, ttl=None):
    """给 `localpart` 签一张 Synapse 认的登录凭据。

    这是 **App 拿到的那张**,也是后端自己代发消息时用的那张。有效期短到只够一次登录
    往返:它等价于该灵魂的聊天身份,转手给别人就是转手了账号。
    """
    now = int(time.time())
    return jwt.encode(
        {
            "sub": localpart,
            "iss": "soulledger",
            "aud": "synapse",
            "iat": now,
            "exp": now + (ttl if ttl is not None else settings.MATRIX_LOGIN_TOKEN_TTL_SECONDS),
        },
        settings.MATRIX_JWT_SECRET,
        algorithm="HS256",
    )


class SynapseClient:
    """真实实现。测试走 `settings.MATRIX_CLIENT` 换成假的,于是单元测试一条 HTTP 都不发。"""

    def __init__(self):
        missing = [
            name for name in (
                "MATRIX_INTERNAL_URL", "MATRIX_PUBLIC_BASEURL", "MATRIX_SERVER_NAME",
                "MATRIX_JWT_SECRET", "MATRIX_REGISTRATION_SHARED_SECRET", "MATRIX_USER_SALT",
            ) if not getattr(settings, name, "")
        ]
        if missing:
            raise MatrixNotConfiguredError(f"聊天未配置:缺 {', '.join(missing)}")
        self.base = settings.MATRIX_INTERNAL_URL.rstrip("/")
        self.server_name = settings.MATRIX_SERVER_NAME
        self.service_user = f"@{settings.MATRIX_SERVICE_LOCALPART}:{self.server_name}"
        self._session = requests.Session()

    # ── 底层 ──────────────────────────────────────────────────────────────

    def _request(self, method, path, *, token=None, json=None, params=None):
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        try:
            with outbound.watched("matrix") as call:
                response = self._session.request(
                    method, f"{self.base}{path}", headers=headers, json=json, params=params, timeout=TIMEOUT
                )
                call.status = response.status_code
        except requests.RequestException as exc:
            raise MatrixError(f"Synapse 无法访问:{type(exc).__name__}") from exc
        if response.status_code >= 400:
            try:
                body = response.json()
            except ValueError:
                body = {}
            raise MatrixError(
                body.get("error", response.text[:200]),
                errcode=body.get("errcode", ""),
                status=response.status_code,
            )
        return response.json() if response.content else {}

    def _token_for(self, localpart):
        key = f"chat:matrix:token:{localpart}"
        token = cache.get(key)
        if token:
            return token
        data = self._request(
            "POST", "/_matrix/client/v3/login",
            json={"type": "org.matrix.login.jwt", "token": login_jwt(localpart, ttl=60)},
        )
        cache.set(key, data["access_token"], TOKEN_CACHE_SECONDS)
        return data["access_token"]

    def _admin_token(self):
        token = cache.get(ADMIN_TOKEN_KEY)
        if token:
            return token
        localpart = settings.MATRIX_SERVICE_LOCALPART
        try:
            nonce = self._request("GET", "/_synapse/admin/v1/register")["nonce"]
            password = secrets.token_urlsafe(32)
            mac = hmac.new(
                settings.MATRIX_REGISTRATION_SHARED_SECRET.encode(),
                b"\x00".join([nonce.encode(), localpart.encode(), password.encode(), b"admin"]),
                hashlib.sha1,
            ).hexdigest()
            data = self._request("POST", "/_synapse/admin/v1/register", json={
                "nonce": nonce, "username": localpart, "password": password,
                "admin": True, "mac": mac,
            })
            token = data["access_token"]
        except MatrixError as exc:
            # 已经建过了 —— 正常路径,不是错误。此后走 JWT 登录。
            if exc.errcode not in ("M_USER_IN_USE", "M_EXCLUSIVE"):
                raise
            token = self._token_for(localpart)
        cache.set(ADMIN_TOKEN_KEY, token, TOKEN_CACHE_SECONDS)
        return token

    def _admin(self, method, path, **kwargs):
        return self._request(method, path, token=self._admin_token(), **kwargs)

    def setup_service_account(self):
        """首次部署(`manage.py setup_matrix`):注册服务账号(已有则登录),并免除它的限速 ——
        它替所有灵魂建房、改 power level、转发,量随灵魂数增长。幂等,重跑无害。"""
        self._admin_token()
        self._admin("POST", f"/_synapse/admin/v1/users/{self.service_user}/override_ratelimit",
                    json={"messages_per_second": 0, "burst_count": 0})
        return self.service_user

    # ── 用户 ──────────────────────────────────────────────────────────────

    def user_id(self, localpart):
        return f"@{localpart}:{self.server_name}"

    def ensure_user(self, localpart, displayname):
        """幂等。已存在就只更新显示名并确保未停用。"""
        self._admin("PUT", f"/_synapse/admin/v2/users/{self.user_id(localpart)}",
                    json={"displayname": displayname, "deactivated": False})
        return self.user_id(localpart)

    def deactivate_user(self, localpart):
        """停用并踢出所有房间。`erase: false` —— 历史留给审核,不抹掉别人的会话。

        Synapse 的 deactivate 本身就会让该用户离开所有房间,所以「踢出房间」不是
        另一步:它是这一步的一部分(集成测试断言了这件事)。
        """
        self._admin("POST", f"/_synapse/admin/v1/deactivate/{self.user_id(localpart)}",
                    json={"erase": False})

    def logout_user(self, localpart):
        """删掉该用户的全部设备:它的每一张 access token 当场失效(包括后端代发缓存的那张,一并清掉缓存)。"""
        user_id = self.user_id(localpart)
        devices = self._admin("GET", f"/_synapse/admin/v2/users/{user_id}/devices").get("devices", [])
        if devices:
            self._admin("POST", f"/_synapse/admin/v2/users/{user_id}/delete_devices",
                        json={"devices": [d["device_id"] for d in devices]})
        cache.delete(f"chat:matrix:token:{localpart}")

    # ── 房间 ──────────────────────────────────────────────────────────────

    def create_room(self, *, name, power_levels):
        data = self._admin("POST", "/_matrix/client/v3/createRoom", json={
            "name": name,
            "preset": "private_chat",
            "visibility": "private",
            "power_level_content_override": power_levels,
            # 不带 initial invite:成员由 force_join 直接加进来(见 services.py)。
            "creation_content": {"m.federate": False},
        })
        return data["room_id"]

    def force_join(self, room_id, user_id):
        self._admin("POST", f"/_synapse/admin/v1/join/{room_id}", json={"user_id": user_id})

    def set_user_levels(self, room_id, levels):
        """把 `levels`({mxid: 级别})写进房间的 power level,顺带补上 `ROOM_EVENT_LEVELS`。**没变就不写** ——
        每次写都是一条状态事件,会出现在双方的时间线上。返回是否写了。

        补 `ROOM_EVENT_LEVELS` 是为了建房早于这条规则的旧房间:每天的 `chat.sync_all_rooms` 经这里把它们
        一并改掉,不需要另一条迁移路径。

        先 GET 后 PUT,PUT 的是整张表:调用方要持有这个会话的行锁(`services.sync_levels` 与发送路径),
        否则两个写入者会互相盖掉对方改的那一项。"""
        path = f"/_matrix/client/v3/rooms/{room_id}/state/m.room.power_levels"
        content = self._admin("GET", path)
        users = content.setdefault("users", {})
        events = content.setdefault("events", {})
        if (all(users.get(mxid, content.get("users_default", 0)) == level for mxid, level in levels.items())
                and all(events.get(kind) == level for kind, level in ROOM_EVENT_LEVELS.items())):
            return False
        users.update(levels)
        events.update(ROOM_EVENT_LEVELS)
        self._admin("PUT", path, json=content)
        return True

    def set_room_throttle(self, room_id, initiator):
        """`io.soulledger.throttle` 状态事件:`initiator` 为 mxid 时 Synapse 模块只放行它带凭据的
        那一条消息;为 None 时写空内容,解除。"""
        self._admin("PUT", f"/_matrix/client/v3/rooms/{room_id}/state/io.soulledger.throttle",
                    json={"initiator": initiator} if initiator else {})

    def send_message(self, room_id, body, *, as_localpart, extra=None, txn_id=None):
        """`txn_id`:同一次发送的重试要传同一个(`services._txn`)。Synapse 按(房间、发送者、设备、事务号)去重,
        重试拿回第一次的 event_id —— 响应超时的那条其实已经存下了。不传就是一条全新的消息。

        ponytail: Synapse 的去重跟 access token 所属的设备走,而每次 JWT 登录是一个新设备;token 缓存到期
        (`TOKEN_CACHE_SECONDS`)之后的重试去不了重。要跨过去就固定登录时的 `device_id`,但那会让旧 token 失效。"""
        token = self._token_for(as_localpart)
        content = {"msgtype": "m.text", "body": body, **(extra or {})}
        data = self._request(
            "PUT", f"/_matrix/client/v3/rooms/{room_id}/send/m.room.message/{txn_id or uuid.uuid4().hex}",
            token=token, json=content,
        )
        return data["event_id"]

    @staticmethod
    def _row(event):
        return {
            "event_id": event["event_id"],
            "sender": event["sender"],
            "body": event.get("content", {}).get("body", ""),
            "officer": event.get("content", {}).get("io.soulledger.officer", ""),
            "officer_title": event.get("content", {}).get("io.soulledger.officer_title", ""),
            "txn_id": event.get("content", {}).get("io.soulledger.txn"),
            "image": event.get("content", {}).get("io.soulledger.image"),
            "timestamp": event["origin_server_ts"],
        }

    def recent_messages(self, room_id, *, limit=50):
        """最近的消息,新的在前。官员收件箱读的就是这条;判断「对方回过话没有」也是。"""
        data = self._admin("GET", f"/_matrix/client/v3/rooms/{room_id}/messages",
                           params={"dir": "b", "limit": limit})
        return [self._row(event) for event in data.get("chunk", []) if event.get("type") == "m.room.message"]

    def messages_before(self, room_id, event_id, *, limit=50):
        """`event_id` 之前(更早)的一页消息,新的在前 —— 官员收件箱的「更早」。先用 `/context` 拿到这条之前的
        分页令牌,再从那里往回翻一页。这条事件不在房间里(Synapse 404)就抛 MatrixError,与读不到同样处理。"""
        ctx = self._admin("GET", f"/_matrix/client/v3/rooms/{room_id}/context/{quote(event_id, safe='')}",
                          params={"limit": 0})
        token = ctx.get("start")
        if not token:
            return []
        data = self._admin("GET", f"/_matrix/client/v3/rooms/{room_id}/messages",
                           params={"dir": "b", "limit": limit, "from": token})
        return [self._row(event) for event in data.get("chunk", []) if event.get("type") == "m.room.message"]

    def history(self, room_id, *, page=100, max_pages=500):
        """整个房间的消息,**旧的在前**(「导出我的资料」读书信用)。按 `end` 令牌往回翻,翻到没有为止;
        `max_pages` 是防一个坏房间让任务永远翻下去的上限,到了就停(得到的是最近的那些)。"""
        rows, token = [], None
        for _ in range(max_pages):
            params = {"dir": "b", "limit": page, **({"from": token} if token else {})}
            data = self._admin("GET", f"/_matrix/client/v3/rooms/{room_id}/messages", params=params)
            chunk = data.get("chunk", [])
            rows.extend(self._row(e) for e in chunk if e.get("type") == "m.room.message")
            token = data.get("end")
            if not chunk or not token:
                break
        return rows[::-1]


def get_client():
    """`settings.MATRIX_CLIENT` 指向的实现。关掉聊天时抛 `MatrixNotConfiguredError`。"""
    if not settings.MATRIX_ENABLED:
        raise MatrixNotConfiguredError("聊天未启用(MATRIX_ENABLED)。")
    return import_string(settings.MATRIX_CLIENT)()
