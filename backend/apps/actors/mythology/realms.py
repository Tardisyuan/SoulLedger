"""Realm tables for the four cosmologies, and the one parent/child link.

Moved verbatim out of ``seed_mythology.py``; see that command's docstring
for how the rows are matched and ``apps.actors.mythology`` for the corpus
provenance contract.

Cross-references in the comments below ("above", "below", "this file") were
written when every table in this package was one module; see the package
docstring in ``apps/actors/mythology/__init__.py``. Every table they name is
importable from that package.

NOT SPLIT PER CIVILIZATION, AND THAT IS THE POINT OF THE PARAGRAPH ABOVE.
This is the largest file in the package (826 lines) and the only one holding
all four cosmologies — ``actors_*`` and ``statutes_*`` are one civilization or
one corpus each, so splitting this would follow the convention. It was
considered on 2026-09-01, under CLAUDE.md's 500-line rule, and refused:

**there are twenty positional cross-references in the comments below**
("the tenth court's row below", "the paragraph above", "the seven terraces
below", "superbia the root above them"). A mechanical split turns twenty true
sentences into twenty possibly-false ones, silently — which is the exact
defect class the 2026-08-29 audit spent 181 findings closing. ``REALM_PARENTS``
sits between the Greek and Egyptian tables and links rows across them, so it
has no obvious home either.

Splitting this file is a rewrite of its commentary, not a move of its data. If
it is done, do it as its own change with the cross-references rewritten one by
one — not as a line-count exercise.
"""
from apps.realms.models import CommediaRegion, RealmFork, RealmKind, RealmType

# --------------------------------------------------------------------------
# Realms
# Fields: realm_code, name_local, name_zh, name_en, name_egy, realm_type,
#         tier, description, memory_reset_mechanism, is_eternal, cycle_limit
# memory_reset_mechanism values track apps.disposition.models.MemoryResetMechanism.
# --------------------------------------------------------------------------
# THE TEN COURTS ARE TEN REALMS — one row each, `tier` == 殿号, display name ==
# the sitting king's title. This used to be eleven Chinese realms in which the
# ten courts did not appear at all as places: eight HELL rows named after
# *punishments* (剑树狱, 寒冰狱, 烊铜狱) or after whichever king happened to be
# filed there (阎罗殿, 泰山府), with five of them doubling up two or three kings
# each — 秦广王 and 楚江王 both in DY_03_QISHI, 阎罗王 and 平等王 and 判官 all in
# DY_10_YAMA. The numbers in the codes were their own third opinion: DY_03_QISHI
# was named "Seventh Court Qishi", and DY_10_YAMA was "第十殿 / 阎罗殿" while the
# actor tables (correctly) seat 阎罗王 in the fifth court. Nothing could be
# stated about a court without first asking which of the three numbering
# schemes was meant.
#
# So: ten HELL realms, `DY_COURT_NN_<KING>`, where NN is the court number, is
# the row's `tier`, and is the number in `name_zh`/`name_en`. `name_zh` is
# character-for-character the king's `title_zh` in CHINESE_ACTORS below, and
# `name_en` his `title_en`; tests/test_seed_mythology.py asserts that identity,
# so the court cannot be renamed in one table and not the other.
#
# The `DY_COURT_` prefix is what keeps the numbering unambiguous. The three
# realms that are *not* courts keep their existing codes and stay outside that
# namespace — DY_01_HEAVEN is the first heaven, not the first court, and the
# distinction is now visible in the code itself rather than resting on the
# reader knowing which DY_01 is meant.
#
# 剑树狱 / 寒冰狱 / 烊铜狱 are gone as first-class realms. They are 小地狱 —
# instruments inside a court, not courts — and keeping them alongside the ten
# would have re-created exactly the ambiguity this replaces. realms/0012
# repoints anything that referenced them onto the court whose 大地狱 covers the
# same offence and tombstones the rows; see that migration for the mapping.
CHINESE_REALMS = [
    # NOT ETERNAL, AND IT WASHES. This row used to say "no reincarnation" with
    # `is_eternal=True`, so every PASSED Chinese soul ended SETTLED and never
    # came back — the one outcome the documents rule out. 天道 is the highest of
    # the 三善道, not an exit from the wheel: its reward is 「福报盛，然有尽时」
    # and 福尽仍入轮回 (docs/07_六道轮回详解.md §二, docs/05_系统建模建议.md
    # §2.1); a soul found innocent goes 「直接投胎」 / 「善人径投」
    # (docs/11_地府审判制度与冥律.md §3.1, §3.3). So the heaven is a stay, and
    # the soul leaves it the way every Chinese soul is reborn — through the
    # broth (§3.1 第十二步「喝孟婆汤 → 投胎」), which is why the mechanism is
    # MENGPO and tests/test_seed_mythology.py's washing guard lists this row
    # beside the ten courts.
    #
    # NO LONGER USED (user 2026-10-29, review L). 地府判无罪直接候转世(docs/11 §3.1, §3.3), so nothing is sent
    # here any more. The row stays — old dispositions and paths name it — but it is never offered as a choice
    # (`apps/realms/models.py::RETIRED_REALM_CODES`).
    ("DY_01_HEAVEN", "天界", "第一层天界", "First Heaven", "Tianjie", RealmType.BLISS, 1,
     "No longer used (2026-10-29): an acquitted soul of Diyu goes straight to rebirth. "
     "Formerly: pure merit souls - highest bliss, for as long as the merit lasts; "
     "when it is spent the soul returns to the wheel", "MENGPO", False, None),
    # SOURCE NOT FOUND. 「杨柳宫」 could not be located as an underworld place in
    # 《玉历宝钞》, in 《佛说预修十王生七经》, or in the general folklore material
    # searched for the 2026-08-14 cast review — see
    # docs/lore-verification/verify-cn-cast.md §3.9, which files it as
    # 「查不到出处」 rather than as a fabrication, and allows that it may be this
    # project's own invention or borrowed from a novel or a game.
    #
    # It is kept, and labelled, rather than deleted. An invented realm that says
    # it is invented costs nothing; a deletion would destroy a deliberate
    # fictional element on the strength of a failed search, and "I could not
    # find it" is not "it does not exist". Whoever knows where this came from
    # should replace this note with the answer.
    ("DY_02_YANGLIU", "杨柳宫", "杨柳宫", "Yangliu Palace", "Yangliu", RealmType.BLISS, 2,
     "Souls awaiting reunion with loved ones. SOURCE UNKNOWN: no underworld "
     "place by this name appears in 《玉历宝钞》 or 《十王经》; treat as this "
     "project's own element until a source is produced",
     # NONE, and this one is settled on the row's own terms rather than on a
     # source, because it has none. A realm whose stated purpose is reunion
     # with loved ones cannot also wipe the memory of them; the two halves of
     # this row contradicted each other. Since the place is this project's
     # invention the question is a design one, and the design already answered
     # it in the description.
     "NONE", False, None),
    # "washed by Mengpo broth" was struck from this description. 《玉历宝钞》
    # 「孟婆神」 puts the 醧忘台 「居第十殿，冥王殿前六桥之外」 and has the broth
    # drunk after sentence and before rebirth — so a soul that has drunk it
    # here, before being judged, would face its court with no memory of the
    # life being judged. The tenth court's row below already says this
    # correctly; only the holding pen and the 孟婆 actor row disagreed.
    # …and the mechanism column is now NONE, which is what the paragraph above
    # said and this row did not. That commit struck the description text and
    # moved the 孟婆 actor, and left `memory_reset_mechanism="MENGPO"` behind —
    # so the row went on asserting, in the one field a machine reads, exactly
    # the thing its own comment had just refuted.
    #
    # It was decoration until `987905f`, which made `create_from_judgment` copy
    # the realm's mechanism onto the disposition. From then on a Chinese soul
    # held for retrial — `_route_chinese` sends PURGATORY and RETRY here —
    # carried a record saying its memory had been wiped before its case was
    # heard. Found by reading the four tenants side by side: the Greek table
    # solved the identical question the other way and its comment describes the
    # Chinese pattern as "on every court a soul can be sentenced to", which the
    # holding pen is not.
    ("DY_00_PURGATORY", "待审所", "待审所", "Holding Hall", "Daishensuo", RealmType.PURGATORY, 1,
     "Souls awaiting judgment - held before the first court reads the ledger",
     "NONE", False, None),
    ("DY_COURT_01_QINGUANG", "第一殿", "第一殿秦广王", "First Court Qinguang", "Wesekhet 1 · Qinguang",
     RealmType.HELL, 1,
     "Intake court - the Ledger of Life and Death is read and the soul's case "
     "opened at the 孽镜台 (Mirror of Retribution); no punishment is administered here", "MENGPO", False, None),
    ("DY_COURT_02_CHUJIANG", "第二殿", "第二殿楚江王", "Second Court Chujiang", "Wesekhet 2 · Chujiang",
     RealmType.HELL, 2,
     "活大地狱 - the mildest punishment court; abducting the young, seizing "
     "others' property, maiming others' eyes, ears, hands or feet", "MENGPO", False, 100),
    # 忤逆尊长 is the offence 《玉历》 actually opens the third court with, and it
    # was the one missing: the row read "evil tongue, false witness,
    # oath-breaking", of which only 教唆兴讼 (incitement to litigation) has a
    # counterpart in the text. Note that filial offence is split across two
    # courts in 《玉历》 — defying one's elders here, failing to keep or bury
    # one's parents at the eighth — and the repo had put all of it at the eighth.
    ("DY_COURT_03_SONGDI", "第三殿", "第三殿宋帝王", "Third Court Songdi", "Wesekhet 3 · Songdi",
     RealmType.HELL, 3,
     "黑绳大地狱 - 忤逆尊长, 教唆兴讼, 背恩失节: defying one's elders, inciting "
     "litigation, betraying a trust", "MENGPO", False, 80),
    ("DY_COURT_04_WUGUAN", "第四殿", "第四殿五官王", "Fourth Court Wuguan", "Wesekhet 4 · Wuguan",
     RealmType.HELL, 4,
     "合大地狱 - refusing grain tax and rent, fraud in trade", "MENGPO", False, 60),
    ("DY_COURT_05_YANLUO", "第五殿", "第五殿阎罗王", "Fifth Court Yanluo", "Wesekhet 5 · Yanluo",
     RealmType.HELL, 5,
     "叫唤大地狱 and the 十六诛心小地狱 - the court that tries the intent behind "
     "the act: malice, ingratitude, envy, miserliness. The 望乡台 stands here",
     "MENGPO", False, 50),
    ("DY_COURT_06_BIANCHENG", "第六殿", "第六殿卞城王", "Sixth Court Biancheng", "Wesekhet 6 · Biancheng",
     RealmType.HELL, 6,
     "大叫唤大地狱 - sacrilege and irreverence", "MENGPO", False, 40),
    ("DY_COURT_07_TAISHAN", "第七殿", "第七殿泰山王", "Seventh Court Taishan", "Wesekhet 7 · Taishan",
     RealmType.HELL, 7,
     "热恼大地狱 - taking bones for medicine, scattering of kin", "MENGPO", False, 30),
    # COURTS 8 AND 9 ARE SWAPPED BETWEEN THE TWO MAJOR SYSTEMS, AND THIS REPO
    # FOLLOWS 《玉历宝钞》. 《佛说预修十王生七经》 and the Daoist tradition seat
    # 平等王 at the eighth and 都市王 at the ninth; 《玉历宝钞》 reverses them, and
    # that is what is seeded here and in COURT_NUMBERS. Both are real orderings
    # and neither is a mistake — but which one is in force has to be recorded,
    # because a reader checking these rows against a 十王经-based source will
    # find two courts apparently transposed and has no way to tell a version
    # difference from a bug. The rest of the file is 玉历 too (楚江 not 初江,
    # 卞城 not 变成, 泰山 not 太山), so the choice is at least consistent.
    ("DY_COURT_08_DUSHI", "第八殿", "第八殿都市王", "Eighth Court Dushi", "Wesekhet 8 · Dushi",
     RealmType.HELL, 8,
     "大热恼大地狱 - unfilial conduct: the parent left unkept in life and unburied in death", "MENGPO", False, 20),
    ("DY_COURT_09_PINGDENG", "第九殿", "第九殿平等王", "Ninth Court Pingdeng", "Wesekhet 9 · Pingdeng",
     RealmType.HELL, 9,
     "阿鼻大地狱 - the deepest hell; murder, arson, the crimes with no remedy",
     "MENGPO", False, 10),
    ("DY_COURT_10_ZHUANLUN", "第十殿", "第十殿转轮王", "Tenth Court Zhuanlun", "Wesekhet 10 · Zhuanlun",
     RealmType.HELL, 10,
     "The wheel of rebirth - sentences are complete; the next life is assigned "
     "and the broth of forgetting drunk. No punishment is administered here",
     "MENGPO", False, None),
]

EUROPEAN_REALMS = [
    # NOT LETHE. This row carried `memory_reset_mechanism="LETHE"` along with
    # every other European realm, and heaven is the one place in the Commedia
    # where the claim is easiest to disprove: the blessed remember, and their
    # remembering is most of what Paradiso consists of — Piccarda names the
    # convent she was taken from (Par. III), Justinian recounts the
    # whole history of the eagle (Par. VI), Cacciaguida tells Dante about
    # twelfth-century Florence and about Dante's own exile (Par. XV-XVII).
    # Lethe is also nowhere near here: it runs at the summit of Mount
    # Purgatory, and a soul reaches heaven having already crossed it, which
    # makes the reset a thing that happened to it somewhere else. A field
    # naming the mechanism *this realm* applies is the wrong place to record a
    # river two realms down the road.
    ("EU_HEAVEN", "天国", "天国", "Kingdom of Heaven", "Pet", RealmType.BLISS, 1,
     "Eternal paradise - the highest bliss realm in Christian tradition", "NONE", True, None),
    # The mountain as a whole. It is a container now — the seven terraces below
    # hang off this row by `parent_realm` (see REALM_PARENTS) — so its
    # description says what the container holds instead of describing a single
    # undifferentiated waiting room.
    #
    # THIS ROW KEEPS LETHE — the only one of the eleven realms that used to
    # carry it still doing so. The mountain is not a level, it is the whole
    # ascent, and the ascent ends in the water: a soul admitted here leaves by
    # being drawn through Lethe and then Eunoè at the summit (Purg. XXXI,
    # XXXIII) and by no other exit. So "what happens to memory in this realm"
    # has an answer for the container even though seven of its eight parts
    # answer NONE. The alternative reading — that a container should say NONE
    # and let the summit sub-realm carry the mechanism alone — was considered
    # and rejected: it would make this row, the destination
    # `DispositionService._route_european` sends every PURGATORY and RETRY
    # verdict to, state that no memory reset occurs on a mountain whose own
    # description names both rivers.
    ("EU_PURGATORY", "炼狱", "炼狱", "Purgatory", "Ta Hesmen", RealmType.PURGATORY, 1,
     "Mount Purgatory entire: Ante-Purgatory (Purg. I-IX), the seven terraces "
     "and the Earthly Paradise at the summit, all of which are its sub-realms. "
     "Every soul admitted here is already saved; the suffering is remedial and "
     "it ends. The memory reset happens at the summit, in EU_EARTHLY_PARADISE "
     "after the seventh terrace — not on the way up",
     "LETHE", False, None),
    # ----------------------------------------------------------------------
    # THE SEVEN TERRACES OF MOUNT PURGATORY.
    #
    # WHY THEY EXIST. The seven capital sins were seeded in 925eba8 as seven
    # DEADLY_SIN statutes carrying a `dante_circle`, and were withdrawn whole in
    # 8308204: Dante does not layer hell by the seven sins. He layers it on
    # Aristotle's tripartition — incontinenza / malizia / matta bestialitade,
    # said outright by Virgil in Inf. XI.79-84 — and pride, envy and sloth have
    # no circle at all. The structure that IS ordered by the seven is this one,
    # Purgatorio X-XXVII, and the repo did not model it, so the withdrawn
    # articles had nowhere to return to. These seven rows are that anchor.
    #
    # ORDER IS THE POINT. Bottom to top: pride, envy, wrath, sloth, avarice,
    # gluttony, lust. `tier` is the terrace number, exactly as `tier` is the
    # circle number for EU_HELL_* and the court number for DY_COURT_*. Dante's
    # own reason for that order is the theory of disordered love Virgil gives in
    # Purg. XVII: terraces 1-3 are love perverted (aimed at a neighbour's harm),
    # terrace 4 is love defective, terraces 5-7 are love excessive. It is not
    # Gregory the Great's order and must not be credited to him — his seven
    # (Moralia in Job XXXI.xlv.87) are inanis gloria, invidia, ira, tristitia,
    # avaritia, ventris ingluvies, luxuria, with superbia the root above them
    # rather than one of them, and no acedia at all.
    #
    # SUB-REALMS, NOT REPLACEMENTS. EU_PURGATORY stays and stays a destination:
    # `DispositionService._route_european` sends every PURGATORY/RETRY verdict
    # to it, and the mountain is one place with parts, not seven places that
    # happen to be near each other. So these seven point at it through
    # `Realm.parent_realm` — the field's first use in seeded data. (Lethe used
    # to stand on this row too, which was the mountain-wide version of the same
    # error: it put the river on every terrace. It stands on
    # EU_EARTHLY_PARADISE now, which is where Dante puts it.)
    #
    # DESTINATIONS BY SIN, NEVER BY MAGNITUDE (2026-10-28). A terrace is chosen
    # by WHICH sin: a deed filed under an EU-DS-T* article (`SoulRecord.statute`)
    # names it, and `DispositionService._route_european` sends a PURGATORY soul
    # to the lowest terrace it cites (the climb is bottom to top). No cited
    # capital sin → the mountain, as before. Routing by karma magnitude would
    # reproduce the circle-severity ladder that made "seven sins over nine
    # circles" look plausible; tests/test_purgatorio_terraces.py asserts the
    # ladder still reaches no terrace.
    #
    # NO LETHE ON THE WAY UP. All eleven European realms carried
    # memory_reset_mechanism=LETHE, which is wrong for the nine circles (Dante's
    # damned keep their memories — Francesca, Ulysses, Ugolino all recount their
    # lives) and wrong here: Lethe is at the summit, in the Earthly Paradise,
    # after the seventh terrace. These rows say NONE, and so do the nine circles
    # and heaven now; the two rows that still say LETHE are the mountain and
    # EU_EARTHLY_PARADISE, which is the only place the water actually is.
    ("EU_PURGATORY_T1_PRIDE", "炼狱第一层", "第一层 - 傲慢", "First Terrace - Pride",
     "Ta Hesmen 1 · Superbia", RealmType.PURGATORY, 1,
     "First terrace: pride. The penitent walks bent double beneath a great "
     "stone, past carved exempla of humility (Purg. X-XII). Love perverted. "
     "Pride has no circle in the Inferno at all — this is its only place in "
     "the poem",
     "NONE", False, None),
    ("EU_PURGATORY_T2_ENVY", "炼狱第二层", "第二层 - 嫉妒", "Second Terrace - Envy",
     "Ta Hesmen 2 · Invidia", RealmType.PURGATORY, 2,
     "Second terrace: envy. The penitent's eyelids are sewn shut with iron "
     "wire (Purg. XIII-XV). Love perverted. Envy has no circle in the Inferno "
     "either; the withdrawn EU-DS-07 gave it an iron cage in the eighth "
     "circle, and no part of the poem contains one",
     "NONE", False, None),
    ("EU_PURGATORY_T3_WRATH", "炼狱第三层", "第三层 - 愤怒", "Third Terrace - Wrath",
     "Ta Hesmen 3 · Ira", RealmType.PURGATORY, 3,
     "Third terrace: wrath. The penitent walks through thick, blinding, "
     "choking smoke (Purg. XV-XVII). Love perverted. The Inferno's fifth "
     "circle also holds the wrathful, but it holds them as incontinence, not "
     "as one of the seven",
     "NONE", False, None),
    ("EU_PURGATORY_T4_SLOTH", "炼狱第四层", "第四层 - 懒惰", "Fourth Terrace - Sloth",
     "Ta Hesmen 4 · Acedia", RealmType.PURGATORY, 4,
     "Fourth terrace: sloth (acedia). The penitent runs without pause, calling "
     "out exempla of zeal (Purg. XVIII-XIX). Love defective — the single sin "
     "of too little love, and the hinge of the mountain. Sloth has no circle "
     "of its own in the Inferno: the accidiosi sunk under the Styx are read by "
     "some as acedia and by Dante as anger turned inward, and the reading is "
     "disputed",
     "NONE", False, None),
    ("EU_PURGATORY_T5_AVARICE", "炼狱第五层", "第五层 - 贪婪", "Fifth Terrace - Avarice",
     "Ta Hesmen 5 · Avaritia", RealmType.PURGATORY, 5,
     "Fifth terrace: avarice, and prodigality with it. The penitent lies face "
     "down on the ground (Purg. XIX-XXII). Love excessive. Two directions of "
     "one disorder share the terrace, the same pairing the Inferno's fourth "
     "circle makes of the avaricious and the prodigal",
     "NONE", False, None),
    ("EU_PURGATORY_T6_GLUTTONY", "炼狱第六层", "第六层 - 暴食", "Sixth Terrace - Gluttony",
     "Ta Hesmen 6 · Gula", RealmType.PURGATORY, 6,
     "Sixth terrace: gluttony. The penitent starves and thirsts beneath fruit "
     "trees whose scent draws and whose branches withhold (Purg. XXII-XXIV). "
     "Love excessive",
     "NONE", False, None),
    ("EU_PURGATORY_T7_LUST", "炼狱第七层", "第七层 - 淫欲", "Seventh Terrace - Lust",
     "Ta Hesmen 7 · Luxuria", RealmType.PURGATORY, 7,
     "Seventh and last terrace: lust. The penitent walks within the flames "
     "(Purg. XXV-XXVII). Love excessive. What lies above is not an "
     "eighth terrace but the summit itself — the Earthly Paradise, Lethe and "
     "Eunoè, and the ascent to the stars",
     "NONE", False, None),
    # ----------------------------------------------------------------------
    # THE SUMMIT. Purgatorio XXVIII-XXXIII.
    #
    # WHY IT IS ITS OWN ROW. Lethe used to stand on EU_PURGATORY, i.e. on the
    # whole mountain, which put the river everywhere on it — including on the
    # seven terraces a soul crosses while it still needs the memory of the life
    # it is doing penance for. Dante is specific about where the water is:
    # Matelda meets Dante in the Earthly Paradise at the top of the mountain
    # (XXVIII), draws him through Lethe after his confession (XXXI), and gives
    # him Eunoè last of all (XXXIII), after which he is 「puro e disposto a
    # salire a le stelle」. The place is above the seventh terrace and below
    # heaven, and it is neither; it needs a row of its own to be either.
    #
    # WHY `tier` IS 8 AND WHY THAT IS NOT AN EIGHTH TERRACE. `tier` on this
    # mountain is the position in the ascent — 1..7 are the terraces, in the
    # order Purg. XVII's theory of disordered love puts them — and the summit
    # is above all seven, so the only number that keeps the column sortable is
    # 8. It does not make this a terrace: there is no eighth terrace, nothing
    # is purged here, and EU-DS-T1..T7 stop at seven precisely because the
    # eighth thing on the mountain is not a sin. The distinction is carried by
    # `realm_code` and by the description, not by the integer.
    #
    # WHY `realm_type` IS PURGATORY. It is part of Mount Purgatory: the same
    # mountain, above the last terrace, reached by climbing and left by rising
    # to the stars. BLISS would say this is the beatitude, and it is not — the
    # Empyrean is EU_HEAVEN and Dante has not got there yet; NEUTRAL would file
    # Eden alongside the ferry crossing as another waypoint nobody is sentenced
    # to. `is_eternal` is False for the same reason it is False on the
    # terraces: nobody stays.
    #
    # NOT A DISPOSITION DESTINATION, for the reason the terraces are not:
    # `DispositionService._route_european` sends PURGATORY and RETRY verdicts
    # to the mountain, and a soul reaches the summit by finishing the climb
    # rather than by being sentenced to it.
    ("EU_EARTHLY_PARADISE", "地上乐园", "地上乐园", "The Earthly Paradise",
     "Paradiso Terrestre", RealmType.PURGATORY, 8,
     "The summit of Mount Purgatory, above the seventh terrace: the garden of "
     "Eden, where Matelda keeps the two streams (Purg. XXVIII). A soul that "
     "has finished the seven terraces is "
     "drawn through Lethe, which takes away the memory of its sins (Purg. "
     "XXXI), and then through Eunoè, which gives back the memory of the good "
     "it did (Purg. XXXIII); after both it is 'pure and ready to rise to the "
     "stars'. This is the only place in the European cosmology where memory is "
     "touched at all — not the nine circles, where the damned remember "
     "everything, and not heaven, which a soul reaches already washed",
     "LETHE", False, None),
    # ----------------------------------------------------------------------
    # NO LETHE IN HELL. All nine circles below carried
    # `memory_reset_mechanism="LETHE"`, which is not a small mislabelling: it
    # asserts the opposite of what the Inferno is. Dante's damned keep their
    # memories and the poem is built out of them — Francesca tells the whole
    # story of the book and the kiss (Inf. V), Ulysses his last voyage
    # (XXVI), Ugolino the tower and the door (XXXIII). Farinata states the
    # mechanics outright (Inf. X.100-108): the damned see the distant future
    # and are blind to the present, so once time stops their sight will be
    # extinguished, and memory of the world is the one connection they still
    # have to it. A soul in this hell that had drunk Lethe would not be being
    # punished; it would not know what for.
    #
    # `docs/01`'s comparison table already said 「基督教 记忆消除=否」 while
    # these rows said LETHE — one of the two had to be wrong, and it was these.
    ("EU_HELL_1ST", "地狱第一圈", "第一圈 - 林勃", "First Circle - Limbo", "Duat 1 · Limbo", RealmType.HELL, 1,
     "Limbo - virtuous pagans, unbaptized infants", "NONE", True, None),
    # name_zh was 「贪食深渊」 (gluttony) against a name_en of "Second Circle -
    # Lust". Dante's second circle is lust (Inf. V) and gluttony is the third
    # (Inf. VI), so the Chinese alias was one circle out of step with the
    # English on the same row — and EU_HELL_3RD then carried 「饕餮泥沼」,
    # so the repo named gluttony twice and lust not at all. Since 2026-11-07
    # every European name_zh / name_local is the language pack's
    # realms.names / realms.codes word for word (realms/0030).
    ("EU_HELL_2ND", "地狱第二圈", "第二圈 - 淫欲", "Second Circle - Lust", "Duat 2 · Luxuria", RealmType.HELL, 2,
     "Lustful souls - tossed by violent winds (Dante's Inferno)", "NONE", True, None),
    ("EU_HELL_3RD", "地狱第三圈", "第三圈 - 暴食", "Third Circle - Gluttony", "Duat 3 · Gula", RealmType.HELL, 3,
     "Gluttons - lie in icy sludge beneath rain and hail", "NONE", True, None),
    ("EU_HELL_4TH", "地狱第四圈", "第四圈 - 贪婪与挥霍", "Fourth Circle - Avarice and Prodigality", "Duat 4 · Avaritia",
     RealmType.HELL, 4,
     "Avaricious and prodigal - push heavy weights (Dante)", "NONE", True, None),
    ("EU_HELL_5TH", "地狱第五圈", "第五圈 - 愤怒", "Fifth Circle - Wrath", "Duat 5 · Ira", RealmType.HELL, 5,
     "Wrathful and sullen - fight on the Stygian marsh", "NONE", True, None),
    ("EU_HELL_6TH", "地狱第六圈", "第六圈 - 异端", "Sixth Circle - Heresy", "Duat 6 · Haeresis", RealmType.HELL, 6,
     "Heretics - burned in flaming tombs", "NONE", True, None),
    ("EU_HELL_7TH", "地狱第七圈", "第七圈 - 暴力", "Seventh Circle - Violence", "Duat 7 · Violentia", RealmType.HELL, 7,
     "Violent against neighbors, selves, God - in three rings", "NONE", True, None),
    ("EU_HELL_8TH", "地狱第八圈", "第八圈 - 欺诈", "Eighth Circle - Fraud", "Duat 8 · Malebolge", RealmType.HELL, 8,
     "Fraud - ten concentric fosses of Malebolge", "NONE", True, None),
    ("EU_HELL_9TH", "地狱第九圈", "第九圈 - 背叛", "Ninth Circle - Treachery", "Duat 9 · Proditio", RealmType.HELL, 9,
     "Traitors - frozen in the lake of Cocytus (Judas, Brutus)", "NONE", True, None),
    # --------------------------------------------------------------------
    # THE CROSSING, WHICH IS DANTE'S AND STAYS HERE.
    #
    # This row and GR_PLATO_MEADOW were added together as "two Greek places",
    # because the eleven European realms were nine Dante circles plus heaven and
    # purgatory while seven of the eleven European actors were Greek, and every
    # Greek figure had been filed into whichever Christian/Dantean row looked
    # closest: Charon in Purgatory, Cerberus in Limbo, Minos and both of his
    # fellow judges in the ninth circle, Hades in Limbo.
    #
    # The pair has since been split, because they answer to different authors.
    # The meadow is Plato's and has moved to GREEK_REALMS below with the three
    # judges who stand on it. The crossing stays EUROPEAN because the actor it
    # exists to seat stays EUROPEAN: Dante puts Charon on Acheron before the
    # first circle (Inf. III), which is the anchor this deployment's Charon row
    # cites, and the crossing is the threshold of *this* hell.
    #
    # EACH ROW NAMES ITS AUTHOR. Homer, Hesiod, Pindar, Plato and Virgil do not
    # describe the same underworld — Homer has no moral sorting at all, Plato
    # has a two-way fork, Virgil has the fullest geography — so "the Greek
    # underworld" is not a thing that can be seeded. What can be seeded is one
    # named author's account of one place, which is what these are.
    #
    # Not a disposition destination. `DispositionService` routes no verdict
    # here, deliberately: a soul is not sentenced to the ferry, it passes
    # through it.
    # --------------------------------------------------------------------
    # THE VESTIBULE (Antinferno, Inf. III), 2026-10-28. Inside the gate,
    # before Acheron, outside the nine circles: the neutrals (ignavi), who lived
    # "without infamy and without praise", with the angels who sided neither with
    # God nor with Lucifer. Heaven will not have them and deep hell does not
    # receive them (Inf. III.40-42). It was the one place in docs/03 §三's
    # diagram with no row (the EU-INF-C1 article recorded it as a
    # `transcription_gap`). A destination: `_route_european` sends a FAILED soul
    # recorded `Soul.neutral_in_life` here. HELL rather than NEUTRAL because it
    # is a punishment (stung by wasps and hornets, worms at their feet) and it
    # does not end; `tier` 0 because it is above the first circle and is none.
    ("EU_ANTINFERNO", "地狱前庭", "地狱前庭", "The Vestibule of Hell", "Duat · Antinferno",
     RealmType.HELL, 0,
     "The vestibule inside the gate of hell, before Acheron (Inferno III): the "
     "neutrals who lived without infamy and without praise, chasing a banner, "
     "stung by wasps and hornets. Outside the nine circles; Limbo is the first "
     "circle, not this.",
     "NONE", True, None),
    ("EU_ACHERON", "阿刻戎河渡口", "阿刻戎河渡口", "The Crossing of Acheron", "Acheron",
     RealmType.NEUTRAL, 0,
     "The near bank of Acheron, past the vestibule, where Charon takes the dead "
     "on board. Virgil, Aeneid 6.295-297 ('the way leads to that Tartarean "
     "stream of Acheron'); Dante puts Charon here too, before the first circle "
     "(Inferno III), which is why this is a threshold and not a circle. "
     "Euripides, Alcestis 252-256 has the same crossing as a lake. In the poem "
     "only those bound for hell gather here; this system records every European "
     "soul here at death, before any verdict, as its entry station. Not a "
     "destination: nobody is sentenced here.",
     "NONE", False, None),
]

# --------------------------------------------------------------------------
# GREEK — Plato's fork, and Virgil's ground it stands on.
#
# THE BASIS IS TWO TEXTS, DIVIDED BY WHAT EACH IS ASKED FOR. Gorgias 524a
# supplies the *judgment*: who tries whom, and the two roads a verdict sends a
# soul down. Aeneid 6 supplies the *topography*: what a soul crosses to get
# there, and what the place it arrives at is like. The owner took this basis
# knowing what it costs, and the division is what keeps it a basis rather than
# a blend — the two texts contradict each other precisely where their judgment
# scenes meet, and nowhere else.
#
# WHERE THEY CONTRADICT, PLATO WINS, BECAUSE THE CONTRADICTIONS ARE ALL IN THE
# JUDGMENT. Virgil has Minos shaking an urn over the silent court (6.431-433)
# and **no Aeacus at all**; his Rhadamanthus is not a judge at a fork but the
# warden of Tartarus, hearing confessions and scourging (6.566-569). Plato has
# all three at the meadow with a stated division of labour — Rhadamanthus for
# those from Asia, Aeacus for those from Europe, Minos deciding when the other
# two are in doubt. This system seeds Plato's three and its workflow runs them
# in that order, so adopting Virgil's judgment would mean deleting one seeded
# judge and reassigning another to a role his own row denies. The topography
# carries none of that: a crossing and a walled pit are places, and Plato names
# neither, so taking them from Virgil overwrites nothing.
#
# WHAT IS STILL NOT SEEDED, AND WHY THE BASIS DID NOT CHANGE IT. Virgil's
# borderland — infants, the falsely condemned, suicides, the Fields of Mourning
# (6.426-476) — sorts souls by *manner of death*. This system records no such
# thing: `Judgment` reads a verdict and `Soul` has a death date, not a death
# kind. Those regions would be realms no router could reach, which is the shape
# `EG_AM_TYAT` was retired for. They are named in
# `tests/test_greek_sentence_basis.py` so their absence is a decision with a
# reason rather than a gap.
#
# WHY THIS TABLE EXISTS AT ALL. These rows were EUROPEAN until the split, which
# put Plato's judgment ground in the same cosmology as Dante's circles and the
# Nicene Creed's last judgment. Nothing about the row was wrong; the
# civilization column was, and it had consequences beyond taxonomy — a Greek
# realm under the European tenant is reachable only through European routing,
# and a soul in it reads the European ledger reading (culpa/poena) rather than
# the term-served one Republic X actually describes.
#
# WHY THREE OF THE ROWS ARE 524a'S (the crossing is Virgil's; Asphodel, below, is
# neither author's but the owner's 2026-11-11 decision).
# Gorgias 524a is one passage and it names three places: the meadow at the
# parting of the ways, and the two roads out of it — "the two ways leading, one
# to the Isles of the Blest, and the other to Tartarus". The two destinations
# are added *because that sentence names them*, and for no other reason. They
# are not the start of a map of the Greek underworld.
#
# ASPHODEL IS NOW A FIFTH ROW, BY THE OWNER'S DECISION AND NOT BY EITHER TEXT.
# Until 2026-11-11 it was deliberately absent: Homer's ἀσφοδελὸς λειμών (Od.
# 11.538-540) is where Achilles walks — a hero, not a middling soul — the neat
# Tartarus/Asphodel/Elysium triad is a modern textbook systematisation, and
# Virgil has no asphodel region either. Those findings still stand (docs/01 §2.5,
# docs/04 §2.2). On 2026-11-11 the owner ruled that the judgment follows docs/04
# §三's flow chart, which is three-way: the just to the Isles, ordinary souls to
# the Asphodel Meadow, the great wrongdoers to Tartarus. So GR_ASPHODEL_MEADOW is
# seeded as the middle road out of the fork, and it is the one row whose basis is
# that decision rather than Gorgias 524a or Aeneid 6 — its description says so.
#
# THE RIVERS ARE NOW PLACED BY ONE AUTHOR RATHER THAN SYNTHESISED FROM FOUR,
# which is what changed when the basis did. This paragraph used to refuse all
# five together, on the ground that Styx, Acheron, Cocytus, Phlegethon and Lethe
# come from authors who disagree and seeding them would assert a consensus
# nobody holds. That reasoning was right about a synthesis and does not apply to
# a stated source:
#
#   * Acheron is the crossing, and it is `GR_ACHERON` below — Aeneid 6.295-297,
#     with Euripides (Alcestis 252-256) and Aristophanes (Frogs 180-270) as the
#     Greek witnesses that it is not merely a Roman import.
#   * Phlegethon rings Tartarus (Aeneid 6.550-551) and stays a sentence in
#     `GR_TARTARUS`'s description. It is a feature of that place, not a place.
#   * Styx and Cocytus are named in Aeneid 6 (6.295-297, 6.323) but nothing is
#     ferried across them or sentenced beside them in this system, so a row for
#     either would be a name with no traffic.
#   * Lethe gets no row of its own: it is a memory-reset mechanism on the
#     rebirth path, not a place anyone is ferried to or sentenced beside.
#     Virgil has souls drink it before returning to bodies (6.713-715) and
#     Republic X has the same act at the river Ameles on the plain of Lethe
#     (621a-b) — so both halves of the basis agree, and Greek souls in this
#     system *are* rebirth-capable. That is recorded on the realms instead:
#     the destinations — GR_ISLES_OF_THE_BLESSED, GR_TARTARUS and, since
#     2026-11-11, GR_ASPHODEL_MEADOW — carry
#     `memory_reset_mechanism="LETHE"`, while GR_PLATO_MEADOW and GR_ACHERON
#     carry "NONE" because nobody is sentenced to either (see the comment
#     above GR_ISLES_OF_THE_BLESSED). An earlier version of this note said
#     every Greek realm carried NONE; that stopped being true when the two
#     destinations took LETHE.
#
# CODES. The meadow was `EU_PLATO_MEADOW`, the prefix recording where the row was
# first written. The user decided on 2026-11-07 that the code should say what
# owns it, so it is `GR_PLATO_MEADOW` now. Renaming a `realm_code` is not a
# cosmetic edit: it is the join key `Reincarnation.target_realm` stores as text
# and other tables quote, so realms/0032 rewrites every stored copy (as realms/0012
# and realms/0015 did for theirs).
#
# THREE ROWS ARE DISPOSITION DESTINATIONS NOW; THE MEADOW IS NOT ONE.
# (Since 2026-11-11 the third is GR_ASPHODEL_MEADOW, where a PURGATORY verdict
# goes — see the comment on its row. The paragraph below predates it: what it
# says of PURGATORY now holds of RETRY alone.)
# This paragraph used to say that none of them was, because `DispositionService`
# had no Greek branch and "routing to Tartarus or the Isles requires a Greek
# verdict vocabulary this system does not have". It has one now, and the
# vocabulary question was answered rather than waved through: PASSED and FAILED
# are the two roads 524a names, and the two verdicts that say nothing is settled
# yet (PURGATORY, RETRY) leave the soul standing on the meadow — which is where
# 524a puts a soul that has not been sent down either road, and is a statement
# about the absence of a sorting rather than a third outcome. The meadow is
# therefore reachable without being a destination, in the sense EU_ACHERON above
# is not: nobody is sentenced to it. See `DispositionService._route_greek`.
GREEK_REALMS = [
    ("GR_PLATO_MEADOW", "岔路口的草地", "岔路口的草地", "The Meadow at the Crossroads",
     "Leimon", RealmType.NEUTRAL, 0,
     "Plato, Gorgias 524a: the dead are judged in a meadow at the fork in the "
     "road, one way leading to the Isles of the Blessed and the other to "
     "Tartarus. This is a sorting point that stands BEFORE any punishment, "
     "which is the whole reason the three judges cannot be housed in a circle "
     "of Dante's hell. Both roads out of it are seeded, because the same "
     "sentence names them; a third, to GR_ASPHODEL_MEADOW for ordinary souls, "
     "is the owner's decision of 2026-11-11 and not in 524a. GR_ACHERON is the "
     "crossing a soul reaches it by — the one piece of the map that comes from "
     "Aeneid 6 rather than from this passage. See the basis note at the top "
     "of GREEK_REALMS.",
     "NONE", False, None),
    # `is_eternal` IS STILL FALSE ON BOTH ROADS, AND IT NOW MEANS SOMETHING.
    # It was written as a recorded limitation: Gorgias 524a says where the roads
    # go and nothing about how long anyone stays, the authors who do speak to
    # duration disagree — 525c makes the incurable everlasting examples while
    # Republic X, 615a-b sentences the unjust to a thousand-year circuit and then
    # sends them back to choose a new life (617d-620d) — and `is_eternal` is a
    # BooleanField with no third state, so False was chosen as the value that
    # asserts nothing. That note ended "do not read it as 'Plato says the
    # sentence ends'", and this paragraph supersedes that sentence rather than
    # deleting it: the owner has ruled that Republic X is the norm and 525c the
    # exception, so False now carries the norm, and it is the same value for a
    # different and stronger reason. `REBIRTH_CAPABLE_CIVILIZATIONS` and
    # `DispositionService.execute` agree with it — a Greek soul leaves an
    # executed disposition REINCARNATING.
    #
    # WHAT THE COLUMN STILL CANNOT CARRY IS THE EXCEPTION, AND THAT IS NOT A
    # BOOLEAN'S FAULT. In 525c the everlastingness belongs to the *soul* — to
    # whether its wrongs are curable — not to the place; the same Tartarus holds
    # both kinds. A per-soul column for it already exists (`Disposition
    # .is_eternal`, which `create_from_judgment` copies off this flag), so the
    # shape is not missing. Since 2026-11-06 (v4 D7) the input is there too: the
    # judge stamps the soul curable or incurable (Gorgias 526b-c,
    # `Judgment.greek_curability`) and an INCURABLE stamp sets the
    # disposition's `is_eternal` — on the soul, not here. Changing this to True
    # would still make every Greek soul sent left an ἀνίατος, which is the
    # smaller of the two populations and the one Plato treats as remarkable.
    # See `DispositionService._route_greek` and tests/test_greek_sentence_basis.py.
    # THE CROSSING, AND WHY IT IS A SECOND ROW RATHER THAN A MOVE.
    # `EU_ACHERON` already exists and Charon stands on it — but realms/0018 says
    # in as many words why that row stays EUROPEAN: "every anchor those rows
    # cite is Dante's ... they are Greek figures Dante borrowed, and what this
    # database holds of them is the borrowing." That is correct and this row
    # does not disturb it. It is the same move the same migration made for the
    # judges: Plato's Minos was written as a *new* GREEK row beside Dante's
    # EUROPEAN one, because the two are different offices in different
    # underworlds. This is that, for the ferryman.
    #
    # A crossing is topography, so it comes from Aeneid 6.295-297 under the
    # division stated at the top of this table — and it is not a Roman import
    # smuggled in: Euripides has Charon calling from the lake (Alcestis
    # 252-256) and Aristophanes has him working the oar (Frogs 180-270). What
    # Virgil supplies is the *placement* the Greek witnesses leave vague.
    #
    # NOT A DESTINATION, AND NOT AN OUTCOME. Nobody is sentenced here — the
    # crossing happens before the judging, which is why `_route_greek` does not
    # name it and why it carries tier 0 alongside the meadow. It is reachable in
    # the sense a threshold is: a soul passes through, and no verdict puts it
    # there.
    ("GR_ACHERON", "阿刻戎渡口", "阿刻戎渡口", "The Crossing of Acheron", "Acheron",
     RealmType.NEUTRAL, 0,
     "Where the dead are ferried into the underworld, before any judging. "
     "Virgil, Aeneid 6.295-297 places the crossing on Acheron and 6.298-304 "
     "puts Charon at it; Euripides (Alcestis 252-256) has Charon summoning from "
     "the lake and Aristophanes (Frogs 180-270) has him rowing, so the ferryman "
     "is Greek and it is his position in the map that Virgil fixes. A separate "
     "EUROPEAN row, EU_ACHERON, carries Dante's crossing (Inferno III) with "
     "Dante's Charon on it — the same figure under a different poem, kept apart "
     "for the reason realms/0018 keeps Dante's Minos apart from Plato's. "
     "Nobody is sentenced here.",
     "NONE", False, None),
     # LETHE. Both roads out of the fork end in rebirth — `is_eternal` is False
     # on each and GREEK is in REBIRTH_CAPABLE_CIVILIZATIONS — and both halves
     # of this table's basis put a forgetting-drink on that path: Republic X
     # 621a-b camps the souls by the river Ameles on the plain of Lethe before
     # they return, and Aeneid 6.713-715 has them at Lethe before going back to
     # bodies. The two texts agree here, so this is the one place the basis
     # needs no division rule.
     #
     # It is the destination that carries it, following the Chinese table:
     # 孟婆汤 is on every court a soul can be sentenced to and on DY_01_HEAVEN,
     # every destination a Chinese soul is reborn from. Same shape here —
     # the meadow and the crossing stay NONE because nobody is sentenced to
     # either, so no rebirth follows from them.
    ("GR_ISLES_OF_THE_BLESSED", "至福岛", "至福岛", "The Isles of the Blessed",
     "Ta Nefer", RealmType.BLISS, 1,
     "Plato, Gorgias 524a: one of the two roads out of the meadow, taken by "
     "those who have lived justly. Pindar, Olympian 2 describes the same "
     "destination as requiring three lives without injustice on either side of "
     "the grave, with Rhadamanthys judging at Kronos' side — a harder entry "
     "condition than the Gorgias states, and one this row does not model. Not "
     "Homer's Elysian plain (Od. 4.563-568), which is an exemption from death "
     "granted to particular men rather than a reward for a life.",
     "LETHE", False, None),
     # LETHE, for the reason given on GR_ISLES_OF_THE_BLESSED above. Republic X
     # is explicit that the road to punishment also returns: 615a-b sets the
     # thousand-year term and 617d-620d has the same souls choosing new lives
     # afterwards. A Tartarus that reset no memory would be asserting the 525c
     # exception — the incurable, who stay — as the norm, which this table's
     # `is_eternal=False` already refuses.
    ("GR_TARTARUS", "塔尔塔罗斯", "塔尔塔罗斯", "Tartarus", "Tartaros",
     RealmType.HELL, 1,
     "Plato, Gorgias 524a: the other road out of the meadow — that is what "
     "sends a soul here, and it is the half of this row Virgil does not touch. "
     "The place itself is Virgil's (Aeneid 6.549-556): walled three times "
     "about (6.549), ringed by the Phlegethon (6.551), its gate held by "
     "Tisiphone (6.555-556, sedens ... vestibulum exsomnis servat). What this "
     "row still refuses is Virgil's 6.566-569, where Rhadamanthus presides over "
     "it and scourges — because Rhadamanthus is seeded next door as a judge at "
     "the fork with Plato's division of labour, and one actor cannot hold both "
     "offices. That refusal is the basis rule doing its work rather than an "
     "exception to it: the contradiction is in the judgment, so Plato keeps it. "
     "Hesiod (Theogony 720ff) is a third account — the pit the Titans are "
     "imprisoned in, not a destination for human dead — and is not seeded.",
     "LETHE", False, None),
    # THE MIDDLE ROAD (owner, 2026-11-11; docs/04 §三): ordinary souls — the
    # verdict PURGATORY, "intermediate", which for this civilization no longer
    # means "not yet decided" (`apps/judgment/models.py::hears_again`). docs/04
    # gives no numeric condition, so no ledger figure selects it: the judges'
    # middle verdict does, the same way PASSED and FAILED select the other two.
    # After it: docs/04 does not put the meadow on the thousand-year circuit
    # (Republic X has no asphodel), so it has no default term (`default_terms`)
    # and is not eternal — the soul is rebirth-capable like every Greek soul
    # whose disposition is executed. LETHE for the reason given on the Isles row:
    # the drink is on the road back to a body, and a rebirth follows from here.
    ("GR_ASPHODEL_MEADOW", "阿斯福得草原", "阿斯福得草原", "The Asphodel Meadow", "Leimon Asphodelos",
     RealmType.NEUTRAL, 1,
     "Where ordinary souls go — neither the just sent right nor the great "
     "wrongdoers sent left — on the three-way judgment this system follows by "
     "the owner's decision of 2026-11-11 (docs/04 §三). Homer's asphodel field "
     "(Od. 11.538-540, 11.573) is where all shades walk, Achilles among them, "
     "and draws no moral line; the middling-souls precinct is a later "
     "systematisation, and neither Plato nor Virgil has the region. Recorded "
     "here so the row is not mistaken for a source claim.",
     "LETHE", False, None),
]

# child realm_code -> the realm it is a part of. `Realm.parent_realm` has
# existed since realms/0001 and has been serialized and select_related the whole
# time, with nothing in the seed data ever using it: the ten courts are siblings,
# the nine circles are siblings, and no seeded row was a part of another.
#
# The seven terraces are. Dante's Purgatory is one mountain — Ante-Purgatory,
# seven terraces, Earthly Paradise — and flattening it into eight peers would
# lose the one relation that says the terraces are stages of a single ascent and
# that the summit is above all seven rather than beside them. Kept as a separate
# map rather than a twelfth column on the realm tuples so that the eleven rows
# with no parent do not each carry a `None`.
REALM_PARENTS = {
    "EU_PURGATORY_T1_PRIDE": "EU_PURGATORY",
    "EU_PURGATORY_T2_ENVY": "EU_PURGATORY",
    "EU_PURGATORY_T3_WRATH": "EU_PURGATORY",
    "EU_PURGATORY_T4_SLOTH": "EU_PURGATORY",
    "EU_PURGATORY_T5_AVARICE": "EU_PURGATORY",
    "EU_PURGATORY_T6_GLUTTONY": "EU_PURGATORY",
    "EU_PURGATORY_T7_LUST": "EU_PURGATORY",
    # The summit is the eighth part of the mountain and hangs off it the same
    # way the seven terraces do. Its `tier` (8) is what says it is above them;
    # `parent_realm` is what says it is on the same mountain rather than beside
    # it. Both statements are needed — a summit that is only "tier 8" would sort
    # correctly and belong nowhere.
    "EU_EARTHLY_PARADISE": "EU_PURGATORY",
    # THE TWO ROADS HANG OFF THE FORK. This is the one widening of what
    # `parent_realm` means, made for the route-topology contract ("Greek:
    # parent = the judgment place"): Tartarus and the Isles are not *parts* of
    # the meadow the way a terrace is part of the mountain, they are the two
    # branches out of it — Gorgias 524a, "the two ways leading, one to the
    # Isles of the Blest, and the other to Tartarus". Which branch is which is
    # REALM_TOPOLOGY's `fork`, at the bottom of this file.
    # Asphodel is the third branch (MIDDLE) since 2026-11-11.
    "GR_TARTARUS": "GR_PLATO_MEADOW",
    "GR_ISLES_OF_THE_BLESSED": "GR_PLATO_MEADOW",
    "GR_ASPHODEL_MEADOW": "GR_PLATO_MEADOW",
}

# THE GATES OF THE DUAT ARE THE DEAD PERSON'S, NOT RA'S.
#
# What was here: `EG_DUAT_ENTRY` described as where the "soul begins the night
# journey", and — in `docs/` and in the org tree's `DUAT_GATES` (十二门) — a
# twelve-gate structure. **The night journey is Ra's.** The twelve gates belong
# to the *Book of Gates*, and the twelve hours belong to the *Amduat*: two
# different books, both about the sun god's nightly transit, and neither about
# the deceased. `docs/lore-verification/verify-egyptian.md` §4.2 records the
# precise relationship and the reason the two must not be interleaved — the
# Book of Gates puts a named gate at each boundary and the Amduat gives each
# hour a city and a door, so filing one book's names under the other's labels is
# a splice that reads as data and is not.
#
# The org node has since been renamed to 门之书十二门 — it does model a
# twelve-gate structure, and that structure is the Book of Gates', so the name
# now says which book rather than implying the deceased walks it. Its `code`
# stays `DUAT_GATES`, being the key `init_organizations` matches on.
#
# This application models a dead person being judged. The Book of the Dead has
# its own gate corpus, and it is the corpus the forty-two assessors already come
# from (§4.4, §9.4):
#
#   BD 144 and BD 147 (variants of one text) — "knowing the names of the keepers
#     of the seven approaches", the ꜥrrwt-gates of the house of Osiris in the
#     field of reeds. Seven gates, three keepers each (iry-ꜥꜣ doorkeeper, sꜣw
#     watcher, smi herald) = twenty-one named beings.
#   BD 145 and BD 146 (variants of one text) — "start of the gateways of the
#     Field of Reeds of the domain of Osiris", the sbḫt-portals. Twenty-one
#     portals, one demon each.
#
# TWO SERIES, NOT ONE RUN OF TWENTY-EIGHT. The seven ꜥrrwt and the twenty-one
# sbḫt are different words for different gates in different chapters, and the
# only thing that would make them one numbered sequence is somebody needing a
# tidy list. They are two rows, never one numbered run.
#
# WHERE THEY SIT ON THE ROUTE IS A DRAWING DECISION, NOT A SOURCE CLAIM. Since
# 2026-09-26 (Design's B-group canvas, confirmed by the product owner; realms/
# 0022) the Duat is drawn as 「称心二岔」: DUAT_ENTRY -> the seven ꜥrrwt -> the
# Hall (the weighing, BD 125), then the pass road -> the twenty-one sbḫt ->
# Aaru, or the fail road -> the second death. The chapter titles obtained here
# place both series at the domain of Osiris in the field of reeds and give no
# order between them, nor relative to BD 125. This table used to read those
# titles as "both after the weighing" (equal tier 3, the Hall at 2); that was an
# inference from the same titles, and so is the placement now. Neither has a
# witness — the tiers below (entry 1, ꜥrrwt 2, Hall 3, sbḫt 4) record the
# canvas's order, and a source that orders the series would overrule both.
#
# WHY THERE ARE TWO ROWS AND NOT TWENTY-EIGHT — the part most likely to be
# "fixed" by someone reading this as incomplete. **Not one gate of either series
# is seeded individually, because no transcription of any of their names has
# been obtained.** What the evidence in `docs/lore-verification/` actually
# contains for BD 144-147 is the chapter titles, the counts and the keeper
# roles, from UCL Digital Egypt's chapter list (Quirke, 2002) — an academic
# source that was read. It does **not** contain the seven gate names, the
# twenty-one keepers, or the twenty-one portal demons; Budge's *Theban
# Recension* vol. II is named there as where they are, and the volume was read
# for BD 125 (the assessors' towns and clauses, pp. 366-371), not for 144-147.
# The order of the series has no second witness either, and the assessor round
# proved that matters: Ani and Nebseni disagree on the sequence of the
# forty-two, so a row called "the fourth gate" would be asserting a position
# nothing here can support.
#
# `README.md` §1 of the verification set states the rule this obeys: completing
# these lists is the one certain way to get them wrong. Twenty-eight rows named
# only by their ordinal would be that mistake in its politest form — they would
# look like data, resolve as FKs, and say nothing. Two frameworks were once
# filled in this way and had to be withdrawn whole in 8308204.
#
# WHEN THE TRANSCRIPTIONS ARE OBTAINED, the rows go in with their names and
# their citation, exactly as the forty-two assessors did, and
# `tests/test_duat_gates.py::test_a_seeded_duat_gate_names_its_source_edition`
# is what makes a numbered gate arrive with its source rather than without one.
EGYPTIAN_REALMS = [
    ("EG_DUAT_ENTRY", "杜阿特入口", "杜阿特入口", "Entrance to the Duat", "Duat Aq", RealmType.PURGATORY, 1,
     "Entry to the underworld Duat, where the dead person's own passage west begins. "
     "What this row records is the start of a soul's journey and nothing else; the gates "
     "that passage then meets are seeded separately as EG_SEVEN_ARRWT and "
     "EG_TWENTYONE_SEBKHET, which carry their chapters and their edition.",
     "SPELL", False, None),
    ("EG_SEVEN_ARRWT", "七道通路", "七道通路", "The Seven Approaches to the House of Osiris",
     "Arrwt 7", RealmType.PURGATORY, 2,
     "Book of the Dead 144 and 147, two variants of one text: 'knowing the names of the "
     "keepers of the seven approaches' — the ꜥrrwt-gates of the house of Osiris in the "
     "field of reeds. Seven gates, three keepers apiece (iry-ꜥꜣ doorkeeper, sꜣw watcher, "
     "smi herald), twenty-one named beings in all. Chapter title and counts from UCL "
     "Digital Egypt, Book of the Dead chapters by number (Quirke, 2002); the text is in "
     "Budge, The Book of the Dead: An English Translation of the Chapters, Hymns, etc., of "
     "the Theban Recension, vol. II — the volume already cited for the forty-two assessors' "
     "towns and clauses. This row is the set, not a member of it: no individual gate and no "
     "individual keeper is seeded, because no transcription of their names has been "
     "obtained and the order of the series has no second witness.",
     "SPELL", False, None),
    ("EG_HALL_TWO_TRUTHS", "两真之殿", "两真之殿", "Hall of Two Truths", "Wesekhet Maaty", RealmType.PURGATORY, 3,
     "The weighing of the heart against Ma'at's feather", "SPELL", False, None),
    ("EG_TWENTYONE_SEBKHET", "二十一道门户", "二十一道门户",
     "The Twenty-One Portals of the Field of Reeds", "Sebkhet 21", RealmType.PURGATORY, 4,
     "Book of the Dead 145 and 146, two variants of one text: 'start of the gateways of the "
     "Field of Reeds of the domain of Osiris' — the sbḫt-portals, twenty-one of them, one "
     "demon to each. A different series from the seven ꜥrrwt, in a different pair of "
     "chapters, and not a continuation of their numbering. Chapter titles from UCL "
     "Digital Egypt, Book of the Dead chapters by number (Quirke, 2002); the text is in "
     "Budge, Theban Recension, vol. II, the same volume the forty-two assessors come from. "
     "As with the seven, no individual portal and no individual demon is seeded: the names "
     "have not been transcribed here and inventing them is how this repository has gone "
     "wrong before.",
     "SPELL", False, None),
    ("EG_AARU", "芦苇原", "芦苇原", "Field of Reeds (Aaru)", "Sekhet Aaru", RealmType.BLISS, 1,
     "Egyptian paradise - eternal life in the Field of Reeds (inside or beyond the Duat is left "
     "open: docs/01 §2.1)", "NONE", True, None),
    # EG_AM_TYAT IS GONE, AND IS NOT COMING BACK.
    #
    # The row read ("EG_AM_TYAT", "阿姆·特亚特", "芦苇之地边境", "Path of Amtyat",
    # NEUTRAL, tier 3, "Border realm before the final judgment"). "Amtyat" is
    # not an Egyptian place. It is absent from Budge's Book of the Dead
    # glossary, from Budge's Egyptian Heaven and Hell vol. II, from UCL Digital
    # Egypt, from museum records and from general search; there is no "path of
    # Amtyat" and no border strip before judgment anywhere in the corpus. The
    # two plausible origins are Am-Tuat (Imy-Dwꜣt — the *title of a book*, the
    # Amduat) and Amentet (Imntt, "the West", which is the whole west and not a
    # frontier), i.e. a book title or a direction mistaken for a place.
    #
    # It is deleted rather than renamed. realms/0013 tombstones the row on
    # databases that already have it; tests/test_seed_entrypoint.py records the
    # removal as deliberate so it does not read as a dropped row.
    #
    # The attested gates now exist: EG_SEVEN_ARRWT and EG_TWENTYONE_SEBKHET,
    # above. One thing they are not is a drop-in for this row's slot. Amtyat was
    # a "border realm before the final judgment" invented from a book title;
    # the seven ꜥrrwt are BD 144/147's own gates. They do now stand before the
    # Hall on the route (tier 2, the Hall 3), but that is the 称心二岔 canvas's
    # order (see "WHERE THEY SIT ON THE ROUTE" above EGYPTIAN_REALMS), the same
    # shape §3.4 of the verification set once floated — not a source that
    # places them there. If a source ever orders them, it decides.
    #
    # EG_ANNIHILATION IS AN OUTCOME, NOT AN ADDRESS.
    #
    # It used to be 「吞噬者 / 阿米特之地 / Devourer's Realm」 with Ammit living
    # in it, which asserts three things the sources do not: that there is a
    # place, that Ammit is in it, and that it is a hell — somewhere a soul *is*
    # rather than the end of the soul. Being eaten by Ammit is the second
    # death: the heart is destroyed and the person ceases to exist. There is no
    # damned population and nowhere for it to be. Ammit herself stands at the
    # balance in the Hall, which is where every standard vignette draws her
    # (Budge, Papyrus of Ani, Plate III; BM EA 9901), and she has moved back
    # there in EGYPTIAN_ACTORS below.
    #
    # THE CODE WAS `EG_DEVOURER` AND IS NOW `EG_ANNIHILATION`. dde8696 corrected
    # what this row claims and deliberately left the code alone, because the
    # string was a live identifier in three places at once — `DispositionService`
    # routes every failed Egyptian heart to it, existing databases record it as
    # dispositions' destination, and the frontend timeline hard-coded
    # `realm_code === "EG_DEVOURER"` as its one signal for "this soul was
    # annihilated" — so renaming it in any single place would have silently
    # stopped the annihilation state rendering.
    #
    # All three moved together:
    #   * `DispositionService.EG_ANNIHILATION` (apps/disposition/services.py),
    #   * this row, plus realms/0015_rename_devourer_to_annihilation for
    #     databases that already hold the old code. The rename is in place, so
    #     `Disposition.destination_realm` and `Actor.realm` follow the row
    #     untouched; `Reincarnation.target_realm` is a CharField holding a
    #     realm_code and is rewritten explicitly, the same way realms/0012 had
    #     to rewrite it for the ten courts,
    #   * `ANNIHILATION_REALM_CODE` in frontend/src/lib/realmCodes.ts, which the
    #     timeline now imports instead of spelling the string itself.
    #
    # tests/test_annihilation_realm_code.py reads that TypeScript module from
    # the backend suite and compares it against the constant, so the two sides
    # cannot drift apart again without a red test.
    #
    # realm_type is ANNIHILATION (user 2026-10-28; docs/01_埃及冥界整体架构.md
    # §2.2, docs/02_奥西里斯审判详解.md §5.2: the second death is an outcome,
    # not a place). It was HELL "under protest" because none of {HELL,
    # PURGATORY, BLISS, NEUTRAL} means "ceased to exist"; the enum now has a
    # member that does. realms/0025 moves rows already seeded. Backend routing
    # never read the type — DispositionService, appeals and the soul-account
    # retirement all key on the realm_code — so only labels, the realm badge and
    # the dashboard pattern change.
    ("EG_ANNIHILATION", "湮灭", "湮灭", "Second Death (annihilation by Ammit)", "Mut Sen",
     RealmType.ANNIHILATION, 10,
     "Not a place and not a residence: the outcome recorded when the heart is "
     "heavier than the feather and Ammit devours it. Egyptian sources call this "
     "the second death — the person ceases to exist, is not punished, and does "
     "not go anywhere. Ammit is seeded in EG_HALL_TWO_TRUTHS, where she is drawn "
     "beside the balance (Budge, Papyrus of Ani, Plate III; BM EA 9901). The row "
     "keeps its primary key across the rename from EG_DEVOURER, so dispositions "
     "already recorded against it still resolve.",
     "SPELL", True, None),
]


# --------------------------------------------------------------------------
# ROUTE TOPOLOGY — the columns the officer console's 行程拓扑 draws from.
#
# realm_code -> {column: value}. A row absent from this map, and a column
# absent from a row, is NULL: "this civilization does not use it, or nothing
# here supports a value". Kept as a map beside the tables, like REALM_PARENTS,
# so the fifty-odd rows above do not each grow ten mostly-None columns — and so
# every value that IS set sits next to the reason it can be.
#
# CHINESE. `order` is the court number and `kind` is 殿, for the ten courts
# only. They are the one line of 地府: a soul passes them in order, first to
# tenth. The holding pen, 杨柳宫 and the first heaven get neither: none of them
# is a court and none has a position on that line (DY_00_PURGATORY is *before*
# the first court, but "0" is not a court number and the contract counts
# 1-10). No 门 / 层 / 道 rows exist to carry those kinds — the 小地狱 were
# retired by realms/0012, and 六道 are not seeded as realms.
#
# EUROPEAN. `region` is the cantica. `level` is the circle for the nine circles
# and the terrace for the seven terraces — the same number `tier` carries on
# those rows, which is why the two columns agree there and nowhere else. The
# summit is level 8 for the reason its `tier` is 8 (see EU_EARTHLY_PARADISE
# above): it is above the seventh terrace on the same mountain, not an eighth
# terrace. The crossing is in the Inferno (canto III) but on no circle, so it
# has a region and no level. `sublevel` (the seventh circle's rings, the
# eighth's bolgie) is set on nothing: no ring or bolgia is seeded as a realm.
#
# EGYPTIAN — 「称心二岔」, the weighing-of-the-heart fork (2026-09-26, realms/
# 0022). One trunk by `order`: DUAT_ENTRY 1 -> SEVEN_ARRWT 2 -> HALL_TWO_TRUTHS
# 3, the weighing (BD 125). Out of the weighing two roads by `fork`: PASS ->
# TWENTYONE_SEBKHET 4 -> AARU 5, and FAIL -> ANNIHILATION 4, which is the
# second death and not a place — the frontend draws it as a dashed terminal.
# `order` on a road counts on from the trunk, so both roads start at 4.
# The station order is the canvas's; see "WHERE THEY SIT ON THE ROUTE" above
# EGYPTIAN_REALMS for what the sources do and do not say about it.
# PASS / FAIL, not Plato's LEFT / RIGHT: see RealmFork in apps/realms/models.py.
#
# This replaced 「十二时之河」, which wanted an Amduat hour on each row. **`hour`
# and `gate` stay NULL on every row, and that is the lore, not an omission.**
# The six rows come from the Book of the Dead, not the Amduat; there is no
# accepted mapping from a BD station to a night hour, and inventing one would
# be the splice described in "THE GATES OF THE DUAT ARE THE DEAD PERSON'S"
# above EGYPTIAN_REALMS. A gate number on EG_SEVEN_ARRWT would likewise be a
# position nothing here can support.
#
# `is_judgment_hall` is True on the Hall of Two Truths and False on the other
# Egyptian rows — a real answer for this civilization, where the other three
# leave it NULL.
#
# GREEK. `fork` places each road out of the meadow. LEFT / RIGHT are Plato's own
# words and not a drawing convention: Republic X 614c-d has the judges send
# the just to the right and upward through the heaven, and the unjust to the
# left and downward. The middle road is Asphodel: MIDDLE was removed on
# 2026-09-25 (realms/0020) while the table refused the row, and restored on
# 2026-11-11 (realms/0033) when the owner adopted docs/04 §三's three-way split.
# The meadow and the crossing are not roads and carry no fork.
# --------------------------------------------------------------------------
_COURT_ORDER = {
    "DY_COURT_01_QINGUANG": 1,
    "DY_COURT_02_CHUJIANG": 2,
    "DY_COURT_03_SONGDI": 3,
    "DY_COURT_04_WUGUAN": 4,
    "DY_COURT_05_YANLUO": 5,
    "DY_COURT_06_BIANCHENG": 6,
    "DY_COURT_07_TAISHAN": 7,
    "DY_COURT_08_DUSHI": 8,
    "DY_COURT_09_PINGDENG": 9,
    "DY_COURT_10_ZHUANLUN": 10,
}
_CIRCLES = ("1ST", "2ND", "3RD", "4TH", "5TH", "6TH", "7TH", "8TH", "9TH")
_TERRACES = (
    "EU_PURGATORY_T1_PRIDE", "EU_PURGATORY_T2_ENVY", "EU_PURGATORY_T3_WRATH",
    "EU_PURGATORY_T4_SLOTH", "EU_PURGATORY_T5_AVARICE", "EU_PURGATORY_T6_GLUTTONY",
    "EU_PURGATORY_T7_LUST",
)
_DUAT_ROUTE = {
    "EG_DUAT_ENTRY": {"order": 1},
    "EG_SEVEN_ARRWT": {"order": 2},
    "EG_HALL_TWO_TRUTHS": {"order": 3},
    "EG_TWENTYONE_SEBKHET": {"order": 4, "fork": RealmFork.PASS},
    "EG_AARU": {"order": 5, "fork": RealmFork.PASS},
    "EG_ANNIHILATION": {"order": 4, "fork": RealmFork.FAIL},
}

REALM_TOPOLOGY = {
    **{code: {"order": n, "kind": RealmKind.HALL} for code, n in _COURT_ORDER.items()},
    **{
        f"EU_HELL_{c}": {"region": CommediaRegion.INFERNO, "level": n}
        for n, c in enumerate(_CIRCLES, start=1)
    },
    "EU_ACHERON": {"region": CommediaRegion.INFERNO},
    "EU_ANTINFERNO": {"region": CommediaRegion.INFERNO},
    "EU_PURGATORY": {"region": CommediaRegion.PURGATORIO},
    **{
        code: {"region": CommediaRegion.PURGATORIO, "level": n}
        for n, code in enumerate(_TERRACES, start=1)
    },
    "EU_EARTHLY_PARADISE": {"region": CommediaRegion.PURGATORIO, "level": 8},
    "EU_HEAVEN": {"region": CommediaRegion.PARADISO},
    **{
        row[0]: {"is_judgment_hall": row[0] == "EG_HALL_TWO_TRUTHS", **_DUAT_ROUTE[row[0]]}
        for row in EGYPTIAN_REALMS
    },
    "GR_TARTARUS": {"fork": RealmFork.LEFT},
    "GR_ISLES_OF_THE_BLESSED": {"fork": RealmFork.RIGHT},
    "GR_ASPHODEL_MEADOW": {"fork": RealmFork.MIDDLE},
}
