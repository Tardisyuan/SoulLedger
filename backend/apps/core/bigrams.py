"""「%张三%」 by index. A trigram index needs three characters, and most Chinese names have two: a search for one read
the whole table. `sl_bigrams(VARIADIC text[])` lists every two neighbouring characters of its arguments, upper-cased;
a GIN index on it answers "which rows contain both characters side by side in one of these columns".

`holds(columns, term)` is a condition every row of `<column>__icontains=term` meets (for any of the columns), so it is
ANDed to that filter: it narrows by index, and the icontains still decides. True for a term of one character, which has
no pair, and off PostgreSQL, where neither the function nor the index exists.
"""
from django.db import DEFAULT_DB_ALIAS, connections
from django.db.models import BooleanField, Func, Q, TextField, Value
from django.db.models.functions import Cast

#: Only pg_catalog functions inside: an index expression is rebuilt with an empty search_path (restore, VACUUM FULL).
FUNCTION = """
CREATE OR REPLACE FUNCTION sl_bigrams(VARIADIC parts text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT DISTINCT substr(u.part, i, 2)
    FROM (SELECT upper(p) AS part FROM unnest(parts) AS p) AS u,
         LATERAL generate_series(1, length(u.part) - 1) AS i)
$$"""


def expression(columns):
    """The indexed expression. The `::text` is what `holds` compiles to."""
    return "sl_bigrams(VARIADIC ARRAY[{}])".format(", ".join(f'("{c}")::text' for c in columns))


def add_index(schema_editor, name, table, columns):
    if schema_editor.connection.vendor != "postgresql":
        return
    schema_editor.execute(FUNCTION)
    schema_editor.execute(
        f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {name} ON {table} USING gin (({expression(columns)}))")


def drop_index(schema_editor, name):
    if schema_editor.connection.vendor == "postgresql":  # the function stays: another index may use it
        schema_editor.execute(f"DROP INDEX CONCURRENTLY IF EXISTS {name}")


def _bigrams(*values):
    return Func(*(Cast(v, TextField()) for v in values), function="sl_bigrams",
                template="%(function)s(VARIADIC ARRAY[%(expressions)s])", output_field=TextField())


def holds(columns, term):
    if len(term) < 2 or connections[DEFAULT_DB_ALIAS].vendor != "postgresql":
        return Q()
    return Q(Func(_bigrams(*columns), _bigrams(Value(term)), template="(%(expressions)s)", arg_joiner=" @> ",
                  output_field=BooleanField()))
