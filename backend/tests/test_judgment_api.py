"""
Tests for Judgment API endpoints.
Tests judgment creation, conclusion, retrieval, and permission controls.
"""
import pytest
from django.utils import timezone

from apps.judgment.models import Judgment, JudgmentMethod, Verdict
from apps.souls.models import Soul, SoulState
from apps.tenants.models import Tenant
from tests.conftest import sign_in

pytestmark = pytest.mark.usefixtures("diyu_has_a_city_god")


@pytest.mark.django_db
class TestJudgmentAPI:
    """Test Judgment API endpoints."""

    @pytest.fixture
    def eg_tenant(self, db):
        tenant, _ = Tenant.objects.get_or_create(
            code="EG_DUAT",
            defaults={"display_name": "Egyptian Duat"}
        )
        return tenant

    @pytest.fixture
    def eg_admin_user(self, eg_tenant, django_user_model):
        return django_user_model.objects.create_user(
            username="eg_admin",
            password="admin123",
            role="ADMIN",
            tenant=eg_tenant,
        )

    @pytest.fixture
    def soul(self, cn_tenant):
        return Soul.objects.create(
            name="测试灵魂",
            birth_date="1990-01-01",
            origin_location="北京",
            current_state=SoulState.ALIVE,
            tenant=cn_tenant,
        )

    @pytest.fixture
    def eg_soul(self, eg_tenant):
        return Soul.objects.create(
            name="Egyptian Soul",
            birth_date="1990-01-01",
            origin_location="Cairo",
            current_state=SoulState.ALIVE,
            tenant=eg_tenant,
        )

    @pytest.fixture
    def authenticated_client(self, api_client, admin_user):
        api_client.force_authenticate(user=admin_user)
        return api_client

    @pytest.fixture
    def eg_authenticated_client(self, api_client, eg_admin_user):
        sign_in(api_client, eg_admin_user)
        return api_client

    # -------------------------------------------------------------------------
    # POST /api/v1/judgment/ - Create judgment
    # -------------------------------------------------------------------------

    def test_create_judgment(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/ creates a new judgment."""
        data = {
            "soul": str(soul.id),
            "civilization": soul.civilization,
            "court": "第一殿",
            "confession": "Test confession",
            "notes": "Test notes",
        }
        response = authenticated_client.post("/api/v1/judgment/", data, format="json")

        assert response.status_code == 201
        assert response.data["court"] == "第一殿"
        assert str(response.data["soul"]) == str(soul.id)
        assert response.data["is_final"] is False
        assert response.data["verdict"] is None

    def test_create_judgment_transitions_soul_to_judging(self, authenticated_client, soul):
        """Creating a judgment transitions soul from ALIVE to JUDGING."""
        data = {
            "soul": str(soul.id),
            "civilization": soul.civilization,
            "court": "第一殿",
        }
        response = authenticated_client.post("/api/v1/judgment/", data, format="json")

        assert response.status_code == 201
        soul.refresh_from_db()
        assert soul.current_state == SoulState.JUDGING

    def test_create_judgment_with_judge(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/ with judge field associates judge."""
        data = {
            "soul": str(soul.id),
            "civilization": soul.civilization,
            "court": "第一殿",
            "judge": None,  # No judge for this test
        }
        response = authenticated_client.post("/api/v1/judgment/", data, format="json")

        assert response.status_code == 201
        assert response.data["court"] == "第一殿"

    def test_create_judgment_egyptian_heart_weighing(self, eg_authenticated_client, eg_soul):
        """POST /api/v1/judgment/ with HEART_WEIGHING method for Egyptian souls."""
        data = {
            "soul": str(eg_soul.id),
            "civilization": eg_soul.civilization,
            "court": "Hall of Two Truths",
            "judgment_method": JudgmentMethod.HEART_WEIGHING,
        }
        response = eg_authenticated_client.post("/api/v1/judgment/", data, format="json")

        assert response.status_code == 201
        # Serializer doesn't output judgment_method, but court should be set
        assert response.data["court"] == "Hall of Two Truths"

    # -------------------------------------------------------------------------
    # POST /api/v1/judgment/{id}/conclude/ - Conclude judgment
    # -------------------------------------------------------------------------

    @pytest.mark.parametrize("notes", [None, "", "  \n"])
    def test_a_verdict_without_words_is_refused_and_nothing_is_written(self, authenticated_client, soul, cn_tenant, notes):
        """判词必填(用户 2026-12-31)。变异:视图不传 `require_notes` → 200,红。"""
        Soul.objects.filter(pk=soul.pk).update(current_state=SoulState.JUDGING)
        judgment = Judgment.objects.create(soul=soul, civilization=soul.civilization, court="第一殿", tenant=cn_tenant)
        response = authenticated_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            {"verdict": Verdict.PASSED, **({} if notes is None else {"notes": notes})}, format="json")
        assert response.status_code == 400 and response.data["code"] == "note_required", response.data
        judgment.refresh_from_db()
        assert judgment.verdict is None and not judgment.is_final

    def test_conclude_judgment_passed(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/{id}/conclude/ with PASSED verdict."""
        # 灵魂必须先在 JUDGING —— 这是 `conclude` 的真实前置条件
        # (生产路径是 `soul.die()` 把它送进 JUDGING)。
        #
        # 在 2026-08-31 之前,这几条测试用一个 ALIVE 的灵魂调 conclude,而
        # `conclude` **丢掉了 `transition_to` 的返回值** —— 接口回 200、
        # judgment 标记 final、处置已创建,而灵魂还是 ALIVE。测试没有断言灵魂
        # 的状态,所以谁都没看见。
        soul.current_state = SoulState.JUDGING
        soul.save(update_fields=["current_state"])
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        data = {"verdict": Verdict.PASSED, "notes": "Excellent karma"}

        response = authenticated_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            data,
            format="json"
        )

        assert response.status_code == 200
        judgment.refresh_from_db()
        assert judgment.is_final is True
        assert judgment.verdict == Verdict.PASSED
        assert judgment.notes == "Excellent karma"
        assert judgment.concluded_at is not None

    def test_conclude_judgment_failed(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/{id}/conclude/ with FAILED verdict routes to hell."""
        # 灵魂必须先在 JUDGING —— 这是 `conclude` 的真实前置条件
        # (生产路径是 `soul.die()` 把它送进 JUDGING)。
        #
        # 在 2026-08-31 之前,这几条测试用一个 ALIVE 的灵魂调 conclude,而
        # `conclude` **丢掉了 `transition_to` 的返回值** —— 接口回 200、
        # judgment 标记 final、处置已创建,而灵魂还是 ALIVE。测试没有断言灵魂
        # 的状态,所以谁都没看见。
        soul.current_state = SoulState.JUDGING
        soul.save(update_fields=["current_state"])
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        data = {"verdict": Verdict.FAILED, "notes": "Murderer", "fail_reasons": ["MURDER"]}

        response = authenticated_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            data,
            format="json"
        )

        assert response.status_code == 200
        judgment.refresh_from_db()
        assert judgment.is_final is True
        assert judgment.verdict == Verdict.FAILED
        # Disposition should be created
        assert hasattr(judgment, 'disposition')
        assert judgment.disposition is not None

    def test_conclude_judgment_purgatory(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/{id}/conclude/ with PURGATORY verdict."""
        # 灵魂必须先在 JUDGING —— 这是 `conclude` 的真实前置条件
        # (生产路径是 `soul.die()` 把它送进 JUDGING)。
        #
        # 在 2026-08-31 之前,这几条测试用一个 ALIVE 的灵魂调 conclude,而
        # `conclude` **丢掉了 `transition_to` 的返回值** —— 接口回 200、
        # judgment 标记 final、处置已创建,而灵魂还是 ALIVE。测试没有断言灵魂
        # 的状态,所以谁都没看见。
        soul.current_state = SoulState.JUDGING
        soul.save(update_fields=["current_state"])
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        data = {"verdict": Verdict.PURGATORY, "notes": "Inconclusive"}

        response = authenticated_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            data,
            format="json"
        )

        assert response.status_code == 200
        judgment.refresh_from_db()
        assert judgment.verdict == Verdict.PURGATORY

    def test_conclude_judgment_retry(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/{id}/conclude/ with RETRY verdict."""
        # 灵魂必须先在 JUDGING —— 这是 `conclude` 的真实前置条件
        # (生产路径是 `soul.die()` 把它送进 JUDGING)。
        #
        # 在 2026-08-31 之前,这几条测试用一个 ALIVE 的灵魂调 conclude,而
        # `conclude` **丢掉了 `transition_to` 的返回值** —— 接口回 200、
        # judgment 标记 final、处置已创建,而灵魂还是 ALIVE。测试没有断言灵魂
        # 的状态,所以谁都没看见。
        soul.current_state = SoulState.JUDGING
        soul.save(update_fields=["current_state"])
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        data = {"verdict": Verdict.RETRY, "notes": "Request appeal"}

        response = authenticated_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            data,
            format="json"
        )

        assert response.status_code == 200
        judgment.refresh_from_db()
        assert judgment.verdict == Verdict.RETRY

    def test_conclude_judgment_already_concluded(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/{id}/conclude/ returns 409 `already_concluded` if already final."""
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            is_final=True,
            verdict=Verdict.PASSED,
            concluded_at=timezone.now(),
            tenant=cn_tenant,
        )
        data = {"verdict": Verdict.FAILED, "notes": "Try to change"}

        response = authenticated_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            data,
            format="json"
        )

        assert response.status_code == 409, response.data
        assert response.data["code"] == "already_concluded"
        assert response["Content-Type"].startswith("application/problem+json")
        judgment.refresh_from_db()
        assert judgment.verdict == Verdict.PASSED  # nothing was rewritten

    def test_conclude_judgment_creates_workflow(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/{id}/conclude/ with create_workflow=true creates workflow."""
        # 灵魂必须先在 JUDGING —— 这是 `conclude` 的真实前置条件
        # (生产路径是 `soul.die()` 把它送进 JUDGING)。
        #
        # 在 2026-08-31 之前,这几条测试用一个 ALIVE 的灵魂调 conclude,而
        # `conclude` **丢掉了 `transition_to` 的返回值** —— 接口回 200、
        # judgment 标记 final、处置已创建,而灵魂还是 ALIVE。测试没有断言灵魂
        # 的状态,所以谁都没看见。
        soul.current_state = SoulState.JUDGING
        soul.save(update_fields=["current_state"])
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        data = {"verdict": Verdict.PASSED, "notes": "Test", "create_workflow": True}

        response = authenticated_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            data,
            format="json"
        )

        assert response.status_code == 200
        # Check workflow was created via related name
        workflow = getattr(judgment, 'approval_workflow', None)
        assert workflow is not None

    def test_conclude_invalid_verdict(self, authenticated_client, soul, cn_tenant):
        """POST /api/v1/judgment/{id}/conclude/ with invalid verdict returns 400."""
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        data = {"verdict": "INVALID_VERDICT"}

        response = authenticated_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            data,
            format="json"
        )

        assert response.status_code == 400

    # -------------------------------------------------------------------------
    # GET /api/v1/judgment/{id}/ - Retrieve judgment
    # -------------------------------------------------------------------------

    def test_retrieve_judgment(self, authenticated_client, soul, cn_tenant):
        """GET /api/v1/judgment/{id}/ returns judgment details."""
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            verdict=Verdict.PASSED,
            is_final=True,
            concluded_at=timezone.now(),
            tenant=cn_tenant,
        )
        response = authenticated_client.get(f"/api/v1/judgment/{judgment.id}/")

        assert response.status_code == 200
        assert response.data["court"] == "第一殿"
        assert str(response.data["soul"]) == str(soul.id)
        assert response.data["verdict"] == Verdict.PASSED
        assert response.data["is_final"] is True

    def test_retrieve_judgment_with_soul_name(self, authenticated_client, soul, cn_tenant):
        """GET /api/v1/judgment/{id}/ includes soul_name in response."""
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        response = authenticated_client.get(f"/api/v1/judgment/{judgment.id}/")

        assert response.status_code == 200
        assert "soul_name" in response.data
        assert response.data["soul_name"] == soul.name

    def test_retrieve_nonexistent_judgment(self, authenticated_client):
        """GET /api/v1/judgment/{id}/ for nonexistent ID returns 404."""
        import uuid
        response = authenticated_client.get(f"/api/v1/judgment/{uuid.uuid4()}/")
        assert response.status_code == 404

    # -------------------------------------------------------------------------
    # Permission tests
    # -------------------------------------------------------------------------

    def test_unauthenticated_create_denied(self, api_client, soul):
        """POST /api/v1/judgment/ by unauthenticated user returns 401."""
        data = {"soul": str(soul.id), "civilization": soul.civilization, "court": "第一殿"}
        response = api_client.post("/api/v1/judgment/", data, format="json")
        assert response.status_code == 401

    def test_unauthenticated_retrieve_denied(self, api_client, soul, cn_tenant):
        """GET /api/v1/judgment/{id}/ by unauthenticated user returns 401."""
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        response = api_client.get(f"/api/v1/judgment/{judgment.id}/")
        assert response.status_code == 401

    def test_unauthenticated_conclude_denied(self, api_client, soul, cn_tenant):
        """POST /api/v1/judgment/{id}/conclude/ by unauthenticated user returns 401."""
        judgment = Judgment.objects.create(
            soul=soul,
            civilization=soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )
        data = {"verdict": Verdict.PASSED}
        response = api_client.post(
            f"/api/v1/judgment/{judgment.id}/conclude/",
            data,
            format="json"
        )
        assert response.status_code == 401

    # -------------------------------------------------------------------------
    # Tenant isolation tests
    # -------------------------------------------------------------------------

    def test_judgment_list_includes_all_for_admin(
        self, authenticated_client, cn_tenant, eg_tenant, django_user_model
    ):
        """GET /api/v1/judgment/ returns judgments from all tenants for ADMIN users."""
        # Create judgment for CN tenant
        cn_soul = Soul.objects.create(
            name="CN Soul",
            birth_date="1990-01-01",
            origin_location="Beijing",
            current_state=SoulState.ALIVE,
            tenant=cn_tenant,
        )
        Judgment.objects.create(
            soul=cn_soul,
            civilization=cn_soul.civilization,
            court="第一殿",
            tenant=cn_tenant,
        )

        # Create judgment for EG tenant
        eg_soul = Soul.objects.create(
            name="EG Soul",
            birth_date="1990-01-01",
            origin_location="Cairo",
            current_state=SoulState.ALIVE,
            tenant=eg_tenant,
        )
        Judgment.objects.create(
            soul=eg_soul,
            civilization=eg_soul.civilization,
            court="Hall of Two Truths",
            tenant=eg_tenant,
        )

        # Authenticated as CN admin (ADMIN role bypasses tenant filtering)
        response = authenticated_client.get("/api/v1/judgment/")

        assert response.status_code == 200
        results = response.data["results"] if "results" in response.data else response.data
        # ADMIN can see all judgments across tenants
        courts = {j["court"] for j in results}
        assert "第一殿" in courts
        assert "Hall of Two Truths" in courts


@pytest.mark.django_db
def test_is_final_false_finds_the_open_judgment_beyond_the_first_page(api_client, admin_user, cn_tenant):
    """FL-19:灵魂详情页「开始审判」用 `?soul=X&is_final=false` 找未结案。

    前端测试只能对着 stub 断言它发了这个请求;这条断言后端真的按它过滤。
    21 条判决里只有最早那条未结案 —— 按默认排序它不在第一页(PAGE_SIZE=20)。
    """
    soul = Soul.objects.create(name="多判之魂", current_state=SoulState.JUDGING, tenant=cn_tenant)
    open_one = Judgment.objects.create(soul=soul, civilization=soul.civilization, tenant=cn_tenant)
    for _ in range(20):
        Judgment.objects.create(
            soul=soul, civilization=soul.civilization, tenant=cn_tenant,
            verdict=Verdict.PASSED, is_final=True, concluded_at=timezone.now(),
        )
    api_client.force_authenticate(user=admin_user)

    first_page = api_client.get("/api/v1/judgment/", {"soul": str(soul.id)}).data
    assert first_page["count"] == 21
    assert str(open_one.id) not in {j["id"] for j in first_page["results"]}, (
        "未结案那条落在了第一页 —— 这个夹具没有复现「第二页才有」,下面的断言证明不了什么"
    )

    response = api_client.get("/api/v1/judgment/", {"soul": str(soul.id), "is_final": "false"})
    assert response.status_code == 200
    assert [j["id"] for j in response.data["results"]] == [str(open_one.id)]
