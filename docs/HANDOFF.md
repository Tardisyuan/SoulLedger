# 交接:项目现状与下一步(2027-01-01)

写给接手的人和 AI agent。项目在 2026-11-30 暂告一段落;12-15 ~ 12-16 补了三个修复,12-26 ~ 12-27 按一轮审查做了一次结构整理;12-28 ~ 2027-01-01 做了界面统一、两轮业务流程走查和扩容。所有改动已推送,没有进行中的工作。
怎么跑、怎么测、怎么提交以 [`CLAUDE.md`](../CLAUDE.md) 为准(AGENTS.md 是它的展开);本文只讲「现在在哪、接下来做什么」。

维护者本机还有一份更细的私有交接(真实主机、测试账号、逐日工作日志),在仓库外的 `local-gates/HANDOFF-2026-10-30.md`
和 gitignored 的 `CLAUDE.local.md`。本文用仓库统一的代称:`gates-host.lan`(远端门禁 / E2E / Metro / 手机测试后端)、
`shared-box.lan`(共享测试库:PostgreSQL、Redis、Synapse)。

## 1. 现状

- `main` 与 `demo` 同一提交。每日 CI(`ci.yml`)2026-12-18 红在 npm 依赖审计,之后几天因「24 小时无新提交则跳过」显示绿而实际仍红;12-27 已修掉漏洞,并把审计拆成独立 job、上一轮不绿就不跳过。12-27 手动触发的那轮(新 CI 写法第一次真跑)后端 4 分片、合并覆盖率、共用构建与三个 E2E 引擎全绿,只有 pip 审计因新披露的漏洞红;sqlparse、ujson 已升级,pillow 13.0.0 的 CVE-2026-137940 暂无修复版,在两个审计 job 里按编号豁免(项目不用 `PIL.ImageMath`),出修复版后去掉。推送前先 `git fetch`,合进 CI 自动提交的 `chore(stats)`。
- 只用 `main`。另有 `archive/docs` 分支存放 2026-11-21 移出主线的过期文档与旧设计交接图,README / AGENTS.md / CHANGELOG 引用它,不要删。
- 共享测试库已按文明分库(控制库 + 中国 / 欧洲 / 埃及 / 希腊四库),迁移到最新。测试环境,没有生产。
- 演示站(Vercel,纯前端,`demo` 分支)的数据在 2027-01-01 重录;录制脚本会先按 `backend/requirements.lock` 补齐自己的 venv,巡检跳过判决书 PDF。
- `gates-host.lan` 上的门禁镜像 12-27 已按 `image-all` / `image-e2e` 的 Dockerfile 重建,测试 PostgreSQL 换了新密码重建;推送钩子、真 PG、E2E 都恢复在那台机器上跑。
- Design 交接:第六十八批(六处「两种样子」)的提示词已写好,等 Design 回。提示词与回复在 `docs/design-handoff/`。

## 2. 最近几轮做了什么

2027-01-01(逐条见 `CHANGELOG.md` 的「2027-01-01」一节):
- 转生名额:每月名额一半按排队、一半在每月 1 日 20:00(各殿自己的时区)开抢,19:50 开候场页(早到的抽签排号,晚到的按先后,号留 5 分钟)。规则在 `backend/apps/reincarnation/seats.py`。
- 第二轮走查:维护者逐条定了 53 条规则,全部落地。改动最大的几处:
  「今天」「本月」按各殿的时区算(`apps/core/dates.py::hall_today`);刑期从死亡日起算;驳回、删除、改派、逾期结案一律要写理由;
  殿里没有管理员时由上一级代办并注明;失踪的灵魂在 App 里只能看;停用的殿所有人只读;
  结案记录、处置、审批、转世之间的先后顺序都由后端把关。
- **升级时要做三件事**:① 重建镜像(`nginx.conf`、`backend/Dockerfile`、compose 都改了);
  ② 先备份再 `migrate`(十几个新迁移);③ 跑一次 `setup_scheduled_tasks`(多了几个任务;已有的两个月末 / 每日快照任务要改成按本殿时区跑,需对它们 `--reset`)。

2026-12-28 ~ 2027-01-01(逐条见 `CHANGELOG.md`):
- 界面:分诊并进案卷台;网页写法统一;手机与平板的列表改成一条一块。
- 业务走查:48 个流程从头走到尾,严重与中等问题已修;每个角色的主线写成 `backend/tests/test_main_lines.py`。
- 欧洲的封圣审查、炼狱复核、异端审判会核对对象并落下结果。
- 扩容:在约 100 万灵魂的数据上压测,去掉读整殿的查询;换 psycopg 3 与连接池。
- 每日 CI 12-30、12-31 红在「待转世」跨库连表与 npm 高危漏洞,两处都已修并推送。

2026-12-26 ~ 12-27(五路只读审查后的整理,共 52 个提交):
- CI 与依赖:npm 的 critical / high 清零(vite、axios 升级;parse5 用 root `overrides` 强制 8.x);审计拆成独立 job;
  上一轮定时运行不绿就不跳过;后端测试按文件哈希拆 4 片再合并覆盖率(`.github/ci_shard.py`);三个 E2E 共用一次构建;
  加了只开安全更新的 `.github/dependabot.yml`(仓库设置里的 Dependabot 安全更新还没打开)。
- 后端:几处直接读 `request.data` 的入口改走 serializer(坏 UUID 以前答 500,现在 400);审批决定收进
  `apps/workflow/services.py` 的 `decide`,身份 / 当前站 / 加签检查进了行锁;补了 authentication / core / death_sync 的
  `__init__.py`;新增三道只减不增的守卫(core 不新增对业务 app 的 import、核心域不新增对通知 / 推送等边缘域的 import、
  每个文件的函数内 import 数);约定文档 `docs/CONVENTIONS-backend.md` 对齐代码。
- 前端:15 个 API 模块的类型改成生成 schema 的别名(查出若干「读了后端不发的字段」);设计令牌把间距、圆角、控件高、
  透明度、字号阶也并进 `packages/core/tokens`(只搬值,没改值);两个 App 加了 eslint 设计守卫(字号 / 十六进制色 / 间距,
  现存违例记进只减不增的基线);动效补齐缺失的 easing 并加守卫、减少动态时问一问抽屉与栈转场改为淡入。
- 接口入口(第二轮):约 20 处直接读 `request.data` / `query_params` 的坏输入以前答 500,现在 400;理由类字段统一用
  `apps/core/reason.py`(限长、拒收数字);请求体顶层不是 JSON 对象时由 `apps/core/parsers.py` 统一答 400
  `json_body_not_an_object`。schema 补了可空、枚举钉名、空白选项、5 个 JSON 字段的类型和约 27 个 action 的真实请求 / 响应,
  `packages/core` 里对应的手补类型删掉了;`test_declared_response_shapes_match_the_views.py` 补了四个漏洞(内联形状、全名、状态码、请求体)。
- 门禁:`run-gates.sh` 从 1590 行减到 1174 行,内嵌 Python 移到 `scripts/gates_services.py`,事故经过移到
  `docs/engineering-notes/README.md` 第 13 节;门禁测试里只查源码文字的断言删掉或改成跑脚本的行为测试。


2026-12-15 ~ 12-16:
- 依赖安全升级:Django 5.2.17 → 5.2.20(9 个 CVE);npm 修掉 critical(cross-spawn)与 high(ws),顺带 next 16.5.1 等。
  剩 18 个 moderate,全来自 `minimatch` < 11.0.8(jest / expo 固定旧大版本),CI 只拦 high 以上,等上游。
- 问数建墙偶发死锁:`apps/soul_assist/ask_data/setup.py` 在同一事务里先改表权限再开行级安全,碰上同一张表的 ANALYZE
  就互相等。改为每张表先 `LOCK TABLE … IN ACCESS EXCLUSIVE MODE`;在 PostgreSQL 16.16 上复现过、加锁后不再出现。
- 阳寿只许地府:接口之前对非地府灵魂也接受阳寿(没有任何业务读它),现在返回 400,清空照常。

2026-11-26 ~ 11-28:

- 代码质量:后端解耦与死代码清理、前端与两个 App 去重(共用代码在 `packages/mobile-ui`)、工具链清理;
  门禁的「改了什么就跑什么」规则搬进 `scripts/gates_classify.py`(`run-gates.sh` 调用它)。
- 样式与交互:网页和两个 App 按 v4 设计系统统一(圆角、衬线标题、字号上 4px 格、透明度三档、去 12 号字距、
  标签 / 底栏 / 整页出错两端统一、网页看图统一为全屏黑底);触屏点按区 44、悬停只给精确指针、Toast 停表、看图双指 / 双击放大与下拉关闭等。
- Design 第六十六批(4 个 egy 词、案卷台落印即选下一件、键盘换件不播淡入、概览数字每会话只滚一次)与第六十七批(上一条之外的六处「两种样子」)。
- 演示站:审批待办改按后端规则判定(以前把所有进行中的流程都算成当前账号的),并加了一条同一判官能批到底的流程。
- 上机发现并修好:安卓看图手势收不到触摸(Modal 内要单独的 `GestureHandlerRootView`)、重开看图红屏、滑动被当单击、
  iOS 冷启动 + 应用锁时面容框开在空白上且解锁后不进首页(改为冷启动层退场后再弹面容)、输入框与发送键高度对齐到 48。

## 3. 下一步(都在等外部条件或人)

- pillow 出修复版后升级,并去掉 `.github/workflows/ci.yml` 与 `security.yml` 里的 `--ignore-vuln CVE-2026-137940`。
- 上模拟器验:灵魂端减少动态时栈转场改淡入是否引起页面重挂载;问一问抽屉 80ms 淡入;官员端滑卡的新缓动。
- 上模拟器验:灵魂端转生申请页的「本月转生名额」一块与候场页在 iOS 上的样子(`mobile/src/screens/applications.tsx::SeatCard`、`seatRoom.tsx`)。
- 上模拟器验:灵魂端答复「改道」、申诉前的确认。
- 两端不一致、等 Design 定的:眉题字距(网页 0.1em / App 0.08em)、App 禁用按钮字色与次按钮边框、App 焦点环颜色、按钮字重、标签内距、通用行退出 240 还是 160(都已写进第六十八批提示词)。

- 问数(ask-data)真模型:测试后端没配模型 key,配好后用 `manage.py ask_data` 试。
- 推送通知相关(锁屏隐藏、通知渠道、点推送进 App):要等配了 EAS 的正式构建包。
- 还没上机验的:官员端侧滑判决的触感(要先认领再判一件,会写测试库)、应用锁「输入密码」出口(要人输密码)、
  iOS 看图手势(模拟器相册导入失败,测试账号无带图内容)、低端安卓 release 包的手势是否掉帧(滑卡 / 下拉 / 边缘返回跑在 JS 线程,先量再改)。
- 上线前:隐私政策与用户协议页、数据库高可用、商店隐私清单、无障碍扫描;按时间点恢复(PITR)、年度归档、webhook 密钥原地轮换;
  异地备份目标与告警接收地址要维护者给,证书续期失败目前不告警。
- npm 剩下的漏洞等上游:`minimatch`(中危)、`domutils`(高危,`react-native-svg` 带进来,CI 的审计范围之外)。
- 演示站「入场印章按时消失」的浏览器测试在 `gates-host.lan` 上偶尔红,在另一台机器上重复 80 次都过,原因没查到。

## 4. 接手时的规矩(维护者定的)

- 一律用中文回复维护者。汇报先说结论,只列没做完的。
- **新冒出的报错先记录、讲清根因和修法,不要自己动手修,等维护者说「修」。** 网络断、机器忙这类环境问题可以先原样重跑一次。
- 删除任何东西(文件、分支、worktree、数据)前先问。
- 重的测试(整套 jest / pytest / E2E)不在维护者的 Mac 上跑,走 `scripts/run-gates.sh` 的远端;本机只跑几秒的静态检查和单个测试文件。
- 不读 `.env*`、`backend/.env`、`.prepush.env`;不打印、不提交密钥;不替维护者输入密码或验证码。
- App 改动合并后要上一次模拟器或真机,jest 全绿不够(手势、键盘、系统弹窗这类 jest 看不见)。
