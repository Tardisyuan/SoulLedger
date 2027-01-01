"""灵魂姓名里看不见的字符(用户走查 2026-12-31,2-小9):U+202E 之类会把整行文字反过来显示。收下名字时去掉。

不按 Unicode 的 Cf 一刀切:圣书体的排版控制符(U+13430 起)与零宽连字(U+200C / U+200D)是名字的一部分。
NUL 不在这里:它一直是报错而不是悄悄去掉(DRF 与 CSV 导入各有一句)。
"""
import re

from rest_framework import serializers

#: 新写的名字最长多少字。列宽仍是 255(已有的长名照旧留着、照旧能改别的栏);150 容得下最长的真名
#: (毕加索的洗礼名约 120 字),再长的在名册里只会把别的列挤出屏幕(R2-新8)。
NAME_MAX = 150

_SPACES = re.compile(r"[\t\n\v\f\r\x85\u2028\u2029]+")
_INVISIBLE = re.compile(r"[\x01-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]")


def clean_name(value: str) -> str:
    return _INVISIBLE.sub("", _SPACES.sub(" ", value)).strip()


class NameField(serializers.CharField):
    """去掉控制字符之后再查空与长度,所以只有控制字符的名字答「不能为空」。"""

    def run_validation(self, data=serializers.empty):
        return super().run_validation(clean_name(data) if isinstance(data, str) else data)
