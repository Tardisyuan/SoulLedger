"""评测专用的两个身份(用户 2026-09-29 定:灵魂一个、测评官员一个)。

只有 `ensure()` 会写 `AssistConfig.eval_soul_account` / `eval_officer`:PATCH 不认这两个字段,
所以「评测身份」只可能是本模块造的 —— 管理员不能把真灵魂或 ADMIN 指成评测身份。
两个身份都是**不可用密码**(从不登录);官员是判官 JUDGE,绝不是 ADMIN(用户 2026-11-07 定;此前是 MODERATOR,
它改为只管朋友圈审核后几乎没有工具可演练)。判官持 judgment.read / workflow.read,队列、待审批、my_permissions
三个工具能演练;不持 soul_inbox.read,收件箱计数那两条评测的正确答法是「无权」(soul_assist/0017)。
`ensure()` 每次都把角色写回 OFFICER_ROLE,已部署的评测官员下次 ensure 时随之改成判官。
"""
from django.db import transaction

from apps.soul_assist import config
from apps.soul_assist.models import AssistConfig

SOUL_NAME = "问一问评测灵魂"
OFFICER_USERNAME = "assist-eval-officer"
OFFICER_ROLE = "JUDGE"


def live_account(account_id):
    """配置里的评测灵魂账号还在用就返回它;被删 / 停用 / 转世退役就是 None。"""
    from apps.soul_accounts.models import SoulAccount

    if account_id is None:
        return None
    return (SoulAccount.objects.select_related("user")  # no soul join: control's mirror lags the shard
            .filter(pk=account_id, retired_at__isnull=True, user__is_active=True).first())


def live_officer(user_id):
    from apps.authentication.models import User

    if user_id is None:
        return None
    return User.objects.select_related("tenant").filter(pk=user_id, is_active=True).exclude(role="SOUL").first()


def tagged_ids(context=None):
    """`(评测灵魂的 soul_id, 评测官员的 user_id)`,给灵魂详情与用户管理打「评测专用」标签。官员照旧列出;
    灵魂不进列表、导出与统计(用户 2026-12-31,改了 2026-09-29 的「显示,不隐藏」),见 `without_eval_soul`。按配置行判断,不看是否还在用。恰好一次查询(连表取 soul_id);传入序列化器的 `context`
    就在一次请求里只查一次 —— 列表的每一行共用同一个 context。"""
    if context is not None and "_eval_identity_ids" in context:
        return context["_eval_identity_ids"]
    ids = AssistConfig.objects.filter(pk=1).values_list("eval_soul_account__soul_id", "eval_officer_id").first()
    ids = ids or (None, None)
    if context is not None:
        context["_eval_identity_ids"] = ids
    return ids


def without_eval_soul(souls):
    """`souls`(Soul 查询集)去掉评测灵魂:灵魂列表、导出、总簿与每日快照用。按 id 打开详情不受影响。"""
    soul_id = tagged_ids()[0]
    return souls if soul_id is None else souls.exclude(pk=soul_id)


def _tenant():
    from apps.tenants.models import Tenant

    tenant = Tenant.objects.filter(code="CN_DIYU", is_active=True).first()
    if tenant is not None:
        return tenant, ""
    tenant = Tenant.objects.filter(is_active=True).order_by("pk").first()
    if tenant is None:
        raise RuntimeError("没有可用的殿(租户),造不出评测身份。")
    return tenant, f"没有 CN_DIYU,改用第一个在用的殿 {tenant.code}。"


def _make_soul(tenant):
    from django.utils import timezone

    from apps.sentence_plan.models import SentencePlan, SentencePlanStatus
    from apps.soul_accounts import services
    from apps.soul_accounts.models import AccountOrigin, InitialCredential
    from apps.souls.models import Soul, SoulState

    soul = Soul.objects.create(name=SOUL_NAME, tenant=tenant, current_state=SoulState.REINCARNATING)
    account, _ = services.provision_account(soul, AccountOrigin.OFFICER)
    # 开号会签一个初始密码与凭据:评测灵魂从不登录,把它们都废掉。
    account.user.set_unusable_password()
    account.user.save(update_fields=["password"])
    account.must_change_password = False
    account.initial_password_expires_at = None
    account.save(update_fields=["must_change_password", "initial_password_expires_at"])
    InitialCredential.objects.filter(account=account).delete()
    # 受刑计划已完成、在轮回中(与 tests/soul_account_support.py::sentence_served 一致)。
    SentencePlan.all_objects.create(soul=soul, tenant_id=soul.home_tenant_id or soul.tenant_id, cycle=account.cycle,
                                    status=SentencePlanStatus.COMPLETED, completed_at=timezone.now())
    return account


def _make_officer(tenant):
    from apps.authentication.models import User

    user = User.objects.filter(username=OFFICER_USERNAME).first()
    if user is None:
        user = User(username=OFFICER_USERNAME, role=OFFICER_ROLE, tenant=tenant, display_name="问一问评测官员")
    user.role, user.is_active = OFFICER_ROLE, True  # 复活时也不许留在更高的角色上
    user.set_unusable_password()
    user.save()
    return user


def ensure(admin, request=None):
    """幂等:缺哪个补哪个,存在的原样保留。返回 `(account, officer, note)`。"""
    with transaction.atomic():
        AssistConfig.objects.get_or_create(pk=1)
        row = AssistConfig.objects.select_for_update().get(pk=1)
        account, officer, note = live_account(row.eval_soul_account_id), live_officer(row.eval_officer_id), ""
        refs = {}
        if account is None or officer is None:
            tenant, note = _tenant()
            if account is None:
                account = _make_soul(tenant)
                refs["eval_soul_account_id"] = account.pk
            if officer is None:
                officer = _make_officer(tenant)
                refs["eval_officer_id"] = officer.pk
        if refs:
            config.save_changes(row, user=admin, description="assistant eval identities created", request=request,
                                refs=refs)
    return account, officer, note
