"""
URL configuration for SoulLedger project.
"""
import posixpath
import re

from django.conf import settings
from django.contrib import admin
from django.http import Http404
from django.urls import include, path, re_path
from django.views.static import serve as static_serve
from drf_spectacular.views import SpectacularAPIView, SpectacularSwaggerView
from rest_framework.authentication import SessionAuthentication
from rest_framework.routers import DefaultRouter

from apps.authentication.views import UserViewSet
from apps.chat import urls as chat_urls
from apps.chat.image_views import ChatImageFileView
from apps.core.app_version import AppVersionView
from apps.core.health import HealthCheck, HealthCheckDetailed, HealthCheckReady
from apps.core.jwt_fallback import jwks_view
from apps.core.metrics import metrics_view
from apps.core.permissions import IsAdminPermission
from apps.core.recycle_bin_views import RecycleBinViewSet
from apps.judgment.attachment_views import CaseAttachmentFileView
from apps.judgment.dossier import DossierViewSet
from apps.social import soul_urls as social_urls
from apps.social.media_views import PostMediaFileView
from apps.soul_accounts import urls as soul_account_urls
from apps.soul_accounts.authentication import OfficerJWTAuthentication
from apps.soul_assist import urls as soul_assist_urls

_DOCS_ACCESS = {
    "authentication_classes": [OfficerJWTAuthentication, SessionAuthentication],
    "permission_classes": [IsAdminPermission],
}

# User management router (registered at api/v1/users/ via path)
user_router = DefaultRouter()
user_router.register(r'', UserViewSet, basename='user')

# Global recycle bin router (registered at api/v1/recycle-bin/ via path) —
# not model-backed, so it's routed the same standalone way as UserViewSet
# rather than through an app-local urls.py. See apps/core/recycle_bin_views.py.
recycle_bin_router = DefaultRouter()
recycle_bin_router.register(r'', RecycleBinViewSet, basename='recycle-bin')

def _serve_media(request, path, document_root=None):
    """DEBUG-only /media/ that refuses anything under MEDIA_ROOT/private/.

    The check runs on the normalised, case-folded path, not on the URL text: a
    regex on the URL let `/media/PRIVATE/…` through on a case-insensitive disk
    (macOS), and `//private`, `./private`, `avatars/../private` are the same
    directory spelled differently.
    """
    parts = posixpath.normpath(path.replace("\\", "/")).lstrip("/").split("/")
    if parts and parts[0].casefold() == "private":
        raise Http404
    return static_serve(request, path, document_root=document_root)


# Errors outside a DRF view, in the API's one error shape (apps/core/problems.py). Django uses these when DEBUG is off.
handler400 = "apps.core.problems.bad_request"
handler403 = "apps.core.problems.permission_denied"
handler404 = "apps.core.problems.not_found"
handler500 = "apps.core.problems.server_error"

urlpatterns = [
    path("admin/", admin.site.urls),
    path("health/", HealthCheck.as_view(), name="health"),
    # Readiness (DB + Redis reachable; 503 otherwise). Public, cached 5 s, says nothing about which failed.
    path("health/ready/", HealthCheckReady.as_view(), name="health_ready"),
    # JWT verifying key; 404 unless JWT_SIGNING is asymmetric (config/settings.py).
    path(".well-known/jwks.json", jwks_view, name="jwks"),
    path("api/v1/app-version/", AppVersionView.as_view(), name="app-version"),
    path("health/detailed/", HealthCheckDetailed.as_view(), name="health_detailed"),
    # Prometheus (apps/core/metrics.py): closed unless METRICS_TOKEN / METRICS_ALLOWED_IPS is set.
    path("metrics/", metrics_view, name="metrics"),
    path("api/v1/auth/", include("apps.authentication.urls")),
    path("api/v1/users/", include(user_router.urls)),
    path("api/v1/recycle-bin/", include(recycle_bin_router.urls)),
    path("api/v1/tenants/", include("apps.tenants.urls")),
    path("api/v1/souls/", include("apps.souls.urls")),
    path("api/v1/judgment/", include("apps.judgment.urls")),
    # 卷宗:一件案子的只读聚合(apps/judgment/dossier.py)。只挂 list / retrieve / desk,不用路由器。
    path("api/v1/dossiers/", DossierViewSet.as_view({"get": "list"}), name="dossier-list"),
    path("api/v1/dossiers/desk/", DossierViewSet.as_view({"get": "desk"}, **DossierViewSet.desk.kwargs), name="dossier-desk"),
    path("api/v1/dossiers/<uuid:pk>/", DossierViewSet.as_view({"get": "retrieve"}), name="dossier-detail"),
    path("api/v1/disposition/", include("apps.disposition.urls")),
    path("api/v1/ledger/", include("apps.ledger.urls")),
    path("api/v1/reincarnation/", include("apps.reincarnation.urls")),
    path("api/v1/realms/", include("apps.realms.urls")),
    path("api/v1/actors/", include("apps.actors.urls")),
    path("api/v1/events/", include("apps.events.urls")),
    path("api/v1/perm/", include("apps.perm.urls")),
    path("api/v1/menus/", include("apps.menus.urls")),
    path("api/v1/audit-logs/", include("apps.audit.urls")),
    path("api/v1/", include("apps.workflow.urls")),
    path("api/v1/notifications/", include("apps.notifications.urls")),
    path("api/v1/dispatch/", include("apps.dispatch.urls")),
    path("api/v1/officer-app/", include("apps.officer_app.urls")),
    # 受刑计划(docs/ARCHITECTURE-sentence-plan.md)。阶段 1 只读。
    path("api/v1/sentence-plans/", include("apps.sentence_plan.urls")),
    path("api/v1/death-sync/", include("apps.death_sync.urls")),
    path("api/v1/organizations/", include("apps.org.urls")),
    path("api/v1/social/", include("apps.social.urls")),
    path("api/v1/scheduler/", include("apps.scheduler.urls")),
    # 灵魂端(2026-09-17)。三段前缀对应三种调用者:官员管理灵魂账号、灵魂换令牌、
    # 灵魂读写本人数据。认证分界见 apps/soul_accounts/authentication.py。
    path("api/v1/soul-accounts/", include(soul_account_urls.officer_urlpatterns)),
    path("api/v1/soul-auth/", include(soul_account_urls.soul_auth_urlpatterns)),
    path("api/v1/me/", include(soul_account_urls.me_urlpatterns)),
    # 推送设备与偏好(apps/soul_push)。同一个 /me/ 前缀、同一个 SoulAPIView 分界。
    path("api/v1/me/", include("apps.soul_push.urls")),
    # 聊天(apps/chat)。灵魂侧同样在 /me/ 之下;/chat/ 是官员的殿司收件箱,走官员令牌。
    path("api/v1/me/", include(chat_urls.me_urlpatterns)),
    path("api/v1/chat/", include(chat_urls.officer_urlpatterns)),
    # 灵魂端助手(apps/soul_assist)。同一个 /me/ 前缀、同一个 SoulAPIView 分界。
    path("api/v1/me/", include("apps.soul_assist.urls")),
    # 官员端助手:同一个服务层,另一段前缀、另一种令牌(docs/ARCHITECTURE-officer-assist.md §3)。
    path("api/v1/assist/", include(soul_assist_urls.officer_urlpatterns)),
    # 问数:官员问本殿的数据,模型写 SQL,只读角色 + RLS 执行(docs/ARCHITECTURE-ask-data.md)。
    path("api/v1/ask-data/", include(soul_assist_urls.ask_data_urlpatterns)),
    # 助手管理页(只许 ADMIN;docs/ARCHITECTURE-assist-admin.md)。
    path("api/v1/assist-admin/", include(soul_assist_urls.admin_urlpatterns)),
    # 灵魂朋友圈(2026-09-17)。灵魂侧在 /me/ 之下,与上面两段同一条认证分界;
    # 官员审核后台是另一段前缀、另一套码名(social.moderate),两者不共用路由。
    path("api/v1/me/social/", include(social_urls.me_social_urlpatterns)),
    path("api/v1/social-moderation/", include(social_urls.moderation_urlpatterns)),
    # 朋友圈帖子图片的文件出口:签名地址、每次重查可见性(apps/social/media_views.py)。
    path("api/v1/social-media/<uuid:media_id>/", PostMediaFileView.as_view(), name="social-media-file"),
    # 书信图片的文件出口:同一种签名地址、每次重查参与方(apps/chat/image_views.py)。
    path("api/v1/chat-images/<uuid:image_id>/", ChatImageFileView.as_view(), name="chat-image-file"),
    # 案卷附件的文件出口:同一种签名地址(10 分钟)、每次重查权限(apps/judgment/attachment_views.py)。
    path("api/v1/case-attachments/<uuid:attachment_id>/", CaseAttachmentFileView.as_view(), name="case-attachment-file"),
    # API docs
    # 仅 ADMIN(与 /health/detailed/ 同一套认证与权限,DEBUG 下也不放开)。门禁与前端类型生成
    # 走 SchemaGenerator / `manage.py spectacular`,不走这两个 HTTP 路由。浏览器里的 Swagger 页
    # 带不了 Bearer 头,靠同源 session(登录 /admin/ 后)取 schema。
    path("api/schema/", SpectacularAPIView.as_view(**_DOCS_ACCESS), name="schema"),
    path("api/docs/", SpectacularSwaggerView.as_view(url_name="schema", **_DOCS_ACCESS), name="swagger-ui"),
]

# Uploaded avatars under DEBUG (the route below exists only when DEBUG is on); in
# production nginx serves /media/ from the shared volume and this adds nothing.
#
# THIS LINE WAS ONCE THE HOLE (BP-05). It used to sit here with neither setting
# defined, so Django's defaults applied: MEDIA_URL "/" and MEDIA_ROOT "" — the
# process's working directory. Under DEBUG that served `backend/` as a static
# tree: `GET /config/settings.py` answered 200, and `GET /.env` would have
# handed over the database and Redis credentials, unauthenticated. It was
# removed, and came back on 2026-09-14 only together with an explicit
# MEDIA_URL "/media/" and a MEDIA_ROOT of its own (config/settings.py).
# tests/test_debug_does_not_serve_the_source_tree.py runs a DEBUG child process
# and asserts both halves: the source tree is 404, and /media/ reaches
# MEDIA_ROOT and nothing beside it (django.views.static.serve joins with
# safe_join, so `..` cannot climb out).
#
# `media/private/` is refused (in any spelling — see `_serve_media`): 朋友圈 post images live there and are only
# served through the signed, access-checked /api/v1/social-media/ view. nginx
# refuses the same prefix in production (nginx.conf).
if settings.DEBUG:
    urlpatterns += [re_path(
        rf"^{re.escape(settings.MEDIA_URL.lstrip('/'))}(?P<path>.*)$", _serve_media,
        {"document_root": settings.MEDIA_ROOT},
    )]

