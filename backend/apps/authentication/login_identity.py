"""登录框里填的那串字,指的是哪个账号。登录、忘记密码、登录日志共用。"""
from django.db.models import Q
from django.db.models.functions import Lower

from .models import User, UserRole

#: 对不上任何账号的用户名在登录日志里只留这么多字(5-U5):有人会把密码打进用户名框。
UNKNOWN_NAME_KEEPS = 3


def login_account(identifier):
    """登录框里的用户名或邮箱 → 那个没删除的账号(停用的也返回,由调用方决定怎么答);认不出 → None。

    依次认:一字不差的用户名;官员**已验证**的邮箱;只差大小写的用户名(恰好一个时)。后两样只认官员。
    一条查询答完三样,认得出与认不出花的时间一样(索引 `user_username_lower_idx` 与 `unique_user_email_among_live_rows`)。"""
    low = str(identifier).strip().lower()
    if not low:
        return None
    rows = list(User.objects.alias(_name=Lower("username"), _mail=Lower("email"))
                .filter(Q(_name=low) | Q(_mail=low) & ~Q(email="")).select_related("tenant"))
    exact = next((u for u in rows if u.username == identifier), None)
    if exact is not None:
        return exact
    officers = [u for u in rows if u.role != UserRole.SOUL]
    for found in ([u for u in officers if u.email_verified and u.email.lower() == low],
                  [u for u in officers if u.username.lower() == low]):
        if len(found) == 1:
            return found[0]
    return None


def username_taken(username) -> bool:
    """建号时的查重,不分大小写(登录也不分),连回收站里的一起算:唯一约束把它们也算在内。"""
    return User.all_objects.alias(_name=Lower("username")).filter(_name=username.lower()).exists()


def failed_login_subject(identifier) -> tuple[int | None, str]:
    """一次失败的登录记在谁名下:`(官员 id 或 None, 日志里的用户名)`。

    对得上账号(用户名或邮箱,删除的、停用的、邮箱没验证的都算)就原样记;是官员的话还记到本人名下,殿管理员才查得到(5-M2)。
    对不上任何账号的只留前几位加 `***`。"""
    name = str(identifier).strip()
    low = name.lower()
    rows = list(User.all_objects.alias(_name=Lower("username"), _mail=Lower("email"))
                .filter(Q(_name=low) | Q(_mail=low) & ~Q(email=""))) if low else []
    if not rows:
        keep = UNKNOWN_NAME_KEEPS if len(name) > UNKNOWN_NAME_KEEPS else 1
        return None, f"{name[:keep]}***" if name else ""
    rows.sort(key=lambda u: (u.username != name, u.is_deleted, u.username.lower() != low))
    who = rows[0]
    return (None if who.role == UserRole.SOUL else who.pk), name[:150]
