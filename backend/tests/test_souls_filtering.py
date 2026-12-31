"""
Tests for Soul list filtering and search.
"""
import pytest

from apps.souls.models import Soul, SoulState


@pytest.mark.django_db
class TestSoulFiltering:
    """Test soul list endpoint filtering."""

    @pytest.fixture(autouse=True)
    def setup(self, api_client, admin_user, cn_tenant, eu_tenant):
        self.client = api_client
        self.admin_user = admin_user
        self.cn_tenant = cn_tenant
        self.eu_tenant = eu_tenant
        self.client.force_authenticate(user=admin_user)

    @pytest.fixture
    def create_souls(self):
        """Create souls across different civilizations and states."""
        # Chinese souls
        self.chinese_alive = Soul.objects.create(
            name="李白",
            current_state=SoulState.ALIVE,
            merit_score=100,
            demerit_score=20,
            tenant=self.cn_tenant,
        )
        self.chinese_judging = Soul.objects.create(
            name="杜甫",
            current_state=SoulState.JUDGING,
            merit_score=50,
            demerit_score=50,
            tenant=self.cn_tenant,
        )
        self.chinese_disposed = Soul.objects.create(
            name="白居易",
            current_state=SoulState.DISPOSED,
            merit_score=200,
            demerit_score=30,
            tenant=self.cn_tenant,
        )

        # European souls
        self.eu_soul = Soul.objects.create(
            name="Dante",
            current_state=SoulState.ALIVE,
            merit_score=80,
            demerit_score=10,
            tenant=self.eu_tenant,
        )

        return [
            self.chinese_alive,
            self.chinese_judging,
            self.chinese_disposed,
            self.eu_soul,
        ]

    def test_filter_by_civilization(self, create_souls):
        """GET /api/v1/souls/?civilization=CHINESE returns only Chinese souls."""
        response = self.client.get("/api/v1/souls/", {"civilization": "CHINESE"})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 3
        for soul in results:
            assert soul["civilization"] == "CHINESE"

    def test_filter_by_european_civilization(self, create_souls):
        """GET /api/v1/souls/?civilization=EUROPEAN returns only European souls."""
        response = self.client.get("/api/v1/souls/", {"civilization": "EUROPEAN"})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 1
        assert results[0]["civilization"] == "EUROPEAN"

    def test_filter_by_state(self, create_souls):
        """GET /api/v1/souls/?state=ALIVE returns only alive souls."""
        response = self.client.get("/api/v1/souls/", {"state": "ALIVE"})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 2
        for soul in results:
            assert soul["current_state"] == "ALIVE"

    def test_filter_by_state_judging(self, create_souls):
        """GET /api/v1/souls/?state=JUDGING returns only judging souls."""
        response = self.client.get("/api/v1/souls/", {"state": "JUDGING"})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 1
        assert results[0]["current_state"] == "JUDGING"

    def test_filter_by_karma_min(self, create_souls):
        """GET /api/v1/souls/?karma_min=50 returns souls with karmic_balance >= 50."""
        # Chinese alive: 100-20=80, Chinese judging: 50-50=0, Chinese disposed: 200-30=170, EU: 80-10=70
        response = self.client.get("/api/v1/souls/", {"karma_min": 50})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 3
        for soul in results:
            assert soul["karmic_balance"] >= 50

    def test_filter_by_karma_max(self, create_souls):
        """GET /api/v1/souls/?karma_max=80 returns souls with karmic_balance <= 80."""
        # Chinese alive: 80, Chinese judging: 0, Chinese disposed: 170, EU: 70
        response = self.client.get("/api/v1/souls/", {"karma_max": 80})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 3
        for soul in results:
            assert soul["karmic_balance"] <= 80

    def test_filter_by_karma_range(self, create_souls):
        """GET /api/v1/souls/?karma_min=70&karma_max=90 returns souls in range."""
        # Chinese alive: 80, Chinese disposed: 170, EU: 70
        response = self.client.get("/api/v1/souls/", {"karma_min": 70, "karma_max": 90})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 2
        for soul in results:
            assert 70 <= soul["karmic_balance"] <= 90

    def test_search_by_name(self, create_souls):
        """GET /api/v1/souls/?search=杜甫 returns matching soul."""
        response = self.client.get("/api/v1/souls/", {"search": "杜甫"})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 1
        assert results[0]["name"] == "杜甫"

    def test_search_by_partial_name(self, create_souls):
        """GET /api/v1/souls/?search=杜 returns souls with '杜' in name."""
        response = self.client.get("/api/v1/souls/", {"search": "杜"})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 1
        assert "杜" in results[0]["name"]

    def test_search_case_insensitive(self, create_souls):
        """GET /api/v1/souls/?search=dante returns matching soul (case insensitive)."""
        response = self.client.get("/api/v1/souls/", {"search": "dante"})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 1
        assert results[0]["name"] == "Dante"

    @pytest.mark.parametrize("typed", ["QU33Q9FW5F", "QU3 3Q9F W5F", "qu3 3q9f w5f", "3Q9F"])
    def test_search_by_soul_code(self, create_souls, typed):
        """官员端搜索框写「姓名、编号或案号」:编号照显示的 3-4-3 空格分组输入、小写、只输一段,都命中。"""
        Soul.objects.filter(pk=self.chinese_judging.pk).update(soul_code="QU33Q9FW5F")
        Soul.objects.filter(pk=self.eu_soul.pk).update(soul_code="ABC2345DEF")
        response = self.client.get("/api/v1/souls/", {"search": typed})
        assert response.status_code == 200
        assert [s["name"] for s in response.data["results"]] == ["杜甫"]

    @pytest.mark.parametrize("typed", ["'", '"'])
    def test_a_lone_quote_does_not_match_every_soul(self, create_souls, typed):
        """走查 2027-01-01 小 15:单个引号此前去掉后成了空词,列出全部灵魂。"""
        response = self.client.get("/api/v1/souls/", {"search": typed})
        assert response.status_code == 200
        assert response.data["results"] == []

    def test_ordering_by_name_asc(self, create_souls):
        """GET /api/v1/souls/?ordering=name returns souls sorted by name ascending."""
        response = self.client.get("/api/v1/souls/", {"ordering": "name"})
        assert response.status_code == 200
        results = response.data["results"]
        names = [soul["name"] for soul in results]
        assert names == sorted(names)

    def test_ordering_by_name_desc(self, create_souls):
        """GET /api/v1/souls/?ordering=-name returns souls sorted by name descending."""
        response = self.client.get("/api/v1/souls/", {"ordering": "-name"})
        assert response.status_code == 200
        results = response.data["results"]
        names = [soul["name"] for soul in results]
        assert names == sorted(names, reverse=True)

    def test_ordering_by_karmic_balance(self, create_souls):
        """GET /api/v1/souls/?ordering=karmic_balance returns souls sorted by karma ascending."""
        response = self.client.get("/api/v1/souls/", {"ordering": "karmic_balance"})
        assert response.status_code == 200
        results = response.data["results"]
        balances = [soul["karmic_balance"] for soul in results]
        assert balances == sorted(balances)

    def test_ordering_by_karmic_balance_desc(self, create_souls):
        """GET /api/v1/souls/?ordering=-karmic_balance returns souls sorted by karma descending."""
        response = self.client.get("/api/v1/souls/", {"ordering": "-karmic_balance"})
        assert response.status_code == 200
        results = response.data["results"]
        balances = [soul["karmic_balance"] for soul in results]
        assert balances == sorted(balances, reverse=True)

    def test_ordering_by_created_at(self, create_souls):
        """GET /api/v1/souls/?ordering=created_at returns souls sorted by creation date ascending."""
        response = self.client.get("/api/v1/souls/", {"ordering": "created_at"})
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 4

    def test_combined_filters(self, create_souls):
        """Multiple filters work together."""
        response = self.client.get("/api/v1/souls/", {
            "civilization": "CHINESE",
            "state": "ALIVE",
        })
        assert response.status_code == 200
        results = response.data["results"]
        assert len(results) == 1
        assert results[0]["name"] == "李白"
        assert results[0]["civilization"] == "CHINESE"
        assert results[0]["current_state"] == "ALIVE"

    def test_civilization_and_karma_filter(self, create_souls):
        """Filter by civilization and karma range."""
        response = self.client.get("/api/v1/souls/", {
            "civilization": "CHINESE",
            "karma_min": 70,
        })
        assert response.status_code == 200
        results = response.data["results"]
        # Chinese alive: 80, Chinese disposed: 170 >= 70, Chinese judging: 0 < 70
        assert len(results) == 2
        for soul in results:
            assert soul["civilization"] == "CHINESE"
            assert soul["karmic_balance"] >= 70


def test_every_soul_manager_shortcut_has_a_queryset_method_behind_it():
    """BD-12: `SoulManager` forwards by name to `SoulQuerySet`.

    `filter_by_civilization` was deleted from the queryset on 2026-08-31 and its
    manager forwarder was left behind, so `Soul.objects.filter_by_civilization(x)`
    raised AttributeError. It had no callers and was removed; this keeps the
    next half-deleted pair from compiling silently.
    """
    import inspect

    from apps.souls.querysets import SoulManager, SoulQuerySet

    forwarded = [
        name for name, fn in vars(SoulManager).items()
        if inspect.isfunction(fn) and not name.startswith("_") and name != "get_queryset"
    ]
    assert forwarded, "the scan found nothing — it would pass on any class"
    missing = [name for name in forwarded if not hasattr(SoulQuerySet, name)]
    assert missing == [], f"SoulManager forwards to methods SoulQuerySet does not have: {missing}"
