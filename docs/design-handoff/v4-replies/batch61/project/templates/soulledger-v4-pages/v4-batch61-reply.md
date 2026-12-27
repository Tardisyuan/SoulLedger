# v4 · 第六十一批 · 回复：一至五

**交付文件：**

| 文件 | 内容 |
|---|---|
| `v4-batch61-{zh,en,egy}.json` | 21 个新键：四节 10 个、三节 8 个、二节 3 个 |
| `_egy_lexicon.tsv` | 7653 行，追加 21 行，没有改旧行 |
| `project/tokens.json` | 新增 `splash-ground`、`splash-mark`；`motion.choreography` 记上落地页徽记这个例外 |
| `v4-batch61-rebirth-states.html` | 三个新状态的网页徽章、灵魂端申请卡，浅色与深色 |
| `v4-batch61-error-states.html` | E1–E6 用的三种样式 |
| `v4-batch61-held-cases.html` | 「待认领」组尾的「候着的」小组、案卷里的办理人一行 |
| `v4-batch61-reply.md` | 本回复 |

照你的顺序，先写四、三两节。

## 四、转生申请：三个新的显示状态

**先定名字：审批流内部的 APPEAL 段不叫「申诉中」，叫「复议中」。**

- 「申诉」在这个系统里一直是灵魂自己的动作：驳回以后由灵魂提起，状态是 `APPEALING`，结果是「申诉被驳回」。审批流里的 APPEAL 段不是灵魂提起的，是流程中有人对某一步提出异议、这一步重新议。两者不该合成一个显示：灵魂看到「申诉中」会以为是自己提的，或者以为自己还能做什么。
- 新状态的枚举建议叫 `RECONSIDERING`，显示「复议中」。`APPEALING` 和「申诉中」保持不变。
- 另外两个的枚举建议叫 `EXCEPTION` 和 `TERMINATED`。如果后端已经起了别的名字，以代码为准，文案按键名换过去即可。

**1. 文案**

网页（`soul_accounts.rebirth_status`，管理端列表、详情、筛选共用）：

| 键 | 中文 | English | egy |
|---|---|---|---|
| `soul_accounts.rebirth_status.EXCEPTION` | 异常处理中 | Exception being handled | Em Iri Tehi |
| `soul_accounts.rebirth_status.RECONSIDERING` | 复议中 | Being reconsidered | Em Wehem Wedja |
| `soul_accounts.rebirth_status.TERMINATED` | 已终止 | Terminated | Fekh-N |

- 网页的 egy 跟工作流状态的叫法走：异常 `Iri Tehi` 同 `workflow.status.EXCEPTION`；终止 `Fekh-N` 同 `workflow.status.CANCELLED`。管理员在审批流里看到的和在转生列表里看到的是同一件事，叫法要一致（同第六十批 P7 的理由）。

灵魂端（`soul_app.status`）：

| 键 | 中文 | English | egy |
|---|---|---|---|
| `soul_app.status.EXCEPTION` | 暂停审理 | Review paused | Wedja Smen-N |
| `soul_app.status.RECONSIDERING` | 复议中 | Being looked at again | Em Wehem Wedja |
| `soul_app.status.TERMINATED` | 已终止 | Ended by the hall | Khetem-N Em Wesekhet |

- 灵魂端不写「异常」：灵魂需要知道的是「停了、不用我动」，不是系统内部出了什么。原因放在下面的说明句里。
- 灵魂端的 egy 不用 `Fekh-N`：`Fekh` 在灵魂端是「取消」按钮的词，灵魂会以为是自己取消的。写成「殿里结束的」。

**2. 徽章**

| 状态 | 网页色调 | 灵魂端字形 | 边框 | 色调 |
|---|---|---|---|---|
| 异常处理中 / 暂停审理 | warn | ‖ | 实线 | warn |
| 复议中 | 与「审批中」同一个中性色调 | ◇ | 虚线 | 中性（`--sub`） |
| 已终止 | faint 描边、次要字 | ⊘ | 实线 | faint |

- **异常用 warn：**流程停住、等人处理，是要留意的事，但不是灵魂的错，也不是终局。
- **复议用中性：**它就是审理的一段。虚线表示「流程里的一段，不是终局」。字形 ◇ 是我的建议，如果 `APPLICATION_BADGES` 里 ◇ 已经被别的状态用了，就换成 ≡。不要用 ↺ / ↻，免得和「申诉中」看起来像一类。
- **已终止不用 neg：**它不是按实质驳回，用 neg 会和「已驳回」「申诉被驳回」混在一起。faint 表示「已经结束、不再动」。
- 三个都只用 SoulLedger Glyphs 里现有的 13 个字形，不进文明色。四个文明共用。

**3. 灵魂端申请详情的说明句**

| 键 | 中文 | English | egy |
|---|---|---|---|
| `soul_app.applications.state_note.EXCEPTION` | 审理时遇到一个要人工处理的问题，申请先停在这一步。不需要你做什么；处理好后接着审，到时会通知你。 | Review ran into a problem that needs a person to sort out, so your application is paused at this step. You don't need to do anything; review picks up again once it's fixed, and you'll be told. | Wedja Gem Iri Tehi; Dbh Wehem Mesut-Ek Smen-N Em Sekhet Pen. Nen Iri Djes-Ek. Er Khet: Wedja Wehem; Sedjem Ba Hab-N. |
| `soul_app.applications.state_note.RECONSIDERING` | 审理中有人对其中一步提出异议，这一步正在重议。这不是你提起的申诉，不需要你做什么。 | Someone in the review objected to one step, and that step is being decided again. This is not an appeal of yours; you don't need to do anything. | Sab Djed Khet Er Sekhet Wa; Sekhet Pen Em Wehem Wedja. Nen Sepret-Ek Pen. Nen Iri Djes-Ek. |
| `soul_app.applications.state_note.TERMINATED` | 殿里终止了这份申请：不再审理，也不能申诉。可以重新申请。 | The hall has ended this application: it won't be reviewed further and can't be appealed. You can apply again. | Wesekhet Fekh Dbh Wehem Mesut-Ek: Nen Wedja Mawy, Nen Sepret. Dbh Wehem Mesut Wenen. |
| `soul_app.applications.state_note.TERMINATED_COOLDOWN` | 殿里终止了这份申请：不再审理，也不能申诉。冷却期到 {{date}}，之后可以重新申请。 | The hall has ended this application: it won't be reviewed further and can't be appealed. The cooling-off period runs until {{date}}; you can apply again after that. | Wesekhet Fekh Dbh Wehem Mesut-Ek: Nen Wedja Mawy, Nen Sepret. Tera Qebeh Er {{date}}; Er Khet: Dbh Wenen. |

- **已终止给两条，按后端是否开始冷却来选：**有冷却日期时用 `TERMINATED_COOLDOWN`，没有时用 `TERMINATED`。两条都按「不可申诉」写。
- **如果后端以后定为可以申诉：**不用另写说明句。照「已驳回」的做法，在卡上显示现有的申诉按钮，说明句里去掉「也不能申诉」。到时再给那一条。
- 「复议中」那句特意写了「这不是你提起的申诉」。如果灵魂自己也有一份申诉在走，两种状态同时出现时，这一句能把它们分开。

**4. `REBIRTH_FILTERS`**

- 新增三项，标签直接用 `soul_accounts.rebirth_status.*`，不另起键。
- 顺序按流程先后：全部 · 审批中 · 复议中 · 异常处理中 · 申诉中 · 已批准 · 已驳回 · 申诉被驳回 · 已终止。

**时间线：**灵魂端申请时间线上，这三个状态各占当前那一点，用上面的字形和说明句。「复议中」结束后回到「审批中」，时间线上留一行「复议 · {日期}」就够了，不必单独成一步。

## 三、六处出错时用户看不到

**三种共用样式，都不用印、不用 neg、不满屏：**

- **轻提示（toast）：**用现有的 toast，右侧放文字按钮「重试」（`common.retry` / `soul_app.common.retry`）。E1 用。
- **状态行：**12 号次要字，前面放 ↻，后面跟文字按钮「重试」。不占卡片，不加底色。E3、E6 用。
- **整页加载失败：**用现有的加载失败页，换文案。E2 用。
- E4、E5 是底页里的一行，写在主按钮上方，主按钮换成「重试」。

四个文明都用同一套措辞，这几句是系统提示，和 `connection.*` 一样不分文明。

**E1 · 官员端通知标为已读失败：这一行退回未读，再提示。**

- 先在本地标成已读是对的，点下去要立刻有反应。失败以后要把未读点 160 淡回来，再出 toast。只提示、不退回，屏上的状态就是错的。
- 文案用现有的 `notifications.mark_read_error`、`notifications.mark_all_error`（官员端可以读网页的键，同第五十一批 `search.*` 的先例），按钮用「重试」。不新起键。
- 「全部已读」失败时，所有行都退回本地标记之前的状态。

**E2 · 网页权限没读到：一整页，并且和真正的无权限页分得开。**

| 键 | 中文 | English | egy |
|---|---|---|---|
| `errors.permissions_load.title` | 权限没读到 | Couldn't load permissions | Nen Ini Was |
| `errors.permissions_load.body` | 这不是没有权限：这一次没从服务器读到。重新加载试试；还不行，请稍后再来。 | This is not a refusal: the permissions just didn't arrive from the server this time. Reload; if it still fails, come back a little later. | Nen Khesef Pen: Was Nen Ini Em Per Hemsu. Wehem Ini; Ky: Wehem Er Khet. |

- 按钮用现有的 `error.retry`（「重新加载」），墨底主按钮。
- **怎么和无权限页分开：**这一页的字形是 ↻，没有印，有「重新加载」；真正的无权限页是 ⊘ 加印，没有「重新加载」。正文第一句直接说「这不是没有权限」。
- 页顶条不够：权限没读到时整个门栏都不对，只放一条横条，下面的页面照样是错的。

**E3 · 灵魂书信回信的草稿没取到：状态行，取到之前不能编辑。**

| 键 | 中文 | English | egy |
|---|---|---|---|
| `soul_inbox.draft_load_failed` | 原草稿没取到。取到之前先不能编辑，免得盖掉它。 | Couldn't fetch the saved draft. Editing is off until it loads, so it isn't overwritten. | Nen Ini Sesh Tepy. Nen Sesh Djer: Nen Fekh Sesh Tepy. |

- 放在回信框下的草稿状态行，和「保存失败」（`soul_inbox.draft_failed`）同一个位置，带「重试」。
- **为什么不能编辑：**如果允许先打字，取到原草稿以后就要决定留哪一份，还要再写一套冲突提示。官员已经存过的草稿比刚打的几个字更值钱，所以先锁住。取到以后，这一行消失，回信框可以编辑，照常自动保存。

**E4 · 灵魂端导出资料，断网或服务出错：一行说明加「重试」，不弹密码框。**

| 键 | 中文 | English | egy |
|---|---|---|---|
| `soul_app.data_export.failed_network` | 没连上服务器，资料还没导出。脸已认出，不用改输密码。 | Couldn't reach the server, so nothing was exported. Your face was recognised; no password needed. | Nen Demedj Per Hemsu; Nen Redi-N. Djes-Ek Rekh-N; Nen Henen Sekhem. |
| `soul_app.data_export.failed_server` | 服务那边出了问题，资料还没导出。脸已认出，不用改输密码。 | Something went wrong on the server, so nothing was exported. Your face was recognised; no password needed. | Per Hemsu Iri Tehi; Nen Redi-N. Djes-Ek Rekh-N; Nen Henen Sekhem. |

- **怎么和「脸没认出」分开：**只有刷脸本身失败时才弹输密码。请求失败一律不弹密码框，写这一行，主按钮换成「重试」。两句都写明「脸已认出」，用户就不会去怀疑自己的脸。
- 断网用第一条，5xx 用第二条。「重试」只重发请求，不再刷一次脸。如果刷脸的凭据已经过期，就从刷脸重新开始，这时不显示这一行。

**E5 · 推送登记失败：引导留着，写一行，按钮换成「重试」。**

| 键 | 中文 | English | egy |
|---|---|---|---|
| `soul_app.push.register_failed` | 手机已允许通知，但没登记上，暂时还收不到。 | Your phone allows notifications, but registering it didn't go through, so nothing will arrive yet. | Medjat Pen Wen Sedjem Ba; Nen Sesh-N Djer: Nen Shesep Sedjem Djer. |
| `soul_app.settings.push_unregistered` | 没登记上 · 收不到通知 | Not registered · notifications won't arrive | Nen Sesh-N · Nen Shesep Sedjem Ba |

- 引导页不关，主按钮换成「重试」，次要按钮仍是现有的「以后再说」（`soul_app.push.no`）。
- 如果用户点「以后再说」关掉引导，设置里「通知」那一行的副文字写 `push_unregistered`，点这一行再登记一次。登记成功后这行副文字消失。

**E6 · `useRemote` 刷新失败：一行状态行，整个 App 只定义一次。**

| 键 | 中文 | English | egy |
|---|---|---|---|
| `soul_app.stale.line` | 显示的是 {{time}} 的内容 · 刷新没成功 | Showing what was here at {{time}} · couldn't refresh | Maa Er {{time}} · Nen Wehem Maa |

- **位置：**页头下面、内容上面，状态行样式，带「重试」。不遮内容，不推开页头。
- **{{time}} 的写法：**当天写时:分，跨天写日期，和 `dashboard.data_as_of` 用同一个格式化器。
- **和离线提示的关系：**断网时已经有离线提示（`connection.offline`），这一行就不出现。只有联网时刷新失败才出现。下一次刷新成功后，这一行 160 收起。

## 一、灵魂端 App 冷启动底色

**不是有意的。按浅色、深色分开，各用 App 自己的画布色。**

| | 底色 | 徽记 |
|---|---|---|
| 浅色 | `#F8F8F6`（canvas） | `#8A6A24`（civ-neutral-metal 浅） |
| 深色 | `#111113`（canvas） | `#ECAA3D`（brand-mark） |

- **为什么这样定：**冷启动之后进的是 App 的画布，所以底色就用画布色，这样从启动屏到 App 不会跳一下。原来的理由是「金色徽记在浅画布上太淡」，这个理由成立：`#ECAA3D` 在 `#F8F8F6` 上只有 1.9:1。解决办法是浅色换深一级的金，不是把底色压成深色。`#8A6A24` 在 `#F8F8F6` 上 4.7:1，就是已经在用的中性金属浅色，不新起颜色。
- **深色不用 `brand.ground` #10120F：**它和 canvas `#111113` 差一点点，但还是能看出来，所以统一用 canvas。品牌底 `brand-ground` 留给落地页这类品牌面。
- **原生启动屏：**`expo-splash-screen` 可以分浅色和深色（`backgroundColor` 加 `dark.backgroundColor`，图片也各一张）。两张徽记图分别是上表的两种金。这样仍然是「一个纯色加一张图」，不需要知道文明。JS 画的那一帧读同一对值，`coldStart.tsx` 里那段注释顺手改掉。
- 令牌：`splash-ground`、`splash-mark`（已进 `tokens.json`，只给 App 用，没有进 `tokens.css`）。

## 二、案卷台：还不能认领的案子

**1. 文案**

| 键 | 中文 | English | egy |
|---|---|---|---|
| `judgment.claim.held_from` | 暂不能认领 · {{date}} 起可认领 | Not claimable yet · from {{date}} | Em Smen · Shesep Er {{date}} |
| `judgment.claim.groups.held` | 候着的 · {{n}} | Held · {{n}} | Em Smen · {{n}} |
| `judgment.claim.held_reason.wangsi` | 在枉死城候着 | Waiting in the City of the Wrongfully Dead | Em Nut Mut Nen Maat |

- **有日期**（枉死城、木乃伊 70 天）：右侧写 `held_from`，名字下的小字写原因。枉死城的原因用新键 `held_reason.wangsi`，木乃伊用现有的 `judgment.duat_stage.EMBALMING`（「Being embalmed」）。
- **没有日期**（到不了殿）：右侧用现有的 `judgment.claim.duat_barred_short`，不另写。
- 列表里那两枚短签（`held_short`、`duat_barred_short`）不变。官员端读同一套 `judgment.claim.*`。

**2. 分组：在「待认领」组尾单独成一小组。**

- 组尾一条虚线分隔，写「候着的 · N」（`groups.held`）。「待认领」组头的数只算能认领的。
- **为什么要单独成组：**放在行内，它们会被算进「待认领」的数里，也会被批量选中。单独成组以后，「待认领 · 3」就是真的有 3 件能认领。
- 四个文明的组结构一样。欧洲、希腊没有这类案子，这一小组整个不出现（不显示「候着的 · 0」）。

**3. 行的样子**

- 候着的行：整行次要字（`--sub`），没有选择框，不能批量选，第一列是字形（有日期 ‖，到不了殿 ⊘）。点开仍能看卷宗。
- 「他人手上」的行：正常墨字，写办理人名字，右侧「只读」。两者靠字色和第一列分开，不用虚线框，因为表格行不加框、圆角 0。
- 官员端案件列表：同一个结构，行高照 App。候着的行不能左右滑。
- **打开的案卷里「办理人」那一行：**写 ‖ 加 `held_from`，或者 ⊘ 加 `duat_barred_short`，字色 `--sub`，不再写「未认领」。

**告知一个代码问题：**`held_until` 已经过了的案子（比如木乃伊 70 天到期），不管 `phase_of` 返回什么，前端都按可认领显示。阶段清不掉是后端的问题，界面不要跟着它一直显示「暂不能认领」。

## 五、落地页徽记 1.2 秒

已在 `tokens.json` 的 `motion.choreography` 里记上：有名例外 `landing-emblem`，约 1.2 秒，主线描 1 秒、从 150ms 起，刻度 450ms、从 900ms 起，用户 11-09 定、11-19 重申。这条令牌在代码里叫 `motion.choreography-max`，说明里也写了这个对应。

**检查：**

- 占位符三种语言逐键对过，一致。
- egy 都是词表里已有的词。
- 官员一侧（网页、官员端），中文没有「你」，egy 没有 -Ek / -I。
- 三份 HTML 在 393 宽下没有横向滚动。
