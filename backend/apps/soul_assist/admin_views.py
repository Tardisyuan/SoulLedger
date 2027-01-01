"""`/api/v1/assist-admin/`:助手管理页的后端(docs/ARCHITECTURE-assist-admin.md)。

**只许没绑殿的全局 ADMIN**(`is_tenant_exempt`,2026-10-29 起;绑殿的 ADMIN 403;唯一例外是每殿开关
`halls/`,绑殿 ADMIN 只看、只改本殿那一行),不走可授予的权限码 —— 否则「权限」页能把它
误授给别人。MODERATOR 与其余一律 403。官员令牌(`OfficerJWTAuthentication`)。
每次保存(配置、每殿开关)写一条 `resource="assistant_config"` 的审计;API key 只记「已更换 / 已清除」。
"""
import os
from dataclasses import replace
from datetime import UTC, datetime

from django.conf import settings as dj_settings
from django.db import transaction
from django.db.models import Count
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import exceptions, generics, permissions, status, throttling
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.locale import locale_from_request
from apps.core.problems import problem
from apps.core.tenant import admin_hall_ids, is_admin, is_hall_less_admin, is_tenant_exempt
from apps.soul_accounts.authentication import OfficerJWTAuthentication
from apps.soul_assist import config, corpus, eval_identities, evals, failover, platforms, service, sse, usage, vectors
from apps.soul_assist.admin_serializers import (
    BackupConfigSerializer,
    BackupUpdateSerializer,
    CandidateSerializer,
    ConfigSerializer,
    ConfigUpdateSerializer,
    ConnectivityResultSerializer,
    CorpusSerializer,
    EmbeddingCandidateSerializer,
    EmbeddingConfigSerializer,
    EmbeddingErrorSerializer,
    EmbeddingRebuildSerializer,
    EmbeddingTestResultSerializer,
    EmbeddingUpdateSerializer,
    EvalCaseSerializer,
    EvalIdentitiesSerializer,
    EvalPreviewRequestSerializer,
    EvalPreviewSerializer,
    EvalRunDetailSerializer,
    EvalRunSerializer,
    EvalStartSerializer,
    HallSerializer,
    HallUpdateSerializer,
    ModelListSerializer,
    PriceReferenceRequestSerializer,
    PriceReferenceSerializer,
    TryRequestSerializer,
    TryResultSerializer,
    TryStreamDoneSerializer,
    UsageSerializer,
)
from apps.soul_assist.models import AssistConfig, AssistEvalCase, AssistEvalRun
from apps.soul_assist.serializers import AssistErrorSerializer, stream_event_serializer


class IsAdminRole(permissions.BasePermission):
    """SYSTEM_ADMIN only: provider and keys are not one hall's settings (user, 2026-10-29 — an ADMIN bound to a
    hall reads and writes that hall only; 2026-11-15 — a civilization ADMIN its civilization's halls' switches)."""

    def has_permission(self, request, view):
        return bool(request.user and request.user.is_authenticated and is_tenant_exempt(request.user))


class IsAnyAdmin(permissions.BasePermission):
    """Any ADMIN not merely viewing a hall: the per-hall switch, where a hall's ADMIN acts on its own hall only."""

    def has_permission(self, request, view):
        user = request.user
        return bool(user and user.is_authenticated and is_admin(user) and not getattr(user, "hall_view", None))


class AdminView(APIView):
    authentication_classes = [OfficerJWTAuthentication]
    permission_classes = [IsAdminRole]


def _own_hall_id(request):
    """None for SYSTEM_ADMIN (every hall); else the hall pks the caller's switches reach — its civilization's halls
    for a civilization ADMIN, its own hall for an ADMIN bound to one."""
    user = request.user
    return admin_hall_ids(user) if is_hall_less_admin(user) else frozenset({user.tenant_id})


def _error(detail, code, http=status.HTTP_400_BAD_REQUEST):
    return problem(http, code, detail)


def _key_required():
    return _error("换了供应商或地址,要同时填 API key:已存的 key 不会发往新的地址。", "api_key_required")


def _key_table(eff: config.Effective):
    """每个存过 key 的平台一行(外加 env 的 key 所属的那个平台):只有状态,永不含 key 本身。"""
    env = config.env_connection()
    slots = dict.fromkeys(list(eff.keys) + ([config.key_slot(env)] if env.api_key else []))
    out = {}
    for slot in slots:
        entry = eff.keys.get(slot)
        key = entry["key"] if entry else env.api_key
        out[slot] = {"set": bool(key), "last4": key[-4:] if len(key) >= 12 else None,
                     "set_at": entry["set_at"] if entry else None, "source": "page" if entry else "env"}
    return out


def _config_body(eff: config.Effective):
    from django.conf import settings

    return ConfigSerializer({
        **{k: config.current_value(eff, k) for k in config.EDITABLE if k != "enabled"},
        # 地址里的 `user:pass@` 是凭证,与 key 一样只写不读;回传去敏形式时按「没改」处理(config.unredact)。
        "base_url": config.redact_url(eff.connection.base_url),
        "enabled": eff.enabled, "switch": eff.switch, "env_enabled": eff.env_enabled,
        "platforms": platforms.table(),
        # 末 4 位只在 key 足够长时给:短 key 的末 4 位就是它的一大半。
        "api_key": eff.key_state(eff.connection), "api_key_slot": config.key_slot(eff.connection),
        "api_keys": _key_table(eff),
        "eval_soul_account": eff.eval_soul_account_id, "eval_officer": eff.eval_officer_id,
        "month_rolls_over_at": usage.ROLLOVER_TEXT,
        "overridden": list(eff.overridden),
        "read_only": {"max_concurrent": settings.ASSISTANT_MAX_CONCURRENT,
                      "timeout_seconds": settings.ASSISTANT_TIMEOUT_SECONDS,
                      "stream_total_seconds": settings.ASSISTANT_STREAM_TOTAL_SECONDS,
                      "primary_first_token_seconds": settings.ASSISTANT_PRIMARY_FIRST_TOKEN_SECONDS,
                      "history_turns": settings.ASSISTANT_HISTORY_TURNS,
                      "retention_days": service.RETENTION_DAYS},
    }).data


class ConfigView(AdminView):
    @extend_schema(operation_id="assist_admin_config_retrieve", responses={200: ConfigSerializer})
    def get(self, request):
        from apps.soul_assist import usage

        usage.maybe_reopen()  # 管理员打开页面时就看到「新月份已自动重开」,不必等第一次提问
        return Response(_config_body(config.effective()))

    @extend_schema(operation_id="assist_admin_config_update", request=ConfigUpdateSerializer,
                   responses={200: ConfigSerializer, 400: AssistErrorSerializer})
    def patch(self, request):
        body = ConfigUpdateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = dict(body.validated_data)
        with transaction.atomic():
            AssistConfig.objects.get_or_create(pk=1)
            row = AssistConfig.objects.select_for_update().get(pk=1)
            # 「之前」与「之后」都按锁住的这一行算:两次并发的 PATCH 不能各自测过一半、合起来存下没测过的组合。
            eff = config.effective(row)
            data = config.unredact(data, eff.connection)
            try:
                after = config.candidate(data, eff.connection, eff.keys)
            except config.KeyRequiredError:
                return _key_required()
            # 连接的任何一项(供应商、地址、key、模型、effort、fallbacks)变了,都要先测通**同一套**候选,
            # 15 分钟内(§3.1)。唯一例外是只清除 key:key 泄露时要能立刻清掉,而没有 key 的配置测不通。
            only_clears_key = after == replace(eff.connection, api_key="")
            if after != eff.connection and not only_clears_key and not config.was_tested(after):
                return _error("连接配置变了:先用这套配置通过连通测试再保存。", "untested_connection")
            prices = data.get("prices", eff.prices)
            cap = data.get("monthly_cap", eff.monthly_cap)
            if cap is not None and after.model not in prices:
                return _error("设了月度上限,就要给当前模型填价格:否则花费算不出来,上限永远不会触发。",
                              "unpriced_model")
            if cap is not None and eff.backup is not None and eff.backup.model not in eff.backup_prices:
                return _error("设了月度上限,备用的模型也要填价格。", "unpriced_backup_model")
            # 给了 key 就存进**新连接那个平台**的格子;没给(含换回一个存过 key 的平台)什么都不写
            keys = {config.key_slot(after): data.pop("api_key")} if data.get("api_key") is not None else None
            data.pop("api_key", None)
            config.save_changes(row, data, user=request.user, request=request, keys=keys)
        return Response(_config_body(config.effective()))


class ConfigTestView(AdminView):
    @extend_schema(operation_id="assist_admin_config_test", request=CandidateSerializer,
                   responses={200: ConnectivityResultSerializer, 400: AssistErrorSerializer})
    def post(self, request):
        body = CandidateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        try:
            conn = config.candidate(body.validated_data, config.effective().connection)
        except config.KeyRequiredError:
            return _key_required()
        result = evals.probe(conn)
        return Response(ConnectivityResultSerializer({
            **result, "provider": config.provider_name(conn.provider), "model": conn.model}).data)


class ConfigModelsView(AdminView):
    @extend_schema(operation_id="assist_admin_config_models", request=CandidateSerializer,
                   responses={200: ModelListSerializer, 400: AssistErrorSerializer})
    def post(self, request):
        """「获取模型」:用候选连接列平台上的模型。key 不给就用已存的 —— 在服务器上用,不回给浏览器;
        换了平台 / 地址而不给 key 同样 400 `api_key_required`(已存的 key 不发往新地址)。"""
        body = CandidateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        try:
            conn = config.candidate(body.validated_data, config.effective().connection)
        except config.KeyRequiredError:
            return _key_required()
        return Response(ModelListSerializer(platforms.list_models(conn)).data)


class ConfigPriceView(AdminView):
    @extend_schema(operation_id="assist_admin_config_price", parameters=[PriceReferenceRequestSerializer],
                   responses={200: PriceReferenceSerializer})
    def get(self, request):
        """参考价:LiteLLM 公开价目表,美元 / 百万 token,服务器取、缓存 24 小时。查不到 `found=false`,不拦保存。"""
        body = PriceReferenceRequestSerializer(data=request.query_params)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        return Response(PriceReferenceSerializer(platforms.reference_price(data["platform"], data["model"])).data)


def _halls(only=None, *, locale):
    from apps.souls.models import Soul
    from apps.tenants.models import Tenant

    halls = Tenant.objects.order_by("code")
    if only is not None:
        halls = halls.filter(pk__in=only)
    homed = dict(eval_identities.without_eval_soul(Soul.objects.order_by()).values_list("home_tenant").annotate(n=Count("id")))
    return [{"id": t.pk, "code": t.code, "display_name": t.hall_name_in(locale), "souls_homed": homed.get(t.pk, 0),
             "assistant_enabled": (t.settings or {}).get("assistant_enabled") is True}
            for t in halls]


class HallListView(AdminView):
    """Every hall for the hall-less ADMIN; a hall's ADMIN sees its own row only (2026-10-29)."""

    permission_classes = [IsAnyAdmin]

    @extend_schema(operation_id="assist_admin_halls_list", responses={200: HallSerializer(many=True)})
    def get(self, request):
        return Response(HallSerializer(_halls(_own_hall_id(request), locale=locale_from_request(request)), many=True).data)


class HallDetailView(AdminView):
    """The per-hall switch. A hall's ADMIN may flip its own hall's only; another hall's is 404 (2026-10-29)."""

    permission_classes = [IsAnyAdmin]

    @extend_schema(operation_id="assist_admin_hall_update", request=HallUpdateSerializer,
                   responses={200: HallSerializer, 404: AssistErrorSerializer})
    def patch(self, request, tenant_id):
        from apps.audit.signals import explicit_audit_for
        from apps.tenants.models import Tenant

        own = _own_hall_id(request)
        if own is not None and tenant_id not in own:
            return _error("没有这个殿。", "not_found", status.HTTP_404_NOT_FOUND)
        body = HallUpdateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        on = body.validated_data["assistant_enabled"]
        with transaction.atomic():
            tenant = Tenant.objects.select_for_update().filter(pk=tenant_id).first()
            if tenant is None:
                return _error("没有这个殿。", "not_found", status.HTTP_404_NOT_FOUND)
            old = (tenant.settings or {}).get("assistant_enabled") is True
            tenant.settings = {**(tenant.settings or {}), "assistant_enabled": on}
            with explicit_audit_for(tenant):
                tenant.save(update_fields=["settings"])
            config.audit(request.user, f"hall assistant switch {tenant.code}",
                         {"assistant_enabled": [old, on]}, request, resource_id=f"tenant:{tenant.code}")
        return Response(HallSerializer(next(h for h in _halls(locale=locale_from_request(request)) if h["id"] == tenant.pk)).data)


class EvalIdentitiesView(AdminView):
    @extend_schema(operation_id="assist_admin_eval_identities_ensure", request=None,
                   responses={200: EvalIdentitiesSerializer})
    def post(self, request):
        account, officer, note = eval_identities.ensure(request.user, request)
        desc = (f"评测灵魂「{account.soul.name}」与评测官员 {officer.username}(角色 {officer.role},均不可登录)"
                f"在 {account.soul.tenant.code} 殿。{note}").strip()
        return Response(EvalIdentitiesSerializer({
            "eval_soul_account": account.pk, "eval_officer": officer.pk, "officer_username": officer.username,
            "officer_role": officer.role, "description": desc}).data)


class EvalCaseListView(AdminView, generics.ListCreateAPIView):
    serializer_class = EvalCaseSerializer
    queryset = AssistEvalCase.objects.all()
    pagination_class = None


class EvalCaseDetailView(AdminView, generics.RetrieveUpdateDestroyAPIView):
    serializer_class = EvalCaseSerializer
    queryset = AssistEvalCase.objects.all()


def _cases(side):
    qs = AssistEvalCase.objects.filter(active=True)
    return list(qs if side == "both" else qs.filter(side=side))


class EvalPreviewView(AdminView):
    @extend_schema(operation_id="assist_admin_eval_preview", request=EvalPreviewRequestSerializer,
                   responses={200: EvalPreviewSerializer, 400: AssistErrorSerializer})
    def post(self, request):
        body = EvalPreviewRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        try:
            preview = evals.preview(data["candidates"], _cases(data["side"]), request.user)
        except config.KeyRequiredError:
            return _key_required()
        return Response(EvalPreviewSerializer(preview).data)


class EvalRunListView(AdminView):
    @extend_schema(operation_id="assist_admin_eval_runs_list", responses={200: EvalRunSerializer(many=True)})
    def get(self, request):
        evals.fail_stale()
        return Response(EvalRunSerializer(AssistEvalRun.objects.all()[:50], many=True).data)

    @extend_schema(operation_id="assist_admin_eval_run_start", request=EvalStartSerializer,
                   responses={202: EvalRunSerializer, 400: AssistErrorSerializer})
    def post(self, request):
        from apps.soul_assist.tasks import run_eval

        body = EvalStartSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        run = evals.start(body.validated_data["confirm_token"], request.user)
        if run is None:
            return _error("确认已过期或已用过,请重新预估。", "invalid_confirm_token")
        # robust: the run exists; with the broker down it stays queued and `fail_stale` ends it, not a 500 here.
        transaction.on_commit(lambda: run_eval.delay(run.pk), robust=True)
        return Response(EvalRunSerializer(run).data, status=status.HTTP_202_ACCEPTED)


class EvalRunDetailView(AdminView, generics.RetrieveAPIView):
    serializer_class = EvalRunDetailSerializer
    queryset = AssistEvalRun.objects.prefetch_related("results")


class TryThrottle(throttling.UserRateThrottle):
    """试问每次都真花钱,而且不计用量、不受月度上限:按管理员计,每小时最多这么多次。
    (评测由单次条数上限与花费上限挡着;试问一次一条,挡的是连点。)"""

    scope = "assist_admin_try"
    # ASSIST_ADMIN_TRY_RATE lifts it for a deliberate batch, such as scripts/demo-record-assist.py.
    rate = os.getenv("ASSIST_ADMIN_TRY_RATE", "60/hour")


class TryView(AdminView):
    """§3.3 试问:以配置里的评测身份问一句,看回答与工具调用(只给工具名)。走正式的 `service.ask`
    —— 数据范围、审计(`"eval": true`)与正式提问相同;会话标 `is_eval`,不进本人列表;用量标 `is_eval`,
    不计用量与月度上限。不查总开关与每殿开关:与评测一样,管理员要在打开之前先试。"""

    throttle_classes = [TryThrottle]

    def handle_exception(self, exc):
        if isinstance(exc, exceptions.Throttled):
            return _error("试问太频繁,请稍后再试。", "rate_limited", status.HTTP_429_TOO_MANY_REQUESTS)
        if isinstance(exc, service.AssistError):
            return _error(str(exc), exc.code, exc.status)
        return super().handle_exception(exc)

    @extend_schema(operation_id="assist_admin_try", request=TryRequestSerializer,
                   responses={(200, "application/json"): TryResultSerializer,
                              (200, "text/event-stream"): stream_event_serializer("AssistTryStreamEvent",
                                                                                  TryStreamDoneSerializer),
                              400: AssistErrorSerializer, 429: AssistErrorSerializer, 503: AssistErrorSerializer})
    def post(self, request):
        body = TryRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        try:
            # 没给候选 = 生效配置,连同备用与断路器(None);给了只测这一套
            conn = config.candidate(data["candidate"], config.effective().connection) if "candidate" in data else None
        except config.KeyRequiredError:
            return _key_required()
        lang = corpus.corpus_locale(locale_from_request(request))
        try:
            if data.get("stream"):
                return evals.try_stream(data["side"], data["question"], conn, lang, request,
                                        lambda events, render: sse.response(request, events, render))
            result = evals.try_question(data["side"], data["question"], conn, lang, request)
        except evals.NoEvalIdentityError as missing:
            return _error("缺少评测身份,先创建评测身份。", missing.code)
        return Response(TryResultSerializer(result).data)


class UsageView(AdminView):
    @extend_schema(operation_id="assist_admin_usage", responses={200: UsageSerializer, 400: AssistErrorSerializer},
                   parameters=[OpenApiParameter("month", str, description="YYYY-MM,缺省本月")])
    def get(self, request):
        month = request.query_params.get("month")
        try:
            at = usage.month_of(month) if month else None
        except ValueError:
            return _error("month 要写成 YYYY-MM。", "invalid_month")
        eff = config.effective()
        return Response(UsageSerializer({**usage.report(usage.Prices(eff.prices, eff.backup_prices), at), "cap": eff.monthly_cap}).data)


class CorpusView(AdminView):
    @extend_schema(operation_id="assist_admin_corpus", responses={200: CorpusSerializer})
    def get(self, request):
        entries = [{"id": e["id"], "locale": locale, "audience": audience, "screens": e["screens"],
                    "civilizations": e["civilizations"], "tokens": usage.estimate_tokens(e["body"])}
                   for locale in corpus.LOCALES for audience in corpus.AUDIENCES
                   for e in corpus.entries(locale, audience)]
        prompts = usage.corpus_prompts(corpus)
        return Response(CorpusSerializer({"entries": entries, "prompts": prompts,
                                          "total_tokens": max(p["tokens"] for p in prompts),
                                          "threshold": usage.CORPUS_TOKEN_THRESHOLD}).data)



# ── 向量检索(docs/ARCHITECTURE-soul-assist.md §7.6)────────────────────────


def _embedding_body(eff: config.Effective):
    return EmbeddingConfigSerializer({
        **{k: config.current_value(eff, k) for k in config.EMBEDDING_KEYS},
        "embedding_url": config.redact_url(eff.embedding.url),
        "overridden": [k for k in eff.overridden if k in config.EMBEDDING_KEYS],
        "status": vectors.status(),
    }).data


class EmbeddingView(AdminView):
    @extend_schema(operation_id="assist_admin_embedding_retrieve", responses={200: EmbeddingConfigSerializer})
    def get(self, request):
        return Response(_embedding_body(config.effective()))

    @extend_schema(operation_id="assist_admin_embedding_update", request=EmbeddingUpdateSerializer,
                   responses={200: EmbeddingConfigSerializer, 400: AssistErrorSerializer})
    def patch(self, request):
        """地址、模型、截断维度任一变了,要先在 15 分钟内测通**同一套**(与供应商连接同一规则);k 与相似度下限不用。
        换模型或维度保存后 `status.needs_rebuild` 为真:检索在重建前退回整份语料,不会拿旧向量去比。"""
        body = EmbeddingUpdateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        with transaction.atomic():
            AssistConfig.objects.get_or_create(pk=1)
            row = AssistConfig.objects.select_for_update().get(pk=1)
            eff = config.effective(row)
            data = dict(body.validated_data)
            if data.get("embedding_url") == config.redact_url(eff.embedding.url):
                data["embedding_url"] = eff.embedding.url  # 回传的去敏地址 = 没改
            after = config.embedding_candidate(data, eff.embedding)
            if after != eff.embedding and not config.was_tested(after):
                return _error("向量模型配置变了:先用这套配置通过测试再保存。", "untested_embedding")
            config.save_changes(row, data, user=request.user, request=request,
                                description="assistant embedding config updated")
        return Response(_embedding_body(config.effective()))


class EmbeddingTestView(AdminView):
    @extend_schema(operation_id="assist_admin_embedding_test", request=EmbeddingCandidateSerializer,
                   responses={200: EmbeddingTestResultSerializer, 400: AssistErrorSerializer})
    def post(self, request):
        """对一句固定问题取向量:报延迟与返回维度。要了截断维度而返回的不是它 → `dims_mismatch`,判失败。"""
        body = EmbeddingCandidateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        base = config.effective().embedding
        data = dict(body.validated_data)
        if data.get("embedding_url") == config.redact_url(base.url):
            data["embedding_url"] = base.url
        emb = config.embedding_candidate(data, base)
        return Response(EmbeddingTestResultSerializer({
            **vectors.probe(emb), "embedding_url": config.redact_url(emb.url), "embedding_model": emb.model,
            "embedding_dims": emb.dims}).data)


class EmbeddingRebuildView(AdminView):
    @extend_schema(operation_id="assist_admin_embedding_rebuild", request=None,
                   responses={200: EmbeddingRebuildSerializer, 409: AssistErrorSerializer,
                              503: EmbeddingErrorSerializer})
    def post(self, request):
        """与 `manage.py sync_help_vectors` 同一个函数,同步执行(语料几十条,热模型约一两秒)。失败什么都不改。"""
        try:
            result = vectors.sync()
        except vectors.RebuildRunningError:
            return _error("正在重建,请稍后再看。", "rebuild_running", status.HTTP_409_CONFLICT)
        except vectors.EmbeddingError as exc:
            return problem(status.HTTP_503_SERVICE_UNAVAILABLE, "embedding_unavailable", "向量服务不可用,没有改动任何向量。",
                           error_kind=exc.kind)
        config.audit(request.user, "assistant vectors rebuilt",
                     {k: result[k] for k in ("embedded", "unchanged", "deleted", "model", "dims", "index", "dropped")},
                     request, resource_id="vectors")
        return Response(EmbeddingRebuildSerializer({**result, "status": vectors.status()}).data)


# ── 备用供应商(docs/ARCHITECTURE-soul-assist.md §13)────────────────────────


def _backup_body(eff: config.Effective):
    b = eff.backup
    until = failover.open_until(eff.connection)
    return BackupConfigSerializer({
        "configured": b is not None,
        "platform": platforms.current(eff.backup_platform, b) if b else None,
        "provider": config.provider_name(b.provider) if b else None,
        "base_url": config.redact_url(b.base_url) if b else None,
        "model": b.model if b else None, "effort": b.effort if b else None,
        "fallbacks": bool(b.fallbacks) if b else None, "prices": eff.backup_prices,
        "api_key": eff.key_state(b or config.NO_CONNECTION), "api_key_slot": config.key_slot(b) if b else None,
        "breaker": {"open": until is not None,
                    "open_until": None if until is None else datetime.fromtimestamp(until, tz=UTC),
                    "consecutive_failures": failover.failures(eff.connection), "threshold": failover.THRESHOLD,
                    "open_seconds": failover.OPEN_SECONDS},
        "primary_first_token_seconds": dj_settings.ASSISTANT_PRIMARY_FIRST_TOKEN_SECONDS,
    }).data


def _backup_candidate(data, base, keys=None):
    """(连接, 错误响应)。与主用同一套规则:换了平台或地址,那个平台存过 key 就用它(与主用同平台即共用),
    没存过才要求给 key。"""
    try:
        conn = config.candidate(data, base, keys)
    except config.KeyRequiredError:
        return None, _key_required()
    if not conn.provider or not conn.model:
        return None, _error("备用要有平台(或适配器)与模型。", "backup_incomplete")
    return conn, None


class BackupView(AdminView):
    """主用在出第一段文本之前失败(连不上、超时、429、5xx、402)时改用的供应商。草稿 → 测试 → 保存,
    与主用相同:连接的任何一项变了,都要先在 15 分钟内测通**同一套**(`config/backup/test/`)。"""

    @extend_schema(operation_id="assist_admin_backup_retrieve", responses={200: BackupConfigSerializer})
    def get(self, request):
        return Response(_backup_body(config.effective()))

    @extend_schema(operation_id="assist_admin_backup_update", request=BackupUpdateSerializer,
                   responses={200: BackupConfigSerializer, 400: AssistErrorSerializer})
    def patch(self, request):
        body = BackupUpdateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = dict(body.validated_data)
        with transaction.atomic():
            AssistConfig.objects.get_or_create(pk=1)
            row = AssistConfig.objects.select_for_update().get(pk=1)
            eff = config.effective(row)
            base = eff.backup or config.NO_CONNECTION
            data = config.unredact(data, base)
            after, problem = _backup_candidate(data, base, eff.keys)
            if problem is not None:
                return problem
            if after != base and not config.was_tested(after):
                return _error("备用的连接配置变了:先用这套配置通过连通测试再保存。", "untested_connection")
            prices = data.get("prices", eff.backup_prices)
            if eff.monthly_cap is not None and after.model not in prices:
                return _error("设了月度上限,备用的模型也要填价格。", "unpriced_backup_model")
            stored = {"platform": data.get("platform", eff.backup_platform), "provider": config.provider_name(after.provider),
                      "base_url": after.base_url, "model": after.model, "effort": after.effort,
                      "fallbacks": bool(after.fallbacks), "prices": prices}
            keys = {config.key_slot(after): data["api_key"]} if data.get("api_key") is not None else None
            config.save_changes(row, {"backup": stored}, user=request.user, request=request, keys=keys,
                                description="assistant backup provider updated")
        return Response(_backup_body(config.effective()))

    @extend_schema(operation_id="assist_admin_backup_delete", request=None, responses={200: BackupConfigSerializer})
    def delete(self, request):
        """删掉备用(连同它的 key)。之后主用失败就是失败,不再切换。"""
        with transaction.atomic():
            AssistConfig.objects.get_or_create(pk=1)
            row = AssistConfig.objects.select_for_update().get(pk=1)
            if config.effective(row).backup is not None:
                # 平台的 key 不删:它按平台存,主用(或以后再配的备用)可能正用着同一格
                config.save_changes(row, {"backup": None}, user=request.user, request=request,
                                    description="assistant backup provider removed")
        return Response(_backup_body(config.effective()))


class BackupTestView(AdminView):
    @extend_schema(operation_id="assist_admin_backup_test", request=CandidateSerializer,
                   responses={200: ConnectivityResultSerializer, 400: AssistErrorSerializer})
    def post(self, request):
        """与主用的连通测试同一个探针;测通后 15 分钟内可以保存这一套为备用。"""
        body = CandidateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        conn, problem = _backup_candidate(dict(body.validated_data), config.effective().backup or config.NO_CONNECTION)
        if problem is not None:
            return problem
        return Response(ConnectivityResultSerializer({
            **evals.probe(conn), "provider": config.provider_name(conn.provider), "model": conn.model}).data)
