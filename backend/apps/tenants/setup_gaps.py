"""What a hall still lacks before it can hear its first case (2026-12-30): shown to its ADMIN on the welcome page and
to the hall-less administrators in the hall list. `GET /tenants/setup-gaps/`.

* `city_god` -- 地府 halls only: without a default one a soul from a place no city god holds opens no case there (`judgment/city_gods.py::NoCityGodError`).
* `judge` -- no active officer besides administrators may judge. An invited one counts: nothing more to do there.
* `admin` -- no active administrator of its own: until there is one, those above the hall decide the stops that are an
  administrator's (`workflow/stand_in.py`). Only the hall list ever shows it: a hall that lacks one has nobody to greet.
* `soul` -- nobody is registered.
"""
from apps.authentication.models import User
from apps.core.tenant import ADMIN_ROLE, is_admin
from apps.judgment import city_gods
from apps.judgment.models import CityGod
from apps.perm.checker import holders
from apps.soul_assist.eval_identities import OFFICER_USERNAME
from apps.souls.models import Soul


def _missing(tenant):
    if (city_gods.applies(tenant.known_civilization)
            and not CityGod.objects.filter(tenant=tenant, is_default=True).exists()):
        yield "city_god"
    if not any(not is_admin(u) and u.username != OFFICER_USERNAME for u in holders([tenant.pk], "judgment.execute")):
        yield "judge"
    if not User.objects.filter(tenant=tenant, role=ADMIN_ROLE, is_active=True).exists():
        yield "admin"
    if not Soul.objects.filter(tenant=tenant).exists():
        yield "soul"


def setup_gaps(tenants) -> list[dict]:
    # ponytail: up to four small queries a hall; group them if there are ever hundreds of halls.
    rows = ({"code": t.code, "missing": list(_missing(t))} for t in tenants)
    return [row for row in rows if row["missing"]]
