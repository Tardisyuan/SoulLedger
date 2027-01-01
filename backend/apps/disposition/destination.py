"""判官结案时亲自选的发落(审判台「戊 · 发落」):目的地与刑期。

不选 = 自动分派,与以前一字不差 —— 这里的东西只在调用方给了
`destination_realm_id` / `term_years` / `eternal` 之一时才被调用。

「这个裁决能去哪些门」不另立一张表。它就是自动分派那几个路由函数
(`D._route_chinese` / `_route_european` / `_route_egyptian` /
`_route_greek`)在裁决固定之后、严重度取遍所有值时能给出的全部答案:裁决决定
去哪一类地方,严重度只在那一类里挑深浅(见 `_route_chinese` 的 docstring)。
所以允许集合是路由函数的像,由 `allowed_realm_codes` 把严重度扫一遍求出来 ——
路由规则改了,这里跟着变,没有第二份要同步。
"""
from functools import cache

from apps.core.problems import Refusal
from apps.disposition.default_terms import is_long_term
from apps.disposition.services import DispositionService as D
from apps.judgment.models import (
    JudgmentKind,
    JudgmentMethod,
    Verdict,
    acquitted_to_rebirth,
    case_civilization,
    hears_again,
)
from apps.realms.models import RETIRED_REALM_CODES, Realm, SoulPathEntry, realm_by_code
from apps.realms.path import held_now
from apps.souls.models import Civilization, Soul

#: 路由函数的严重度输入要扫的范围。
# ponytail: 扫一段整数求像,前提是各路由的分档宽度(十殿 10、九圈 15、埃及阈值 50)
# 都远小于 1000。tests/test_conclude_destination.py 把十殿与九圈的像钉成完整的一套,
# 分档变宽到扫不全时那条会红。
_SEVERITY_SWEEP = range(-1000, 1001)


class DestinationRefusedError(Refusal):
    """结案时选的发落不成立。在结案事务里抛出,裁决与处置随之回滚,什么都没写。"""


def realm_held(realm_id) -> int:
    """How many souls stand in this realm now. One definition, so the capacity editor (`PATCH /realms/{id}/`) and
    the realms page report "full" by the same count the destination picker shows.

    `capacity` is a figure to read, not a gate (2026-12-30): most verdicts have one road (the Field of Reeds is the
    only place a passed Egyptian goes), so a full realm must still take the soul the verdict sends there. A picked
    full realm used to be refused with 409 while the automatic routing put the soul in it."""
    return SoulPathEntry.all_objects.filter(realm_id=realm_id, left_at__isnull=True).count()


@cache
def allowed_realm_codes(civilization, verdict, judgment_method=JudgmentMethod.STANDARD) -> frozenset:
    """这个文明、这个裁决(与审法)下,自动分派可能送去的全部 realm_code。"""

    # 重审与地府判无罪不发落(用户 2026-10-29):没有门可选,结案时给了发落就拒绝(`judgment/services.py`)。
    if hears_again(civilization, verdict) or acquitted_to_rebirth(civilization, verdict):
        return frozenset()
    # soul=None:四个路由函数里只有欧洲的「引用过的最深一圈」读灵魂,None 时它不读,
    # 而那条路能到的圈(第 2-5、7-9 圈),严重度阶梯本来就全部能到。
    routers = {
        Civilization.CHINESE: lambda s: D._route_chinese(None, verdict, s),
        Civilization.EUROPEAN: lambda s: D._route_european(None, verdict, s),
        Civilization.EGYPTIAN: lambda s: D._route_egyptian(None, verdict, judgment_method, s),
        Civilization.GREEK: lambda s: D._route_greek(None, verdict),
    }
    route = routers.get(civilization)
    if route is None:
        return frozenset()
    codes = frozenset(route(s) for s in _SEVERITY_SWEEP)
    if civilization == Civilization.EUROPEAN:
        # 受洗与否是欧洲路由的另一个输入(Limbo,2026-10-27 E-2):两种都扫一遍。
        codes |= {D._route_european(None, verdict, s, unbaptised=True) for s in _SEVERITY_SWEEP}
        # 前庭与七层山也读灵魂(中立者、所犯罪种,2026-10-28),soul=None 的扫描走不到,这里补上它们能到的门。
        # 第六圈只由「否认灵魂不灭」到达,罪量阶梯跳过它(2026-11-13,审计 EU-7),同样要补。
        if verdict == Verdict.FAILED:
            codes |= {D.EU_ANTINFERNO, D.EU_HELL_CIRCLES[D.EU_HERESY_CIRCLE]}
        elif verdict == Verdict.PURGATORY:
            codes |= set(D.EU_PURGATORY_TERRACES.values())
    return codes - {""}


def _tenant_realms(judgment):
    """本案租户、本文明的全部界域,带 `occupancy`(此刻在那里的灵魂数:行程上未离开的一站)。"""
    return (
        Realm.all_objects.filter(
            tenant_id=judgment.tenant_id, civilization=case_civilization(judgment), is_deleted=False,
        )
        .exclude(realm_code__in=RETIRED_REALM_CODES)  # 不再使用的界域不进选单(审查 L)
        .annotate(occupancy=held_now())
        .order_by("order", "tier", "realm_code")
    )


def unmet_fact(soul, realm_code) -> str:
    """The recorded fact a European gate needs and this soul does not have ("" = open), by the same facts
    `D._route_european` sends a soul there on (docs/01 「系统自设」): Limbo takes only the
    unbaptised, heaven none of them (user 2027-01-01: a PASSED unbaptised soul enters Limbo and nowhere else), the
    sixth circle only those who denied immortality and did not repent it, the vestibule only the neutral."""

    unbaptised = soul.baptism in (Soul.Baptism.UNBAPTISED, Soul.Baptism.BEFORE_CHRIST)
    if realm_code == D.EU_HELL_CIRCLES[D.EU_LIMBO_CIRCLE]:
        return "" if unbaptised else "needs_unbaptised"
    if realm_code == D.EU_HEAVEN:
        return "needs_baptised" if unbaptised else ""
    if realm_code == D.EU_HELL_CIRCLES[D.EU_HERESY_CIRCLE]:
        return "" if soul.unrepented_heresy else "needs_denied_immortality"
    if realm_code == D.EU_ANTINFERNO:
        return "" if soul.neutral_in_life else "needs_neutral_life"
    return ""


def destinations_for(judgment, verdict) -> tuple[list, list]:
    """`(可选的目的地, 去不了的)`:合起来是本案租户、本文明的全部界域。

    可选 = 裁决路由得到、且灵魂登记的事实够得上的门(`resolve_placement` 收的就是这一组)。去不了的照样列出、禁用
    并写明原因(第三类 F 组 2.5):`blocked_reason` 空 = 不适用于这个裁决,有值 = 缺哪一项登记(`unmet_fact`)。"""
    codes = allowed_realm_codes(case_civilization(judgment), verdict, judgment.judgment_method)
    options, rest = [], []
    for realm in _tenant_realms(judgment):
        reachable = realm.realm_code in codes
        realm.blocked_reason = unmet_fact(judgment.soul, realm.realm_code) if reachable else ""
        (options if reachable and not realm.blocked_reason else rest).append(realm)
    return options, rest


def heresy_circle(judgment, verdict, reasons):
    """The one door of an original case failed for denying immortality (user 2027-01-01; Inf. X.13-15): the sixth circle,
    or None when that is not this conclusion (or the hall has no such realm)."""
    if (verdict != Verdict.FAILED or "DENIED_IMMORTALITY" not in (reasons or ()) or judgment.kind != JudgmentKind.ORIGINAL
            or not judgment.soul.unrepented_heresy):
        return None
    return realm_by_code(D.EU_HELL_CIRCLES[D.EU_HERESY_CIRCLE], tenant_id=judgment.tenant_id)


def resolve_placement(judgment, verdict, *, realm_id=None, term_years=None, eternal=None, term_reason=""):
    """校验判官选的发落,返回交给 `D.create_from_judgment` 的参数。

    容量不拦(`realm_held`):满了照收,选单上写「已满」。
    刑期超过这扇门默认的 10 倍要写理由(`term_reason`,用户 2027-01-01),理由记在处置上(`term_reason`)与 `DISPOSITION_CREATED` 里。
    `judgment` 是写上本次理由之后的样子(`fail_reasons.as_reasoned`):去处按罪目定,默认年数跟着去处走。
    """

    if judgment.kind != JudgmentKind.ORIGINAL:
        raise DestinationRefusedError(
            "Only an original judgment creates a disposition; destination and term do not apply",
            "destination_not_applicable")
    if eternal and term_years is not None:
        raise DestinationRefusedError("A sentence is either eternal or a term in years, not both",
                                      "term_conflict")
    # 埃及的两个去处都不服刑:芦苇原是永生,第二死是「不再存在」(docs/02 §5.2、03 §五)。
    if term_years is not None and case_civilization(judgment) == Civilization.EGYPTIAN:
        raise DestinationRefusedError("Neither the Field of Reeds nor the second death is served for a term",
                                      "term_not_applicable")

    placement = {}
    if realm_id is not None:
        soul = judgment.soul
        # 本案租户 + 本文明;别的租户的门与不存在的门同一个回答,不透露它存在。
        realm = (
            Realm.all_objects
            .filter(pk=realm_id, tenant_id=judgment.tenant_id,
                    civilization=case_civilization(judgment), is_deleted=False)
            .first()
        )
        if realm is None:
            raise DestinationRefusedError("No such realm in this judgment's tenant", "realm_not_found")
        if realm.realm_code not in allowed_realm_codes(case_civilization(judgment), verdict, judgment.judgment_method):
            raise DestinationRefusedError(
                f"A {verdict} verdict cannot send a soul to {realm.realm_code}", "realm_not_allowed")
        if missing := unmet_fact(soul, realm.realm_code):
            raise DestinationRefusedError(
                f"{realm.realm_code} takes only a soul whose record says so ({missing})", "realm_not_allowed",
                blocked_reason=missing)
        placement["realm"] = realm
        # The automatic answer, kept next to the chosen one for the audit event.
        placement["auto_realm"] = D.route_realm(
            soul, verdict, judgment.judgment_method, judgment=judgment)
    else:
        realm = D.route_realm(judgment.soul, verdict, judgment.judgment_method, judgment=judgment)

    if eternal and (realm is None or not realm.is_eternal):
        raise DestinationRefusedError("This destination cannot hold an eternal sentence",
                                      "eternal_not_allowed")
    if realm is not None and realm.is_eternal and (term_years is not None or eternal is False):
        # 天国、地狱九圈、前庭没有期满的那天(docs/01 §1);此前给了年数就悄悄存成非永恒。
        raise DestinationRefusedError("This destination is eternal and takes no term", "term_not_applicable")
    if term_years is not None:
        placement.update(sentence_years=term_years, is_eternal=False)
        if is_long_term(term_years, realm.realm_code if realm is not None else ""):
            if not (term_reason or "").strip():
                raise DestinationRefusedError("A term over ten times this realm's default needs a written reason",
                                              "long_term_reason_required")
            placement["term_reason"] = term_reason.strip()
    elif eternal is not None:
        placement["is_eternal"] = eternal
    return placement
