"""城隍初审(2026-10-24 用户决定,只在地府):登记与拘拿的前站。`Judgment.city_god*` 只在这里写。

流程
* 收案:`Soul.die` 开审判时问 `initial_fields`,按灵魂的出身地(`origin_location`)交给本殿匹配的城隍,
  状态 PENDING;没有匹配就交本殿的兜底城隍(`is_default`);连兜底也没有就**不许开案**(用户 2026-10-29,
  `NoCityGodError` 409 `no_city_god`):死亡登记、手开审判(`POST /judgment/` 给在世的灵魂)、勾魂交接、死亡同步与
  土地公登记一律拒绝,整笔回滚(`Soul.opening_fields` 里抛,调用方的事务一起撤)。别的文明不经城隍。
* 初审:分在这位城隍名下的官员(或持 `judgment.assign` 的殿管理员)
  - 解送(SENT_ON,批语可空):案子进十殿的队列,此后照常认领、结案。横死的仍按 `held_until` 押在枉死城。
  - 退回补正(RETURNED,批语必填):缺资料,案子留在城隍处;通知本殿管理员。补好之后管理员点「已补正」
    (`resubmit`)送回 PENDING、通知名下官员;没送回之前不能解送(409 `correction_pending`)。
  - 改交(管理员):出身地写错、分错了城隍时,改交另一位,状态回到 PENDING。
* PENDING / RETURNED 时十殿不能认领、改派、暂缓、结案(`claims._assert_pending` / `lock_for_conclude` 409
  `at_city_god`),十殿的队列(`views.PENDING`)也不列它。

匹配:城隍的每个地名与出身地按「包含」比(不分大小写);命中多个时取**在出身地里结束得最靠后**的那个,
再取更长的 —— 中文地址从大到小写(「浙江省杭州市临安县」),最后命中的就是最小的一级(县城隍先于府、省)。
同一殿里一个地名只能属于一位城隍(序列化器校验),所以不会有平局。

事件写在同一事务里(CLAUDE.md 事件日志一节);通知在提交之后发。拒绝一律 `CityGodRefusedError`,
与认领同一形状(`code`、`status`、`as_payload`),在任何写入之前抛出。
"""
from django.db import transaction
from django.utils import timezone
from rest_framework.exceptions import APIException

from apps.core.shard_reads import control_m2m
from apps.judgment.claims import ClaimRefusedError
from apps.judgment.models import AT_CITY_GOD, CityGod, CityGodStatus, Judgment
from apps.notifications.models import UserNotification


class CityGodRefusedError(ClaimRefusedError):
    """初审此刻不接受这个动作。"""


class NoCityGodError(CityGodRefusedError, APIException):
    """本殿没有能收这件案子的城隍(没有匹配、也没有兜底),地府不许开案(用户 2026-10-29)。

    也是 `APIException`:`Soul.die` 的调用方很多(死亡登记、勾魂交接、手开审判……),各个视图不必各接一遍,
    DRF 自己答 409 problem `no_city_god`。在任何调用方的事务里抛出,整笔回滚。"""

    status_code = 409

    def __init__(self):
        message = ("No city god of this hall can take the case: set a default city god under City gods first")
        CityGodRefusedError.__init__(self, message, "no_city_god")
        self.detail = {"code": "no_city_god", "detail": message}

    def __str__(self):
        return self.detail["detail"]  # not the repr of the dict (a failed registration keeps this text)


# ── 收案 ────────────────────────────────────────────────────────────────


def _best(gods, location):
    """(城隍, 命中的那个地名):在出身地里结束得最靠后的,再取更长的;一个都没命中是 (None, None)。"""
    place = (location or "").strip().casefold()
    best, best_region, best_key = None, None, None
    for god in gods:
        for region in god.regions or ():
            needle = str(region).strip().casefold()
            at = place.rfind(needle) if needle else -1
            if at < 0:
                continue
            key = (at + len(needle), len(needle))
            if best_key is None or key > best_key:
                best, best_region, best_key = god, str(region).strip(), key
    return best, best_region


def match(tenant_id, location):
    """出身地 `location` 归本殿哪位城隍;都不匹配时是兜底城隍;本殿没有兜底时是 None。"""
    gods = list(CityGod.objects.filter(tenant_id=tenant_id).order_by("name"))
    best, _ = _best(gods, location)
    return best or next((god for god in gods if god.is_default), None)


def matched_region(judgment):
    """决定归属的那个地名(按这件案子现在的城隍算):兜底收的、改交到没写中的城隍时为 None。
    界面据此把出身地里的那一段标出来(第五十三批「要你们确认」1)。"""
    if judgment.city_god_id is None:
        return None
    return _best([judgment.city_god], judgment.soul.origin_location)[1]


def covers(god, *places) -> bool:
    """这位城隍 / 土地公管的地名写在 `places` 的哪一处里没有(与分案同一种比法);没写管辖地的一处都不管。"""
    return any(_best([god], place)[0] is not None for place in places)


def applies(civilization) -> bool:
    """只有地府的案子先经城隍。"""
    from apps.souls.models import Civilization

    return civilization == Civilization.CHINESE


def initial_fields(soul) -> dict:
    """`Soul.die` 开审判时一并写下的列:地府的灵魂交给匹配的城隍;其余返回空(没有初审这一站)。"""
    if not applies(soul.civilization):
        return {}
    god = match(soul.tenant_id, soul.origin_location)
    if god is None:
        return {}
    return {"city_god": god, "city_god_status": CityGodStatus.PENDING}


def received(judgment, transferred_from=None, transferred_from_name="", corrected_by=None) -> None:
    """记一笔 CITY_GOD_RECEIVED(在调用方的事务里),提交后通知这位城隍名下的官员;名下没有官员时通知本殿管理员
    (只有他们能办,2026-10-24 用户决定)。`corrected_by`:补正过又送回来的(`resubmit`),不再通知补正的那个人自己。
    没交城隍的不做事。"""
    if judgment.city_god_id is None or judgment.city_god_status != CityGodStatus.PENDING:
        return
    if corrected_by is not None:
        _event(judgment, "CITY_GOD_RECEIVED", corrected=True)
        _notify_after_commit([pk for pk in _receivers(judgment) if pk != corrected_by.pk], "CITY_GOD_CASE_RECEIVED",
                             judgment, city_god=judgment.city_god.name, kind="city_god_case_corrected",
                             by=corrected_by.display_name or corrected_by.username)
        return
    extra = ({"transferred_from": str(transferred_from), "transferred_from_name": transferred_from_name}
             if transferred_from else {})
    _event(judgment, "CITY_GOD_RECEIVED", **extra)
    _notify_after_commit(_receivers(judgment), "CITY_GOD_CASE_RECEIVED", judgment, city_god=judgment.city_god.name)


def _receivers(judgment) -> list:
    """收案的人:这位城隍名下的在职官员,一个都没有时是本殿管理员。"""
    officers = list(control_m2m(judgment.city_god, "officers").filter(is_active=True).values_list("pk", flat=True))
    return officers or _hall_admins(judgment.tenant_id)


# ── 初审 ────────────────────────────────────────────────────────────────


def may_act(user, judgment, execute="city_god.execute", manage="city_god.manage") -> bool:
    """持 `execute`,且是分在这位城隍名下的官员或持 `manage` 的人(殿管理员、殿主)。

    `execute` 是接口自己的码:解送 / 退回(`city_god_views`)是 `city_god.execute`,枉死审核(`wangsi_views`)
    传 `wangsi.execute` / `wangsi.manage`(用户 2026-10-29 第 3 条拆码;此前两处都是 judgment.execute / assign)。
    此前这里不看它,名下官员不持 execute 时 `can_act` 为真、按钮可点、接口 403(rbac-web L-4)。
    """
    from apps.perm.checker import check_permission

    if judgment.city_god_id is None or not check_permission(user, execute):
        return False
    if check_permission(user, manage):
        return True
    return control_m2m(judgment.city_god, "officers").filter(pk=user.pk).exists()


def _lock(pk) -> Judgment:
    return Judgment.all_objects.select_for_update(of=("self",)).get(pk=pk)


def _assert_at_city_god(judgment, *statuses) -> None:
    if not judgment.is_open:
        raise CityGodRefusedError("This judgment is no longer pending.", "not_pending")
    if judgment.city_god_status not in statuses:
        raise CityGodRefusedError(
            f"This case is not awaiting the city god ({judgment.city_god_status or 'no preliminary review'}).",
            "not_at_city_god", city_god_status=judgment.city_god_status,
        )


def _assert_may_act(user, judgment) -> None:
    if not may_act(user, judgment):
        raise CityGodRefusedError(
            "Only officers assigned to this city god, or a hall administrator, can review its cases.",
            "not_city_god_officer", status=403, city_god=str(judgment.city_god_id),
        )


def _save(judgment, *fields) -> None:
    judgment.save(update_fields=fields)  # version / update_user / update_time: AuditUserFields.save


def send_on(pk, user, note: str = "", *, delivering=False) -> Judgment:
    """解送:案子进十殿的队列。退回补正的要先补好送回(`resubmit`)才能解送。`delivering`:枉死申诉属实、超度免审
    (`wangsi.decide_grievance`),案子不再往下审,不等补正。"""
    with transaction.atomic():
        judgment = _lock(pk)
        _assert_at_city_god(judgment, *AT_CITY_GOD)
        _assert_may_act(user, judgment)
        if judgment.city_god_status == CityGodStatus.RETURNED:
            if not delivering:
                raise CityGodRefusedError("This case was returned for correction and has not been resubmitted yet.",
                                          "correction_pending")
            _correction_settled(judgment)
        judgment.city_god_status = CityGodStatus.SENT_ON
        judgment.city_god_note = note
        judgment.sent_on_at = timezone.now()
        judgment.sent_on_by = user
        _save(judgment, "city_god_status", "city_god_note", "sent_on_at", "sent_on_by")
        _event(judgment, "CITY_GOD_SENT_ON")
    return judgment


def return_case(pk, user, note: str) -> Judgment:
    """退回补正:缺资料,案子留在城隍处。已经退回的再退 → 409 `not_at_city_god`。"""
    with transaction.atomic():
        judgment = _lock(pk)
        _assert_at_city_god(judgment, CityGodStatus.PENDING)
        _assert_may_act(user, judgment)
        judgment.city_god_status = CityGodStatus.RETURNED
        judgment.city_god_note = note
        _save(judgment, "city_god_status", "city_god_note")
        _event(judgment, "CITY_GOD_RETURNED")
        _notify_after_commit(_hall_admins(judgment.tenant_id, exclude=user.pk), "CITY_GOD_CASE_RETURNED", judgment,
                             city_god=judgment.city_god.name, by=user.display_name or user.username, reason=note)
    return judgment


def resubmit(pk, user) -> Judgment:
    """已补正(视图要 `city_god.manage`):退回的案子资料补好了,送回待初审,通知名下官员。只有 RETURNED 的能送回。
    退回的批语留着:名下官员据它核对补的是不是那几样。"""
    with transaction.atomic():
        judgment = _lock(pk)
        _assert_at_city_god(judgment, CityGodStatus.RETURNED)
        judgment.city_god_status = CityGodStatus.PENDING
        _save(judgment, "city_god_status")
        _correction_settled(judgment)
        received(judgment, corrected_by=user)
    return judgment


def transfer(pk, user, target: CityGod) -> Judgment:
    """改交另一位城隍(视图要 `judgment.assign`)。目标必须是同一殿、未删除的城隍。"""
    with transaction.atomic():
        judgment = _lock(pk)
        _assert_at_city_god(judgment, *AT_CITY_GOD)
        if target is None or target.is_deleted or target.tenant_id != judgment.tenant_id:
            raise CityGodRefusedError("No such city god in this case's hall.", "invalid_city_god", status=400)
        if target.pk == judgment.city_god_id:
            return judgment
        previous, previous_name = judgment.city_god_id, judgment.city_god.name
        judgment.city_god = target
        judgment.city_god_status = CityGodStatus.PENDING
        _save(judgment, "city_god", "city_god_status")
        _correction_settled(judgment)
        received(judgment, transferred_from=previous, transferred_from_name=previous_name)
    return judgment


# ── 事件与通知 ──────────────────────────────────────────────────────────


def _event(judgment, event_type, **extra) -> None:
    """记在灵魂的时间线上。不带批语与经办官员(与申诉的事件一样不说是谁)。"""
    from apps.events.services import EventService

    EventService.log(judgment.soul, event_type, {
        "judgment_id": str(judgment.pk), "case_number": judgment.case_number,
        "city_god_id": str(judgment.city_god_id), "city_god_name": judgment.city_god.name,
        "status": judgment.city_god_status, **extra,
    })


def _hall_admins(tenant_id, exclude=None, codename="city_god.manage") -> list:
    """本殿在职、持 `codename` 的官员(含兼任角色;默认 ADMIN);本殿一个都没有时退到全局 ADMIN(与「请管理员改派」
    同一条退路)。按码选人,不按角色名(用户 2026-11-07:此前写死 ADMIN 与殿主 MODERATOR,而巡察只管朋友圈审核、
    打不开这些通知指向的案子)。城隍收案 / 退回与枉死申诉问 `city_god.manage` / `wangsi.manage`(改交、替别人办),
    审批超时问 `workflow.update`(殿管理员,同 `workflow.segments.HALL_ADMIN_CODENAME`)。"""
    from apps.perm.checker import holders_or_hall_less_admins

    return [u.pk for u in holders_or_hall_less_admins(tenant_id, codename, exclude=exclude)]


def _correction_settled(judgment) -> None:
    """不用再补正了(送回、改交或超度):管理员那条「需要补正」还没读的标为已读。"""
    judgment_id = str(judgment.pk)
    transaction.on_commit(lambda: UserNotification.objects.filter(
        notification_type="CITY_GOD_CASE_RETURNED", related_id=judgment_id, is_read=False).update(is_read=True))


def _notify_after_commit(user_ids, notification_type, judgment, **params) -> None:
    """两种通知各有自己的类型(个人中心「城隍初审」一类,可关);文案键见 `messages.KIND_BY_TYPE`。"""
    if not user_ids:
        return
    params = {"soul": judgment.soul.name, **params}
    judgment_id = str(judgment.pk)

    def send():
        from apps.authentication.models import User
        from apps.events.services import EventService
        from apps.notifications import messages
        from apps.perm.data_scope import visible_to

        title, body = messages.render(messages.DEFAULT_LOCALE, messages.kind_for(notification_type, params), params)
        cache = {}
        for user in User.objects.filter(pk__in=user_ids, is_active=True):
            # 数据范围(B3b):名下官员是指派人,恒可见;退路里的殿主若看不到这件案子,不收它的灵魂名。
            if not visible_to(user, judgment, cache):
                continue
            EventService.notify_user(user, title=title, message=body, notification_type=notification_type,
                                     related_resource="judgment", related_id=judgment_id, params=params)

    transaction.on_commit(send)
