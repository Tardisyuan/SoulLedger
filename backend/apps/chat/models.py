"""灵魂端聊天:Matrix 身份、会话索引、私聊请求节流。

**消息正文不在这里,一条也没有。** 正文与历史在 Synapse;这几张表只放「谁可以和谁
说话、房间是哪一个、请求还剩几小时」—— 也就是策略,而策略必须在后端执行
(2026-09-17 用户决定的四条聊天规则)。所以审计里也不会有正文:审计写的是这些行的变化。

**按分库约束写**(与 `apps/soul_accounts/models.py`、`apps/soul_push/models.py` 同一条):
UUID 主键;只有同租户外键;跨文明的动作走事件。

**只有 `Conversation` 存了 tenant 列,而那一列不是「灵魂现在在哪」。** 另两张表照旧不存,
租户经 `soul__tenant` 一跳读出。会话存它,是因为会话的租户是**收件人**,不是主体的属性:
官员收件箱是发给某个殿司的,那个殿司在灵魂暂居结束、回归原文明之后**不会改变** ——
否则 X 殿司的官员会丢掉自己正在回的那串消息,而 Y 殿司的官员会突然看见它。
私聊同理:建房那一刻双方同在哪个文明,是这段关系被允许的依据,事后谁调拨走了都不改。
"""
import uuid

from django.db import models


class ConversationKind(models.TextChoices):
    DIRECT = "DIRECT", "灵魂私聊"
    OFFICER_INBOX = "OFFICER_INBOX", "官员收件箱"


#: 反馈的四个类别(Design S5 的四枚标签)。值是英文码,官员端按语言显示词。
FEEDBACK_TAGS = [
    ("account", "登录与账号"),
    ("record", "我的记录有误"),
    ("app", "App 出了问题"),
    ("other", "其他"),
]


class ChatIdentity(models.Model):
    """一个灵魂账号的 Matrix 用户。

    **每一世一个**,与 `SoulAccount` 一对一:转世停用账号时这个 Matrix 用户也被停用并
    踢出所有房间(`services.deactivate_for_account`),新一世换新账号、于是换新 mxid ——
    前世的聊天历史不会跟着人走。

    `localpart` 由账号 id 经 HMAC 派生(`identity.localpart_for`),不含灵魂编号、
    姓名、邮箱或手机号:mxid 会出现在对方客户端、Synapse 日志与房间事件里,
    而灵魂编号正是登录名。派生而非随机,是为了同一个账号重复调用得到同一个人。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    account = models.OneToOneField(
        "soul_accounts.SoulAccount", on_delete=models.DO_NOTHING, db_constraint=False, related_name="chat_identity"
    )
    # 冗余 soul:租户隔离按 `soul__tenant` 一跳(与 InitialCredential / PushDevice 同一理由)。
    soul = models.ForeignKey("souls.Soul", on_delete=models.CASCADE, related_name="chat_identities")
    localpart = models.CharField(max_length=64, unique=True)
    matrix_user_id = models.CharField(max_length=255, unique=True)
    deactivated_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return self.matrix_user_id


class Conversation(models.Model):
    """一个 Matrix 房间,以及它为什么被允许存在。

    DIRECT:两个灵魂。`soul_a` / `soul_b` **按 UUID 升序存**,于是「一对灵魂一个房间」
    是一条数据库唯一约束,而不是服务层查一遍再但愿没有并发。

    OFFICER_INBOX:`soul_b` 为空,`tenant` 是收件的殿司。同一个灵魂在不同殿司各有一份
    (暂居时给暂居地的殿司写信,是本轮规则里明确的「当前所在」)。

    `throttled` 是第 2 条规则的执行点:非互关发起的私聊,发起方在 Matrix 里的
    power level 是 0(发不出消息),唯一的发送口是后端的
    `POST /me/chat/conversations/{id}/messages/`,它按 `last_request_at` 卡 24 小时。
    对方回过一句(`responded_at`)或两人互关之后,后端把 power level 提回 50 并清掉
    `throttled` —— 从那以后这个房间和互关房间没有区别,消息不再经过后端。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    kind = models.CharField(max_length=20, choices=ConversationKind.choices)
    room_id = models.CharField(max_length=255, unique=True)
    soul_a = models.ForeignKey("souls.Soul", on_delete=models.DO_NOTHING, db_constraint=False, related_name="chat_conversations_a")
    soul_b = models.ForeignKey(
        "souls.Soul", on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True, related_name="chat_conversations_b"
    )
    tenant = models.ForeignKey("tenants.Tenant", on_delete=models.PROTECT, related_name="chat_conversations")
    #: 双方各是**哪一世的账号**(`account_a` 对应 `soul_a`)。会话属于那一世,不属于灵魂:
    #: 列表按它筛(本世账号只看见自己那一世参与的会话,包括已闭的),对方名字按它取
    #: (不随对方转世变化),发言权也按它算 —— 新一世的账号永远不会被算进前世的房间。
    #: 可空只为迁移:存量行由 chat/0003 补上,新行在建房时写。
    account_a = models.ForeignKey(
        "soul_accounts.SoulAccount", on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True, related_name="+"
    )
    account_b = models.ForeignKey(
        "soul_accounts.SoulAccount", on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True, related_name="+"
    )
    #: 谁发起的私聊请求。互关直接建房时为空 —— 没有被节流的一方。
    initiator = models.ForeignKey(
        "souls.Soul", on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True, related_name="+"
    )
    throttled = models.BooleanField(default=False)
    last_request_at = models.DateTimeField(null=True, blank=True)
    responded_at = models.DateTimeField(null=True, blank=True)
    last_message_at = models.DateTimeField(null=True, blank=True)
    #: 殿司收件箱:最后一封是谁写的(`soul` / `hall`),以及灵魂最后一封的时刻。**三处写**,
    #: 不是一处:灵魂经后端发(`send_inbox_message`)、官员回复(`officer_reply`)、Synapse 模块的
    #: 新消息回调(`record_inbox_event`,覆盖灵魂绕过后端直接在 Matrix 里写的那一条)。回调与官员
    #: 打开线程(`officer_messages`)都按 Synapse 时间线的**最新一封**重写 `last_from`,不按回调到达的
    #: 先后 —— 见 `services.record_inbox_event`。私聊不写(为空)。
    last_from = models.CharField(max_length=4, blank=True, default="",
                                 choices=[("soul", "灵魂"), ("hall", "殿司")])
    last_soul_message_at = models.DateTimeField(null=True, blank=True)
    #: 一方转世停用账号时关闭(`services.deactivate_for_account`)。关闭的会话仍列给**那一世**
    #: 留下的一方(只读,App 标「会话止于此」),官员侧仍可读、不可回;新一世再开同一对灵魂的私聊是
    #: **新房间** —— 前世的聊天不跟着人走。
    closed_at = models.DateTimeField(null=True, blank=True)
    #: 关闭之后,房间里还在的一方已在 Synapse 上降到 0 的时刻。为空 = 还欠一次降权:
    #: `sync_rooms` 连同未关闭的房间一起重算它,直到写成功(与发言权的其余同步同一条路)。
    silenced_at = models.DateTimeField(null=True, blank=True)
    #: 殿司收件箱「标给同僚」:这封信眼下交给谁办。**殿司共享**,不是 `InboxOfficerState` 那种私人状态 ——
    #: 同一殿司的每位官员看到同一个经办人。会话不换殿(2026-09-25 决定),所以经办人只能是**这个殿司**
    #: (本行 `tenant`)里持有 `soul_inbox.reply` 的在职官员(`inbox.assign`)。私聊不写。
    #: 同租户外键:收件殿司的官员,符合本文件顶部的分库约束。
    assignee = models.ForeignKey(
        "authentication.User", on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True, related_name="+"
    )
    assigned_at = models.DateTimeField(null=True, blank=True)
    #: 灵魂从 App「帮助与反馈」写来的信(Design 第二十八批 S5)带的类别,殿司收件箱的列表上显示为「反馈 · 类别」。
    #: **只标最近一封还没人回的反馈**:官员回复时清空(`services.officer_reply`)。信本身还是一封普通的书信,
    #: 类别只是一个词 —— 不是新的会话种类,官员照旧在书信里回。私聊不写。
    feedback_tag = models.CharField(max_length=20, blank=True, default="", choices=FEEDBACK_TAGS)
    #: 私聊请求的接收方拒绝了这一次申请(2026-11-01 用户定)。拒绝同时写 `closed_at`:房间就此只读,
    #: 拒绝方的列表里不再出现;发起方看到「这次申请未被接受」,`CHAT_REQUEST_INTERVAL_SECONDS` 之后可以再申请一次
    #: (新房间)。要永远不再收到,用拉黑(`ChatBlock`)。
    declined_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-last_message_at", "-created_at"]
        indexes = [
            models.Index(fields=["tenant", "kind", "last_message_at"]),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=["soul_a", "soul_b"],
                condition=models.Q(kind="DIRECT", closed_at__isnull=True),
                name="chat_one_open_direct_room_per_pair",
            ),
            models.UniqueConstraint(
                fields=["soul_a", "tenant"],
                condition=models.Q(kind="OFFICER_INBOX", closed_at__isnull=True),
                name="chat_one_open_inbox_per_soul_and_hall",
            ),
            # 形状由数据库兜底,不是由「服务层总是记得排序」兜底:soul_a < soul_b 一旦
            # 不成立,上面那条唯一约束就挡不住同一对灵魂的第二个房间。
            models.CheckConstraint(
                condition=(
                    models.Q(kind="DIRECT", soul_b__isnull=False)
                    & models.Q(soul_a__lt=models.F("soul_b"))
                ) | models.Q(kind="OFFICER_INBOX", soul_b__isnull=True),
                name="chat_conversation_shape",
            ),
        ]

    def __str__(self):
        return f"{self.kind} {self.room_id}"

    def has_account(self, account_id):
        return account_id is not None and account_id in (self.account_a_id, self.account_b_id)

    def other_account(self, account_id):
        """DIRECT 会话里对方**那一世**的账号。"""
        if self.account_a_id == account_id:
            return self.account_b
        if self.account_b_id == account_id:
            return self.account_a
        return None


class ChatBlock(models.Model):
    """一个灵魂账号拉黑了另一个(2026-11-01 用户定)。

    **按那一世的账号记,不按灵魂**:与会话、禁言同一条「随账号」的规则 —— 对方转世之后的新账号不在黑名单里,
    拉黑的一方转世之后的新账号也不带着黑名单走。

    效果都在 `services.refusal` / `services.open_direct` 里:被拉黑的一方发不出、开不了新私聊,**只看到「无法送达」**
    (`undeliverable`,不说是被拉黑);拉黑的一方在那个房间里同样不能说话(`peer_blocked`),直到在设置里解除。
    租户不另存:两端都是灵魂账号,经 `blocker__soul__tenant` 一跳;所有读写都以 `blocker=当前账号` 为条件。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    blocker = models.ForeignKey("soul_accounts.SoulAccount", on_delete=models.DO_NOTHING, db_constraint=False, related_name="chat_blocks")
    blocked = models.ForeignKey("soul_accounts.SoulAccount", on_delete=models.DO_NOTHING, db_constraint=False, related_name="+")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]
        constraints = [
            models.UniqueConstraint(fields=["blocker", "blocked"], name="chat_one_block_per_pair"),
            models.CheckConstraint(condition=~models.Q(blocker=models.F("blocked")), name="chat_block_not_self"),
        ]

    def __str__(self):
        return f"{self.blocker_id} blocks {self.blocked_id}"


class InboxOfficerState(models.Model):
    """一位官员对一个殿司收件箱会话的**私人**状态:读到哪、归没归档、草稿。

    按 (会话, 官员) 一行,别的官员看不见 —— 同一殿司两位官员各有各的未读、归档与草稿。
    租户不另存:经 `conversation__tenant` 一跳(`scope_to_tenant(field="conversation__tenant")`)。

    **草稿只在这里,不进 Synapse、不进审计。** 它是官员还没说出口的话;发出去之后
    (`reply`)这一行的草稿清空。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    conversation = models.ForeignKey(Conversation, on_delete=models.CASCADE, related_name="officer_states")
    user = models.ForeignKey("authentication.User", on_delete=models.DO_NOTHING, db_constraint=False, related_name="inbox_states")
    last_read_at = models.DateTimeField(null=True, blank=True)
    archived_at = models.DateTimeField(null=True, blank=True)
    #: 上限与回复正文同一个(`OfficerReplySerializer`):草稿就是没发出的回复。
    draft = models.TextField(blank=True, default="")
    draft_saved_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["conversation", "user"], name="chat_one_inbox_state_per_officer"),
        ]

    def __str__(self):
        return f"{self.user_id} @ {self.conversation_id}"


class InboxReplyTemplate(models.Model):
    """殿司的回复模板。租户级:同一殿司的官员共用。

    占位符只有 `{{soul_name}}` 与 `{{hall_name}}`,在**客户端**发送前替换 —— 模板本身不经过
    Synapse,替换后的正文才是回复。别的 `{{…}}` 在保存时拒绝(`InboxReplyTemplateSerializer`)。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    tenant = models.ForeignKey("tenants.Tenant", on_delete=models.CASCADE, related_name="inbox_reply_templates")
    title = models.CharField(max_length=80)
    body = models.TextField()
    created_by = models.ForeignKey("authentication.User", on_delete=models.DO_NOTHING, db_constraint=False, null=True, blank=True,
                                   related_name="+")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["title", "created_at"]

    def __str__(self):
        return self.title

    def deletable_by(self, user) -> bool:
        """建它的人;那人已停用、已调离本殿或没有记下是谁,殿里有回复权的都能删(硬删,不进回收站)。"""
        author = self.created_by
        return author is None or author.pk == user.pk or not author.is_active or author.tenant_id != self.tenant_id


#: 书信图片存在 MEDIA_ROOT/private/ 之下:nginx 与 DEBUG 路由都不公开这个前缀,
#: 文件只经 `GET /api/v1/chat-images/<id>/?t=<签名>`(`apps/chat/images.py`)。
CHAT_IMAGE_DIR = "private/chat_images"


def _chat_image_path(instance, filename):
    from django.utils import timezone

    return f"{CHAT_IMAGE_DIR}/{timezone.now():%Y/%m}/{filename}"


class ChatImage(models.Model):
    """书信里的一张图(2026-10-10)。**图片本身不在 Synapse**:消息事件里只有 `{id, width, height}`
    这个引用(`io.soulledger.image`,正文是「[图片]」,老客户端照常显示一行字),文件在我们自己的存储里,
    与朋友圈帖子图片同一条校验与重编码(`apps/core/images.py`)。

    **谁能取到由这一行决定,不由事件里写了什么决定**:只有 `conversation` 的参与方(灵魂:这一世的账号;
    收件箱:有 `soul_inbox.read` 且在收件殿司里的官员)取得到,别的会话的 id 拿在手里也是 404。
    先传后发:`sent_at` 为空时只有上传者自己看得见;发出去(事件落进 Synapse)之后才对另一方可见。
    未发出的图超过 24 小时由下一次上传顺手清掉(`images.purge_stale`)。
    租户经 `conversation__tenant`;同库外键,符合本文件顶部的分库约束。
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    conversation = models.ForeignKey(Conversation, on_delete=models.CASCADE, related_name="images")
    uploader = models.ForeignKey("soul_accounts.SoulAccount", on_delete=models.DO_NOTHING, db_constraint=False, related_name="+")
    file = models.FileField(upload_to=_chat_image_path, max_length=200)
    width = models.PositiveIntegerField()
    height = models.PositiveIntegerField()
    byte_size = models.PositiveIntegerField()
    content_type = models.CharField(max_length=20)
    event_id = models.CharField(max_length=255, blank=True, default="")
    sent_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [models.Index(fields=["conversation", "uploader", "sent_at"])]

    def __str__(self):
        return f"ChatImage({self.pk}) in {self.conversation_id}"
