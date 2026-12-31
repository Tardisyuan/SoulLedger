"""灵魂端看到的受刑计划(App「我的受刑」1a / 1c):`GET /api/v1/me/sentence-plan/`。

**九档节点状态合并成灵魂看的五档**(画布 1a 合并表):

    PENDING · DISPATCHING → pending    调拨中灵魂还在原地,对它什么也没开始
    ACTIVE                → active
    WAITING               → waiting    刑满暂留,必须单独
    COMPLETED · ABORTED   → done       手动结束对灵魂同样是「这一站结束了」
    ETERNAL               → eternal
    REMOVED               → (整条不出现)已减项不再属于计划
    CANCELLED             → pardoned   随计划撤销 = 赦免:划掉但保留

计划整体六种状态(1c)见 `plan_state`;没有计划是第七种 `none`(空态)。

只出去白名单里的东西(Q10:全部节点与各自处置,不含理由、判官、请求)—— 节点的 reason、
disposition / dispatch / request 的 id、计划的 cancel_reason 都不在这里。
"""
from calendar import monthrange
from datetime import date

from apps.core.dates import hall_today
from apps.disposition.expiry import effective_term_start, term_end
from apps.disposition.models import Disposition
from apps.sentence_plan.models import SentenceNodeStatus, SentencePlan, SentencePlanStatus

#: 节点状态 → 灵魂看的状态。不在表里的(REMOVED)不出去。
SOUL_STATUS = {
    SentenceNodeStatus.PENDING: "pending",
    SentenceNodeStatus.DISPATCHING: "pending",
    SentenceNodeStatus.ACTIVE: "active",
    SentenceNodeStatus.WAITING: "waiting",
    SentenceNodeStatus.COMPLETED: "done",
    SentenceNodeStatus.ABORTED: "done",
    SentenceNodeStatus.ETERNAL: "eternal",
    SentenceNodeStatus.CANCELLED: "pardoned",
}
STATION_STATUSES = ("pending", "active", "waiting", "done", "eternal", "pardoned")
#: none 无计划;serving 受刑中;between 下一站尚未开始;waiting 刑满暂留;eternal 永久;
#: pardoned 已撤销(赦免);completed 全部服完。
PLAN_STATES = ("none", "serving", "between", "waiting", "eternal", "pardoned", "completed")


def plan_state(plan, statuses):
    """1c 的六种整体状态。永久压过一切(整屏改写为定局);其次看计划终态,再看节点。"""
    if plan is None:
        return "none"
    if "eternal" in statuses:
        return "eternal"
    if plan.status == SentencePlanStatus.CANCELLED:
        return "pardoned"
    if plan.status == SentencePlanStatus.COMPLETED:
        return "completed"
    if "waiting" in statuses:
        return "waiting"
    if "active" in statuses:
        return "serving"
    return "between"


#: 希腊走千年的两处:至福岛与塔尔塔罗斯同为一千年(Rep. 615a;docs/02 §4.3;`disposition/default_terms.py`
#: 两处都给 1000)。此前只认塔尔塔罗斯(审计 2026-11-13 GR-2)。阿斯福得草原不设刑期,不在内。
#: 前端 `frontend/src/lib/underworldMap.ts` 的 `GREEK_THOUSAND_YEARS_REALMS` 同一张表。
GREEK_THOUSAND_YEARS_REALMS = frozenset({"GR_ISLES_OF_THE_BLESSED", "GR_TARTARUS"})


def thousand_years_run(soul, node, status):
    """希腊:至福岛或(可医者的)塔尔塔罗斯那一千年已过几年 —— 与官员端账本的 SENTENCE 读数 `elapsed_years` 同一个数
    (`LedgerService._term_start_for` 取最近一份处置的 `term_start_*`,`sentence_elapsed_years` 量到今天)。
    不可医(永罚,`is_eternal`)、不在这两处、这一站没在受 / 暂留、刑期起点没登记:None。
    灵魂端地图据此点亮千年格并写「第 n 年」(用户 2026-11-07)。"""
    from apps.ledger.readings import sentence_elapsed_years
    from apps.ledger.services import LedgerService

    if node.realm_code not in GREEK_THOUSAND_YEARS_REALMS or node.is_eternal or status not in ("active", "waiting"):
        return None
    return sentence_elapsed_years(LedgerService._term_start_for(soul))


def _as_date(year, month, day, *, last=False):
    """接口给的是一个日期:缺的月日,起算取那段的第一天,期满取最后一天(与 `term_has_ended` 一致)。
    公元前、或 9999 年以后的写不成日期,为 None。"""
    if not 1 <= year <= 9999:
        return None
    if month is None:
        month, day = (12, 31) if last else (1, 1)
    return date(year, month, day or (monthrange(year, month)[1] if last else 1))


def _dates(n, node, status, disposition, hall):
    """`(started_on, ends_on)`。已结束的站:开始与实际结束那天。在受 / 暂留的站读那份处置的起算日与期满日 ——
    与官员端 `term_start` / `term_end` 同一个算法,失踪顺延的天数也在里面(走查 2027-01-01 中 20;此前自己拿
    「这一站开始那天 + 刑期」另算了一份)。日子按那一站所在殿的时区(没有处置的按灵魂此刻的殿,`hall`)。还没执行的,第一站的刑期从死亡日起算,执行时才定,不给期满日。"""
    hall = disposition.tenant if disposition is not None else hall
    began = hall_today(hall, node.activated_at) if node.activated_at else None
    if status == "done":
        return began, hall_today(hall, node.completed_at) if node.completed_at else None
    if status not in ("active", "waiting") or disposition is None:
        return began, None
    start = effective_term_start(
        (disposition.term_start_year, disposition.term_start_month, disposition.term_start_day), disposition.executed_at)
    if start is None and n > 1 and began:
        start = (began.year, began.month, began.day)
    end = None if start is None or disposition.is_eternal else term_end(
        start, disposition.sentence_years, disposition.lost_days)
    return (start and _as_date(*start)) or began, end and _as_date(*end, last=True)


def origin_greek_account(plan):
    """希腊的案子按哪篇文书判的(`Judgment.greek_account`,D8):界面据此选《理想国》那套词(「天上千年」,
    第十二批 GR 9)。读生成计划的那份结案审判;非希腊、没有计划或原审判、没选文书,都是空串。"""
    from apps.judgment.models import Judgment

    if plan is None or not plan.origin_judgment_id or getattr(plan.tenant, "civilization", None) != "GREEK":
        return ""
    return Judgment.objects.filter(pk=plan.origin_judgment_id).values_list("greek_account", flat=True).first() or ""


def soul_plan(account):
    """本人本世(`account.cycle`)最新那份计划 —— 与转生资格(`rebirth.eligibility`)读的是同一份。"""
    from apps.ledger.constants import REBIRTH_CAPABLE_CIVILIZATIONS
    from apps.realms.models import realm_by_code
    from apps.souls.models import UNKNOWN_CIVILIZATION

    soul = account.soul
    plan = (
        SentencePlan.all_objects.filter(soul_id=soul.pk, cycle=account.cycle, is_deleted=False)
        .order_by("-create_time").first()
    )
    nodes = [] if plan is None else [
        n for n in plan.nodes.filter(is_deleted=False).order_by("order") if n.status in SOUL_STATUS
    ]
    realms = {(n.tenant_code, n.realm_code): realm_by_code(n.realm_code, tenant_code=n.tenant_code) for n in nodes}
    from apps.tenants.models import Tenant

    civs = {t.code: t.civilization for t in Tenant.objects.filter(code__in={n.tenant_code for n in nodes})}
    # 外地那一站的处置在那个殿的库里:灵魂的读请求本来就查全部分库。
    dispositions = Disposition.objects.in_bulk([n.disposition_id for n in nodes if n.disposition_id])
    stations = []
    for n, node in enumerate(nodes, start=1):
        status = SOUL_STATUS[node.status]
        disposition = dispositions.get(node.disposition_id)
        started_on, ends_on = _dates(n, node, status, disposition, soul.tenant)
        stations.append({
            "id": node.pk, "n": n, "status": status, "is_home": node.is_home,
            "civilization": civs.get(node.tenant_code, UNKNOWN_CIVILIZATION),
            "realm": realms.get((node.tenant_code, node.realm_code)),
            # 没写刑期的站,处置上已填了界域的默认刑期。
            "sentence_years": disposition.sentence_years if disposition else node.sentence_years,
            "is_eternal": node.is_eternal,
            "started_on": started_on, "ends_on": ends_on,
            "elapsed_years": thousand_years_run(soul, node, status),
        })
    statuses = {s["status"] for s in stations}
    return {
        "state": plan_state(plan, statuses),
        "greek_account": origin_greek_account(plan),
        # 永久刑期 = 不转生(与 `SentencePlanService._complete` 同一条:还有 ETERNAL 节点就不开放)。
        "rebirth_open": soul.home_civilization in REBIRTH_CAPABLE_CIVILIZATIONS and "eternal" not in statuses,
        "stations": stations,
    }


__all__ = ["PLAN_STATES", "SOUL_STATUS", "STATION_STATUSES", "plan_state", "soul_plan", "thousand_years_run"]
