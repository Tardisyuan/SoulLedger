"""问数的四步(docs/ARCHITECTURE-ask-data.md §2):召回 → 模型出 SQL → 闸门 → 只读执行。视图与 `manage.py ask_data` 共用。

殿只来自调用方(`request.tenant` / 命令的 `--tenant`),不来自问题,不来自模型。模型只看到问题、召回到的表说明与
今天的日期,不看任何一行数据;结果只回给官员(沿用 docs/ARCHITECTURE-officer-assist.md §2.2)。

失败一律抛 `AskDataError(status, code, sql)`:码是对外契约(闸门的码见 gate.py,执行器的码见 executor.py)。
"""
import json
import time

from django.db import connections

from apps.core.dates import hall_today
from apps.core.problems import Refusal
from apps.core.tenant import request_tenant
from apps.soul_assist import features
from apps.soul_assist.ask_data import evals, executor, gate, schema
from apps.soul_assist.redact import data_block

MAX_QUESTION = 500
#: 审计行的 `resource`(每次接口调用一行,`_audit`)。
AUDIT_RESOURCE = "ask_data"
#: 执行器用的数据库别名。测试把它换成一个以只读角色登录的临时别名。
ALIAS = executor.ALIAS

SYSTEM = (
    "You write ONE PostgreSQL SELECT statement that answers an officer's question about the case data of their own "
    "hall in SoulLedger. Use only the tables and columns listed in the facts; any other table or column is refused. "
    "Never filter by hall or tenant: the database shows only the officer's own hall. Never use SELECT * or t.*; "
    "name the columns. One statement only, no semicolon-separated second statement, no writes, no locking clauses. "
    "Use plain SQL functions (count, sum, avg, min, max, date_trunc, extract, age, make_date, generate_series, coalesce, "
    "CASE). Dates are relative to "
    "`today` in the facts. Reply with the SQL in one ```sql fenced block and nothing else."
)

#: 执行器的码 → HTTP 状态。其余(超时、权限、只读、执行出错、执行器自己拒的)是这条 SQL 不行:400。
_STATUS = {executor.NOT_CONFIGURED: 503, executor.NO_TENANT: 403}


class AskDataError(Refusal):
    def __init__(self, status, code, sql=None):
        super().__init__(code, code, status, **({} if sql is None else {"sql": sql}))
        self.sql = sql


def configured(tenant_id, using=None) -> bool:
    """有这个殿要读的那个别名(分库时是它所在分库的)。"""
    return executor.alias_for(tenant_id, using or ALIAS) in connections


def run_sql(sql, tenant_id, *, using=None) -> dict:
    """闸门 → 执行器。`--sql` 演示与接口共用后半段。"""
    verdict = gate.check(sql)
    if not verdict.ok:
        raise AskDataError(400, verdict.code, sql)
    try:
        result = executor.run(sql, tenant_id, using=using or ALIAS)
    except executor.ExecutionError as exc:
        raise AskDataError(_STATUS.get(exc.code, 400), exc.code, sql) from exc
    return {"sql": sql, "columns": result.columns, "rows": result.rows, "truncated": result.truncated,
            "elapsed_ms": result.elapsed_ms}


def generate(request, question, *, today=None, conn=None):
    """召回 → 模型 → SQL(回复里没有就是 None)。模型不可用抛 `features.FeatureUnavailableError`。"""
    found = schema.recall(question)
    facts = {"today": (today or hall_today(request_tenant(request))).isoformat(), "tables": schema.describe(found.tables)}
    done = features.complete("ask_data", request, system=SYSTEM, facts=json.dumps(facts, ensure_ascii=False),
                             prompt=data_block("question", question[:MAX_QUESTION]), conn=conn)
    return evals.extract_sql(done.text)


def ask(request, question) -> dict:
    """一次接口调用,恰好一行审计(2026-11-21 决定 3):成功、闸门拒、执行器拒、没配库、模型不可用都记。
    审计写不进去就整次调用失败(500),结果不回给官员 —— 和导出一样,没有留痕就没有数据(`apps/core/exports.py`)。"""
    started = time.monotonic()
    try:
        result = _ask(request, question)
    except AskDataError as exc:
        _audit(request, question, sql=exc.sql, outcome=exc.code, result=None, started=started)
        raise
    _audit(request, question, sql=result["sql"], outcome="ok", result=result, started=started)
    return result


def _ask(request, question) -> dict:
    tenant = getattr(request, "tenant", None)
    if tenant is None:
        raise AskDataError(403, executor.NO_TENANT)  # 没绑殿的 ADMIN 不开放(§9 Q2);不调模型
    if not configured(tenant.pk):
        raise AskDataError(503, executor.NOT_CONFIGURED)  # 先于模型:没有库就不花模型的钱
    try:
        sql = generate(request, question)
    except features.FeatureUnavailableError as exc:
        raise AskDataError(exc.status, exc.code) from exc
    return run_sql(sql or "", tenant.pk)


def _audit(request, question, *, sql, outcome, result, started):
    """谁、哪个殿、问题、模型的 SQL、结果码、返回行数与是否截断、整次调用(含召回与模型)的毫秒数。**不存结果数据**:
    列名与行只回给官员。写在殿的主库上(`write_audit_row`,经 `_write_row`:在业务事务里,写不进去就抛)。"""
    from apps.audit.models import AuditAction
    from apps.audit.signals import write_audit_row
    from apps.core.client_ip import get_client_ip

    user = request.user if request.user.is_authenticated else None
    write_audit_row(
        tenant_id=getattr(getattr(request, "tenant", None), "pk", None), user_id=getattr(user, "pk", None),
        action=AuditAction.READ, resource=AUDIT_RESOURCE,
        description=f"ask_data {outcome}"[:500],
        changes={"question": question, "sql": sql, "outcome": outcome,
                 "rows": None if result is None else len(result["rows"]),
                 "truncated": None if result is None else result["truncated"],
                 "elapsed_ms": round((time.monotonic() - started) * 1000)},
        ip_address=get_client_ip(request), user_agent=request.META.get("HTTP_USER_AGENT", "")[:500])


def eval_hooks(tenant_id, *, using=None):
    """`evals.evaluate` 的 check 与 execute:真闸门、真执行器(`ask_data_eval` 与 tests/test_ask_data_evals.py 共用)。"""

    def check(sql):
        verdict = gate.check(sql)
        return None if verdict.ok else verdict.code

    def execute(sql):
        try:
            result = executor.run(sql, tenant_id, using=using or ALIAS)
        except executor.ExecutionError as exc:
            return {"code": exc.code}
        return {"rows": result.rows, "truncated": result.truncated}

    return check, execute
