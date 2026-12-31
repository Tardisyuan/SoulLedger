from django.urls import include, path
from rest_framework.routers import DefaultRouter

from apps.judgment import appeal_views, wangsi_views
from apps.soul_accounts import contact_email, device_login_views, export_views, me_views, mfa_views, session_views
from apps.soul_accounts.views import (
    InitialCredentialViewSet,
    OfficerCooldownShorteningViewSet,
    OfficerRebirthApplicationViewSet,
    SoulAccountMfaResetView,
    SoulAccountViewSet,
)

officer_router = DefaultRouter()
officer_router.register(r"accounts", SoulAccountViewSet, basename="soul-account")
officer_router.register(r"credentials", InitialCredentialViewSet, basename="soul-credential")
officer_router.register(r"rebirth-applications", OfficerRebirthApplicationViewSet, basename="soul-rebirth-application")
officer_router.register(r"cooldown-shortenings", OfficerCooldownShorteningViewSet, basename="soul-cooldown-shortening")

officer_urlpatterns = [
    # 在 router 之前:`accounts/<pk>/` 的详情路由不吃这个后缀,但顺序写明比靠正则互斥更不容易错。
    path("accounts/<uuid:pk>/reset-mfa/", SoulAccountMfaResetView.as_view(), name="soul-account-reset-mfa"),
    path("", include(officer_router.urls)),
]

soul_auth_urlpatterns = [
    path("login/", me_views.SoulLoginView.as_view(), name="soul-login"),
    path("refresh/", me_views.SoulRefreshView.as_view(), name="soul-refresh"),
    path("halls/", me_views.SoulHallsView.as_view(), name="soul-halls"),
    path("logout/", me_views.SoulLogoutView.as_view(), name="soul-logout"),
    path("mfa/verify/", mfa_views.SoulMfaVerifyView.as_view(), name="soul-mfa-verify"),
    path("device-login/", device_login_views.SoulDeviceLoginView.as_view(), name="soul-device-login"),
    path("device-login/revoke/", device_login_views.SoulDeviceLoginRevokeView.as_view(), name="soul-device-login-revoke"),
]

me_urlpatterns = [
    path("", me_views.MeView.as_view(), name="me"),
    path("password/", me_views.MePasswordView.as_view(), name="me-password"),
    path("welcomed/", me_views.MeWelcomedView.as_view(), name="me-welcomed"),
    path("contact-email/", contact_email.MeContactEmailView.as_view(), name="me-contact-email"),
    path("contact-email/verify/", contact_email.MeContactEmailVerifyView.as_view(), name="me-contact-email-verify"),
    path("contact-email/confirm/", contact_email.MeContactEmailConfirmView.as_view(), name="me-contact-email-confirm"),
    path("mfa/", mfa_views.MeMfaStatusView.as_view(), name="me-mfa"),
    path("mfa/setup/", mfa_views.MeMfaSetupView.as_view(), name="me-mfa-setup"),
    path("mfa/confirm/", mfa_views.MeMfaConfirmView.as_view(), name="me-mfa-confirm"),
    path("mfa/recovery-codes/", mfa_views.MeMfaRecoveryCodesView.as_view(), name="me-mfa-recovery-codes"),
    path("mfa/disable/", mfa_views.MeMfaDisableView.as_view(), name="me-mfa-disable"),
    path("device-login/", device_login_views.MeDeviceLoginView.as_view(), name="me-device-login"),
    path("sessions/", session_views.MeSessionsView.as_view(), name="me-sessions"),
    path("sessions/revoke-others/", session_views.MeSessionsRevokeOthersView.as_view(),
         name="me-sessions-revoke-others"),
    path("sessions/<uuid:session_id>/revoke/", session_views.MeSessionRevokeView.as_view(), name="me-session-revoke"),
    path("sign-ins/", session_views.MeSignInsView.as_view(), name="me-sign-ins"),
    path("export/", export_views.MeExportView.as_view(), name="me-export"),
    path("export/file/", export_views.MeExportFileView.as_view(), name="me-export-file"),
    path("life/", me_views.MeLifeView.as_view(), name="me-life"),
    path("past-lives/", me_views.MePastLivesView.as_view(), name="me-past-lives"),
    path("sentence-plan/", me_views.MeSentencePlanView.as_view(), name="me-sentence-plan"),
    path("rebirth-applications/", me_views.MeRebirthApplicationsView.as_view(), name="me-rebirth-applications"),
    path("rebirth-applications/cooldown-shortening/", me_views.MeCooldownShorteningView.as_view(),
         name="me-rebirth-cooldown-shortening"),
    path("rebirth-applications/seat/", me_views.MeRebirthSeatView.as_view(), name="me-rebirth-seat"),
    path("rebirth-applications/<uuid:application_id>/", me_views.MeRebirthApplicationDetailView.as_view(),
         name="me-rebirth-application"),
    path("rebirth-applications/<uuid:application_id>/appeal/", me_views.MeRebirthAppealView.as_view(),
         name="me-rebirth-appeal"),
    path("rebirth-applications/<uuid:application_id>/path-change/", me_views.MeRebirthPathChangeView.as_view(),
         name="me-rebirth-path-change"),
    path("judgment-appeals/", appeal_views.MeJudgmentAppealsView.as_view(), name="me-judgment-appeals"),
    path("judgment-appeals/<uuid:appeal_id>/withdraw/", appeal_views.MeJudgmentAppealWithdrawView.as_view(),
         name="me-judgment-appeal-withdraw"),
    path("wangsi/", wangsi_views.MeWangsiView.as_view(), name="me-wangsi"),
]
