"use client";

import * as React from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { useSkeletonHold } from "@/components/ui/skeleton";
import { useTopLineRuns } from "@/lib/topLine";
import { cn } from "@/lib/utils";
import { useOverflowEnd } from "@/src/hooks/useOverflowEnd";
import { useI18n } from "@/src/contexts/I18nContext";
import { CaseNumber, MissingValue } from "@/src/components/ui/DomainValue";
import { CivMark } from "@/src/components/brand/CivEmblem";
import { HeadMark, useHeadMarkAvoidance } from "@/src/components/brand/HeadMark";
import { useHallCivilization } from "@/src/components/plaque/useHall";
import { usePlaqueValue, useReportHeading } from "@/src/components/plaque/pageHeadContext";
import type { PlaqueCase } from "@/src/components/plaque/Plaque";
import type { SealCiv } from "@/src/components/plaque/Seal";

/**
 * 页面外壳 —— Stage 11 B。
 *
 * 替掉 36 个页面各自手写的那层 `min-h-screen` + `h-12 标题条` +
 * `max-w-* mx-auto px-6 py-6`。本波只建组件，不迁移页面。
 *
 * ── 三件事这里做了决定，写下来是因为它们看起来像遗漏 ──────────────────
 *
 * 1) **不渲染面包屑。** 设计规格原话是「面包屑与标题不是两层，是同一层的两行」，
 *    并要求 PageShell 自己画那两行。但 `src/components/layout/AppLayout.tsx:260`
 *    的 sticky 工具条(`h-13`)里已经有 `<Breadcrumb menus={menus} />`，而 AppLayout 经
 *    `AppLayoutWrapper` 包住了 `app/layout.tsx` 的全部 children —— 也就是每一个
 *    页面。PageShell 再画一遍就是同一条面包屑出现两次。
 *    所以这里只留 `eyebrow`：同样的 `text-2xs font-mono uppercase` 排版位，内容
 *    由页面给（卷宗编号、租户、状态一类），面包屑的所有权仍在 AppLayout。
 *    双层头依然被解掉了 —— 解掉的是页面自己那条 `h-12` 标题条，它的 `<h1>` 与
 *    面包屑最后一节说的是同一件事（`app/souls/page.tsx:153`、
 *    `app/audit/page.tsx:176`、`app/menus/page.tsx:255` 等 10 处同形）。
 *
 * 2) **页头不 sticky，只有筛选栏 sticky。** 卷宗的封面不跟着滚；滚动时还需要的
 *    控件只有筛选。筛选栏吸在 `--below-band`:AppLayout 那条 52px 工具条加上身份带此刻的
 *    高度(规范 v4:标题行吸顶、滚动后收成 44;页面短到收不起时仍是 96)。
 *
 * 3) **没有 `min-h-screen`。** AppLayout 给的槽位是
 *    `min-h-[calc(100vh-4rem)]`（AppLayout.tsx:461），页面再写一次
 *    `min-h-screen` 就永远多出 64px 死滚动 —— 现在 `app/` 下 47 个文件犯了这个。
 *    `src/__tests__/PageShell.test.tsx` 里有一条专门盯着它。
 *
 * (2026-10-01:这一节与下一节是**来历**;整张标题表 —— 每个角色的字号、行高、字重、
 *  字体 —— 现在写在仓库根的 `DESIGN.md`「Headings」那一节,`designGuardContract` 逐行
 *  对 globals.css 复核。下面的数字凡与那张表不一致,以那张表为准。)
 *
 * 4) **`<h2>` 有三个角色,各钉一档,壳不渲染它们。** 壳拥有 `<h1>`(`text-lg`)
 *    与 `eyebrow`(`text-2xs font-mono uppercase`);`<h2>` 归页面,而 2026-09-07
 *    实测全站 `<h2>` 用了五种排版(11px…22px,同一个语义槽)。收敛成一档
 *    是错的 —— 里面确实有几个角色:
 *
 *    (那次普查的总数当时记成 32,`84ff41c` 复核为 **38**(app/ 25 + src/components
 *    13);2026-09-10 再测仍是 38。数字写在这里只会腐烂,真正的计数由
 *    `PageShell.test.tsx` 每次运行重算。)
 *
 *      区块标签   `text-2xs uppercase`  卡片/图表/区段**上方**那行小字。它不是
 *                                      标题,是标签:全大写、字距 0.1em、字重 400
 *                                      (这里原写「跟着 `--text-2xs--font-weight: 600`」,
 *                                      那个 token 自 `bb010544` 起就不存在了,600 属于
 *                                      旧的 `--text-01`),和壳
 *                                      自己的 `eyebrow` 是同一个排版位。
 *      面板标题   `text-md`            一整块面板/区段的标题,和页面的 `<h1>`
 *                 (2026-10-01 起改为 `text-lg` 20px,跟 v3 的「模块标题」;
 *                  区块标签同日去掉 `font-mono`;规范 v4(用户 2026-11-07)起
 *                  写作 `font-title text-lg`,标题衬线。现行表见 DESIGN.md)
 *                                      同族、低一档。weight 由
 *                                      `--text-md--font-weight: 600` 提供。
 *      列表行标题 `text-sm font-medium` 一屏几十个的那种标题 —— 列表/信息流里
 *                                      **每一行**的题头,内容是数据不是版面
 *                                      词汇。2026-09-10 正式命名(见下)。
 *
 *    第三个角色是 2026-09-10 加的,它的来历值得记:2026-09-07 定前两个角色时,
 *    普查**没有覆盖到列表行**,于是 `app/notifications/page.tsx:277` 被记成一条
 *    豁免,理由写的是「规则的证据从没覆盖过这个案例」。那句话是对的,而正确的
 *    处置不是永久豁免,是补上角色。前两个角色都放不进列表行:`text-2xs uppercase`
 *    会把后端来的通知标题转成大写并加 0.1em 字距(对 CJK 是错的),`text-md`
 *    当时是 22px(今天 15px)、一行放不下几十个。
 *
 *    **`font-medium` 是角色定义的一部分,不是一处例外。** `--text-sm` 和
 *    `--text-2xs` / `--text-xs` 一样**没有**伴生的 font-weight(今天带 weight 的是
 *    `md` / `lg` / `display-lg` 的 600 与 `display` 的 400;这里原写的「01/06/07/08」
 *    是 `bb010544` 之前的旧档名)。所以这里的
 *    `font-medium` 不是 `text-md` 旁边那种空操作 —— 去掉它,标题就和它下面那条
 *    `<p>` 消息同为 400,只剩颜色可分。它是这一档**唯一**的层级信号,守卫因此
 *    连它一起钉。反过来也没有给 `--text-sm` 补 weight token:`text-sm` 站内绝大
 *    多数用处是按钮文字与正文小字,补上会把它们一起加粗 —— 和上面 `--text-md`
 *    那条是同一个论证。
 *
 *    **在 `<h2>` 这一层,这条规则目前由单一案例支撑。** 2026-09-10 扫 `app/`
 *    与 `src/components/` 的 38 个 `<h2>`,`text-sm` 的只有
 *    `app/notifications/page.tsx:277` 一个(其余 21 个 `text-2xs`、16 个
 *    `text-md`)。守卫只管 `<h2>`,所以守卫这一档确实只有一个样本。
 *
 *    **但这个排版本身不是孤例 —— 只是它的厚度比这里原先写的薄。**
 *    2026-09-10 同一天扫 `<h3>` 得到 `text-sm font-medium` 五处,当时这里记的是
 *    「全是同一种东西 …… 这个角色在仓里已经被独立地写出来六次了」。**那句话是
 *    错的,同一天晚些的 `<h3>` 普查逐处读上下文时翻掉了它**:五处里只有两处是
 *    列表行标题(`app/organizations/page.tsx:142` 组织树行、
 *    `src/components/permissions/RolesGrid.tsx:40` 角色卡片行),另外三处
 *    (`src/components/settings/SettingsDrawer.tsx` 的 386/419/464)是「主题 /
 *    强调色 / 导航模式」三个**设置分组的组头** —— 那是区块标签,不是行标题,
 *    它们连 `text-ink-muted` 和 `mb-3` 都和队列面板那五个 `text-2xs uppercase`
 *    的组头逐字相同,只是写成了 13px medium。已按角色改成 `text-2xs uppercase`。
 *
 *    所以这一档的证据是**三处**:`<h2>` 一处加 `<h3>` 两处,不是六处。角色本身
 *    仍然成立(它确实被独立地写出来过,而且跨标签),但「六次」这个数只在没有
 *    读上下文、只按字号分桶时才成立 —— 这正是本文件反复警告的形状,而它这次
 *    发生在描述这条规则的那段散文里。
 *
 * 5) **`<h3>` 用的是同样的三个角色,同样的三档。** 2026-09-10 普查
 *    (`app/` + `src/components/`,用 `PageShell.test.tsx` 自己的 `collectTsx` /
 *    `blankComments`):**18 个 `<h3>`**,四档 —— `text-2xs uppercase`、
 *    `text-sm font-medium`、`text-sm`(4 处 semibold / 1 处 medium)、`text-md`,
 *    另有两处**一个 `text-0N` 都不写**。读上下文之后语义槽只有三个,而且**每一档
 *    都已有逐字符吻合 `<h2>` 的 `<h3>` 见证**:区块标签(队列面板的五处
 *    `text-2xs uppercase`)、面板标题(`workflow/page/TemplatePreview.tsx:145` 的
 *    `text-md`,它的行注释就写着「06 是区块标题那一档」)、列表行标题
 *    (organizations 与 RolesGrid 的两处 `text-sm font-medium`)。
 *
 *    **档位跟着角色走,不跟着标签深度走。** 同一个行标题,页面里没有中间面板时
 *    是 `<h2>`、在面板里就是 `<h3>`;那是文档大纲的深度,不是「这行标题该多大」。
 *    让档位跟着标签走,等于把上面刚拆掉的耦合原样装回去。
 *
 *    这一轮据此改了五处,并留下五处未决:
 *      - `AppLayout.tsx:382`(通知弹层)与 `MatrixLegend.tsx:27`(图例框)此前
 *        **一个 `text-0N` 都没有**,字号来自祖先的工具类 —— MatrixLegend 的外层
 *        是 `text-sm`,于是那个「标题」和它下面的说明段落同为 13px。两处补成
 *        面板标题档 `text-md` 并删掉空操作的 `font-semibold`。320px 浮层上放
 *        22px 标题不是新定的:同宽的 `SettingsDrawer` 抽屉标题本来就是
 *        `<h2 className="text-md">`。
 *      - `SettingsDrawer.tsx` 386/419/464 → `text-2xs uppercase`,见上一条。
 *      - **列表行标题这一档在 `<h3>` 上没定下来。** 3 处 `text-sm font-medium`
 *        对 5 处 `text-sm`,两边**没有结构分界线**:`RolesGrid.tsx:40` 与
 *        `app/realms/page.tsx:161` 是同一种 `xl:grid-cols-4` 卡片网格、同样的
 *        `min-w-0 truncate` 标题加一行次要信息,一个 13px medium、一个 15px
 *        semibold。两边各自也自洽 —— 标题都恰好比自己那张卡的第二行高一档。
 *        没有缺陷可以拿来判,所以那五处记进 `PageShell.test.tsx` 的
 *        `H3_ROLE_EXEMPTIONS`(会自我作废),等一个设计决定,而不是靠人数在四个
 *        用户看得见的界面上按一条本轮才定下的规矩改版式。
 *
 *    两条推论,都是 2026-09-07 那一轮实际改动的理由:
 *      - `text-md` 上再写 `font-semibold` 是**空操作**(同一个 600),仓里有 5 处。
 *        删掉,不要在 token 已经给了 weight 的档位上重复声明 —— 留着会让人以为
 *        「不写就不粗」,于是下一个人在 `text-2xs` 上也补一个。
 *      - `--text-md` **没有**伴生 weight,而它的其余用处全是正文:
 *        `font-serif text-md font-normal` 的法条与供词、hero 副标题、PageError 的说明句、
 *        welcome 的三个值。它是**引文档不是标题档**,所以补一个
 *        `--text-md--font-weight` 会把那些正文一起加粗 —— 三处用 `text-md` 的
 *        `<h2>` 改成 `text-md`,而不是给 `text-md` 补 weight。
 */

export type PageShellVariant = "prose" | "page" | "full";

/**
 * 页头的两种(第三十批「卷宗」第 1 步,Design v4 第三十批回复第一节第 1 条):
 *   gate     门页(名册、律令、殿司 …):标题是门名,宋体 24/32(`text-head`)
 *   dossier  卷宗页:标题是人名,宋体 32/40(`text-dossier`);上面那行等宽小字写案号、殿、入册日期
 * 两种都是「顶线 + 卷宗头」:页顶一条 2px 文明色线(`--topline`),背后铺光晕(`.glowtop`)、纸纹(第四十五批:
 * 四家四种、只用墨,深 6% / 浅 5%)与 G 天体仪水印(`.wm`,深 7% / 浅 9%),右上角是文明记号(`HeadMark`,
 * 墨 34% / 30%),右侧是操作,主按钮是墨色实底(Button 的 `primary`)。
 */
export type PageHeadKind = "gate" | "dossier";

/**
 * 内容列宽。**由 variant 决定，不由页面自选** —— 迁移前站内有 8 种宽度。
 *
 * `full` 的含义不是某个值，是「不加 max-width 类名」，所以这里是空串而不是
 * `max-w-none`：`max-w-none` 会被 tailwind-merge 当成一个 max-width 决定，
 * 在外面传 className 想覆盖时行为不同。`mx-auto` 跟着 max-width 一起给，
 * 没有 max-width 时它是 no-op，留着只会让类名列表说谎。
 */
const WIDTH_CLASS: Record<PageShellVariant, string> = {
  prose: "max-w-prose mx-auto",
  page: "max-w-page mx-auto",
  full: "",
};

/**
 * 分页位的两半。PageShell 负责摆放（左计数、右翻页）与那条 2px 规则线，
 * 页面只给内容。传了这个对象就有占位，**即使两半都空** —— 空结果时分页条
 * 塌陷会让下面的内容往上跳一格。
 */
export type PageShellDensity = "table" | "document";

/**
 * 正文槽的纵向节奏,按密度。
 *
 * 只有纵向不同:左右一律规范 v2 的内容边距(补足 A2:桌面 32 px、393 px 下 16 px),因为
 * 列宽归 `variant` 管,两个 prop 各管一件事。
 */
const BODY_CLASS: Record<PageShellDensity, string> = {
  table: "px-4 md:px-8 py-6",
  document: "px-4 md:px-8 pt-8 pb-12",
};

export interface PageShellPagination {
  /** 左侧：「第 2 页 / 共 7 页，共 133 条」这类计数。 */
  count?: React.ReactNode;
  /** 右侧：翻页控件。 */
  controls?: React.ReactNode;
}

export interface PageShellProps {
  /** 页面标题。全页仅此一处 `<h1>`:门页 `font-title text-head`(24/32),卷宗页 `font-title text-dossier`(32/40)。 */
  title: React.ReactNode;
  /** 页头的种类,见 `PageHeadKind`。默认 `gate`。卷宗页(灵魂、审判、调拨 … 的详情)在第 3 步改用 `dossier`。 */
  kind?: PageHeadKind;
  /** 内容列宽。默认 `page`（1200px），绝大多数页面用它。 */
  variant?: PageShellVariant;
  /**
   * 标题上方一行等宽小字(mono 12/18,ink-muted):卷宗页写案号 · 殿 · 入册日期,门页写文明 · 殿。
   * 页面经 `usePlaque` 报的殿名、案号排在它前面,用「 · 」连成一行。
   * **不是面包屑** —— 面包屑归 AppLayout，见文件头第 1 条。
   */
  eyebrow?: React.ReactNode;
  /**
   * 返回链接（`← 返回队列` 一类）。与 `eyebrow` 同一行，但**不是** eyebrow：
   * eyebrow 说「这一页是什么」，返回链接说「离开这一页」。七个详情页现在各自
   * 手写它。给 `<Link>` 或 `<Button variant="ghost">`，不要给纯文本 `←`。
   */
  backLink?: React.ReactNode;
  /**
   * 卷宗脊(第三十批第 3 步,`DossierSpine`):卷宗页头的正下方、页签之上,高 `--spine-h`。只给 `kind="dossier"` 的页。
   */
  spine?: React.ReactNode;
  /**
   * 标签页条。在页头之下、筛选栏之上，**不 sticky**——切换标签改变的是这一页
   * 在看什么，属于页头；钉在视口上会让页面身份跟着滚动条走。
   */
  tabs?: React.ReactNode;
  /** 副标题，`text-sm` + `text-ink-subtle`。 */
  subtitle?: React.ReactNode;
  /** 标题行右侧的动作区:导出在最前、主按钮在最后(「+ 创建灵魂」一类)。一页多张表时导出跟着各自的表。 */
  actions?: React.ReactNode;
  /**
   * 页头最左、跨 eyebrow / 标题 / 副标题三行的一格(v3 灵魂详情的首字方块)。
   * 只是排版位:内容由页面给,壳不替它决定可访问名 —— 装饰性的就由页面写 `aria-hidden`。
   */
  leading?: React.ReactNode;
  /**
   * 页头最右、与整块标题垂直居中的一格(v3 灵魂详情的功 / 过 / 承自前世)。
   * 放不下时(393)整格换到标题下面占满一行,而不是把标题挤窄。
   */
  aside?: React.ReactNode;
  /** 筛选栏。从左到右:搜索、下拉 / 签、日期、开关、清除、列设置。唯一 sticky 的一段，`top-(--below-band)`(工具条 52 + 身份带此刻的高度)，高 64（上下各 8 padding + 48 控件）。 */
  filters?: React.ReactNode;
  /**
   * 分页位。见 `PageShellPagination`。
   *
   * **走 DataTable / DataGrid 的页面不要填这一槽。**
   * `components/ui/data-table.tsx:288` 自己在内部渲染 `<Pagination>`，而
   * `src/components/ui/Pagination.tsx:19` 是一个自带 `justify-between` 的整块
   * ——两边都给就会出现两条分页条。这一槽是给**不经 DataTable 的**列表用的
   * （social、tenants 那几处直接引 Pagination 的页面）。
   * 这条不是组件能自己判断的：PageShell 看不见 children 里有没有 DataTable。
   */
  pagination?: PageShellPagination;
  /** 空态。`isEmpty` 为真且给了它时代替 children。 */
  empty?: React.ReactNode;
  /** 骨架屏。`isLoading` 为真且给了它时代替 children（优先于空态）。 */
  skeleton?: React.ReactNode;
  isLoading?: boolean;
  isEmpty?: boolean;
  children?: React.ReactNode;
  /**
   * 这条路由是被**读**的还是被**扫**的。
   *
   * 默认 `"table"`,也就是迁移时 33 条路由拿到的那一套:`py-6`,区段边界与
   * 卡片内边距同重。对一张可排序的表格这是对的 —— 操作员在扫描,任何多余的
   * 留白都是他一秒钟里少看到的一行。
   *
   * `"document"` 是给真正被读的两三条路由的。它们此前**没有一条被认可的途径**
   * 说自己是文档:`app/judgment/[id]` 在四处写 `gap-10 mt-10`,
   * `app/ledger` 写 `space-y-10`,都是从壳内部顶开固定的 `py-6`。壳把统一
   * 当默认是对的,把统一当唯一才是那个缺陷 —— 这个 prop 是那道出口。
   *
   * 实测背景(2026-09-02):全仓 935 处纵向节奏里,96% 挤在 ≤24px,
   * ≥48px 的只有 6 处、占 0.6%。宏观节奏是存在的,只是没人走得到。
   *
   * ── 正文槽**顶层区块之间**的节奏也归这个 prop ────────────────────────
   * 壳给的是四周内边距;顶层区块彼此之间的间距是页面写的那一层
   * `<div className="space-y-*">`,而 2026-09-07 实测它分成两派:
   * `space-y-10` 五处、`space-y-6` 四处,**同一个槽位**。规矩是:
   *
   *     density="table"(默认)   space-y-6    24px
   *     density="document"       space-y-12   48px
   *
   * 也就是说它不是第二个决定,是这一个决定的延伸 —— 扫描页收紧、阅读页放开。
   * (规范 v2 A2 的刻度里没有 40,文档档取 12 = 48px。)按这条,文档页用 12;`organizations` / `realms` /
   * `permissions`(含它的 loading.tsx,否则加载完会跳一格)收到 6。
   *
   * **为什么不是壳自己加 `space-y-*`。** 壳看不见 children 是什么:走 DataTable
   * 的那些路由正文只有一个孩子,`space-y-*` 对它们是 no-op;但正文有两个以上
   * 未包裹孩子的路由会**当场被重新排版**,而那既没有人要求,也没有测试看着。
   * 同一个理由此前已经写过一次 —— 见上面 `pagination` 那一槽的「这条不是组件
   * 能自己判断的」。所以规矩写在这里,值由页面写,两边指的是同一个 prop。
   */
  density?: PageShellDensity;
  /** 追加到最外层。**不要用它改列宽** —— 那是 variant 的事。 */
  className?: string;
}

/** 一行里的几段,中间用「 · 」隔开;空的段不画。 */
function joinDot(parts: React.ReactNode[]): React.ReactNode {
  const kept = parts.filter((p) => p !== null && p !== undefined && p !== false && p !== "");
  return kept.length === 0
    ? null
    : kept.map((p, i) => (
        <React.Fragment key={i}>
          {i > 0 ? <span aria-hidden="true"> · </span> : null}
          {p}
        </React.Fragment>
      ));
}

/** 页面经 `usePlaque` 报的案号:审判台自己那一场(可复制),或灵魂详情的「最相关一场」。 */
function PlaqueCaseValue({ caseNumber, caseRef }: { caseNumber?: string; caseRef?: PlaqueCase }) {
  const { t } = useI18n();
  if (caseNumber) {
    return (
      <span data-case="">
        <CaseNumber value={caseNumber} variant="band" />
      </span>
    );
  }
  if (!caseRef) return null;
  if (!caseRef.number) {
    return (
      <span data-case="" data-case-ref="">
        {t("judgment.case_number")} <MissingValue kind="unrecorded" />
      </span>
    );
  }
  return (
    <span data-case="" data-case-ref="">
      <CaseNumber value={caseRef.number} href={caseRef.href} variant="band" />
      {caseRef.label ? <span> · {caseRef.label}</span> : null}
      {caseRef.allHref && caseRef.allCount ? (
        <>
          {" · "}
          <Link href={caseRef.allHref} data-case-all="" className="underline underline-offset-2">
            {t("souls.detail.case_all", { n: String(caseRef.allCount) })}
          </Link>
        </>
      ) : null}
    </span>
  );
}

export interface PageHeadProps {
  /**
   * 标题,是这一页的 `<h1>` —— 一页只有一个。案卷台(第 2 步)右侧摊开的那一份,人名就是那一页的 `<h1>`
   * (左边案卷摞的「案卷台」是 15px 的栏头,不是标题)。
   */
  title: React.ReactNode;
  kind?: PageHeadKind;
  /** 标题上方的等宽小字一行(案号 · 殿 · 入册日期)。 */
  meta?: React.ReactNode;
  /** 标题下面一行(text-sm,ink-muted)。 */
  subtitle?: React.ReactNode;
  /** 右侧的操作;主按钮用 `<Button variant="primary">`(墨色实底)。 */
  actions?: React.ReactNode;
  /** 与等宽小字同一行最左的返回链接。 */
  backLink?: React.ReactNode;
  /** 首格 / 尾格(灵魂详情的首字方块与功过),见 PageShell 的同名两槽。 */
  leading?: React.ReactNode;
  aside?: React.ReactNode;
  /** 内容列宽的类(PageShell 传它的 variant 宽度);不给就铺满。 */
  widthClassName?: string;
  /**
   * 加载中(第三十批第 1 步第 5 条):顶线变成一根 2px 的文明色进度线,不放转圈。骨架由页面按真实版式画
   * (PageShell 的 `skeleton`);进度线是装饰,读屏跳过 —— 「正在加载」由骨架所在区域的 `aria-busy` 说。
   */
  loading?: boolean;
  className?: string;
}

/**
 * 「顶线 + 卷宗头」(第三十批「卷宗」第 1 步)。PageShell 用它画页头;案卷台右侧摊开的那一份(第 2 步)直接用它。
 * 文明由 <html data-civ> 选(顶线 civT、光晕 glow × `--glowA`、纸纹、水印都随文明换);水印的中心物与记号读此刻所在的殿。
 * 不吸顶:卷宗的封面不跟着滚,滚动时还需要的只有筛选栏。
 */
export function PageHead({
  title,
  kind = "gate",
  meta,
  subtitle,
  actions,
  backLink,
  leading,
  aside,
  widthClassName,
  loading = false,
  className,
}: PageHeadProps) {
  const civ = (useHallCivilization() ?? null) as SealCiv | null;
  const headRef = React.useRef<HTMLElement>(null);
  useHeadMarkAvoidance(headRef);
  // 第五十八批 M8 / 第六十批 P2:手动刷新、重连或版本更新后的整页刷新让顶线走一趟(`runTopLine`);定时轮询与推送不走,
  // 变了的行自己做「行变更」高亮。开始时起一趟,播完(animationend)收。
  const runs = useTopLineRuns();
  const [refreshPass, setRefreshPass] = React.useState(false);
  const [seenRuns, setSeenRuns] = React.useState(runs);
  if (runs !== seenRuns) {
    setSeenRuns(runs);
    setRefreshPass(true);
  }
  const endRefreshPass = React.useCallback(() => setRefreshPass(false), []);
  const body = (
    <>
      {/* 返回链接与等宽小字共用标题上方那一行,但它们不是一回事:小字说**这一页是什么**(案号、殿、日期),
          返回链接是**离开这一页**。 */}
      {backLink || meta ? (
        <div className="flex items-baseline gap-3 mb-1">
          {backLink ? (
            <div data-page-shell-back="" className="shrink-0">
              {backLink}
            </div>
          ) : null}
          {meta ? (
            <p data-page-shell-eyebrow="" className="page-head-meta min-w-0">
              {meta}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        {/* 两个字面 `<h1>` 各写自己的档,PageShell.test 的「页面标题」逐个读它们。 */}
        {kind === "dossier" ? (
          <h1 title={typeof title === "string" ? title : undefined} className="font-title text-dossier text-[oklch(var(--color-ink))] flex-1 min-w-0 basis-60 [overflow-wrap:anywhere] line-clamp-3">{title}</h1>
        ) : (
          <h1 title={typeof title === "string" ? title : undefined} className="font-title text-head text-[oklch(var(--color-ink))] flex-1 min-w-0 basis-60 [overflow-wrap:anywhere] line-clamp-3">{title}</h1>
        )}
        {actions ? (
          <div data-page-shell-actions="" className="[--button-fill:oklch(var(--color-canvas))] max-w-full shrink-0 ml-auto flex flex-wrap items-center gap-2">
            {actions}
          </div>
        ) : null}
      </div>

      {subtitle ? (
        /* `max-w-prose` 是行长上限，不是列宽。
           A <div>, not a <p>: a page's loading subtitle is a <Skeleton>, itself a <div>. The HTML parser closes a <p> at a
           <div>, so the server's markup and the client's tree disagreed and React threw away the page (#418 on
           /cross-judgments/[id]; every server-rendered page with a loading subtitle was exposed). */
        <div
          data-page-shell-subtitle=""
          className="text-sm text-[oklch(var(--color-ink-subtle))] max-w-prose mt-2"
        >
          {subtitle}
        </div>
      ) : null}
    </>
  );

  return (
    <header ref={headRef} data-page-shell-header="" data-testid="page-head" data-kind={kind} className={cn("page-head", className)}>
      {/* 列宽盒是第一个孩子(PageShell.test 的 widthBox 按它读);顶线与三层装饰是绝对定位的,写在它后面。
          `pt-6`:24 = 顶线 2 + 稿子 `.phead` 的上边距 20(取节奏里最近的一档)。 */}
      <div className={cn(widthClassName, "relative px-4 md:px-8 pt-6 pb-4")}>
        {leading || aside ? (
          /* 首格 / 标题块 / 尾格。标题块 `basis-60`:flex-wrap 按基准宽决定换不换行,
             basis 0 时尾格永远不换行、只会把标题挤成一列字。 */
          <div className="flex flex-wrap items-center gap-x-4 gap-y-4">
            {leading ? (
              <div data-page-shell-leading="" className="shrink-0 self-start">
                {leading}
              </div>
            ) : null}
            <div className="min-w-0 flex-1 basis-60">{body}</div>
            {aside ? (
              <div data-page-shell-aside="" className="w-full md:w-auto">
                {aside}
              </div>
            ) : null}
          </div>
        ) : (
          body
        )}
      </div>
      <div
        aria-hidden="true"
        data-loading={loading ? "" : undefined}
        data-refresh={!loading && refreshPass ? "" : undefined}
        onAnimationEnd={endRefreshPass}
        className="page-head-topline"
      />
      <div aria-hidden="true" className="page-head-glow" />
      <div aria-hidden="true" className="page-head-pat" />
      <CivMark civ={civ} size={180} className="page-head-wm" />
      <HeadMark civ={civ} />
    </header>
  );
}

/**
 * 正文里的面板往页头动作区送按钮(2026-12-28):导出要用面板自己的筛选(审判队列的「待审」、审批实例),而导出的位置全站在页头。
 * 不在 PageShell 里时就地画。
 */
const ActionsSlotContext = React.createContext<{ slot: HTMLElement | null; use: (_on: boolean) => void } | null>(null);

export function PageActions({ children }: { children: React.ReactNode }) {
  const shell = React.useContext(ActionsSlotContext);
  const use = shell?.use;
  React.useEffect(() => {
    use?.(true);
    return () => use?.(false);
  }, [use]);
  if (!shell) return <>{children}</>;
  return shell.slot ? createPortal(children, shell.slot) : null;
}

export function PageShell({
  title,
  kind = "gate",
  variant = "page",
  density = "table",
  eyebrow,
  backLink,
  spine,
  tabs,
  subtitle,
  actions,
  leading,
  aside,
  filters,
  pagination,
  empty,
  skeleton,
  isLoading = false,
  isEmpty = false,
  children,
  className,
}: PageShellProps) {
  const width = WIDTH_CLASS[variant];
  const [slot, setSlot] = React.useState<HTMLElement | null>(null);
  const [slotUsed, setSlotUsed] = React.useState(false);
  const actionsSlot = React.useMemo(() => ({ slot, use: setSlotUsed }), [slot]);
  const filtersRef = useOverflowEnd<HTMLDivElement>();
  const tabsRef = useOverflowEnd<HTMLDivElement>();
  const plaque = usePlaqueValue();
  useReportHeading(typeof title === "string" ? title : null);

  // 三选一，顺序是有意的：还在加载时不该先闪一下空态。
  // 第五十八批 M6:骨架一旦出现至少停 300 ms(`useSkeletonHold`)。
  const showingSkeleton = useSkeletonHold(Boolean(isLoading && skeleton));
  const body = showingSkeleton ? skeleton : isEmpty && empty ? empty : children;

  // 等宽小字一行:页面报的殿名、案号在前,页面自己的 eyebrow 在后。标题下面一行:副标题,再接页面报的概览。
  const meta = joinDot([
    // 包一层:窄屏上这一行不折行,殿名这一段可以截短,案号与页面自己的小字不截(globals.css `.page-head-meta`)。
    plaque?.hall ? <span key="hall" data-meta-hall="">{plaque.hall}</span> : null,
    plaque?.caseNumber || plaque?.caseRef ? <PlaqueCaseValue key="case" caseNumber={plaque.caseNumber} caseRef={plaque.caseRef} /> : null,
    eyebrow,
  ]);
  const sub = joinDot([subtitle, plaque?.meta]);

  return (
    <div
      data-page-shell=""
      data-variant={variant}
      className={cn("bg-[oklch(var(--color-canvas))] text-[oklch(var(--color-ink))]", className)}
    >
      <PageHead
        title={title}
        kind={kind}
        meta={meta}
        subtitle={sub}
        actions={slotUsed ? <><span ref={setSlot} className="contents" />{actions}</> : actions}
        backLink={backLink}
        leading={leading}
        aside={aside}
        widthClassName={width}
        loading={showingSkeleton}
      />

      {spine ? <div className={width}>{spine}</div> : null}

      {/* 标签页条：在页头之下、筛选栏之上，且**不 sticky**。
          五个页面有这一条（judgment:72、workflow:155、dashboard:168、
          notifications:107、social/follows:39），迁移前它们的写法分成两派
          （gap-1 + hairline/50 与 gap-2 + 实线 hairline）。
          为什么不复用 `filters` 槽：那一槽是 sticky 的，而标签页切换的是
          **这一页在看什么**，属于页头的一部分——把它钉在视口上等于让页面
          的身份跟着滚动条走，而滚动时真正还需要的只有筛选。
          为什么不塞进 children：它必须在筛选栏之上，否则筛选看起来像作用于
          所有标签页而不是当前这个。 */}
      {tabs ? (
        <div data-page-shell-tabs="" className="border-b border-[oklch(var(--color-line))]">
          {/* 放不下就横滑(右缘渐隐),不折行、也不撑宽页面:393 英文的审计页「Online sessions」伸到 430,手机浏览器
              于是把布局视口放宽到 430,底部门栏被推出屏幕。 */}
          <div ref={tabsRef} className={cn(width, "px-4 md:px-8 flex items-center gap-1 overflow-x-auto [scrollbar-width:none] whitespace-nowrap [&>*]:shrink-0")}>{tabs}</div>
        </div>
      ) : null}

      {/* 筛选栏：全站唯一贴在 AppLayout 52px 工具条(h-13)下沿的一段。
          `h-16 py-2`:border-box 下总高 64、内容 48,放得下 md 档的控件(触屏 48、精确指针 36,见下)。 */}
      {filters ? (
        <div
          data-page-shell-filters=""
          className="sticky top-(--below-band) z-filters bg-[oklch(var(--color-canvas))] border-b border-[oklch(var(--color-line))]"
        >
          {/* `overflow-x-auto` 不是装饰。这一行是固定高度、不换行的 flex —— 而
              筛选控件的数量由每个页面自己决定。灵魂页放了搜索框、两个数字输入、
              一个下拉和一个开关,在 393px 的手机上总宽 738px。
              
              没有这一行的话,撑宽的不是这个容器,是**整个文档**:实测
              `documentElement.scrollWidth` 738 而 `clientWidth` 393。后果远不止
              横向滚动条 —— 所有 `fixed inset-0` 的东西(遮罩、弹窗容器)都会跟着
              摊到 738,于是弹窗居中在 369、一半落在可视区外,里面的提交按钮
              「可见、可用、可滚动到」却点不动。mobile-chrome 上三条 E2E 长期
              超时失败,根因就在这里,而它看起来完全不像一个筛选栏的问题。
              
              滚动而不是换行:`h-16`(64px = 上下各 8 padding + 48 内容,即触屏 md 档
              控件的高;v3 `.queue-toolbar` 是 min-height 62)是写死的高度,换行会破坏它。
              2026-10-01 控件换到 v3 之前这里是 `h-14 py-3`(32 内容)—— 48 的输入放进去会被
              这个 overflow 容器从上下两头裁掉。 */}
          <div
            ref={filtersRef}
            className={cn(
              width,
              "px-4 md:px-8 h-16 py-2 flex items-center gap-3 overflow-x-auto"
            )}
          >
            {filters}
          </div>
        </div>
      ) : null}

      {/* 规范 v3「骨架 → 内容」:骨架在时没有动画类,内容一到就挂上 `animate-content-in`
          (160 淡入,第五十八批 M7)—— 类名从无到有就是动画开始,不用 key、不重挂载。骨架是静态的、
          瞬时离场,所以这是「内容淡入」而不是两层叠着的交叉淡化;只对给了 `skeleton`
          的页面生效。减少动态效果下是 80ms(`data-motion`)。 */}
      <div
        data-page-shell-body=""
        data-density={density}
        data-motion={skeleton ? "fade" : undefined}
        aria-busy={showingSkeleton || undefined}
        className={cn(width, BODY_CLASS[density], skeleton && !showingSkeleton && "animate-content-in")}
      >
        <ActionsSlotContext.Provider value={actionsSlot}>{body}</ActionsSlotContext.Provider>
      </div>

      {pagination ? (
        <div data-page-shell-pagination="" className={cn(width, "px-4 md:px-8 pb-6")}>
          <div className="border-t-2 border-[oklch(var(--color-ink-subtle))] pt-3 min-h-14 flex items-center justify-between gap-4">
            <div data-page-shell-pagination-count="" className="min-w-0">
              {pagination.count}
            </div>
            {/* 窄屏可收缩:不收缩时翻页控件按一行的宽度撑到 434 px,整页跟着变宽、底栏缺一格。 */}
            <div data-page-shell-pagination-controls="" className="shrink-0 max-sm:shrink max-sm:grow">
              {pagination.controls}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
