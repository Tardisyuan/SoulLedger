"""
Menu views — tree structure with button resources.
"""
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema, extend_schema_view
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from apps.core.permissions import CodenamePermission, TenantPermission
from apps.core.problems import problem
from apps.core.reason import read_reason
from apps.core.tenant import ADMIN_ROLES, is_tenant_exempt
from apps.core.versioned import VersionedMemo
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin

from .access import is_menu_admin, menu_is_visible_to, visible_menus
from .button_access import visible_buttons
from .models import Menu, MenuButton
from .serializers import (
    MenuButtonConfigSerializer,
    MenuButtonCreateUpdateSerializer,
    MenuButtonSerializer,
    MenuCreateUpdateSerializer,
    MenuSerializer,
    MenuTreeSerializer,
)

#: What `MenuSerializer` reaches for on every row it renders.
#:
#: `GET /menus/` measured **37 queries** for ~16 menu rows on 2026-08-29 —
#: `get_children` and `get_buttons` each issued one per node, recursively — and
#: the sidebar calls this endpoint on every page load. `GET /menus/tree/` was
#: 15, because `tree` had already built a `children_map` by hand.
#:
#: Two levels of `children` because the seeded tree is two deep. A third level
#: would fall back to per-node queries — slower, never wrong — rather than
#: silently returning less.
_MENU_PREFETCH = (
    "buttons",
    "children",
    "children__buttons",
    "children__children",
    "children__children__buttons",
)

#: The unfiltered menu rows `GET /menus/` serves, one copy per process while `v:menus` is unchanged
#: (apps/core/versioned.py; review 2026-11-16 #7). The role / codename filter still runs per caller on the copy,
#: so nothing role-dependent is cached. Any Menu / MenuButton save or delete bumps it (apps/menus/apps.py).
menu_rows = VersionedMemo("menus")


def bump_menus(sender=None, using=None, **_kwargs):
    menu_rows.bump(using=using)


def _menu_rows(every):
    base = Menu.objects.all() if every else Menu.objects.filter(is_active=True)
    return list(base.prefetch_related(*_MENU_PREFETCH))


class MenuViewSet(AuditUserViewSetMixin, CodenameViewSetMixin, viewsets.ModelViewSet):
    """
    Menu CRUD ViewSet — supports tree structure with button resources.
    """
    permission_classes = [TenantPermission, CodenamePermission]
    # Reads and writes split deliberately, because this viewset is not
    # ADMIN-only: reads serve the navigation tree to every authenticated role
    # (get_queryset merely hides inactive menus from non-ADMIN), while only
    # ADMIN holds menu.manage below — CodenamePermission is now the real gate
    # on create/update/destroy, replacing the hardcoded `role != 'ADMIN'`
    # checks that used to live in perform_create/update/destroy. Binding
    # everything to the ADMIN-only menu.manage would deny `list` to every
    # non-ADMIN and take the whole navigation with it.
    #
    # menu.read is seeded and granted to all five roles by perm migration 0017;
    # menu.manage keeps the writes. The three read-only custom actions are
    # mapped explicitly — without an entry the mixin would derive menu.all /
    # menu.tree / menu.list_public, none of which exist.
    permission_codename = "menu"
    extra_permissions = {
        "create": ["menu.manage"],
        "update": ["menu.manage"],
        "partial_update": ["menu.manage"],
        "destroy": ["menu.manage"],
        "all": ["menu.read"],
        "tree": ["menu.read"],
        "list_public": ["menu.read"],
    }
    queryset = Menu.objects.all()
    serializer_class = MenuSerializer

    def get_serializer_class(self):
        if self.action in ['create', 'update', 'partial_update']:
            return MenuCreateUpdateSerializer
        return MenuSerializer

    def get_queryset(self):
        user = self.request.user
        if not user.is_authenticated:
            return Menu.objects.none()
        # ?show_deleted=true — the recycle bin's "show deleted" toggle
        # convention (Stage 4 §4.7). ADMIN-only: a non-ADMIN caller only
        # ever sees is_active menus regardless, so there's nothing for the
        # toggle to reveal there and Menu.all_objects is not exposed to it.
        show_deleted = self.request.query_params.get('show_deleted', '').lower() in ('1', 'true', 'yes')
        if getattr(user, 'role', None) in ADMIN_ROLES:
            base = Menu.all_objects if show_deleted else Menu.objects
            return base.all().prefetch_related(*_MENU_PREFETCH)
        # `roles` was consulted by `tree` and ignored here — and here is what the
        # sidebar calls (`useSidebarMenus` -> `menusApi.list()`), so a VIEWER was
        # served /tenants and /organizations, both roles=["ADMIN"]. Measured, not
        # inferred: 200 with 15 rows. Only ADMIN holds `menu.manage`, so no
        # non-ADMIN write path narrows with it.
        return visible_menus(
            Menu.objects.filter(is_active=True).prefetch_related(*_MENU_PREFETCH),
            user,
        )

    def list(self, request, *args, **kwargs):
        # The sidebar's call (no query parameters but the page) is served from `menu_rows`: the same rows
        # `get_queryset` returns, narrowed by the same `menu_is_visible_to`. Anything else takes the queryset path.
        # (A comment, not a docstring: drf-spectacular would publish a docstring as the operation's description.)
        user = request.user
        if set(request.query_params) - {"page", "page_size"} or not user.is_authenticated:
            return super().list(request, *args, **kwargs)
        every = is_menu_admin(user)
        # ponytail: the rows are shared by every request of this process, read-only (deepcopy drops their prefetch
        # caches: QuerySet.__deepcopy__ does not copy results). Copy them if a serializer ever writes to a row.
        rows = [m for m in menu_rows.get(every, lambda: _menu_rows(every)) if menu_is_visible_to(m, user)]
        page = self.paginate_queryset(rows)
        if page is None:
            return Response(self.get_serializer(rows, many=True).data)
        return self.get_paginated_response(self.get_serializer(page, many=True).data)

    def destroy(self, request, *args, **kwargs):
        """Soft-delete, recording who and why. The default ModelViewSet
        path (instance.delete() -> SoftDeleteMixin.delete()) calls
        soft_delete() with no arguments, so deleted_by/delete_reason are
        never set — fine for a model nothing reads those on, but this is
        the recycle bin's reference-data example (Stage 4 §4.7) and the bin
        listing shows both."""
        menu = self.get_object()
        # A live child under a deleted parent vanishes from the sidebar tree, and the bin's hard delete later
        # cascades over it for real (F-ADM-03). Delete the children first.
        if Menu.objects.filter(parent=menu).exists():
            return problem(status.HTTP_409_CONFLICT, "has_children", "Delete or move its sub-menus first.")
        reason = read_reason(request)
        menu.soft_delete(user=request.user, reason=reason)
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(responses=MenuSerializer(many=True))
    @action(detail=False, methods=["get"], pagination_class=None)
    def all(self, request):
        """GET /api/v1/menus/all/ - Get all menus (ADMIN only)"""
        if not is_tenant_exempt(request.user):
            return problem(status.HTTP_403_FORBIDDEN, None, "Only ADMIN can view all menus")
        menus = Menu.objects.filter(parent__isnull=True).order_by("order")
        # With no context, `MenuSerializer._caller()` finds no user and both
        # `get_children` and `get_buttons` fail closed — so this endpoint
        # returned every menu with empty children and empty buttons, which a
        # client cannot tell apart from a menu that genuinely has neither.
        # The two other call sites (`tree` below, and the recursive one in
        # `get_children`) always passed it.
        serializer = MenuSerializer(
            menus, many=True, context=self.get_serializer_context()
        )
        return Response(serializer.data)

    @extend_schema(responses=MenuTreeSerializer(many=True))
    @action(detail=False, methods=["get"], url_path="tree", pagination_class=None)
    def tree(self, request):
        """
        GET /api/v1/menus/tree/ — 完整资源树（含按钮），按角色过滤。

        返回当前用户可访问的菜单树，包含每层菜单的按钮资源。
        ADMIN 看到全部菜单和按钮。
        非 ADMIN 用户：菜单按 roles 过滤，按钮按 permission codename 过滤。
        """
        user = request.user
        user_role = getattr(user, 'role', None)

        # ADMIN sees everything
        if user_role in ADMIN_ROLES:
            top_menus = Menu.objects.filter(
                parent__isnull=True, is_active=True
            ).order_by("order").prefetch_related("buttons")
            # Pre-fetch all menus to avoid N+1 queries
            all_menus = Menu.objects.filter(is_active=True).prefetch_related('buttons')
            children_map = {}
            for menu in all_menus:
                if menu.parent_id:
                    children_map.setdefault(menu.parent_id, []).append(menu)
            serializer = MenuTreeSerializer(
                top_menus, many=True, context={'user': user, 'children_map': children_map}
            )
            return Response(serializer.data)

        # Non-admin: filter by role
        top_menus = Menu.objects.filter(
            parent__isnull=True, is_active=True
        ).order_by("order").prefetch_related("buttons")
        # Same rule as get_queryset, from the same function. Written twice it
        # would drift, which is how this gap opened in the first place: `tree`
        # honoured `roles` and `get_queryset` did not.
        accessible = [m for m in top_menus if menu_is_visible_to(m, user)]

        # Pre-fetch all menus to avoid N+1 queries
        all_menus = Menu.objects.filter(is_active=True).prefetch_related('buttons')
        children_map = {}
        for menu in all_menus:
            # Children were attached unfiltered, so an ADMIN-only child under a
            # shared parent reached every role that could see the parent. The
            # top-level filter alone was never the whole rule.
            if menu.parent_id and menu_is_visible_to(menu, user):
                children_map.setdefault(menu.parent_id, []).append(menu)

        serializer = MenuTreeSerializer(
            accessible, many=True, context={'user': user, 'children_map': children_map}
        )
        return Response(serializer.data)

    @extend_schema(responses=MenuSerializer(many=True))
    @action(
        detail=False,
        methods=["get"],
        url_path="list-public",
        pagination_class=None,
    )
    def list_public(self, request):
        """GET /api/v1/menus/list-public/ - Get accessible menus by role

        The role test used to be spelled out inline here -- `is_public = not
        menu.roles`, then `user_role in menu.roles or user_role == "ADMIN"` --
        which was the **third** hand-written copy of a rule
        `apps/menus/access.py` exists to hold one copy of. It agreed with the
        others on top-level menus and, because it serialised through
        `MenuSerializer`, leaked ADMIN-only *children* exactly as `/menus/` did.

        Now it asks `menu_is_visible_to` and hands the request down in the
        serializer context so `get_children` can filter too.
        """
        # The active rows `list` serves, prefetched and kept per process: reading the children and buttons of every
        # menu one query at a time made this the slowest call of the settings pages (5-小20).
        accessible = [m for m in menu_rows.get(False, lambda: _menu_rows(False))
                      if m.parent_id is None and menu_is_visible_to(m, request.user)]
        return Response(MenuSerializer(accessible, many=True, context={"request": request}).data)


@extend_schema_view(
    list=extend_schema(
        parameters=[
            OpenApiParameter(
                "menu_id",
                OpenApiTypes.INT,
                OpenApiParameter.QUERY,
                description=(
                    "Only the buttons under this menu. Read straight from "
                    "`query_params` in `get_queryset` rather than through a "
                    "filterset, so drf-spectacular cannot infer it: the generated "
                    "schema declared `query?: never`, and the frontend sent `menu` "
                    "for months against a backend reading `menu_id` — the filter "
                    "silently did nothing and every menu showed every button "
                    "(FL-03). Declared here so the contract carries the name."
                ),
            )
        ]
    )
)
class MenuButtonViewSet(AuditUserViewSetMixin, CodenameViewSetMixin, viewsets.ModelViewSet):
    """
    MenuButton CRUD — 按钮资源管理。

    绑定到 Menu 上的操作按钮，每个按钮关联一个 permission codename。
    """
    permission_classes = [TenantPermission, CodenamePermission]
    # Same split as MenuViewSet above: every role needs to read the button
    # resources to render its navigation, only ADMIN holds menu.manage, so
    # CodenamePermission is now the real gate on create/update/destroy —
    # replacing the hardcoded `role != 'ADMIN'` checks that used to live in
    # perform_create/update/destroy.
    permission_codename = "menu"
    extra_permissions = {
        "create": ["menu.manage"],
        "update": ["menu.manage"],
        "partial_update": ["menu.manage"],
        "destroy": ["menu.manage"],
        "config": ["menu.read"],
    }
    queryset = MenuButton.objects.select_related("menu").all()
    serializer_class = MenuButtonSerializer

    def get_serializer_class(self):
        if self.action in ['create', 'update', 'partial_update']:
            return MenuButtonCreateUpdateSerializer
        return MenuButtonSerializer

    def get_queryset(self):
        user = self.request.user
        if not user.is_authenticated:
            return MenuButton.objects.none()
        qs = super().get_queryset()
        # No tenant filtering here, deliberately: Menu and MenuButton are
        # global navigation metadata shared by every tenant — neither model
        # has a `tenant` field, and MenuViewSet above filters by role rather
        # than tenant for the same reason (M15 confirmed this as intended
        # design, not a gap). What stood here was a non-ADMIN-only
        # `qs.filter(menu__tenant=tenant)`, which could only ever raise
        # (FieldError/ValueError -> 500) because `Menu.tenant` does not
        # exist; every existing test authenticated as ADMIN and returned
        # before reaching it, so the suite stayed green while all four
        # non-ADMIN roles got a 500 from GET /menus/buttons/. Access is
        # already gated by menu.read / menu.manage via CodenameViewSetMixin.
        # Role/codename visibility, converged with the tree serializer.
        # `MenuTreeSerializer.get_buttons` filtered by `user_has_permission`
        # while this listed everything: two exits for one dataset, one filtered
        # and one not. Measured as JUDGE: `GET /menus/buttons/ -> 200, n=1`
        # showing `tenant.delete`, a button under a `roles=["ADMIN"]` menu.
        qs = visible_buttons(qs, user)

        # Filter by menu_id if provided
        menu_id = self.request.query_params.get('menu_id')
        if menu_id:
            qs = qs.filter(menu_id=menu_id)
        return qs

    @extend_schema(responses=MenuButtonConfigSerializer(many=True))
    @action(detail=False, methods=["get"], url_path="config", pagination_class=None, filter_backends=[])
    def config(self, request):
        """菜单按钮配置的生效集合(第四十批 W-b):每一行 = 某菜单(按 path)下某按钮(按 code)开着没有。

        页面上的关键按钮「权限码允许 **且** 这里允许」才显示;这里没有那一行 = 允许(存量部署不丢按钮)。
        所以要的是**全部**行,不按 `visible_buttons` 收窄:收窄会把一条「关」的行藏起来,
        前端读成「没有配置 = 显示」。不带 `permission` 字段(见 `MenuButtonConfigSerializer`)。
        """
        rows = MenuButton.objects.select_related("menu").filter(menu__is_deleted=False).order_by("menu_id", "order", "id")
        return Response(MenuButtonConfigSerializer(rows, many=True).data)

