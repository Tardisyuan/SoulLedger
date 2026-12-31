"""
DRF permission classes for SoulLedger multi-tenant isolation.
"""
from django.core.exceptions import FieldDoesNotExist
from rest_framework import permissions

from apps.core.locale import in_request_language
from apps.core.tenant import (
    is_admin,
    is_civilization_admin,
    is_hall_less_admin,
    is_tenant_exempt,
    reaches_hall,
    residence_read_allowed,
    residence_readable,
)


def no_permission() -> str:
    """Said without the codename: it names an internal rule and tells the reader nothing they can act on."""
    return in_request_language("你没有做这件事的权限。", "You do not have permission to do this.")


class CodenamePermission(permissions.BasePermission):
    """Enforce the codenames a view declares, at the one layer that can see them.

    ``CodenameViewSetMixin.get_required_permissions()`` derives its answer from
    ``self.action`` — ``soul.delete`` for ``destroy``, ``soul.die`` for the
    ``die`` @action. That attribute is set by DRF in
    ``ViewSetMixin.initialize_request()``, which runs inside ``dispatch()``.

    ``PermissionMiddleware``, which was supposed to be doing this job, runs in
    the request phase — before Django has even resolved the URL, let alone
    instantiated the view. It reads ``request.view``, an attribute nothing in
    the pipeline sets, so it takes the ``view is None`` early return on every
    request ever made. Its ``process_view`` hook is no better: that fires
    before the view callable is invoked, so ``self.action`` still does not
    exist. There is no wiring that repairs middleware here; the codename
    contract is only satisfiable after ``initialize_request``.

    A DRF permission class is exactly that point. ``check_permissions()`` is
    called from ``APIView.initial()``, after ``initialize_request()`` has set
    ``action`` and after ``TenantMiddleware`` has set ``request.tenant``, and
    early enough that a denial costs nothing — the handler never runs, so no
    write can have landed.

    Pair it with ``TenantPermission``, do not replace it: this class answers
    "may this role do this kind of thing at all", and ``TenantPermission``
    answers "in this tenant". Both must hold.

    Declaring the codenames:

    * ViewSets get them from ``CodenameViewSetMixin`` (``permission_codename``
      plus ``extra_permissions``).
    * Plain ``APIView``s declare a ``get_required_permissions()`` method
      returning a list of codenames.

    Every declared codename must hold — the check is cumulative, matching what
    ``@require_permission`` documented and the middleware never delivered.

    Coupled to the permission cache, which is not obvious from either file.
    ``check_permission`` answers from ``apps.perm.cache`` with a 300s TTL, so
    this class is only as correct as that cache's invalidation. While the
    codenames were merely *reported* to the UI, a stale entry was a display
    bug. Now that they are *enforced*, a stale entry means a revoked permission
    keeps admitting requests for up to five minutes — the same defect promoted
    from cosmetic to security. Anything that writes ``Role``, ``RolePermission``
    or ``Permission`` rows must invalidate; note that ``bulk_create`` emits no
    ``post_save``, so the signal handlers alone are not sufficient cover.
    """

    def has_permission(self, request, view):
        from apps.perm.checker import check_permission

        if not request.user or not request.user.is_authenticated:
            return False  # Reject unauthenticated — let DRF's 401 take over

        get_perms = getattr(view, 'get_required_permissions', None)
        if not callable(get_perms):
            # The view declares nothing to enforce. Attaching this class to
            # such a view is a wiring mistake rather than a policy, and the
            # honest reading of "no codename declared" is "this class has no
            # opinion" — TenantPermission and any object-level rules still
            # apply. Kept permissive on purpose so a missing declaration
            # cannot silently lock an endpoint; the whole-project assertion in
            # apps/perm/test_codename_coverage.py is what catches the omission.
            return True

        required = get_perms()
        if not required:
            # Reachable for an action the mixin maps to nothing — an unrouted
            # or unmapped HTTP method, which DRF answers with 405 regardless.
            return True

        for codename in required:
            if not check_permission(request.user, codename):
                self.message = no_permission()
                return False
        return True


class TenantPermission(permissions.BasePermission):
    """
    Enforce tenant isolation at the DRF permission layer.

    - IsAuthenticated: unauthenticated requests are rejected (401)
    - SYSTEM_ADMIN bypasses tenant filtering (global); a hall-less ADMIN reaches its civilization's halls;
      an ADMIN bound to a hall is that hall's
    - All other authenticated users: request must have a valid tenant
    """

    def has_permission(self, request, view):
        if not request.user or not request.user.is_authenticated:
            return False  # Reject unauthenticated — let DRF's 401 take over

        # SYS_ADMIN bypasses tenant filtering (global access) — except while
        # viewing one hall (`hall_view`, apps/authentication/impersonation.py):
        # then the request's tenant must be that hall, and object checks below
        # compare against it like any hall-bound role.
        if is_tenant_exempt(request.user):
            return True
        # 文明管理员(§7.5):请求上没有殿;它能碰哪些行由 scope_to_tenant 与下面的对象检查按本文明收窄。
        if is_civilization_admin(request.user):
            return True

        # Must have a tenant on the request (set by TenantMiddleware)
        tenant = getattr(request, 'tenant', None)
        if tenant is None:
            return False

        hall_view = getattr(request.user, 'hall_view', None)
        if hall_view:
            return str(hall_view) == str(tenant.pk)

        # request.tenant comes from the access token's tenant_code claim
        # (apps.tenants.middleware, which runs before authentication and
        # so cannot itself see request.user). This runs later, in
        # check_permissions() — request.user is now the authenticated
        # user, so cross-check the token's claim against that user's
        # actual current tenant. Without this, a token minted before an
        # admin moved the user to a different tenant keeps granting
        # access under the old tenant_code until it expires: nothing else
        # in the request pipeline re-derives tenant from the user record.
        # user_tenant_id is None counts as a mismatch (fail closed) rather
        # than "no opinion" — every non-ADMIN user is assigned a tenant on
        # creation (see UserCreateSerializer), so a null tenant here means
        # something already went wrong upstream.
        user_tenant_id = getattr(request.user, 'tenant_id', None)
        return user_tenant_id is not None and str(user_tenant_id) == str(tenant.pk)

    def has_object_permission(self, request, view, obj):
        if not request.user or not request.user.is_authenticated:
            return False

        # SYS_ADMIN bypasses (not while viewing one hall — see has_permission)
        if is_tenant_exempt(request.user):
            return True
        if is_civilization_admin(request.user):
            return self._civilization_reaches(request.user, view, obj)

        tenant = getattr(request, 'tenant', None)
        if tenant is None:
            return False

        # Ask the MODEL whether it has a tenant column, not the INSTANCE
        # whether that column happens to be set.
        #
        # `getattr(obj, 'tenant', None) is None` collapsed two different facts
        # into one answer: "this model is not tenant-scoped" (allow — there is
        # nothing to compare) and "this row's nullable tenant FK is NULL"
        # (which is not the same thing at all). **18 of the 25 tenant FKs in
        # this project are `null=True`**, so the second case is not exotic.
        #
        # No exploitable path today: `scope_to_tenant` filters tenantless rows
        # out before object permissions run, so nothing reaches here with a
        # NULL tenant. But this class reads like the object-level backstop
        # behind that filter, and it was not one.
        has_tenant_column = False
        try:
            obj._meta.get_field("tenant")
            has_tenant_column = True
        except (FieldDoesNotExist, AttributeError):
            # Not a Django model, or a model without the column. Fall through
            # to the attribute — a plain object carrying a `tenant` still
            # carries an ownership claim, and refusing to look at it because it
            # has no `_meta` would be the same mistake in the other direction.
            pass

        # 暂居只读例外 —— 与 scope_to_tenant 的列表过滤是同一个判定(apps/core/tenant.py)。
        if residence_read_allowed(view) and residence_readable(obj, tenant):
            return True

        obj_tenant = getattr(obj, "tenant", None)
        if obj_tenant is None:
            # Two different facts, and only one of them means "allow":
            #   * the model has no tenant column  -> nothing to compare, allow;
            #   * the column exists and is NULL   -> an unowned row, refuse.
            return not has_tenant_column

        return str(obj_tenant.pk) == str(tenant.pk)


    @staticmethod
    def _civilization_reaches(user, view, obj):
        """The object rule for a civilization ADMIN: the row's hall is one of its civilization's halls (or, under the
        residence read exception, the soul's home is). A model with no tenant column is global, as below; a NULL
        tenant on a tenant-bearing model is SYSTEM_ADMIN's."""
        try:
            obj._meta.get_field("tenant")
        except (FieldDoesNotExist, AttributeError):
            if getattr(obj, "tenant", None) is None:
                return True
        tenant_id = getattr(obj, "tenant_id", None)
        if tenant_id is None and getattr(obj, "tenant", None) is not None:
            tenant_id = obj.tenant.pk
        if reaches_hall(user, tenant_id):
            return True
        if residence_read_allowed(view):
            soul = obj if hasattr(obj, "home_tenant_id") else getattr(obj, "soul", None)
            home = getattr(soul, "home_tenant_id", None)
            return home is not None and reaches_hall(user, home) and residence_readable(obj, soul.home_tenant)
        return False


class IsAdminPermission(permissions.BasePermission):
    """
    Permission class that only allows ADMIN role users — a hall's ADMIN included. It answers "is this an
    administrator", not "of what": pair it with ``TenantPermission`` and a scoped queryset, which keep a
    hall-bound ADMIN inside its hall. Configuration shared by every hall takes ``IsGlobalAdminPermission``
    instead (2026-10-29).
    """

    def has_permission(self, request, view):
        if not request.user or not request.user.is_authenticated:
            return False
        return is_admin(request.user)

    def has_object_permission(self, request, view, obj):
        return is_admin(request.user)


class IsGlobalAdminPermission(permissions.BasePermission):
    """Only SYSTEM_ADMIN (`apps/core/tenant.py::is_tenant_exempt`). For configuration that is not one
    hall's — creating halls, roles and the permission matrix, the assistant's provider settings: a write
    there by a hall's ADMIN would change every other hall (user, 2026-10-29), and by a civilization ADMIN
    every other civilization (2026-11-15). Answers 403."""

    message = "Only the system administrator may do this."

    def has_permission(self, request, view):
        return bool(request.user and request.user.is_authenticated and is_tenant_exempt(request.user))

    def has_object_permission(self, request, view, obj):
        return self.has_permission(request, view)


class IsHallLessAdminPermission(permissions.BasePermission):
    """SYSTEM_ADMIN or a civilization ADMIN (`is_hall_less_admin`): actions over several halls whose rows are
    then narrowed by the scoped queryset — a civilization ADMIN reaches its civilization's halls only."""

    message = "Only an administrator not bound to a hall may do this."

    def has_permission(self, request, view):
        return bool(request.user and request.user.is_authenticated and is_hall_less_admin(request.user))

    def has_object_permission(self, request, view, obj):
        return self.has_permission(request, view)


class HasValidApiKey(permissions.BasePermission):
    """
    Permission class for endpoints authenticated by
    ``apps.death_sync.authentication.APIKeyAuthentication`` instead of Django
    session/JWT auth.

    ``APIKeyAuthentication.authenticate()`` returns ``(AnonymousUser(),
    api_key)`` on success — ``AnonymousUser`` because there is no real Django
    user in play, by design, for an external-system credential. That makes
    ``request.user.is_authenticated`` permanently ``False`` for these views no
    matter how valid the key is, so the project-wide default
    (``IsAuthenticated``) rejects every request before the view runs. This
    class checks the thing ``APIKeyAuthentication`` actually sets on success —
    ``request.api_key`` — instead of ``request.user``.

    Deliberately not ``AllowAny``: when no ``Authorization: ApiKey ...``
    header is present at all, ``APIKeyAuthentication.authenticate()`` returns
    ``None`` (this authenticator "does not apply," not "auth failed"), so
    ``request.api_key`` is never set. ``AllowAny`` would let that request
    reach the view anyway, and these views read ``request.api_key``
    unconditionally in places (e.g. ``DeathRegistrationViewSet.create()``),
    which would crash with ``AttributeError`` (500) instead of cleanly
    denying (401/403). Requiring ``request.api_key`` to be set closes that
    gap: no key or an invalid/expired/inactive key never reaches the view,
    because ``APIKeyAuthentication`` either leaves it unset or raises
    ``AuthenticationFailed`` itself before this class ever runs.
    """

    def has_permission(self, request, view):
        return getattr(request, "api_key", None) is not None

    def has_object_permission(self, request, view, obj):
        # These views scope their querysets to request.api_key already
        # (see DeathRegistrationViewSet.get_queryset / WebhookViewSet.get_
        # queryset), so an object reachable via get_object() already belongs
        # to the authenticated key. No separate object-level check is needed
        # here — this mirrors has_permission for defense in depth.
        return getattr(request, "api_key", None) is not None


def user_has_permission(user, codename):
    """
    Check if a user has a specific permission codename.
    Delegates to apps.perm.checker.check_permission (single source of truth).
    """
    from apps.perm.checker import check_permission
    return check_permission(user, codename)
