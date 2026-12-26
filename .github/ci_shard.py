"""pytest plugin for ci.yml's backend matrix: keep only this shard's test files.

    PYTHONPATH=<repo>/.github CI_SHARD=2 CI_SHARDS=4 python -m pytest -p ci_shard ...

It deselects after collection, so every item pytest collects (testpaths, python_files, markers, all of
pytest.ini) lands in exactly one shard; a file list built outside pytest could miss one silently. Split by
file, not by test, so a module's fixtures run in one shard only. crc32, not hash(): hash() is salted per
process, and the xdist workers of one shard must deselect the same set.
ponytail: hashing ignores run time, so shards can be uneven; split on the junit durations if one lags.
"""
import os
import zlib


def shard_of(nodeid, shards):
    return zlib.crc32(nodeid.split("::", 1)[0].encode()) % shards


def pytest_collection_modifyitems(config, items):
    shard, shards = int(os.environ["CI_SHARD"]), int(os.environ["CI_SHARDS"])
    assert 0 <= shard < shards, (shard, shards)
    keep, drop = [], []
    for item in items:
        (keep if shard_of(item.nodeid, shards) == shard else drop).append(item)
    if drop:
        config.hook.pytest_deselected(items=drop)
        items[:] = keep
