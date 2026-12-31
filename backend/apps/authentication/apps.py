from django.apps import AppConfig


class AuthenticationConfig(AppConfig):
    default_auto_field = 'django.db.models.BigAutoField'
    name = 'apps.authentication'

    def ready(self):
        # 删除的官员进回收站,可以恢复(5-U8)。`domain`:只恢复,不彻底删除 —— 审计、登录日志与案件都还指着这个人。
        # 灵魂账号不在里面,它们跟着灵魂走。
        from django.db.models import Q

        # registry: as the other apps do, once every model is loaded
        from apps.core.recycle_bin import register_bin_type, register_restore_check

        from .models import User, UserRole
        from .user_admin import officer_restore_refusal

        register_bin_type("user", User, "domain", lambda user: user.username, listable=~Q(role=UserRole.SOUL))
        register_restore_check(officer_restore_refusal)
