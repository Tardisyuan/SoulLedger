"""用户 2027-01-01(走查 2 严重 5):「今天」「本月」按殿的时区,不按 UTC。

每条都站在两边日期不同的那一刻:UTC 2 月 28 日 17:00 = 地府(Asia/Shanghai)3 月 1 日 01:00。
按 UTC 算的旧代码在这里全部错一天(一个月)。
"""
import datetime

import pytest
from django.utils import timezone

from apps.core.dates import hall_month_start, hall_today, per_hall_q
from apps.dispatch import capture
from apps.disposition import expiry
from apps.disposition.models import Disposition
from apps.judgment import claims, wangsi
from apps.judgment.models import Judgment
from apps.ledger.journal import month_bounds
from apps.officer_app import stats
from apps.reincarnation import seats
from apps.scheduler import registry, services
from apps.souls.models import DeathDateError, Soul, SoulState
from tests import sentence_plan_support as sp
from tests.city_god_support import default_city_god
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db

MOMENT = datetime.datetime(2027, 2, 28, 17, 0, tzinfo=datetime.UTC)
MARCH_1 = datetime.date(2027, 3, 1)
FEB_28 = datetime.date(2027, 2, 28)


@pytest.fixture
def at(monkeypatch):
    def go(moment):
        monkeypatch.setattr(timezone, "now", lambda: moment)
    go(MOMENT)
    return go


def _fated(tenant, day, name="阳寿"):
    return Soul.objects.create(name=name, tenant=tenant, fated_death_year=day.year, fated_death_month=day.month,
                               fated_death_day=day.day)


def test_the_hall_reads_its_own_calendar(cn_tenant, eu_tenant, at):
    assert (hall_today(cn_tenant), hall_today(eu_tenant), hall_today(None)) == (MARCH_1, FEB_28, FEB_28)
    assert hall_month_start(cn_tenant) == datetime.datetime(2027, 2, 28, 16, 0, tzinfo=datetime.UTC)


def test_a_query_over_two_halls_reads_each_row_by_its_own_hall(cn_tenant, eu_tenant, at):
    cn, eu = _fated(cn_tenant, MARCH_1), _fated(eu_tenant, MARCH_1)
    due = Soul.objects.filter(per_hall_q(capture.lifespan_ended_q), pk__in=[cn.pk, eu.pk])
    assert list(due) == [cn]


def test_a_lifespan_ending_today_is_fetched_and_dies_on_the_halls_day(cn_tenant, at):
    default_city_god(cn_tenant)
    soul = _fated(cn_tenant, MARCH_1)
    assert list(capture.due_souls(Soul.objects.all())) == [soul]
    warrant = capture.issue(soul)
    capture.capture(warrant.pk)
    capture.hand_over(warrant.pk)
    soul.refresh_from_db()
    assert (soul.death_year, soul.death_month, soul.death_day) == (2027, 3, 1)


def test_a_death_without_a_date_is_the_halls_today_and_tomorrow_is_refused(cn_tenant, eu_tenant, at):
    default_city_god(cn_tenant)
    soul = Soul.objects.create(name="甲", tenant=cn_tenant)
    with pytest.raises(DeathDateError) as exc:
        soul.die(death_date=datetime.date(2027, 3, 2))
    assert exc.value.code == "death_in_future"
    assert Soul.objects.get(pk=soul.pk).current_state == SoulState.ALIVE
    soul.die()
    soul.refresh_from_db()
    assert (soul.death_month, soul.death_day) == (3, 1)
    other = Soul.objects.create(name="乙", tenant=eu_tenant)
    with pytest.raises(DeathDateError):
        other.die(death_date=MARCH_1)  # 在欧洲还是明天


@pytest.mark.parametrize("held_until, held", [(MARCH_1, False), (datetime.date(2027, 3, 2), True)])
def test_wangsi_lets_go_on_the_halls_day(cn_tenant, at, held_until, held):
    case = Judgment.objects.create(soul=Soul.objects.create(name="枉", tenant=cn_tenant), tenant=cn_tenant,
                                   civilization="CHINESE", untimely=True, held_until=held_until)
    assert wangsi.is_held(case) is held
    assert Judgment.objects.filter(claims.held_ahead_q(), pk=case.pk).exists() is held


def test_a_term_ends_on_the_halls_day(cn_tenant, eu_tenant, at):
    def ended(tenant):
        row = Disposition(tenant=tenant, sentence_years=1, term_start_year=2026, term_start_month=3, term_start_day=1)
        return expiry._term_ended(row, hall_today(tenant))[1]

    assert (ended(cn_tenant), ended(eu_tenant)) == (True, False)


def test_the_ledgers_month_is_the_halls(cn_tenant):
    from zoneinfo import ZoneInfo

    start, end = month_bounds("2027-03", ZoneInfo(cn_tenant.hall_timezone))
    assert start == datetime.datetime(2027, 2, 28, 16, 0, tzinfo=datetime.UTC)
    assert end == datetime.datetime(2027, 3, 31, 16, 0, tzinfo=datetime.UTC)


def test_the_officers_month_is_the_halls(cn_tenant, at):
    judge = sp.officer("cal_judge", "JUDGE", cn_tenant)
    for name, moment in (("二月", MOMENT - datetime.timedelta(hours=2)), ("三月", MOMENT)):
        case = Judgment.objects.create(soul=Soul.objects.create(name=name, tenant=cn_tenant), tenant=cn_tenant)
        Judgment.all_objects.filter(pk=case.pk).update(concluded_at=moment, concluded_by=judge)
    got = stats.of(judge)
    assert (got["concluded_this_month"], got["concluded_total"]) == (1, 2)


def test_the_open_half_opens_at_eight_in_the_evening_of_each_hall(cn_tenant, at):
    from apps.tenants.models import Tenant

    greek = Tenant.objects.get_or_create(code="GR_HADES", defaults={"display_name": "Hades"})[0]
    greek.settings = {**(greek.settings or {}), "timezone": "Europe/Athens"}
    at(datetime.datetime(2027, 3, 10, tzinfo=datetime.UTC))
    assert seats.grab_opens_at(cn_tenant) == datetime.datetime(2027, 3, 1, 12, 0, tzinfo=datetime.UTC)
    assert seats.grab_opens_at(greek) == datetime.datetime(2027, 3, 1, 18, 0, tzinfo=datetime.UTC)
    # Summer time starts on 28 March: 20:00 on the wall again, an hour earlier in UTC.
    assert seats.next_opening(greek) == datetime.datetime(2027, 4, 1, 17, 0, tzinfo=datetime.UTC)


def test_the_month_end_snapshots_run_by_the_halls_clock(cn_tenant):
    for spec in registry.REGISTRY:
        zone = str(services.default_schedule(spec, cn_tenant).timezone)
        assert zone == ("Asia/Shanghai" if spec.hall_time else spec.timezone), spec.task
    assert {s.task for s in registry.REGISTRY if s.hall_time} >= {
        "ledger.snapshot_balance_for_tenant", "ledger.snapshot_census_for_tenant"}


# ── 死亡日期与功过事件日期都不许晚于今天(DECISIONS 1-U6)──


def test_the_api_refuses_a_death_or_an_event_after_today(cn_tenant, at):
    default_city_god(cn_tenant)
    client = officer_client(sp.officer("cal_admin", "ADMIN", cn_tenant))
    soul = Soul.objects.create(name="丙", tenant=cn_tenant)
    die = client.post(f"/api/v1/souls/{soul.pk}/die/", {"death_date": "2027-03-02"}, format="json")
    assert die.status_code == 400, die.data
    patched = client.patch(f"/api/v1/souls/{soul.pk}/", {"death_date": "2027-03-02"}, format="json")
    assert patched.status_code == 400, patched.data
    body = {"record_type": "MERIT", "category": "CHARITY", "description": "修桥", "weight": 1}
    late = client.post(f"/api/v1/souls/{soul.pk}/add_record/", {**body, "event_date": "2027-03-02"}, format="json")
    assert late.status_code == 400 and "future" in str(late.data), late.data
    today = client.post(f"/api/v1/souls/{soul.pk}/add_record/", {**body, "event_date": "2027-03-01"}, format="json")
    assert "future" not in str(today.data), today.data
