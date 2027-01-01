"""What an export file says in the reader's language (用户 2027-01-01, D10): column headings and enum cells.

The enum words are the language packs' own; `tests/test_export_language.py` holds the two together, the way
`official_notify` is held. A language without its own words here (egy) reads English.
"""

#: English heading (what the columns are declared with) -> Chinese heading.
HEADINGS = {
    "Soul ID": "灵魂 ID",
    "Name": "名称",
    "Civilization": "文明",
    "State": "状态",
    "Merit Score": "功德分",
    "Demerit Score": "罪业分",
    "Karmic Balance": "功过余额",
    "Birth Date": "出生日期",
    "Death Date": "死亡日期",
    "Origin": "籍贯",
    "Created At": "创建时间",
    "Case ID": "案卷 ID",
    "Case Number": "案号",
    "Soul": "灵魂",
    "Judge": "判官",
    "Court": "法庭",
    "Verdict": "裁决",
    "Final": "已定案",
    "Concluded At": "结案时间",
    "Dispatch ID": "调拨 ID",
    "From": "来源殿",
    "To": "目标殿",
    "Target Realm": "目标界域",
    "Status": "状态",
    "Proposed At": "提出时间",
    "Executed At": "执行时间",
    "Returned At": "回归时间",
    "Title": "标题",
    "Initiating Hall": "发起殿",
    "Conclusion": "结论",
    "Disposition ID": "处置 ID",
    "Section": "阶段",
    "Realm": "去处",
    "Sentence Years": "年数",
    "Eternal": "永久",
    "Memory Reset": "抹去记忆",
    "Executed": "已执行",
    "Term Start": "起算日",
    "Term End": "期满日",
    "Expired At": "期满时间",
    "Notes": "备注",
    "Workflow ID": "流程 ID",
    "Case Type": "审批类型",
    "Priority": "优先级",
    "Current Node": "当前站",
    "Initiator": "发起人",
    "Started At": "发起时间",
    "Completed At": "完成时间",
    "Duration (min)": "耗时(分钟)",
    "Appeal": "申诉",
    "Cross Civilization": "跨文明",
    "Registration ID": "登记 ID",
    "Source System": "来源系统",
    "Source Reference": "来源编号",
    "Idempotency Key": "幂等键",
    "Error Code": "错误码",
    "Error Message": "错误说明",
    "Retry Count": "重试次数",
    "Received At": "收到时间",
    "Recorded At": "登记时间",
    "Day": "日期",
    "Soul Name": "灵魂姓名",
    "Type": "类型",
    "Category": "类目",
    "Description": "说明",
    "Statute": "律条",
    "Merit": "功德",
    "Demerit": "罪业",
    "Timestamp": "时间",
    "Tenant": "殿",
    "User": "操作人",
    "Action": "动作",
    "Resource": "对象",
    "Resource ID": "对象编号",
    "IP": "IP",
    "Trace ID": "追踪编号",
    "Username": "用户名",
    "Email": "邮箱",
    "Role": "角色",
    "Active": "启用",
}

#: Column -> (pack group the words come from, {member: (zh, en)}).
ENUMS = {
    "Civilization": ("souls.civilizations", {
        "CHINESE": ("中国", "Chinese"),
        "EUROPEAN": ("欧洲", "European"),
        "EGYPTIAN": ("埃及", "Egyptian"),
        "GREEK": ("希腊", "Greek"),
    }),
    "State": ("souls.states", {
        "ALIVE": ("存活", "Alive"),
        "JUDGING": ("审判中", "Judging"),
        "DISPOSED": ("已处置", "Disposed"),
        "REINCARNATING": ("轮回中", "Reincarnating"),
        "LOST": ("失踪", "Lost"),
        "SETTLED": ("已终结", "Settled (Final)"),
    }),
    "Verdict": ("judgment.verdicts", {
        "PASSED": ("通过", "Passed"),
        "FAILED": ("不过", "Fail"),
        "PURGATORY": ("存疑", "Unresolved"),
        "RETRY": ("重审", "Retry"),
    }),
    "Category": ("souls.categories", {
        "CHARITY": ("布施", "Charity"),
        "COMPASSION": ("慈悲", "Compassion"),
        "HONESTY": ("诚信", "Honesty"),
        "COURAGE": ("勇毅", "Courage"),
        "WISDOM": ("智慧", "Wisdom"),
        "PIETY": ("虔敬", "Piety"),
        "DEDICATION": ("超度回向", "Dedication of merit"),
        "COMPENSATION": ("改判补偿", "Compensation for a changed verdict"),
        "CRUELTY": ("残暴", "Cruelty"),
        "DECEPTION": ("欺诈", "Deception"),
        "COWARDICE": ("怯懦", "Cowardice"),
        "GREED": ("贪婪", "Greed"),
        "BLASPHEMY": ("亵渎", "Blasphemy"),
        "MURDER": ("杀业", "Murder"),
        "OTHER": ("其他", "Other"),
    }),
    "Case Type": ("workflow.case_types", {
        "ROUTINE": ("常规审判", "Routine Trial"),
        "APPEAL": ("申诉审判", "Appeal Trial"),
        "CROSS_REALM": ("跨域审判", "Cross-Realm Trial"),
        "SPECIAL": ("特案审判", "Special Trial"),
        "HEART_WEIGHING": ("心脏称重", "Heart Weighing"),
        "DIVINE_TRIAL": ("神判", "Divine Trial"),
        "REBIRTH_APPLICATION": ("转生申请", "Rebirth Application"),
        "CANONIZATION": ("封圣审查", "Canonization"),
        "PURGATORY_REVIEW": ("炼狱复核", "Purgatory Review"),
        "HERESY_TRIAL": ("异端审判", "Heresy Trial"),
    }),
    "Role": ("users.roles", {
        "ADMIN": ("管理员", "Administrator"),
        "SYSTEM_ADMIN": ("系统管理员", "System Administrator"),
        "MODERATOR": ("朋友圈审核员", "Circle Moderator"),
        "JUDGE": ("判官", "Judge"),
        "GUARDIAN": ("守护者", "Guardian"),
        "VIEWER": ("查看者", "Viewer"),
        "SOUL": ("灵魂", "Soul"),
    }),
    "Conclusion": ("crossJudgments.conclusion_types", {
        "PASS": ("通过", "Passed"),
        "FAIL": ("否决", "Rejected"),
    }),
    "Action": ("audit.actions", {
        "CREATE": ("创建", "Created"),
        "UPDATE": ("更新", "Updated"),
        "DELETE": ("删除", "Deleted"),
        "EXECUTE": ("执行", "Executed"),
        "READ": ("读取", "Read"),
        "LOGIN": ("登录", "Logged in"),
        "LOGOUT": ("退出登录", "Signed out"),
        "VIEW": ("查看", "Viewed"),
        "EXPORT": ("导出", "Exported"),
        "IMPORT": ("导入", "Imported"),
        "PERMISSION_CHANGE": ("权限变更", "Changed permissions"),
        "BATCH_CREATE": ("批量创建", "Batch created"),
        "BATCH_UPDATE": ("批量更新", "Batch updated"),
        "BATCH_DELETE": ("批量删除", "Batch deleted"),
        "IMPERSONATE_START": ("开始代看", "Started viewing as"),
        "IMPERSONATE_END": ("结束代看", "Stopped viewing as"),
    }),
}

#: 「Status」 is another enum in each file: resource -> the same shape as an `ENUMS` entry.
STATUSES = {
    "dispatch": ("dispatch.states", {
        "DRAFT": ("草稿", "Draft"),
        "PROPOSED": ("待审批", "Pending Approval"),
        "APPROVED": ("已批准", "Approved"),
        "REJECTED": ("已拒绝", "Rejected"),
        "EXECUTED": ("已执行", "Executed"),
        "RETURNED": ("已回归", "Returned home"),
        "CANCELLED": ("已取消", "Cancelled"),
    }),
    "cross_judgment": ("crossJudgments.states", {
        "PROPOSED": ("已提议", "Proposed"),
        "ACTIVE": ("进行中", "Active"),
        "CONCLUDED": ("已结案", "Concluded"),
        "CANCELLED": ("已取消", "Cancelled"),
    }),
    "workflow": ("workflow.status", {
        "PENDING": ("待审批", "Pending"),
        "IN_PROGRESS": ("审批中", "In Progress"),
        "APPROVED": ("已批准", "Approved"),
        "REJECTED": ("已拒绝", "Rejected"),
        "APPEAL": ("申诉中", "Under Appeal"),
        "EXCEPTION": ("异常处理", "Exception"),
        "COMPLETED": ("流程完成", "Completed"),
        "SKIPPED": ("已跳过", "Skipped"),
        "ESCALATED": ("已升级", "Escalated"),
        "TRAVERSED": ("已经过", "Passed through"),
        "CANCELLED": ("已取消", "Cancelled"),
    }),
    "death_registration": ("death_sync.status", {
        "PENDING": ("待验证", "Pending"),
        "PROCESSED": ("已处理", "Processed"),
        "FAILED": ("处理失败", "Failed"),
    }),
}

#: Words whose pack keys are not one group keyed by the member: column -> {member: (zh, en, pack key)}.
SINGLES = {
    "Section": {
        "pending": ("待执行", "Awaiting execution", "disposition.section_pending"),
        "executing": ("执行中", "In progress", "disposition.section_running"),
        "expired": ("期满", "Term served", "disposition.section_expired"),
    },
    "Type": {
        "MERIT": ("功德", "Merit", "judgment.queue.merit"),
        "DEMERIT": ("罪业", "Demerit", "judgment.queue.demerit"),
    },
    "Priority": {
        0: ("普通", "Normal", "workflow.detail.normal"),
        1: ("紧急", "Urgent", "workflow.detail.urgent"),
        2: ("特急", "Critical", "workflow.detail.critical"),
    },
}

#: What PURGATORY is called where it is not 「存疑」 (`judgment.verdicts_by_civ`).
PURGATORY_BY_CIVILIZATION = {
    "EUROPEAN": ("炼狱", "Purgatory", "judgment.verdicts_by_civ.eu.purgatory"),
    "EGYPTIAN": ("天平摇摆", "The scale wavers", "judgment.verdicts_by_civ.eg.purgatory"),
    "GREEK": ("普通", "Ordinary", "judgment.verdicts_by_civ.gr.purgatory"),
}

#: What a record category is called where the hall has its own word (`souls.categories.*_by_civ`).
CATEGORIES_BY_CIVILIZATION = {
    ("EUROPEAN", "DEDICATION"): ("代祷", "Intercession", "souls.categories.DEDICATION_by_civ.eu"),
}

#: 「Court」 is stored as it was written, Chinese or English, old spellings included; the screens name it through
#: `packages/core/src/domain/courts.ts`, and this is that table: slug of `workflow.court.*` -> (zh, en, other spellings).
COURTS = {
    "heaven": ("天国", "Heaven", "天堂"),
    "heaven_gate": ("天国之门", "Gate of Heaven", "天堂之门", "Heaven Gate"),
    "diocese": ("教区", "Diocese", "主教座堂"),
    "archdiocese": ("教省", "Archdiocese"),
    "vatican": ("罗马教廷", "Vatican"),
    "confessional": ("告解室", "Confessional"),
    "purgatory": ("炼狱", "Purgatory", "Purgatory Court"),
    "two_truths": ("两真之殿", "Hall of Two Truths"),
    "duat": ("杜阿特", "Duat"),
    "egypt": ("埃及", "Egypt"),
    "crossroads": ("岔路口的草地", "The Meadow at the Crossroads", "岔路口草地", "Meadow at the Crossroads"),
    "second_circle_gate": ("第二圈入口", "Entrance to the Second Circle", "第二层入口"),
    "ninth_circle": ("第九圈", "Ninth Circle", "第九层"),
    "court_1": ("第一殿", "First Court"),
    "court_2": ("第二殿", "Second Court"),
    "court_3": ("第三殿", "Third Court"),
    "court_4": ("第四殿", "Fourth Court"),
    "court_5": ("第五殿", "Fifth Court"),
    "court_6": ("第六殿", "Sixth Court"),
    "court_7": ("第七殿", "Seventh Court"),
    "court_8": ("第八殿", "Eighth Court"),
    "court_9": ("第九殿", "Ninth Court"),
    "court_10": ("第十殿", "Tenth Court"),
    "ten_courts": ("十殿", "Ten Courts"),
    "inspection": ("察查司", "Inspection Bureau"),
    "original_court": ("原审判殿", "Original Court"),
    "court_above": ("上一殿", "Court Above"),
    "fengdu": ("酆都", "Fengdu"),
    "city_god": ("城隍", "City God"),
    "city_god_system": ("城隍体系", "City God system"),
    "wrongful_death_city": ("枉死城", "City of Wrongful Death"),
    "jiuhua": ("九华山", "Mount Jiuhua"),
    "avici": ("阿鼻地狱", "Avici Hell"),
    "rebirth_application": ("转生申请", "Rebirth application"),
    "reopened_judgment": ("重开审判", "Reopened judgment"),
}
_COURT_SPELLINGS = {spelling.lower(): words for words in COURTS.values() for spelling in words}


def in_chinese(locale) -> bool:
    return locale.lower().startswith("zh")


def heading(name, locale) -> str:
    return HEADINGS[name] if in_chinese(locale) else name


def court(value, locale):
    """A stored court as the reader's language says it; one no screen knows either comes back as written."""
    words = _COURT_SPELLINGS.get((value or "").strip().lower())
    return words[0 if in_chinese(locale) else 1] if words else value


def category(value, locale, civilization):
    """A record category by its hall's own word, or None when it has none (`cell` names it then)."""
    words = CATEGORIES_BY_CIVILIZATION.get((civilization, value))
    return words and words[0 if in_chinese(locale) else 1]


def cell(value, *, column, resource, locale, civilization=None):
    """`value` as the reader's language says it; anything that is no known member comes back unchanged."""
    which = 0 if in_chinese(locale) else 1
    if isinstance(value, bool):
        return ("是", "否")[not value] if which == 0 else ("Yes", "No")[not value]
    if column == "Verdict" and value == "PURGATORY" and civilization in PURGATORY_BY_CIVILIZATION:
        return PURGATORY_BY_CIVILIZATION[civilization][which]
    _group, words = STATUSES.get(resource, ("", {})) if column == "Status" else ENUMS.get(column, ("", {}))
    words = SINGLES.get(column, words)
    # Only text and the priority's number can be a member; anything else may not even be hashable.
    return words[value][which] if isinstance(value, (str, int)) and value in words else value
