"""处置期满:边界日、永久刑、幂等、租户扇出与每租户的 contextvar。

期满的算法在 `apps/disposition/expiry.py`;每日任务在 `apps/disposition/tasks.py`,
由 `apps/scheduler/registry.py` 每租户注册一行。
"""
import datetime
from unittest.mock import patch

import pytest
from django.core.management import CommandError, call_command
from django.utils import timezone

from apps.audit.models import AuditLog
from apps.core.dates import hall_today
from apps.disposition.expiry import expire_for_tenant, term_end, term_has_ended
from apps.disposition.models import Disposition
from apps.disposition.tasks import expire_due_dispositions_for_tenant
from apps.events.models import SoulEvent
from apps.scheduler import registry
from apps.souls.models import Soul, SoulState
from apps.tenants.managers import get_current_tenant
from apps.tenants.models import Tenant

D = datetime.date


# ---------------------------------------------------------------------------
# The rule itself
# ---------------------------------------------------------------------------

class TestTermEndBoundary:
    def test_the_anniversary_is_the_first_expired_day(self):
        start, years = (2000, 6, 15), 10
        assert term_end(start, years) == (2010, 6, 15)
        assert term_has_ended(start, years, D(2010, 6, 14)) is False
        assert term_has_ended(start, years, D(2010, 6, 15)) is True
        assert term_has_ended(start, years, D(2010, 6, 16)) is True

    def test_there_is_no_year_zero(self):
        # 5 BCE + 5 years is 1 CE, not "year 0" — year_span(-5, 1) == 5.
        assert term_end((-5, 1, 1), 5) == (1, 1, 1)
        # Staying on one side of the boundary needs no correction.
        assert term_end((-500, 1, 1), 100) == (-400, 1, 1)
        assert term_has_ended((-399, None, None), 1000, D(2026, 1, 1)) is True

    def test_unknown_month_waits_for_the_last_day_of_the_year(self):
        start, years = (2000, None, None), 10
        assert term_has_ended(start, years, D(2010, 12, 30)) is False
        assert term_has_ended(start, years, D(2010, 12, 31)) is True

    def test_unknown_day_waits_for_the_last_day_of_the_month(self):
        start, years = (2000, 2, None), 10
        assert term_has_ended(start, years, D(2010, 2, 27)) is False
        assert term_has_ended(start, years, D(2010, 2, 28)) is True

    def test_a_leap_day_start_expires_on_the_first_of_march(self):
        assert term_has_ended((2000, 2, 29), 1, D(2001, 2, 28)) is False
        assert term_has_ended((2000, 2, 29), 1, D(2001, 3, 1)) is True

    def test_a_zero_year_term_ends_on_its_start_day(self):
        assert term_has_ended((2026, 9, 24), 0, D(2026, 9, 23)) is False
        assert term_has_ended((2026, 9, 24), 0, D(2026, 9, 24)) is True

    def test_nothing_recorded_never_ends(self):
        assert term_has_ended(None, 10, D(9999, 1, 1)) is False
        assert term_has_ended((None, None, None), 10, D(9999, 1, 1)) is False
        assert term_has_ended((2000, 1, 1), None, D(9999, 1, 1)) is False


# ---------------------------------------------------------------------------
# The per-tenant run
# ---------------------------------------------------------------------------

def _soul(tenant, name):
    soul = Soul.objects.create(name=name, tenant=tenant, birth_year=1900, death_year=1950)
    soul.current_state = SoulState.REINCARNATING
    soul.save(update_fields=["current_state"])
    return soul


def _disposition(tenant, name, *, start=(2000, 6, 15), years=10, executed=True, eternal=False):
    return Disposition.objects.create(
        soul=_soul(tenant, name),
        tenant=tenant,
        is_executed=executed,
        executed_at=timezone.now() if executed else None,
        is_eternal=eternal,
        sentence_years=years,
        term_start_year=start[0] if start else None,
        term_start_month=start[1] if start else None,
        term_start_day=start[2] if start else None,
    )


BOUNDARY = D(2010, 6, 15)


@pytest.fixture
def tenant(db):
    return Tenant.objects.create(code="EXP_A", display_name="Expiry A")


@pytest.fixture
def other_tenant(db):
    return Tenant.objects.create(code="EXP_B", display_name="Expiry B")


@pytest.mark.django_db
class TestExpireForTenant:
    def test_only_the_rows_whose_term_has_ended(self, tenant):
        due = _disposition(tenant, "due")
        tomorrow = _disposition(tenant, "not yet", start=(2000, 6, 16))
        eternal = _disposition(tenant, "eternal", eternal=True)
        no_years = _disposition(tenant, "no term", years=None)
        # 没记起算日、执行于 2026 年:从执行日起算,2036 年才满,BOUNDARY(2010)时未满。
        no_start = _disposition(tenant, "no start", start=None)
        pending = _disposition(tenant, "not executed", executed=False)

        result = expire_for_tenant(tenant, today=BOUNDARY)

        assert result["expired"] == 1
        expired = set(Disposition.objects.filter(expired_at__isnull=False).values_list("pk", flat=True))
        assert expired == {due.pk}
        for row in (tomorrow, eternal, no_years, no_start, pending):
            row.refresh_from_db()
            assert row.expired_at is None, row.soul.name

    def test_no_start_date_counts_from_the_execution_date(self, tenant):
        """2026-09-25 决定(翻转了原来的「没有起算日永不期满」):已执行而没记起算日的
        存量行,从执行那天起算。执行于 2000-06-15、刑期 10 年 → 2010-06-15 期满。"""
        executed = timezone.make_aware(datetime.datetime(2000, 6, 15, 12, 0))
        no_start = _disposition(tenant, "no start", start=None)
        Disposition.objects.filter(pk=no_start.pk).update(executed_at=executed)

        assert expire_for_tenant(tenant, today=D(2010, 6, 14))["expired"] == 0
        no_start.refresh_from_db()
        assert no_start.expired_at is None
        assert expire_for_tenant(tenant, today=BOUNDARY)["expired"] == 1
        no_start.refresh_from_db()
        assert no_start.expired_at is not None

    def test_a_recorded_start_wins_over_the_execution_date(self, tenant):
        """起算日记了就用它,不看执行日:执行于 2000 年而起算日是 2005 年的,2010 年未满。"""
        row = _disposition(tenant, "recorded", start=(2005, 6, 15))
        Disposition.objects.filter(pk=row.pk).update(
            executed_at=timezone.make_aware(datetime.datetime(2000, 6, 15, 12, 0)))
        assert expire_for_tenant(tenant, today=BOUNDARY)["expired"] == 0

    def test_eternal_never_expires_however_long_it_has_run(self, tenant):
        eternal = _disposition(tenant, "eternal", start=(-3000, 1, 1), years=1, eternal=True)
        assert expire_for_tenant(tenant, today=D(9999, 12, 31))["expired"] == 0
        eternal.refresh_from_db()
        assert eternal.expired_at is None

    def test_idempotent(self, tenant):
        due = _disposition(tenant, "due")
        assert expire_for_tenant(tenant, today=BOUNDARY)["expired"] == 1
        due.refresh_from_db()
        first_stamp = due.expired_at

        assert expire_for_tenant(tenant, today=BOUNDARY)["expired"] == 0
        assert expire_for_tenant(tenant, today=D(2030, 1, 1))["expired"] == 0
        due.refresh_from_db()
        assert due.expired_at == first_stamp
        assert SoulEvent.objects.filter(soul=due.soul, event_type="DISPOSITION_EXPIRED").count() == 1

    def test_emits_the_event_and_leaves_the_soul_where_it_was(self, tenant):
        due = _disposition(tenant, "due")
        expire_for_tenant(tenant, today=BOUNDARY)
        event = SoulEvent.objects.get(soul=due.soul, event_type="DISPOSITION_EXPIRED")
        assert event.payload["disposition_id"] == str(due.pk)
        assert event.payload["sentence_years"] == 10
        due.soul.refresh_from_db()
        assert due.soul.current_state == SoulState.REINCARNATING

    def test_another_tenants_due_row_is_not_touched(self, tenant, other_tenant):
        mine = _disposition(tenant, "mine")
        theirs = _disposition(other_tenant, "theirs")
        assert expire_for_tenant(tenant, today=BOUNDARY)["expired"] == 1
        mine.refresh_from_db()
        theirs.refresh_from_db()
        assert mine.expired_at is not None, "**断存在。** 本租户到期的那条没被标上"
        assert theirs.expired_at is None, "别的租户的处置被这个租户的检查标了期满"


# ---------------------------------------------------------------------------
# The celery task: tenant context
# ---------------------------------------------------------------------------

def _due_today(tenant, name):
    """Due by the real clock — the task takes no `today`."""
    today = timezone.localdate()
    return _disposition(tenant, name, start=(today.year - 10, today.month, today.day))


@pytest.mark.django_db
class TestTasks:
    def test_the_contextvar_is_this_tenant_during_the_run_and_cleared_after(self, tenant, other_tenant):
        seen = []

        def spy(t, today=None):
            seen.append((t.pk, getattr(get_current_tenant(), "pk", None)))
            return {"tenant": t.code, "expired": 0, "today": ""}

        with patch("apps.disposition.expiry.expire_for_tenant", side_effect=spy):
            expire_due_dispositions_for_tenant(tenant_id=str(tenant.pk))
            expire_due_dispositions_for_tenant(tenant_id=str(other_tenant.pk))

        assert seen == [(tenant.pk, tenant.pk), (other_tenant.pk, other_tenant.pk)]
        assert get_current_tenant() is None

    def test_the_audit_row_is_attributed_to_the_tenant(self, tenant, django_capture_on_commit_callbacks):
        due = _due_today(tenant, "due")
        # Audit rows are written on commit (apps/audit/signals.py).
        with django_capture_on_commit_callbacks(execute=True):
            expire_due_dispositions_for_tenant(tenant_id=str(tenant.pk))
        due.refresh_from_db()
        assert due.expired_at is not None
        rows = AuditLog.objects.filter(resource_id=str(due.pk), changes__has_key="expired_at")
        assert rows.exists(), "期满没有写审计行"
        assert set(rows.values_list("tenant_id", flat=True)) == {tenant.pk}

    def test_the_subtask_only_expires_its_own_tenant(self, tenant, other_tenant):
        mine = _due_today(tenant, "mine")
        theirs = _due_today(other_tenant, "theirs")
        expire_due_dispositions_for_tenant(tenant_id=str(tenant.pk))
        mine.refresh_from_db()
        theirs.refresh_from_db()
        assert mine.expired_at is not None
        assert theirs.expired_at is None

    def test_registered_as_a_tenant_job(self):
        spec = registry.get("disposition.expire_due_for_tenant")
        assert spec is not None and spec.scope == registry.TENANT
        assert spec.cron.split()[2:] == ["*", "*", "*"], "每天一次"


@pytest.mark.django_db
class TestManagementCommand:
    def test_runs_every_active_tenant(self, tenant, other_tenant, capsys):
        a = _due_today(tenant, "a")
        b = _due_today(other_tenant, "b")
        call_command("expire_dispositions")
        a.refresh_from_db()
        b.refresh_from_db()
        assert a.expired_at is not None and b.expired_at is not None
        assert "total expired=2" in capsys.readouterr().out

    def test_one_tenant(self, tenant, other_tenant):
        a = _due_today(tenant, "a")
        b = _due_today(other_tenant, "b")
        call_command("expire_dispositions", "--tenant", tenant.code)
        a.refresh_from_db()
        b.refresh_from_db()
        assert a.expired_at is not None
        assert b.expired_at is None

    def test_unknown_tenant_is_an_error(self, tenant):
        with pytest.raises(CommandError):
            call_command("expire_dispositions", "--tenant", "NOPE")


# ---------------------------------------------------------------------------
# A term extended after expiry (产品负责人 2026-09-25)
# ---------------------------------------------------------------------------

def _patch(row, **data):
    from apps.disposition.serializers import DispositionSerializer

    serializer = DispositionSerializer(instance=row, data=data, partial=True)
    assert serializer.is_valid(), serializer.errors
    serializer.save()
    row.refresh_from_db()
    return row


@pytest.mark.django_db
class TestTermExtendedAfterExpiry:
    @pytest.fixture
    def expired(self, tenant):
        row = _disposition(tenant, "served")  # 2000-06-15 + 10 → 2010-06-15
        expire_for_tenant(tenant, today=BOUNDARY)
        row.refresh_from_db()
        assert row.expired_at is not None
        return row

    def test_a_term_lengthened_past_today_clears_the_expiry(self, expired):
        years = timezone.localdate().year - 2000 + 5
        assert _patch(expired, sentence_years=years).expired_at is None

    def test_a_start_moved_so_the_end_is_in_the_future_clears_it(self, expired):
        today = timezone.localdate()
        start = {"year": today.year - 5, "month": today.month, "day": today.day}
        assert _patch(expired, term_start=start).expired_at is None

    def test_a_term_changed_but_still_in_the_past_keeps_it(self, expired):
        stamp = expired.expired_at
        assert _patch(expired, sentence_years=12).expired_at == stamp  # ends 2012
        assert _patch(expired, sentence_years=5).expired_at == stamp

    def test_a_term_made_eternal_or_unrecorded_keeps_it(self, expired):
        stamp = expired.expired_at
        assert _patch(expired, sentence_years=None).expired_at == stamp
        assert _patch(expired, is_eternal=True).expired_at == stamp

    def test_an_edit_that_touches_no_term_column_keeps_it(self, expired):
        stamp = expired.expired_at
        assert _patch(expired, notes="looked at this").expired_at == stamp

    def test_the_api_clears_it_too(self, api_client, admin_user, expired):
        from rest_framework_simplejwt.tokens import RefreshToken

        token = RefreshToken.for_user(admin_user)
        api_client.credentials(HTTP_AUTHORIZATION=f"Bearer {token.access_token}")
        years = timezone.localdate().year - 2000 + 5
        response = api_client.patch(f"/api/v1/disposition/{expired.pk}/", {"sentence_years": years}, format="json")
        assert response.status_code == 200, response.data
        assert response.data["expired_at"] is None
        assert response.data["section"] == "executing"


# ---------------------------------------------------------------------------
# 失踪期间刑期不走,召回后顺延(用户 2026-10-25 决定)
# ---------------------------------------------------------------------------

class TestLostDaysPushTheEnd:
    def test_lost_days_move_the_end_later(self):
        assert term_end((2000, 6, 15), 10, 3) == (2010, 6, 18)
        assert term_has_ended((2000, 6, 15), 10, D(2010, 6, 17), 3) is False
        assert term_has_ended((2000, 6, 15), 10, D(2010, 6, 18), 3) is True

    def test_missing_precision_resolves_to_the_latest_day_first(self):
        assert term_end((2000, None, None), 10, 1) == (2011, 1, 1)
        assert term_end((2000, 2, 29), 1, 1) == (2001, 3, 2)

    def test_a_leap_day_start_never_names_a_day_that_does_not_exist(self):
        """走查 2027-01-01 3-小1:2016-02-29 起算 10 年,接口曾答 2026-02-29。"""
        assert term_end((2016, 2, 29), 10) == (2026, 3, 1)
        assert term_end((2016, 2, 29), 4) == (2020, 2, 29)
        assert term_end((-5, 2, 29), 4) == (-1, 2, 29)  # 5 BCE 与 1 BCE 都是闰年(天文纪年 -4、0)
        assert term_end((-5, 2, 29), 5) == (1, 3, 1)

    def test_a_term_past_the_year_9999_still_adds_its_lost_days(self):
        assert term_end((2000, 12, 31), 10_000, 1) == (12001, 1, 1)
        assert term_end((2000, 2, 28), 100_000, 1) == (102000, 2, 29)


@pytest.mark.django_db
class TestLostSoulsHoldTheirTerm:
    def test_expiry_skips_a_lost_soul(self, tenant):
        row = _disposition(tenant, "lost")
        Soul.objects.filter(pk=row.soul_id).update(current_state=SoulState.LOST)

        assert expire_for_tenant(tenant, today=BOUNDARY)["expired"] == 0
        row.refresh_from_db()
        assert row.expired_at is None

    def test_recall_extends_the_term_by_the_days_spent_lost(self, tenant):
        row = _disposition(tenant, "recalled")
        soul = row.soul
        Soul.objects.filter(pk=soul.pk).update(current_state=SoulState.DISPOSED)
        soul.refresh_from_db()

        marked = timezone.now() - datetime.timedelta(days=5)
        with patch("django.utils.timezone.now", return_value=marked):
            assert soul.transition_to(SoulState.LOST, "押送途中走失") is True
        row.refresh_from_db()
        assert row.lost_since is not None and row.lost_days == 0

        assert soul.transition_to(SoulState.DISPOSED, "在奈何桥边寻回") is True
        row.refresh_from_db()
        assert row.lost_since is None
        assert row.lost_days == 5
        # 事件带着顺延了几天,推送(`term_extended`)读它(走查 2027-01-01 小 12)。
        recalled = soul.events.filter(event_type="STATE_CHANGED", payload__new_state="DISPOSED").latest("create_time")
        assert recalled.payload["term_held_days"] == 5
        assert recalled.payload["term_end"] == (BOUNDARY + datetime.timedelta(days=5)).isoformat()

        # 原本 BOUNDARY 当天期满;顺延 5 天后,第 4 天未满、第 5 天满。
        assert expire_for_tenant(tenant, today=BOUNDARY + datetime.timedelta(days=4))["expired"] == 0
        assert expire_for_tenant(tenant, today=BOUNDARY + datetime.timedelta(days=5))["expired"] == 1


@pytest.mark.django_db
class TestLostSoulsAreNotReleasedByHand:
    """走查 2027-01-01 严重 3:失踪的灵魂能手动「期满释放」,受刑计划悬空。"""

    @pytest.fixture
    def admin(self, tenant, django_user_model):
        from tests.soul_account_support import officer_client

        return officer_client(django_user_model.objects.create_user(
            username="exp_admin", password="x", role="ADMIN", tenant=tenant))

    def test_release_is_refused_while_lost_and_offered_again_after(self, tenant, admin):
        row = _disposition(tenant, "lost by hand")
        Soul.objects.filter(pk=row.soul_id).update(current_state=SoulState.LOST)
        url = f"/api/v1/disposition/{row.pk}/"
        assert admin.get(url).json()["can_release"] is False

        refused = admin.post(f"{url}release/", {}, format="json")
        assert (refused.status_code, refused.json()["code"]) == (409, "soul_lost")
        row.refresh_from_db()
        assert row.expired_at is None

        Soul.objects.filter(pk=row.soul_id).update(current_state=SoulState.DISPOSED)
        assert admin.get(url).json()["can_release"] is True

    def test_recall_moves_a_plan_whose_stop_was_already_over(self):
        """存量:失踪时已被释放过,那一站已完成,计划没人再推。召回那一刻推进。"""
        from apps.sentence_plan.services import SentencePlanService
        from tests import sentence_plan_support as support

        soul, plan = support.planned(support.tenant("CN_DIYU"), name="悬空")
        row = Disposition.all_objects.get(pk=support.node(plan, 1).disposition_id)
        Disposition.all_objects.filter(pk=row.pk).update(sentence_years=50)
        support.execute_only(soul, plan, 1)
        row.refresh_from_db()
        soul.refresh_from_db()
        assert soul.transition_to(SoulState.LOST, "走失") is True
        SentencePlanService.on_term_served(soul, row)
        assert support.node(plan, 1).status == "COMPLETED"

        assert soul.transition_to(SoulState.DISPOSED, "召回") is True
        assert soul.current_state == SoulState.REINCARNATING
        soul.refresh_from_db()
        assert soul.current_state == SoulState.REINCARNATING


@pytest.mark.django_db
class TestArchivingAndFilingByHand:
    """走查 2027-01-01 中 22、2-小6:未执行的处置归档后灵魂卡住;手建的处置要执行得了才收。"""

    @pytest.fixture
    def admin(self, tenant, django_user_model):
        from tests.soul_account_support import officer_client

        return officer_client(django_user_model.objects.create_user(
            username="arch_admin", password="x", role="ADMIN", tenant=tenant))

    def _row(self, tenant, name, **extra):
        from apps.judgment.models import Judgment

        row = _disposition(tenant, name, **extra)
        row.judgment = Judgment.objects.create(soul=row.soul, civilization="CHINESE", tenant=tenant,
                                               verdict="FAILED", is_final=True)
        row.save(update_fields=["judgment"])
        return row

    def _archive(self, admin, row, reason="整理"):
        return admin.post(f"/api/v1/disposition/{row.pk}/archive/", {"reason": reason}, format="json")

    def test_only_a_served_one_is_archived(self, tenant, admin):
        today = timezone.localdate()
        pending = self._row(tenant, "pending", executed=False)
        running = self._row(tenant, "running", start=(today.year, today.month, 1))
        for row in (pending, running):
            refused = self._archive(admin, row)
            assert (refused.status_code, refused.json()["code"]) == (409, "disposition_not_served")
            row.refresh_from_db()
            assert row.is_archived is False
        served = self._row(tenant, "served")
        assert self._archive(admin, served).status_code == 200

    def test_a_reason_is_needed(self, tenant, admin):
        refused = self._archive(admin, self._row(tenant, "served"), reason="  ")
        assert (refused.status_code, refused.json()["code"]) == (400, "reason_required")

    @pytest.mark.parametrize("state", [SoulState.JUDGING, SoulState.SETTLED, SoulState.ALIVE])
    def test_a_soul_not_sentenced_takes_none_by_hand(self, tenant, admin, state):
        soul = Soul.objects.create(name="凭空", tenant=tenant, current_state=state)
        refused = admin.post("/api/v1/disposition/", {"soul": str(soul.pk)}, format="json")
        assert (refused.status_code, refused.json()["code"]) == (409, "soul_not_disposed")
        assert not Disposition.all_objects.filter(soul=soul).exists()

    def test_a_soul_on_a_plan_takes_none_by_hand(self, admin, django_user_model):
        from tests import sentence_plan_support as support
        from tests.soul_account_support import officer_client

        cn = support.tenant("CN_DIYU")
        soul, _plan = support.planned(cn, name="在计划里")
        user = django_user_model.objects.create_user(username="plan_admin", password="x", role="ADMIN", tenant=cn)
        refused = officer_client(user).post("/api/v1/disposition/", {"soul": str(soul.pk)}, format="json")
        assert (refused.status_code, refused.json()["code"]) == (409, "plan_in_progress")


@pytest.mark.django_db
class TestTheTermRunsFromDeath:
    """用户 2027-01-01:刑期从死亡日起算;第二站及以后从那一站开始那天起算。"""

    def _pending(self, soul, years=10, **extra):
        return Disposition.objects.create(soul=soul, tenant=soul.tenant, sentence_years=years, **extra)

    def _soul(self, tenant, death):
        year, month, day = death
        return Soul.objects.create(name="亡", tenant=tenant, current_state=SoulState.DISPOSED,
                                   death_year=year, death_month=month, death_day=day)

    def _start(self, row):
        row.refresh_from_db()
        return row.term_start_year, row.term_start_month, row.term_start_day

    @pytest.mark.parametrize("death", [(-402, 6, 1), (1950, None, None), (2000, 2, None)])
    def test_the_first_stop_starts_on_the_day_of_death_as_recorded(self, tenant, death):
        from apps.disposition.services import DispositionService

        row = self._pending(self._soul(tenant, death), years=50_000)
        assert DispositionService.execute(row) is True
        assert self._start(row) == death
        assert row.expired_at is None

    def test_a_term_already_over_is_expired_on_execution(self, tenant):
        from apps.disposition.services import DispositionService

        row = self._pending(self._soul(tenant, (-402, 6, 1)))
        assert DispositionService.execute(row) is True
        row.refresh_from_db()
        assert row.expired_at is not None
        assert SoulEvent.objects.filter(soul=row.soul, event_type="DISPOSITION_EXPIRED").count() == 1

    def test_the_second_stop_starts_the_day_it_begins(self, tenant):
        from apps.disposition.services import DispositionService

        soul = self._soul(tenant, (1950, 1, 1))
        self._pending(soul, is_executed=True, executed_at=timezone.now())
        second = self._pending(soul, years=100)
        assert DispositionService.execute(second) is True
        today = hall_today(tenant, second.executed_at)
        assert self._start(second) == (today.year, today.month, today.day)

    def test_no_recorded_death_starts_today(self, tenant):
        from apps.disposition.services import DispositionService

        row = self._pending(self._soul(tenant, (None, None, None)))
        assert DispositionService.execute(row) is True
        assert self._start(row)[0] is not None and row.expired_at is None


@pytest.mark.django_db
class TestTermLength:
    """用户 2027-01-01:超过默认 10 倍要写理由;系统上限 10 万年。"""

    def _patch(self, row, **data):
        from apps.disposition.serializers import DispositionSerializer

        return DispositionSerializer(instance=row, data=data, partial=True)

    @pytest.fixture
    def row(self, tenant):
        from apps.realms.models import Realm

        realm = Realm.objects.create(realm_code="DY_COURT_02_CHUJIANG", civilization="CHINESE", name_local="二殿",
                                     realm_type="HELL", tenant=tenant)
        row = _disposition(tenant, "long", executed=False, start=None)
        row.destination_realm = realm
        row.save(update_fields=["destination_realm"])
        return row

    def test_over_ten_times_the_default_needs_a_reason(self, row):
        assert self._patch(row, sentence_years=100).is_valid()
        refused = self._patch(row, sentence_years=101)
        assert not refused.is_valid()
        assert refused.errors["term_reason"][0].code == "long_term_reason_required"
        given = self._patch(row, sentence_years=101, term_reason="屡犯")
        assert given.is_valid(), given.errors
        given.save()
        row.refresh_from_db()
        assert (row.sentence_years, row.term_reason) == (101, "屡犯")
        shorter = self._patch(row, sentence_years=50)
        assert shorter.is_valid(), shorter.errors
        shorter.save()
        row.refresh_from_db()
        assert row.term_reason == ""  # 理由说的是那个长刑期,改短了就不再挂着

    def test_the_system_maximum(self, row):
        refused = self._patch(row, sentence_years=100_001, term_reason="屡犯")
        assert not refused.is_valid() and "sentence_years" in refused.errors
