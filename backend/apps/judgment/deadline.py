"""审判期限(v4 D10,用户 2026-11-06)。**系统自设,非出典。**

docs/ 里没有审判期限:地府的七七斋期是《十王经》的时间表,项目采的是《玉历》的空间化十殿(docs/11 §3);
埃及的 70 天是开审**之前**的防腐(`held_until`,docs/02_奥西里斯 §1.1);希腊《理想国》616b 的「草地七日」
说的是灵魂在草地停留,不是判官的期限;欧洲的私审判没有天数。所以天数是用户定的系统设定:地府 7、希腊 7、
埃及 12、欧洲 7(`apps/tenants/models.py::DEFAULT_DEADLINE_DAYS`),殿管理员可在殿设置里改
(`Tenant.settings["judgment_deadline_days"]`,与转生冷却天数同一先例)。

* **从「可认领」起算**(`Judgment.claimable_since`,由 `Judgment.save` 经 `refresh_claimable_since` 维护):
  开案那一刻;要城隍初审的,解送那一刻;押在枉死城或在防腐的,`held_until` 那天(殿的时区)0 点;
  提前释放的,释放那一刻。还在城隍处、或永远到不了审判殿(`DUAT_BARRED`)的没有起点,不计期限。
* **待定期间不计**:撤销待定时把这一段加进 `deferred_total`(`claims._apply_undefer`);正在待定的,
  剩余时间停在放进待定的那一刻,也不算过期(v4 `queue.deferred_hint`「仍归本人，不计期限」)。
* 期限不存:`claimable_since + deferred_total + 殿的天数`。殿改了天数,未结的案子当场按新天数算。

* **希腊未葬 / 无渡资、还没渡阿刻戎的不计期限**(`claims.ferry_barred`,用户 2026-12-28):读灵魂此刻的记录,
  不冻在案子上。官员补记「已葬」那一刻起算(`Soul.follow_ferry_passage`)。

ponytail: 等满一百年自己渡河的没有写入经过,起点仍是开案那一刻;要精确就让两个读法都从 `acheron.crosses_on` 起算。
"""
from datetime import datetime, time, timedelta

from django.db.models import DateTimeField, ExpressionWrapper, F, Q
from django.utils import timezone

from apps.core.dates import hall_today, hall_zone
from apps.judgment import confessions
from apps.judgment.claims import ferry_barred, ferry_barred_q
from apps.judgment.models import AT_CITY_GOD, DUAT_BARRED, NOT_CONCLUDED_Q
from apps.tenants.models import Tenant

#: queryset 上的别名:起点加上已结束的待定。过期 = 它早于 `now - 天数`。
DUE_BASE = "deadline_base"


def refresh_claimable_since(judgment, now=None) -> bool:
    """按案子此刻的列重算 `claimable_since`;变了返回 True(调用方把列加进 update_fields)。结案后不再动。"""
    if judgment.is_concluded:
        return False
    now = now or timezone.now()
    if judgment.city_god_status in AT_CITY_GOD or judgment.duat_stage in DUAT_BARRED:
        new = None
    else:
        new = judgment.claimable_since
        if new is None or new > now:  # 第一次可认领,或原定的 held_until 被提前了
            new = now
        if judgment.held_until is not None:
            held = datetime.combine(judgment.held_until, time.min, tzinfo=hall_zone(judgment.tenant))
            new = max(new, held)
    if new == judgment.claimable_since:
        return False
    judgment.claimable_since = new
    return True


def deadline_at(judgment):
    """截止时刻;不计期限(未到可认领、还没渡河、已结案、殿没有天数)是 None。"""
    if judgment.claimable_since is None or judgment.is_concluded or ferry_barred(judgment):
        return None
    days = judgment.tenant.judgment_deadline_days if judgment.tenant_id is not None else None
    if days is None:
        return None
    return judgment.claimable_since + judgment.deferred_total + timedelta(days=days)


def remaining_seconds(judgment, now=None):
    """离截止还有多少秒,过了是负数;正在待定的停在放进待定的那一刻。不计期限是 None。"""
    due = deadline_at(judgment)
    if due is None:
        return None
    return int((due - (judgment.deferred_at or now or timezone.now())).total_seconds())


def is_overdue(judgment, now=None) -> bool:
    left = remaining_seconds(judgment, now)
    return left is not None and left < 0 and judgment.deferred_at is None


def past_term_even_if_deferred(judgment, now=None) -> bool:
    """过了殿的审判期限,待定的时间照算(用户 2027-01-01):原属殿强制召回只问这个。看待定的话,暂居殿把案子放进待定
    (或放进又取出,期限随之后延)就能一直留住灵魂。"""
    due = deadline_at(judgment)
    return due is not None and due - judgment.deferred_total < (now or timezone.now())


#: 灵魂的案子此刻在等什么(`waiting_of`)。前六个是开审之前,`until` 只有枉死城与防腐有;最后三个在殿里。
WAITING_STEPS = ("CITY_GOD", "WANGSI", "EMBALMING", "NAMELESS", "IMPROPER_BURIAL", "FERRY",
                 "DEFERRED", "CONFESSIONS", "HEARING")


def waiting_of(judgment) -> dict | None:
    """灵魂端「在等哪一步、等到哪天、判官的期限」(用户 2027-01-01,4-D9);已结案为 None。
    与官员认领被拒的理由(`claims._assert_not_held`)同一个次序,读的是同几列。"""
    if judgment.is_concluded:
        return None
    until = None
    held = judgment.held_until and judgment.held_until > hall_today(judgment.tenant)
    if judgment.duat_stage in DUAT_BARRED:
        step = str(judgment.duat_stage)
    elif judgment.city_god_status in AT_CITY_GOD and not held:
        step = "CITY_GOD"
    elif held:
        step, until = ("WANGSI" if judgment.untimely else "EMBALMING"), judgment.held_until
    elif ferry_barred(judgment):
        step = "FERRY"
    elif judgment.deferred_at is not None:
        step = "DEFERRED"
    else:
        tally = confessions.tally(judgment)  # 只有称心的案子有
        step = "CONFESSIONS" if tally and tally["unheard"] else "HEARING"
    return {"step": step, "since": judgment.created_at, "until": until,
            "deadline": deadline_at(judgment) if step in ("CONFESSIONS", "HEARING") else None}


def with_due_base(queryset):
    return queryset.alias(**{DUE_BASE: ExpressionWrapper(F("claimable_since") + F("deferred_total"),
                                                         output_field=DateTimeField())})


def overdue_q(queryset, now=None) -> Q:
    """「已过期限」的谓词,给 `with_due_base(queryset)` 用。天数按每一行所在的殿:queryset 里出现几个殿,
    就 OR 几段(一个殿的官员只有一段;跨殿的 ADMIN 才多)。与 `is_overdue` 同一条规则。"""
    now = now or timezone.now()
    tenant_ids = set(queryset.order_by().values_list("tenant_id", flat=True).distinct())
    per_hall = Q(pk__isnull=True)  # 恒假:没有一个殿计期限时,谁也不过期(不用 `pk__in=[]`,它在聚合的 filter 里会整条落空)
    for tenant in Tenant.objects.filter(pk__in=tenant_ids):
        days = tenant.judgment_deadline_days
        if days is not None:
            per_hall |= Q(tenant_id=tenant.pk, **{f"{DUE_BASE}__lt": now - timedelta(days=days)})
    ticking = Q(deferred_at__isnull=True, claimable_since__isnull=False)
    return NOT_CONCLUDED_Q & ticking & per_hall & ~ferry_barred_q(queryset)
