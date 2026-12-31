"""撤掉的审判、删掉的城隍与土地公在回收站里的样子(`apps/core/recycle_bin.py`;`JudgmentConfig.ready` 调 `register`)。

三种都是业务记录(kind "domain"):能恢复,没有永久删除。恢复前先问还放不放得回去,放不回去的答 400 与一个 code,
一行都不恢复。
"""
from django.db.models import Q

from apps.core.recycle_bin import register_bin_type, register_restore_check
from apps.death_sync.models import TudiGod
from apps.dispatch.services import WITHDRAWN_FOR_DISPATCH
from apps.judgment.models import CityGod, Judgment, JudgmentKind, open_judgments
from apps.sentence_plan.services import in_progress_plan
from apps.souls.models import Soul, SoulState


def _hall_location(row):
    civilization = row.tenant.known_civilization if row.tenant_id else None
    return {"kind": "civilization", "value": civilization} if civilization else None


def _refused(code, detail):
    return {"code": code, "detail": detail}


def case_restore_refusal(cascade_id):
    """A withdrawn case comes back on its own only while its soul could still be judged in it: the soul is there, has
    no other open case, is in the same life and hall, and is not past judgment. A case deleted together with its soul
    comes back with it, whatever the soul's state (nothing changed it while it was in the bin)."""
    for case in Judgment.all_objects.filter(delete_cascade_id=cascade_id, is_deleted=True, verdict__isnull=True):
        soul = Soul.all_objects.filter(pk=case.soul_id).first()
        if soul is not None and soul.is_deleted and soul.delete_cascade_id == cascade_id:
            continue
        if soul is None or soul.is_deleted:
            return _refused("restore_soul_deleted", "The soul of this case is deleted; restore the soul first.")
        if open_judgments(soul).exists():
            return _refused("open_case", "This soul already has another open case.")
        original = case.kind == JudgmentKind.ORIGINAL
        if (soul.life_index != case.cycle
                or (original and (soul.current_state != SoulState.JUDGING or soul.tenant_id != case.tenant_id))
                or (not original and in_progress_plan(soul) is None)):
            return _refused("restore_case_over", "The soul has moved on; this case could no longer be concluded.")
    return None


def god_restore_refusal(cascade_id):
    """The unique names, and the rules the editors enforce on save, asked again: another may have taken the place."""
    for model in (CityGod, TudiGod):
        for god in model.all_objects.filter(delete_cascade_id=cascade_id, is_deleted=True):
            live = model.objects.filter(tenant_id=god.tenant_id)
            if live.filter(name=god.name).exists():
                return _refused("name_taken", f"This hall already has another one named {god.name!r}.")
            if model is TudiGod:
                if god.city_god_id is not None and god.city_god.is_deleted:
                    return _refused("restore_city_god_deleted", "Its city god is deleted; restore that one first.")
                continue
            mine = {str(r).casefold() for r in god.regions or ()}
            if any(str(r).casefold() in mine for other in live for r in other.regions or ()):
                return _refused("region_taken", "Another city god of this hall now has one of its places.")
    return None


def register():
    # A case the dispatch withdrew (`dispatch.services`) is not in the bin: `reopen_on_return` opens it again.
    register_bin_type("judgment", Judgment, "domain", lambda case: f"{case.case_number} · {case.soul.name}",
                      listable=Q(verdict__isnull=True) & ~Q(delete_reason=WITHDRAWN_FOR_DISPATCH),
                      location=_hall_location, under=Soul)
    register_bin_type("city_god", CityGod, "domain", lambda god: god.name, location=_hall_location)
    register_bin_type("tudi_god", TudiGod, "domain", lambda god: god.name, location=_hall_location)
    register_restore_check(case_restore_refusal)
    register_restore_check(god_restore_refusal)
