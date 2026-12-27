# v4 · 第六十批 · 回复：P1–P9

**交付文件：**

| 文件 | 内容 |
|---|---|
| `v4-batch60-{zh,en,egy}.json` | 9 个键：P7 改的两条、P8 四条新键、P9 三个时长单位 |
| `_egy_lexicon.tsv` | 7632 行：改 2 行，追加 7 行 |
| `project/tokens.json` | `motion` 新增 `choreography`、`photo-close`、`connection-chip`；更新 `row-out`、`reduced-motion`、`seal` 的说明 |
| `v4-batch60-reply.md` | 本回复 |

## 一、网页的动效与状态

**P1 · 连接状态签：「已连上」那一下要有。**

- **断开 1 秒以内就恢复的：**不出现。网络抖一下不必惊动人。
- **断开超过 1 秒：**160 展开，写现有的「正在重连…」（`connection.reconnecting`）。
- **连上以后：**换成「已连上」（`connection.connected`），停 3 秒，再 160 收起。
  - 「已连上」要有。人看见了「断了」，就需要看见「好了」，否则不知道刚才那个提示是自己消失了还是问题解决了。
  - 3 秒从连上那一刻算，不是从出现那一刻算。重连本身花多久，就显示多久的「正在重连…」。
- 两句都用现有的键，不需要新文案。

**P2 · 轮询：不跑顶线，同意现在的做法。**

- 后台定时拉数据，人没有在等，顶线每隔几十秒走一次只会让人以为页面在出问题。数据变了的行做「行变更」高亮（墨 10%，停 1.6 秒、淡 0.4 秒）就够了。
- **顶线只在这三种时候走：**首次加载、用户手动刷新、断网重连或版本更新后的整页刷新。
- **更正：**这一条更正我第五十八批 M8 的写法。我那批把「定时」也列进了「顶线走一次」，现在把它划掉。

**P3 · 编排动画：每一步收进四档，步与步之间允许错开。**

- 每一步的时长只用 80 / 160 / 240 / 320 之一。
- 步与步之间错开 40ms。错开不是一段动画的时长，是起点的先后，用来让人看出「依次进来」。只套四档、完全不错开，几块会同时出现，编排就没有了。
- 整段（从第一步开始到最后一步结束）不超过 480ms。超出就减步数，不要拉长每一步。
- **两个有名的例外，用自己的值：**落印（`seal`，200）和呼吸（`breathe`）。编排里有落印时，落印那一步照 200，别的步照四档。
- 令牌：`motion.choreography`。

## 二、两个 App 的动效

**P4 · 减少动态效果时的底部弹层：接受。**原地 80ms 淡入淡出，不滑。遮罩也只淡入 80ms，和底页同时开始，同时结束。

**P5 · 盖章落下、行被移出列表：分开。**

| 动作 | 时长 | 说明 |
|---|---|---|
| 盖章落下 | **200**，三端一样 | 就是 `motion.seal`，第五十三批定的，是四档之外唯一的有名例外。不改 240：落印是这个系统最有分量的一下，三端同一个节拍比对齐四档要紧 |
| 行被移出列表（App） | **160**，淡出加收起，出曲线 | 和开合的「出」同档 |

- **网页案卷台的行滑出也对齐：**第四十六批的 80 / 200 / 160 三段，中间的 200 改成 160，共 400ms。划线 80、左移淡出 160、收起 160。

**P6 · 关闭照片查看器：缩回原位，160，出曲线。**

- 缩回到缩略图的位置，人能看出照片回到了哪里，同意现在的做法。
- 如果缩略图已经不在屏幕上（滚走了、被删了），就原地淡出 160，不要飞向屏幕外。
- 减少动态效果时：80ms 淡出。
- 令牌：`motion.photo-close`。

## 三、第五十九批带出的措辞

**P7 · 「转交上级」的 egy：用 `Hab Er It`。**

- 工作流编辑器里这个动作本身（`workflow.editor.timeout.action.ESCALATE`）已经写成 `Hab Er It`。审批页上同一个动作要和编辑器里的叫法一致，否则管理员在编辑器里选的、和官员在审批页上看到的，看起来是两回事。
- 我第五十九批写的 `Seshem Er Hery` 来自申诉的「上报」（`appeals.escalate`），是另一件事，用错了。
- 已改两条：

  | 键 | egy |
  |---|---|
  | `workflow.detail.deadline_line` | `Hru {{time}} · {{left}} Wenen · Er Khet: Hab Er It` |
  | `workflow.detail.deadline_overdue` | `Khet Hru {{late}} · Hab-N Er It` |

**P8 · 另外两种动作：各给一对（截止前 / 截止后）。**

动作的叫法跟编辑器里一致：AUTO_REJECT 是 `Khesef Djes-Ef`（Refuse automatically），NOTIFY 是 `Sedjem Sab`（Remind）。

| 键 | 中文 | English | egy |
|---|---|---|---|
| `workflow.detail.deadline_line_auto_reject` | {{time}} 截止 · 还有 {{left}} · 到时自动驳回 | Due {{time}} · {{left}} left · then refused automatically | Hru {{time}} · {{left}} Wenen · Er Khet: Khesef Djes-Ef |
| `workflow.detail.deadline_overdue_auto_reject` | 已过截止 {{late}} · 已自动驳回 | {{late}} past due · refused automatically | Khet Hru {{late}} · Khesef-N Djes-Ef |
| `workflow.detail.deadline_line_notify` | {{time}} 截止 · 还有 {{left}} · 到时发提醒 | Due {{time}} · {{left}} left · then a reminder is sent | Hru {{time}} · {{left}} Wenen · Er Khet: Sedjem Sab |
| `workflow.detail.deadline_overdue_notify` | 已过截止 {{late}} · 已发提醒，仍待处理 | {{late}} past due · reminder sent, still waiting | Khet Hru {{late}} · Sedjem Sab-N · Nen Iri Djer |

- **提醒的截止后那条：**多了半句「仍待处理」。只发提醒不会结束这一步，要让人知道还轮到这一步。
- **截止后的字色：**`--warn`，同第五十九批 N11。自动驳回的截止后那条，状态标签本身已经是驳回，这一行就用 `--sub`，不必再用警示色重复一次。

**P9 · egy 的时长单位：给 egy 的写法，不用英文的 h / d。**

- 词表里早就有现成的单位：时 `Unut`、日 `Hru`、分 `At`，写法是单位在前、数字在后，跟 `workflow.editor.timeout.summary` 的「Unut {{hours}}」一致。
- 中文、英文也一起收成三个键，供 `{{left}}`、`{{late}}` 填值时用。代码里如果已经有时长格式化器，就把这三条接进去，不必另起：

  | 键 | 中文 | English | egy |
  |---|---|---|---|
  | `common.duration.minutes` | {{n}} 分钟 | {{n}} min | At {{n}} |
  | `common.duration.hours` | {{n}} 小时 | {{n}} h | Unut {{n}} |
  | `common.duration.days` | {{n}} 天 | {{n}} d | Hru {{n}} |

- **截止行里「24 小时后」的写法：**这一行上一批已经改成「还有 {{left}}」，所以「后」字不需要了。时长格式化器只出「24 小时」「Unut 24」，句子由各条键来写。

**检查：**

- 占位符三种语言逐键对过，一致。
- egy 都是词表里已有的词。
- 官员一侧，中文没有「你」，egy 没有 -Ek / -I。
