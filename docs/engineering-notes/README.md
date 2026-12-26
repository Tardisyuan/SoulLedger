# Engineering notes: incidents and measurements

**English summary.** `CLAUDE.md` keeps only the rules. This folder keeps the reasons: what went wrong, how
it was found, and the measurements behind each rule. Most rules in this repository exist because of one
of the incidents below.

The notes are in Chinese, as they were first written. Commit ids can be checked with `git show <id>`.
Machine-specific details (host names, addresses, paths) are left out; "the build machine" is a separate
Linux box that runs the gates, and "the shared test database" is a PostgreSQL instance on the LAN.

| # | 主题 | 变成了哪条规矩 |
|---|---|---|
| 1 | [「Production Ready」报告被审计推翻](#1-production-ready报告被审计推翻) | 没有执行证据，不许宣称已修复 / 已验证 |
| 2 | [一轮里四次未经验证的断言](#2-一轮里四次未经验证的断言) | 注释、mock、聊天消息都是替没跑过的代码作的声明 |
| 3 | [读退出码，不读输出](#3-读退出码不读输出) | `cmd; echo "exit: $?"`，管道用 `${PIPESTATUS[0]}` |
| 4 | [SQLite 藏住的一整类缺陷](#4-sqlite-藏住的一整类缺陷) | 碰事务、约束、列宽的改动，再跑一遍真 PostgreSQL |
| 5 | [子代理的 worktree 不在分支尖端](#5-子代理的-worktree-不在分支尖端) | 动手前先确认在尖端；门禁数字在更新后的树上重跑 |
| 6 | [子代理的「N passed」只说明它跑的那部分](#6-子代理的n-passed只说明它跑的那部分) | 合并后由主会话跑一次门禁 |
| 7 | [500 行规则的来历](#7-500-行规则的来历) | 拆文件要有缺陷做理由，不能只看行数 |
| 8 | [测试库残留与断线](#8-测试库残留与断线) | 会话结束先关连接；断一次连接只赔一条测试 |
| 9 | [挂死的测试与顺序相关的失败](#9-挂死的测试与顺序相关的失败) | 单条测试限时；每条测试后还原全局事件表 |
| 10 | [选择性门禁：怎么选、为什么不用 testmon、怎么验证](#10-选择性门禁怎么选为什么不用-testmon怎么验证) | 按 import 图和 app 选，读文件的测试另列清单 |
| 11 | [npm 10 与 npm 11](#11-npm-10-与-npm-11) | 装依赖用 npm 11，装完还原锁文件 |
| 12 | [提交 type 的实测分布](#12-提交-type-的实测分布) | 八个 type，scope 可省 |
| 13 | [门禁脚本里每条规矩的来历](#13-门禁脚本里每条规矩的来历) | `scripts/run-gates.sh` 只留规则，`§13.N` 指到这里 |

---

## 1. 「Production Ready」报告被审计推翻

- 2026-05-30 的 `docs/PRODUCTION_READINESS_REPORT.md`（`45a4a6358`;2026-11-21 起在 `archive/docs` 分支）宣称「Production Ready / Security 8.5」。
- 2026-08-07 的 M15 多租户审计，在同一份代码里找到 4 个 CRITICAL 级的租户隔离缺口。其中一个是
  `death_sync.cleanup_old_requests`：一条物理 `DELETE`，跨所有租户执行，没有租户边界。另有 4 个 HIGH、15 个 MEDIUM。
- 2026-08 的 61 个修复提交里，不少是在补上一次修复漏掉的。例如 `580302ecc`「close the last two
  tenant-scoping gaps the M15 pass missed」。
- 结构性修法：2026-08-14 把租户过滤收口成一个函数，并用元测试钉住每个 ViewSet（`c4ed08402`，ADR 0001）。
- 那份报告没有删，加了「SUPERSEDED」抬头，留作记录。

## 2. 一轮里四次未经验证的断言

2026-08-14 那一轮（BRIEF §4.6），同一个形状出现了四次：

- `app/dispatch/page.tsx` 的注释写着「the raw member goes to `title` instead」，可它上面那个徽章没有
  `title` 属性。这条注释通过了评审。
- `WorkflowPage.test.tsx` 里的 Jest 桩（`DomainEnum: ({value}) => <span>{value}</span>`）原样复现了被测的缺陷，
  所以那条测试测的是桩，不是代码。
- `domainDisplayContract.test.tsx` 的一条契约规则，只检查枚举渲染附近有 `title={...}`，不检查括号里是什么。
  `title={t("some.key")}` 也能通过，而这条规则本来就是为了让原始值可以找回来。
- 一个代理跑了 `git branch --show-current`，读到 `main`，就报告某个分支不存在。其实那个分支在本地和远端都在。

## 3. 读退出码，不读输出

三次事故都出在这里：

- 2026-08-30：两条 ruff 错误躺在 main 上。`ruff check . | tail -1` 失败时给的最后一行是
  「[*] 1 fixable…」，不是「Found 1 error.」。
- 2026-08-31：把 playwright 的「3 failed」读成了绿。
- 2026-09-01：又有一条 ruff 错误跟着提交进了 main。

`cmd | tail` 的退出码是 `tail` 的，永远是 0；`| grep` 只给你要找的那一行，不会告诉你还有别的。
另有一条同类：Node 18 下 eslint 配置在加载规则时崩溃、退出码 2，可一经管道就看不出和 0 的区别。

## 4. SQLite 藏住的一整类缺陷

2026-08-27，代码第一次连上真 PostgreSQL，冒出两个早已发布的缺陷。在那之前，2665 条测试一直是绿的：

- PostgreSQL 上一条语句失败会**中止整个事务**，SQLite 不会。所以查询外面包一层 `except Exception: pass`，
  在测试里什么都不做，在生产里会杀死一次迁移。见 `apps/perm/migrations/0017`：一个缺失的列被报成
  `current transaction is aborted`，报错位置还在一行与故障无关的代码上。
- PostgreSQL **强制** `varchar(n)` 的长度，SQLite 不管。`Statute.source` 是 `CharField(500)`，而
  `INFERNO_SOURCE` 有 524 个字符，从那份语料进来的第一天起就是这样。

这两种都没法在 SQLite 上测：在那里加一条断言，就成了一条永远不会触发的检查。

两条路径的对照（同一份代码）：

| 日期 | SQLite | 真 PostgreSQL | 差值 |
|---|---|---|---|
| 2026-09-05 | 3478 passed / 7 skipped | 3483 passed / 2 skipped | +5 / −5 |
| 2026-09-25 | 4809 / 25 | 4829 / 5 | +20 / −20，等于当时 PG-only 名单的长度 |

**差值应当等于 PG-only 名单的长度**（`test_the_postgres_only_set_is_the_set_we_think_it_is` 钉着它），
不是一个固定数。`tests/test_concurrency.py` 里 `skipif(SQLITE)` 的那几条，是全仓库唯一真正检验
`select_for_update` 的测试。

## 5. 子代理的 worktree 不在分支尖端

2026-09-07 一轮五个代理，**四个的 worktree 停在 `main`（`de7c61a`）**，没有当时分支上已有的十几个提交。
三个自己发现并 reset 了，两个没有，结果都造成了实际后果：

- 一个代理自报「139 suites / 2530 全绿」。确实是绿的，但绿在一棵没有本轮任何工作的树上，那个绿不作数。
  重跑后是 2574。
- 同一个代理报告「`--z-toast` 被引用却从未声明」。这个缺陷在 `8d7b725` 里已经修好，而 `8d7b725` 在 `de7c61a`
  之后。这条关于已修缺陷的报告被转告了用户，还写进了 `ed33975` 的提交信息，进了 git 历史。
- 另一个代理在陈旧的树上量覆盖率，据此把 `jest.config.js` 的阈值调到 59/51/50/60。真实的树上是
  60.58/52.89/51.12/61.23，所以门禁守得住是运气，不是验证。

对策只有一条命令：`git -C <worktree> merge-base --is-ancestor <tip> HEAD`。

## 6. 子代理的「N passed」只说明它跑的那部分

2026-10-09/10 两天里，同一个形状出现了三次，每次子代理的定向测试都是绿的：

- 一条迁移改成「读写被迁移的库」：定向测试全过，合并后全量 **18 条红**。三个测试文件仍然把 `None` 当
  `schema_editor` 传进去，代理没有搜到它们。
- 把 `REINCARNATION_COMPLETED` 补进事件类型枚举：定向 2284 条全过，真 PostgreSQL 全量 **7 条红**。
  前端的事件清单镜像、标签表、时间线处理器、三份语言包各有一道守卫
  （`tests/test_frontend_event_types_track_the_backend.py`），还有一处新加的 `_base_manager` 没有登记。
- 紧接着 pre-push 的 jest 又红了一条：`domainNamespaceContract.test.ts` 不认 `egyPendingKeys.json`。

## 7. 500 行规则的来历

2026-09-04 实测：前端最大的八个文件（490–605 行）里，**没有一个的代码行数到 500**。最大的是 440 行；
`app/corpus/page.tsx` 是 179 行注释对 319 行代码。把注释也算进行数，会逼人删掉这个仓库赖以为生的那些记录。

正确做法已经在树里：`backend/apps/actors/mythology/realms.py` 文件头记录了一次 826 行时考虑过、最后**拒绝**的
拆分，理由是「a mechanical split turns twenty true sentences into twenty possibly-false ones, silently」。

对照是 `d15890a`。它为了行数一次拆了十六个文件，留下了：
- 一个 `Breadcrumb` 转发壳（2026-10-23 删掉）；
- 四处过期的 `AppLayout.tsx:418` 引用（`c3d4269` 修掉）；
- 一条「42 tests」的记录，从此不等于任何一个文件，也不等于合计。

## 8. 测试库残留与断线

- **残留的测试库**：2026-08-31 清理时，共享测试库里躺着 8 个 `test_soulledger*`，最老的是 2026-06-06 的。
  陈旧的测试库会造成上千条「环境错误」。
  - 2026-09-26 查到根因（`d1d2e5eb`）：`database_sync_to_async` 的单线程 executor 因 `conn_max_age` 一直握着
    一条连接，DROP 失败；pytest-django 把它降成一条 warning，于是 exit 0、汇总行照打、残留照留。
  - 修法：根 `conftest.py` 在会话结束前关掉那条连接，`pytest.ini` 把那条 warning 升成 error。
- **断一次连接赔 150 条**：2026-10-19，真 PG `-n 4` 时一个 worker 到数据库的连接断了，服务端还把会话当 idle 握着。
  - 结果：Django 留着死连接，那个 worker 之后的每条测试都报 `InterfaceError: connection already closed`，
    收尾的 DROP 又被那个 idle 会话挡住。
  - 修法：`config/testdb.py` 在测试抛出连接级错误后关掉连接，下一条测试重新连；测试连接带 TCP keepalive
    和 `connect_timeout`；收尾前先终止本次测试库上残留的会话。
  - 守卫：`tests/test_dropped_connection_costs_one_test.py`。

## 9. 挂死的测试与顺序相关的失败

- **挂死**：2026-10-19，一次真 PG 全量在 96% 停了五个半小时。一个 worker 在数据库上 `idle in transaction`，
  另一个卡在 Python 线程锁上，四个 worker 的 CPU 全是 0，没有任何输出。重跑没有复现。
  现在门禁的 pytest 带 `-o faulthandler_timeout=… -o faulthandler_exit_on_timeout=true`：单条测试超时就打印
  全部线程的栈、退出那个 worker，整轮照样跑完。
- **顺序相关**：2026-10-28 打开 xdist 的 `--dist worksteal` 后，实时类测试随顺序变红（两次分别 9 条、11 条）。
  - 根因：`test_event_bus.py` 的 `EventBus().reset()` 清空了全进程共用的事件处理器表，之后同一个 worker 上的
    通知、事件、WebSocket 推送全丢。
  - 修法：根 `conftest.py` 每条测试后还原（`e56a6a2e`），之后 worksteal 全量两轮 8076 passed。
  - 为什么要 worksteal：不用它时，xdist 预先分块，1–2 分钟一条的迁移往返堆在同一个 worker 上，
    全量会在 99% 停 30–40 分钟，其余七个 worker 空等。

## 10. 选择性门禁：怎么选、为什么不用 testmon、怎么验证

- **pytest-testmon 实测过，没有采用**（2026-09-30，`-n 4`，同一棵树）：

  | 运行 | 结果 | 用时 |
  |---|---|---|
  | 全量，不记录 | 5647 passed | 130 s |
  | 全量，testmon 记录 | 5647 passed | 277 s |
  | 选择性，什么都没改 | 1145 passed | 101 s（读文件的测试每次都要跑） |

  testmon 只把**测试运行期间**执行到的行算作依赖。Django 在 import 时求值的东西它都看不见：模型字段、
  serializer 的 Meta、viewset 的类属性、urls。把 souls 的 router 前缀改掉，`apps/souls` 的 177 条里红了 72 条，
  testmon 只选中其中 4 条。
- **现在的做法**：
  - jest 用 `--findRelatedTests`，加上一份推导出来的「读文件而不是 import」的测试清单（`frontend/jest.always-run.txt`）。
  - 后端按 app 选，再加一层反向依赖，再加上读别区文件的清单（`backend/tests/reads-outside-backend.txt`）。
  - 两份清单都由测试推导和核对，少一条、多一条都红。
- **验证**（2026-09-30）：取 6 个真实提交，各跑选择性与全量，再各注入一处会让测试红的破坏。
  方法：在尖端上 `git revert` 再 `cherry-pick` 回来，使改动集恰好是那个提交的 diff。
  六处注入的破坏，在选择性与全量里**红在同一组测试上**：

  | 提交 | 内容 | 注入的破坏 → 两边都红 |
  |---|---|---|
  | `4bd22aba` | 前端组件 | Breadcrumb 不再跳过无页前缀 → `AppLayout.test` |
  | `3650953b` | core hook | `useBatchRecycleSouls` 判断取反 → `useSouls.test` 4 条 |
  | `43136a88` | 语言包 | egy.json 改一个值 → `egyLexiconRules` 2 条 |
  | `1ed1dca5` | 后端 view | `views.py` 一个分支取反 → 6 条 |
  | `afc159a1` | 迁移 | 0002 反向迁移不删官员会话 → 1 条 |
  | `d90fd854` | 语料 md + 语言包 | md 里加一个未知 code → 语料测试 2 条 |

  `3650953b` 那条的 `useSouls.test.ts` 不在 always-run 清单里。它能被选中，只是因为门禁在 jest 的 `--roots`
  上补了 `packages/core`；不补那一项，这次破坏在选择性运行里会是绿的。
- **SQLite 模板库**（2026-10-19）：worker 不再各自迁移，而是从一份迁移好的模板拷贝。同一组 31 条测试，
  用模板 4 s，真迁移 42–49 s。`--full` 时真迁移一次，并和模板逐表比对；不一致就报 `TemplateDriftError`。

## 11. npm 10 与 npm 11

- 2026-09-17：npm 10.8.2 的 `npm ci` 报告「added 1529 packages」、退出码 0，但根 `node_modules` 里**没有
  `typescript`，也没有 `.bin`**。随后所有门禁都是 127（命令找不到），读起来像代码坏了。
- 2026-09-18 补正：npm 11 的 `npm ci` 同样会删掉锁文件里的 204 行 `libc` 字段。npm 10 与 11 的真正区别在于
  装出来的树是否完整。
- 所以：用 npm 11 装，装完 `git checkout -- package-lock.json`，只有有意改依赖时才提交锁文件。

## 12. 提交 type 的实测分布

2026-09-06 统计了 818 条提交：

| 写法 | 条数 | 占比 |
|---|---|---|
| 带 scope：`type(scope):` | 543 | 66% |
| 不带 scope：`type:` | 250 | 31% |
| 两者都不是（多为 Merge） | 25 | 3% |

八个 type 覆盖 765 / 802 = 95.4%。其余是 `merge`、`i18n`、`security`、`perf`、`build` 等，合计不到 5%，
刻意不收进清单。复核命令：

```bash
git log --format="%s" | grep -oE '^[a-z0-9]+' | sort | uniq -c | sort -rn
```

## 13. 门禁脚本里每条规矩的来历

2026-12-26 起，`scripts/run-gates.sh` 的注释只写规则，规则后面的 `§13.N` 指到下面对应的一条。
这些经过原先写在脚本注释里，原样搬过来（日期、提交号、数字都没改）。

为什么要有这个脚本：CI 每天、`v*` tag 和手动时跑（2026-10-30 起；以前只有 `workflow_dispatch`），从不在推送时跑。
积累下来的契约测试——色板钉子、跨端 PAGE_SIZE 钉子、种子清单守卫、套件形状下限——都是为了抓天生静默的失败；
被一个没人跑的检查抓住的静默失败，仍然是静默失败。所以检查跑不了时拒绝推送，而不是跳过：跳过自己跑不了的东西的钩子，
会对什么都没检查的东西报一次干净的通过，正是那些测试要防的那一类缺陷。

### 13.1 让出 CPU，也让出内存

- 2026-10-19：一次 jest 自己就占满八个核，桌面卡顿。于是门禁在 macOS 上以 `taskpolicy -c utility` 加 `nice 10`
  重新执行自己：机器空闲时照样用满所有核，前台要用时让开。不用 `background`（`-b`）：它把进程钉在能效核上、
  并限 I/O，对时间敏感的测试会因为错的原因失败。
- 2026-10-27（用户决定）：每个测试运行器两个 worker。QoS 只让 CPU，不让内存：4 个 pytest worker 加 4 个 jsdom jest
  worker（每个最多 1 GB）把 16 GB 的 Mac 挤进 swap，一个晚上四轮全量，桌面冻住。

### 13.2 `--tests` 之后的 `--workers` / `--timeout`

2026-11-20：`--tests --workers 1 f.py` 把 `--workers` 交给了 pytest，pytest 报用法错误、退出码 4，一条测试都没跑。
从此 `--real-pg`、`--workers N`、`--timeout T` 在 `--tests` 前后都由同一段代码读。

### 13.3 记账的树在开始时读

2026-11-14：一次运行测的是 `4323bdd5f`，跑的过程中 HEAD 前进了，结束时记账记成了 `a6ca4d74e`，
六个它根本没见过的文件成了「通过」。现在开始时读 `START_TREE`，`record_side` 只在 HEAD 的树仍是它时记账。

### 13.4 钩子环境里的 `GIT_DIR`

git 运行钩子时带着 `GIT_DIR` 等变量，每个门禁都继承它们。从子目录里调用 git 的测试于是把那个子目录当成仓库根：
在 `frontend/` 里跑 `git ls-files -- app` 什么都不返回，designGuardContract 把每个基线文件都报成未跟踪，推送被拒
（2026-09-25，两次）；同时 ledgerPaletteContract 用 `git grep` 找遗留的文明色板，也什么都没找到，于是绿了——绿得没有道理。
现在脚本一开始就 `unset GIT_DIR GIT_WORK_TREE …`，git 像在钩子外一样从当前目录找仓库。

### 13.5 worktree 里没有 `.prepush.env`，也没有 `.venv`

- `$ROOT` 是 worktree 自己的顶层，gitignored 的文件不会检出到那里。所以从 `.claude/worktrees/*` 推送时找不到
  `.prepush.env`，`PYTHON_BIN` 退回到裸 `python`（本机是 anaconda base，没有 Django），makemigrations 报
  `ModuleNotFoundError`，推送被当成「模型改了却没有迁移」拒掉，而那个提交根本没碰模型（2026-09-11，两次）。
  主 checkout 那份描述的是同一台机器，所以作为退路；worktree 自己的仍然优先。
- 解释器以前是 `.prepush.env` 的 `PYTHON_BIN`，否则 PATH 上的裸 `python`。写这个钩子的那台机器上，`PYTHON_BIN` 指向共享的
  conda `vision` 环境：Python 3.12，依赖版本还停在 `84876ad` 升级锁文件之前，于是绿的推送量的是另一套包。
  现在只认 `backend/.venv`（Python 3.11，正好是 `requirements.lock`，镜像和 CI 装的那一套），没有 PATH 退路；
  没有 venv 就拒绝，并给出建 venv 的命令。`PYTHON_BIN` / `RUFF_BIN` 仍可覆盖，但运行会说出来——否则一份仍指向别的环境的
  `.prepush.env` 会悄悄胜出。

### 13.6 基准取最近一次通过的树，并且按侧取

- 2026-11-14（用户决定）：长分支对 main 的 diff 永远会命中某条强制全量的规则（门禁脚本、配置、删文件、迁移），
  于是一个单文件的后续提交也跑全量（build 机上约 45 分钟，大半是迁移往返）。改成与最近一次通过的树比。
- 2026-11-15（用户决定）：按侧。一次运行常常只绿一侧：r31 / r34 / r35 因为同一轮的 JS 侧是红的，
  把已经绿了的后端又跑了 20–40 分钟。
- 选择性通过只在它覆盖的文件（该树所有记录合起来）包含那个提交相对 merge-base 改动的每个文件时才算数：
  不检查的话，一次用显式 `--base` 跳过了分支上一段的运行会成为基准，那一段就永远不被门禁。
  剩下的取舍是选择性门禁本身的、已经接受的那条（CLAUDE.md，Build & Test）：相信一条测试不受选中它的文件之外的文件影响。
- 2026-11-21（用户决定）：2026-11-15 之前的整树账本（`soulledger-gates-passed`、`…-selective`）不再读写：
  它们的树都不在 HEAD 最近 300 个提交里。同日起一侧被证明就只跑另一侧：以前一次 JS 通过加一次真 PG 后端通过，两侧都会重跑。
- 推送跳过的来历：2026-10-19 起，通过过 `--full` 的树再推不跑；2026-10-27 起，选择性通过覆盖了推送改动的每个文件也不跑
  （一个会话先跑了门禁再推送，钩子又把同样的测试跑了一遍）。

### 13.7 E2E 的数字

2026-10-28 在 build 机上实测：build 31 s，chromium 236 passed / 70 s，firefox 236 / 88 s，mobile-chrome 228 + 1 flaky / 115 s；
10-27 在本机分别是 3.6 / 7.9 / 4.5 分钟。2026-10-30 起所有项目合成一次 `playwright test`：只起一个 `next start`，
worker 跑完一个项目的尾巴直接接下一个项目，不再空等。firefox 自 2026-11-12（用户决定）交给每日 CI；`--e2e=all` 仍跑三个。
2026-11-12（用户决定）起 E2E 通过也记账（`$STAMP-e2e`），同一棵树、同一组项目不再跑。

### 13.8 E2E 有自己的树和自己的锁

2026-10-29：E2E 在自己的同步树里 build `.next`、跑浏览器，不再等门禁、也不在门禁的树底下 rsync。
E2E 8 核加门禁 12 核正好是那台机器的 20 核；以前两者在 `run.lock` 上一个接一个排队。

### 13.9 `--tests` 点名几个文件时少给 worker

2026-11-19（用户决定）：每个 xdist worker 在第一条测试前要建自己的数据库（`--ds=config.settings_sharded` 下五个），
只点名几个文件时，一个槽位的 5–6 个 worker 大多闲着。1–2 个文件 → 1 个 worker，3–5 个 → 每个文件一个，更多（或目录、或只有 -k）
→ 槽位大小。从不为 0：没有 xdist 就没有共享的 PostgreSQL 模板，每个库别名在一个进程里串行迁移。
同日起子代理的定点测试改到门禁机上跑：本机 2 个 worker 每次要 3–10 分钟。

### 13.10 真 PG 的通过记给后端侧

2026-11-20（用户）：真 PG 全量前，一个本地钩子会问是否需要——一个未跟踪的本地脚本读 `$STAMP-realpg`。
2026-11-21 起也写进 `$STAMP-backend`，能为推送作保：它跑后端侧的 ruff 和 makemigrations（几秒）和同一份 pytest 选择
（外加 PG-only 测试），在 PostgreSQL 上。那天之前写的 `-realpg` 行没跑 ruff 和 makemigrations，所以不当作后端通过读。
`--real-pg` 本身是 2026-10-28（用户决定）加的：全量带迁移往返在 `-n 2` 下约 45 分钟（2026-10-28），不带往返 `-n 4` 950 s（2026-10-19）。

### 13.11 静态检查在前，红了不停

- 2026-10-27（用户决定）：所有类型检查和 linter 排在任何测试运行器之前。它们每个几秒、抓最常见的错；
  排在 web 和 App 的 jest 之后时，一个 ruff 错误要在满 CPU、满内存地跑了几分钟测试之后才出现。
- 2026-11-13（测试评审 3.5）：远端每侧先跑自己的静态检查，两侧重叠；以前最多八个 tsc / eslint 加 ruff + makemigrations
  一个接一个跑，每个约占容器十二核中的一核，两侧都还没开始。
- 2026-11-15（用户决定，FAIL LATE）：第一个红的 tsc 曾直接结束这一侧，修了再推又撞下一个红的；r31–r38 用了八轮，
  而两三轮本可以看到所有失败。现在红了照样跑完，最后一并列出。

### 13.12 远端的临时目录与锁

- TMPDIR 在树外（`/sl-tmp`）：在 `/app` 下时，`test_testdb_name` 的子 pytest 在它的 tmp_path 上面找到了树的根 conftest，
  应用了两次（`test_soulledger_wired_wired`），每次委托运行都如此。
- 槽位锁是那台机器上唯一的锁：容器里 `GATE_LOCK=0` 关掉 gate-lock.sh，因为它的 pid 检查跨容器无效——每个容器的进程都从 1 编号，
  一次中断的运行留下的锁写着 pid 7，下一个容器里恰好有活着的 pid 7，那次推送等了 30 分钟（2026-10-28）。

### 13.13 makemigrations 的报错要按输出说

`makemigrations --check` 排在 pytest 前：它便宜，而且抓一类套件抓不到的：模型的 `choices` 少了一个成员会改字段，Django 看得出来，
而只读今天成员的测试全绿。验证方法：从组织类别的 choices 里去掉 GREEK，它退出 1 并点名缺的迁移。它以前只在 CI 里跑，
而 CI 从不在推送时跑，所以推送可能带进一个缺失的迁移。
它以前丢掉输出、把**每个**非零退出都叫作「模型改了」：解释器不对（`ModuleNotFoundError`）和缺 SECRET_KEY 都读成迁移问题，
推送打印的那一行把人引向别处。现在只有输出里有 `Migrations for '` 才这么说。

### 13.14 pytest 的进度行

- 2026-11-15（用户决定）：进度行后面跟上一行以来新失败的测试名。以前长跑会二十分钟一直说「failed so far: 3」，到结束才点名——
  被时限打断时就永远不点名。为此 pytest 带 `-v`，每条测试一行。
- 百分比数的是测试条数，不是时间，最后几条每条几分钟（2026-11-19：约 35 分钟的运行里 99% 停了 10–15 分钟）。
  所以进度行还说每个 worker 在跑什么、跑了多久、还剩多少（调度器的状态文件，`backend/config/gate_progress.py`；估计要靠历史）。
- 2026-11-13 起汇总里单独列出根 conftest 的 `test template: COLD|HOT <hash> <秒>` 一行（`tail -4` 可能够不到）。

### 13.15 服务探测与一次性 Redis

- 探测的是**实际会用到的**目标，不只是 `backend/.env`：`.prepush.env` 先被 source，可能已经覆盖了其中之一。写它的那台机器上，
  `.prepush.env` 导出 `DATABASE_URL=sqlite:///:memory:`、不管 `REDIS_URL`——数据库早已隔离，只有缓存还指向共享机。
  探 `backend/.env` 会报一台这次运行根本不连的 PostgreSQL。
- 为什么有探测：2026-09-04 共享机 ping 得通、两个端口都拒绝，pytest 只报了一条失败：
  `test_a_warm_read_does_not_touch_the_database_per_codename`。那条测试先预热权限缓存，再断言第二次读便宜；Redis 不可达时
  缓存写入悄悄降级，热读变成冷读，断言不可能成立。提交本身没毛病，推送却被拒。死掉的机器不能读成红的套件。
- 两个服务各自退路。能连上的 PostgreSQL 值得用：CLAUDE.md 记着两个 SQLite 抓不到的、已经上线的缺陷
  （失败语句在 PostgreSQL 上中止事务、在 SQLite 上不会；`varchar(n)` 长度在那里强制、这里忽略）。降到 SQLite 是真实的损失，所以要说出来。
- **缓存能扔就扔，不管连不连得上**：2026-09-11 之前，能连上的共享 Redis 直接用，理由是用户确认过（2026-09-04）没别人用那台机器。
  那是一个带条件的决定，后来按用户指示撤回，而不是因为条件失效。套件往那里写的不只是 Django 缓存：conftest.py 把 CACHES 换成 LocMem，
  但 `apps/perm/cache.py` 用 `settings.REDIS_URL` 自开客户端，channels 层也是，LocMem 两个都管不到。于是每次推送都往共享 Redis 写权限缓存键，
  缓存测试里每个 `invalidate_all_permissions()` 都删掉其中所有 `perm:*` 键——不管是谁写的。一次性 redis-server 仍是真的 Redis，
  测试量的东西一样不少，推送也不再依赖共享机的缓存活着。没装 redis-server 时才用配置的缓存，并且说出来；连不上又没装，就拒绝。
- 第一版探测用相对路径 `backend/.env`，而那时钩子已经 `cd` 进了 `backend/`，于是找到的是 `backend/backend/.env`，什么也没有：
  打印「redis: unknown (unset)」，起了一次性缓存，却声称真的那个挂了。结果无害，给出的理由是假的。现在传绝对路径（`ENV_FILE`）。
- 2026-11-17：主机端口用 `urlsplit` 取，不用正则。「word:digits」的正则在密码以数字开头时匹配到了「user:6…」
  （Windows 那台机器的 sl-pg-test），去探主机 "sl" 的 6 号端口，健康的 PostgreSQL 被读成 down。
- 2026-10-09：一次被中断的推送让一次性 redis-server 活了一天。现在中断时也停掉它（EXIT trap，接着 gate lock 自己的）。
- 2026-12-26：两段内嵌的 Python（探测与 PG-only 清单）搬进 `scripts/gates_services.py`。

### 13.16 后端按 app 选，元测试点名跑

- 2026-10-27（用户决定）：后端改动跑属于、点名、或调用了被改 app 的 URL 的测试文件（`scripts/select-backend-tests.py`）；
  改的东西追不到（settings、conftest、依赖）时跑全量。只改了 `backend/` 的推送按顶层目录规则命中不了任何读别区文件的测试，
  所以选择器自己为 `backend/apps/` 下任何非测试改动补上 frontend / packages / mobile 那几行——后端和另一侧之间的契约
  （2026-11-13，`select-backend-tests.py` 的 `contract_readers`）。
- 2026-11-13：本次欠跑的两条「关于套件的套件」测试（RUN_META / RUN_SCOPE）直接点名。选择按 app、读者按顶层目录，都不知道这两条规则，
  所以一条说「要跑」的规则以前只是不再 ignore 一个没人选中的测试：改了 `apps/*/tests.py` 或加了新测试文件的运行没有带上 `test_collection_scope.py`。

### 13.17 pytest 的参数

- `--no-cov`：覆盖率下限（`pytest.ini` 的 `--cov-fail-under`）只在 CI（和 `--full`）检查。接受的取舍（2026-09-29）：
  每次推送量覆盖率要多几分钟。
- SECRET_KEY 永远是 ≥32 字节的测试 key：checkout 的 `backend/.env` 可能更短（主 checkout 的在 2026-09-29 是 20 字节），
  而 `pytest.ini` 把 PyJWT 的短 key 警告升成错误，每条 JWT 测试都会失败。
- xdist：2026-10-27 起默认 2 个 worker；以前是 4（2026-09-29 实测 4:21，串行 5:43）。`--dist worksteal` 与它的来历见 §9；
  它在 2026-10-28 曾因重排序让实时测试变红（9 条、11 条）而关掉，修好后两轮 worksteal 全量 8076/8076。仍不加 `--ff`。
- 单条测试限时（2026-10-27）：2026-10-19 一个测试卡住（一个 worker 事务里空闲，另一个卡在线程锁上，CPU 0，没有输出），
  持有门禁锁好几个小时，其他会话都在后面等。超时的测试把每个线程的栈打进日志、它的 worker 退出，运行红着结束并点名。
  实测最慢的是 67 s 的迁移往返；300 s 留出负载余量。真 PostgreSQL 600 s（网络往返让慢测试更慢），每次新建测试库
  （一个陈旧的 `test_soulledger` 曾造成约 1800 个错误）。
- 每条测试的用时在运行之间保留（2026-11-19）：`config/worksteal.py` 下一轮按最长优先排，并把迁移往返放到专门的 worker 上。

### 13.18 分库组与套件同时跑

2026-11-16（用户决定，分库第 2 阶段）：四个文明分库只在 `settings_sharded` 下存在，套件跳过 `sharded` 组，`--real-pg --full`
在同一个 PostgreSQL 和 Redis 上跑它（C21，2026-10-31 时是多库守卫，后来被这个组取代）。它曾在套件之前串行跑，PostgreSQL 上要 35 分钟以上；
现在同时跑，分到 PYTEST_WORKERS 的六分之一（向上取整：11–12 个里 2 个），2026-11-16 实测组在约 20 分钟时结束，套件约 59 分钟。

### 13.19 core 的 vitest

- 只跑 `typecheck` 抓不住这个边界最大的洞：`types: []` 只关掉**自动**引入的 @types，挡不住从 import 进来的全局声明。
  `hooks/useStatutes.ts` 引 @tanstack/react-query → @types/react → @types/react/global.d.ts，那里把 Document、HTMLElement、MouseEvent 等约 150 个
  声明成**空接口**。实测 `export const el: HTMLElement = {}` 在这个包里编译通过，因为 `{}` 满足空接口——一个 DOM 形状的签名能过 tsc，
  在 RN 上却无法实现。`domBoundary.test.ts` 用这份 tsconfig 本身（不是手抄的副本）建 program，断言这些名字解析不到。门禁不跑它，它就是一个没人跑的守卫。
- 这里不设覆盖率下限：`vitest.config.ts` 以前有一个，分母是 core 全部源码、分子只有 core 自己有 vitest 的约 7 个文件（9%），
  量的是「core 有多少自己的测试」而不是「core 被测了多少」——core 的 hooks / API 大多由前端 jest 经 `@soulledger/core` 映射覆盖。
  2026-09-14 起 `frontend/jest.config.js` 的 rootDir 在仓库根，并对 `packages/core/src` 设了按路径的 coverageThreshold。

### 13.20 jest 的失败要点名

- 最后 4 行只说「1 failed」、不点名。2026-09-25 一次推送因为一条在钩子外从不失败的测试被拒了两次，无从知道是哪条。
  现在失败时打印失败的文件和测试，并保留整份日志。App 的 jest 同样：2026-10-01 一次红（负载 87，重试变绿）没留下是哪条的痕迹。
- `--roots` 补上 `packages/core`：jest.config.js 只以 `frontend/` 为根，改了的 core 文件在 jest 的图之外，`--findRelatedTests` 什么都不返回——
  不报错，只是空选择。2026-09-30 实测：`packages/core/src/hooks/useSouls.ts` 不补时 0 条相关测试，补了 20 条；全量清单两种都是 196。
- 覆盖率只在 `--full`（A3，2026-10-31）：每个阈值是它那个键下所有文件的聚合，相关测试让其中大多数文件没执行，选择性运行判断不了。
