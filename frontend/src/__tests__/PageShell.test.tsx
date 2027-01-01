/**
 * PageShell —— Stage 11 B 页面外壳。
 *
 * 这个文件盯的不是「渲染出来了吗」，是四条会被无声破坏的规格：
 *   1. `variant="full"` 的含义是**不加 max-width**，不是加一个大的 max-width；
 *   2. 全站唯一的 sticky 是筛选栏（`top-(--below-band)`，工具条 52 + 身份带此刻的高度），页头**不**跟着滚；
 *   3. 外壳里不许出现 `min-h-screen`（AppLayout 已经给了
 *      `min-h-[calc(100vh-4rem)]`，再写一次就是 64px 死滚动，`app/` 下现有 47 个
 *      文件犯了这个，PageShell 不能把它带进新代码）；
 *   4. 分页位在空结果下保留占位，不塌陷。
 *
 * 每条都写成「断言缺席」而不只是「断言在场」—— 前三条的失败模式都是多出来一个
 * 类名，而「该有的类名还在」在多出来的时候照样是绿的。
 *
 * 文件末尾的 `describe("PageShell density")` 里还有三条**扫源码**的守卫:一条路由
 * 里每个壳的 density 要一致、`<h2>` 的三个角色、顶层区块节奏跟着 density 走。
 * 它们读文件而不是渲染树,因为那三件事都由**页面怎么写**决定,壳看不见;而且
 * jsdom 不解析自定义属性,`text-md` 的 600 在渲染断言里根本不存在。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { PageShell, type PageShellVariant } from "@/src/components/ui/PageShell";

/** 外壳自己负责列宽的四个容器位。variant 的断言只看它们。 */
const WIDTH_SLOTS = [
  "data-page-shell-header",
  "data-page-shell-filters",
  "data-page-shell-body",
  "data-page-shell-pagination",
] as const;

/**
 * 取某个 slot 里真正带列宽类名的那个盒子。
 * header / filters 是外框（管边框与 sticky），列宽在它们的直接子元素上；
 * body / pagination 自己就是那个盒子。
 */
function widthBox(container: HTMLElement, slot: string): HTMLElement {
  const outer = container.querySelector<HTMLElement>(`[${slot}]`);
  if (!outer) throw new Error(`slot [${slot}] not rendered`);
  if (slot === "data-page-shell-body" || slot === "data-page-shell-pagination") {
    return outer;
  }
  const inner = outer.firstElementChild as HTMLElement | null;
  if (!inner) throw new Error(`slot [${slot}] has no inner box`);
  return inner;
}

/** 整棵树上所有元素的 class 字符串（含根元素）。 */
function allClasses(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("*")).map(
    (el) => el.getAttribute("class") ?? ""
  );
}

/** 四个位都给满，这样 variant 的断言能一次覆盖全部四个容器。 */
function renderFull(variant: PageShellVariant) {
  return render(
    <PageShell
      variant={variant}
      title="判决卷宗"
      filters={<span>filters</span>}
      pagination={{ count: <span>共 133 条</span>, controls: <button>下一页</button> }}
    >
      <p>body</p>
    </PageShell>
  );
}

describe("PageShell · variant 决定列宽", () => {
  it("prose 给四个容器位都上 max-w-prose", () => {
    const { container } = renderFull("prose");
    for (const slot of WIDTH_SLOTS) {
      expect(widthBox(container, slot).className).toContain("max-w-prose");
    }
  });

  it("page 给四个容器位都上 max-w-page", () => {
    const { container } = renderFull("page");
    for (const slot of WIDTH_SLOTS) {
      expect(widthBox(container, slot).className).toContain("max-w-page");
    }
  });

  it("不传 variant 时默认是 page", () => {
    const { container } = render(<PageShell title="默认">body</PageShell>);
    expect(container.querySelector("[data-page-shell]")).toHaveAttribute(
      "data-variant",
      "page"
    );
    expect(widthBox(container, "data-page-shell-body").className).toContain("max-w-page");
  });

  it("full 不给任何一个容器位加 max-width —— 是不加类名，不是加一个值", () => {
    const { container } = renderFull("full");
    for (const slot of WIDTH_SLOTS) {
      const cls = widthBox(container, slot).className;
      // `max-w-none` 也算违规：它是「一个 max-width 决定」，会改变外部
      // className 覆盖时 tailwind-merge 的行为。
      expect(cls).not.toMatch(/\bmax-w-/);
      // mx-auto 跟着 max-width 走；没有 max-width 时它是 no-op，留着只会
      // 让类名列表说谎。
      expect(cls).not.toMatch(/\bmx-auto\b/);
    }
  });

  it("full 下仍然保留规范 v2 的内容边距（桌面 32px / 手机 16px；不设上限 ≠ 顶到边）", () => {
    const { container } = renderFull("full");
    for (const slot of WIDTH_SLOTS) {
      expect(widthBox(container, slot).className).toMatch(/\bpx-4\b/);
      expect(widthBox(container, slot).className).toMatch(/\bmd:px-8\b/);
    }
  });
});

describe("PageShell · 滚动行为", () => {
  it("页头不 sticky", () => {
    const { container } = renderFull("page");
    const header = container.querySelector<HTMLElement>("[data-page-shell-header]")!;
    expect(header.className).not.toMatch(/\bsticky\b/);
    expect(widthBox(container, "data-page-shell-header").className).not.toMatch(
      /\bsticky\b/
    );
  });

  it("筛选栏 sticky 在 --below-band（AppLayout 的 52px 工具条 + 代看条;第三十批起没有吸顶的标题行了），高 64（h-16 = 上下各 8 padding + 规范 v3 md 档 48 的控件）", () => {
    const { container } = renderFull("page");
    const filters = container.querySelector<HTMLElement>("[data-page-shell-filters]")!;
    expect(filters.className).toMatch(/\bsticky\b/);
    expect(filters.className).toContain("top-(--below-band)");
    const inner = widthBox(container, "data-page-shell-filters");
    expect(inner.className).toMatch(/\bh-16\b/);
    expect(inner.className).toMatch(/\bpy-2\b/);
    // 64 − 2 × 8 = 48:放得下最高的那档筛选控件(md 输入),不被这个 overflow 容器裁掉。
    expect(inner.className).not.toMatch(/\b(h-14|py-3)\b/);
  });

  it("筛选栏是全树唯一的 sticky —— 不传 filters 时一处 sticky 都没有", () => {
    const { container } = render(
      <PageShell title="无筛选" pagination={{ count: <span>0</span> }}>
        body
      </PageShell>
    );
    expect(container.querySelector("[data-page-shell-filters]")).toBeNull();
    expect(allClasses(container).filter((c) => /\bsticky\b/.test(c))).toHaveLength(0);
  });

  it("外壳里没有 min-h-screen —— AppLayout 已经给了 min-h-[calc(100vh-4rem)]", () => {
    const { container } = renderFull("full");
    const offenders = allClasses(container).filter((c) => /\bmin-h-screen\b/.test(c));
    expect(offenders).toEqual([]);
  });
});

describe("PageShell · 页头两行", () => {
  it("每页仅一处 h1:门页 font-title text-head(24/32),卷宗页 font-title text-dossier(32/40)", () => {
    const { container } = render(
      <PageShell title="判决卷宗" subtitle="一句副标题" eyebrow="LEDGER / 0042">
        <h2>区块标题</h2>
      </PageShell>
    );
    const h1s = container.querySelectorAll("h1");
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent("判决卷宗");
    expect(h1s[0].className).toMatch(/\btext-head\b/);
    expect(h1s[0].className).toMatch(/\bfont-title\b/);
    const { container: dossier } = render(<PageShell title="赵志强" kind="dossier">body</PageShell>);
    expect(dossier.querySelectorAll("h1")).toHaveLength(1);
    expect(dossier.querySelector("h1")!.className).toMatch(/\btext-dossier\b/);
    // A very long name does not take a dozen lines; the whole of it is in the tooltip.
    for (const h1 of [h1s[0], dossier.querySelector("h1")!]) expect(h1).toHaveClass("line-clamp-3");
    expect(dossier.querySelector("h1")).toHaveAttribute("title", "赵志强");
  });

  it("标题上方那行是等宽小字(`.page-head-meta`,mono 12/18),不再是 v3 的 text-2xs uppercase 眉题", () => {
    const { container } = render(<PageShell title="T" eyebrow="LEDGER / 0042">body</PageShell>);
    const eyebrow = container.querySelector<HTMLElement>("[data-page-shell-eyebrow]")!;
    expect(eyebrow).toHaveTextContent("LEDGER / 0042");
    expect(eyebrow.className).toMatch(/\bpage-head-meta\b/);
    expect(eyebrow.className).not.toMatch(/\b(uppercase|text-2xs)\b/);
  });

  it("副标题是 text-sm + text-[oklch(var(--color-ink-subtle))]", () => {
    const { container } = render(<PageShell title="T" subtitle="一句副标题">body</PageShell>);
    const sub = container.querySelector<HTMLElement>("[data-page-shell-subtitle]")!;
    expect(sub.className).toMatch(/\btext-sm\b/);
    expect(sub.className).toContain("text-[oklch(var(--color-ink-subtle))]");
  });

  it("不画面包屑 —— AppLayout.tsx:260 已经有一条，两边都画就是重复", () => {
    const { container } = render(
      <PageShell title="判决卷宗" eyebrow="LEDGER / 0042">
        body
      </PageShell>
    );
    // 面包屑是 <nav><ol>；PageShell 一个导航地标都不产生。
    expect(container.querySelectorAll("nav")).toHaveLength(0);
    expect(container.querySelectorAll("ol")).toHaveLength(0);
  });

  it("eyebrow / subtitle / actions 不传就整段不渲染，不留空盒子", () => {
    const { container } = render(<PageShell title="光杆标题">body</PageShell>);
    expect(container.querySelector("[data-page-shell-eyebrow]")).toBeNull();
    expect(container.querySelector("[data-page-shell-subtitle]")).toBeNull();
    expect(container.querySelector("[data-page-shell-actions]")).toBeNull();
  });
});

describe("PageShell · 四个标准位", () => {
  it("isLoading 时给 skeleton，不给 children", () => {
    const { queryByText } = render(
      <PageShell title="T" isLoading skeleton={<div>SKELETON</div>}>
        <div>CHILDREN</div>
      </PageShell>
    );
    expect(queryByText("SKELETON")).toBeInTheDocument();
    expect(queryByText("CHILDREN")).not.toBeInTheDocument();
  });

  it("isEmpty 时给 empty，不给 children", () => {
    const { queryByText } = render(
      <PageShell title="T" isEmpty empty={<div>EMPTY</div>}>
        <div>CHILDREN</div>
      </PageShell>
    );
    expect(queryByText("EMPTY")).toBeInTheDocument();
    expect(queryByText("CHILDREN")).not.toBeInTheDocument();
  });

  it("同时 isLoading 与 isEmpty 时给 skeleton —— 还在加载不该先闪一下空态", () => {
    const { queryByText } = render(
      <PageShell
        title="T"
        isLoading
        isEmpty
        skeleton={<div>SKELETON</div>}
        empty={<div>EMPTY</div>}
      >
        <div>CHILDREN</div>
      </PageShell>
    );
    expect(queryByText("SKELETON")).toBeInTheDocument();
    expect(queryByText("EMPTY")).not.toBeInTheDocument();
  });

  it("isEmpty 但没给 empty 时退回 children，不是空白", () => {
    const { queryByText } = render(
      <PageShell title="T" isEmpty>
        <div>CHILDREN</div>
      </PageShell>
    );
    expect(queryByText("CHILDREN")).toBeInTheDocument();
  });
});

describe("PageShell · 分页位", () => {
  it("左计数、右翻页，压在一条 2px 规则线之下", () => {
    const { container } = render(
      <PageShell
        title="T"
        pagination={{ count: <span>共 133 条</span>, controls: <button>下一页</button> }}
      >
        body
      </PageShell>
    );
    const count = container.querySelector<HTMLElement>(
      "[data-page-shell-pagination-count]"
    )!;
    const controls = container.querySelector<HTMLElement>(
      "[data-page-shell-pagination-controls]"
    )!;
    expect(count).toHaveTextContent("共 133 条");
    expect(controls).toHaveTextContent("下一页");
    // 计数在前、翻页在后 —— DOM 顺序即左右，也即读屏顺序。
    expect(count.compareDocumentPosition(controls) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();

    const rule = count.parentElement!;
    expect(rule.className).toMatch(/\bborder-t-2\b/);
    expect(rule.className).toMatch(/\bjustify-between\b/);
  });

  it("空结果时保留占位不塌陷：两半都空也仍有 min-h-14 的分页条", () => {
    const { container } = render(
      <PageShell title="T" isEmpty empty={<div>EMPTY</div>} pagination={{}}>
        body
      </PageShell>
    );
    const pagination = container.querySelector<HTMLElement>(
      "[data-page-shell-pagination]"
    );
    expect(pagination).not.toBeNull();
    expect(pagination!.firstElementChild!.className).toMatch(/\bmin-h-14\b/);
  });

  it("不传 pagination 就没有分页位（不是一条空规则线）", () => {
    const { container } = render(<PageShell title="T">body</PageShell>);
    expect(container.querySelector("[data-page-shell-pagination]")).toBeNull();
    expect(allClasses(container).filter((c) => /\bborder-t-2\b/.test(c))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 源码扫描共用的三件小工具。下面 describe 里三条守卫(density 一致、`<h2>` 两个
// 角色、顶层区块节奏)都读源文件而不是渲染树 —— 它们盯的是**页面怎么写**,而
// 那件事在 jsdom 里看不见:`text-md` 的 600 来自 `--text-md--font-weight`,
// 而 jsdom 不解析自定义属性,于是渲染断言对一个什么都没 emit 的 token 也是绿的。

const FRONTEND = path.join(__dirname, "..", "..");

/** 递归收集 `.tsx`,`accept` 决定收哪些文件名。 */
function collectTsx(dir: string, accept: (_name: string) => boolean): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".next") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...collectTsx(full, accept));
    else if (e.name.endsWith(".tsx") && accept(e.name)) out.push(full);
  }
  return out;
}

/**
 * 把注释里的字符换成空格、换行原样保留 —— 于是行号仍然指向源文件,而注释里
 * 写出来的 `<h2>` 不再被当成一个元素。
 *
 * 这不是假想的顾虑:`src/components/ui/PageShell.tsx` 的文件头就用反引号写了
 * 七次 `<h2>` 来记录这条规矩本身(2026-09-10 补第三个角色后从四次涨到七次,
 * 这个数只会继续涨),`SettingsDrawer.tsx` 的行注释里也有一处。
 * 不剥注释的话,**这条守卫会去检查描述这条守卫的那段散文**。
 */
function blankComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/^([ \t]*)\/\/.*$/gm, (_m, indent: string) => indent);
}

/** 字符偏移 → 源文件行号(1 起)。 */
function lineAt(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}

/**
 * 三个角色之外的 `<h2>`,连同**不改它**的理由。键是相对 `frontend/` 的路径,
 * 值是当时量到的那段排版。
 *
 * **现在是空的,而这正是它设计出来要发生的事。**
 *
 * 它此前只有一条:`app/notifications/page.tsx` 的行标题(`notifications.map`
 * 里,一屏几十个,13px `font-medium`)。2026-09-07 定角色时那条被记成豁免,
 * 理由写的是「规则的依据不覆盖这一例」,不是「这一例可以违规」—— 那句话把
 * 后续动作也一起写好了:要么补上依据,要么这条永远挂着。2026-09-10 补上了
 * 依据,`text-sm font-medium` 成为第三个角色(列表行标题,见
 * `src/components/ui/PageShell.tsx` 文件头第 4 条),于是这条豁免自己作废,
 * 按下面 `stale` 那段的要求删掉。
 *
 * 表留空而不是删掉:下一次出现「规则的依据不覆盖这一例」时,该走的仍是这条路。
 * 空表也仍然会自我作废 —— 下面的守卫要求每个键都真的命中一次,填进来的条目
 * 一旦被改好或改标签就会报红要求删除。一份不会陈旧的白名单才是这个仓库真正
 * 怕的东西。
 */
const H2_ROLE_EXEMPTIONS = new Map<string, string>([]);

/**
 * 同一张表,给 `<h3>`。键是相对 `frontend/` 的路径,值是当时量到的那段排版。
 *
 * **这里面的五条不是「还没来得及改」,是一次没有答案的普查结果。**
 *
 * 2026-09-10 用下面这条守卫自己的逻辑数了 `app/` 与 `src/components/` 的全部
 * `<h3>`:18 个,分四档。三个角色各自都有**逐字符吻合 `<h2>` 那一档**的实例
 * (区块标签 8、面板标题 3、列表行标题 2),所以「`<h3>` 用的是同样的三个角色」
 * 不是从样本硬推的,是每一档都有见证。
 *
 * 唯一没有答案的是**列表行标题该钉哪一档**:
 *
 *     text-sm font-medium   2 处   organizations 树行、RolesGrid 卡片行
 *     text-sm font-semibold 4 处   actors 卡片行 ×2、cross-judgments 行、realms 卡片行
 *     text-sm font-medium   1 处   JudgmentGroundsPanel 条文行
 *
 * (2026-09-24:cross-judgments 的卡片行改成了账页表格,行标题不再是 `<h3>`,条目已删。)
 *
 * 两边**没有结构上的分界线**。最直接的反例是同一种东西的两种写法:
 * `permissions/RolesGrid.tsx:40` 与 `app/realms/page.tsx:161` 都是
 * `grid-cols-1 sm:2 lg:3 xl:4` 的卡片网格、都是 `min-w-0 truncate` 的标题加一行
 * 次要信息,一个 13px medium、一个 15px semibold。"密集行 vs 卡片"这条线划不出来。
 *
 * 两边各自也都自洽:两组的标题都恰好比**自己那张卡的第二行**高一档
 * (text-sm 上面配 text-sm、text-sm 上面配 text-xs)。所以这不是「五处写错了」,
 * 是同一个角色的两种约定,3:5,而**任何一边都没有缺陷可以拿来判**。
 *
 * 按 `CLAUDE.md`「A split needs a defect to justify it, not a number」,这一轮
 * 不靠人数把五处改掉 —— 那会在四个用户看得见的界面上按一条本轮才定下的规矩
 * 改版式。它们记在这里,等一个设计决定。
 *
 * 这张表和 `H2_ROLE_EXEMPTIONS` 一样**会自我作废**:下面要求每个键都真的命中,
 * 一旦这些 `<h3>` 被改标签、改排版或删掉,守卫就报红要求删掉对应条目。
 * 一份不会陈旧的白名单才是这个仓库真正怕的东西。
 *
 * 2026-09-24 规范 v1 把 15px 并入 13px(七档里没有 15):上面的类名已随之换成新档名,
 * 两种约定从「13 medium 对 15 semibold」变成只剩字重之差;JudgmentGroundsPanel
 * 那一处因此正好落在列表行标题的角色上,条目已删。
 *
 * 2026-09-25 `/realms` 的卡片网格换成了树表(第三类 B),卡内那个 `<h3>` 随卡片
 * 一起删了,条目已删。上面描述两种约定的段落照原样留作记录。
 *
 * 2026-09-30 `/actors` 的四十二陪审折叠行里那个 `<h3>` 改成了 `<span>`:它在 `<button>`
 * 里面(标题不能进按钮,按钮只收短语内容),而那一行是表内小分组、不是分节。最后一条删掉。
 */
const H3_ROLE_EXEMPTIONS = new Map<string, string>([]);

/**
 * `density` —— 统一是默认,不是唯一。
 *
 * 迁移时 33 条路由都拿到同一套正文节奏 `px-6 py-6`,对一张可排序的表格那是对的:
 * 操作员在扫描,多余的留白就是他一秒钟里少看到的一行。缺陷不是统一,是**没有
 * 出口** —— 真正被读的那几条路由只能从壳内部顶开它。实测 2026-09-02:
 * `app/judgment/[id]` 在四处写 `gap-10 mt-10`,`app/ledger` 写 `space-y-10`。
 *
 * 全仓 935 处纵向节奏里 96% 挤在 ≤24px,≥48px 的只有 6 处(0.6%)。宏观节奏
 * 一直存在,只是没人走得到。
 */
describe("PageShell density", () => {
  it("defaults to table, so the other thirty routes do not move", () => {
    const { container } = render(<PageShell title="T">x</PageShell>);
    const body = container.querySelector("[data-page-shell-body]");
    expect(body).toHaveAttribute("data-density", "table");
    expect(body?.className).toContain("py-6");
    // 断言缺席:默认档不许悄悄带上文档档的节奏。
    expect(body?.className).not.toContain("pt-8");
    expect(body?.className).not.toContain("pb-12");
  });

  it("document actually changes the body rhythm", () => {
    const { container } = render(
      <PageShell title="T" density="document">x</PageShell>
    );
    const body = container.querySelector("[data-page-shell-body]");
    expect(body).toHaveAttribute("data-density", "document");
    expect(body?.className).toContain("pt-8");
    expect(body?.className).toContain("pb-12");
    expect(body?.className).not.toContain("py-6");
  });

  it("changes only the vertical rhythm — column width stays the variant's job", () => {
    const widthOf = (density?: "table" | "document") => {
      const { container } = render(
        <PageShell title="T" variant="prose" density={density}>x</PageShell>
      );
      const cls = container.querySelector("[data-page-shell-body]")?.className ?? "";
      return cls.split(/\s+/).filter((c) => c.startsWith("max-w") || c === "mx-auto").sort();
    };
    expect(widthOf("document")).toEqual(widthOf("table"));
    expect(widthOf("table").length).toBeGreaterThan(0);
  });

  /**
   * 一条路由里的每个 `<PageShell>` 必须同意自己是什么。
   *
   * 这些页面为加载态、错误态和正文各渲染一个壳。只给正文那个加 density,
   * 加载完成的瞬间正文就会跳一次 —— **我第一次改就是这么错的**:
   * 正则只匹配了每个文件的第一个 `<PageShell`,而那恰好是加载态。
   */
  it("keeps every PageShell in one route agreeing on its density", () => {
    const APP = path.join(__dirname, "..", "..", "app");
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === ".next") continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, out);
        else if (e.name === "page.tsx") out.push(full);
      }
      return out;
    };
    const routes = walk(APP);
    expect(routes.length).toBeGreaterThan(20);

    const disagreeing: string[] = [];
    for (const file of routes) {
      const src = readFileSync(file, "utf8");
      const shells = src.match(/<PageShell\b/g)?.length ?? 0;
      if (shells < 2) continue;
      const declared = (src.match(/density="document"/g) ?? []).length;
      if (declared !== 0 && declared !== shells) {
        disagreeing.push(
          `${path.relative(APP, file)}  ${shells} shells, ${declared} declared document`
        );
      }
    }
    if (disagreeing.length > 0) {
      throw new Error(
        `A route renders several PageShells (loading / error / content) and only ` +
          `some of them declare density="document". The body rhythm changes the ` +
          `moment the page finishes loading, which reads as a jump.\n\n` +
          disagreeing.join("\n")
      );
    }
    expect(disagreeing).toEqual([]);
  });

  /**
   * 规则一:`<h2>` 只有三个角色,各钉一个 step。
   *
   *     区块标签 (eyebrow)  text-2xs uppercase     卡片/图表/区段上方那行小字
   *     面板标题             text-md              一整块面板/区段的标题
   *     列表行标题           text-sm font-medium  列表/信息流里每一行的题头
   *
   * 规矩本身写在 `src/components/ui/PageShell.tsx` 的文件头第 4 条 —— 壳拥有
   * `<h1>`(text-lg)与 eyebrow(text-2xs font-mono uppercase),`<h2>` 归页面,
   * 于是这条规矩**在壳里只是散文**,没有任何东西执行它。这条守卫是执行的那一半。
   *
   * 四种失败各自断言,因为它们看起来一点都不像:
   *   - 用了三档之外的(text-md 一类):同一个语义槽出现第四种字号;
   *   - `text-2xs` 没有 `uppercase`:11px + 0.1em 字距的正文,读起来是坏掉的标签;
   *   - `text-md` 上再写 `font-semibold`:**逐像素相同**,所以它永远不会被看出来。
   *     `--text-md--font-weight` 已经是 600。留着的坏处不是渲染,是它读起来像
   *     「不写就不粗」—— 上一轮删掉 4 处,第 5 处(actors)是 2026-09-07 删的。
   *   - `text-sm` **没有** `font-medium`:和上一条正好相反,这里的 weight 是
   *     **有作用的**。`--text-sm` 没有伴生的 `--text-sm--font-weight`(带 weight
   *     的只有 01/06/07/08 四个标题级),所以去掉 `font-medium` 之后,标题会和
   *     它下面那条 `<p>` 正文同为 400 —— 一个看得见的缺陷,而不是一处空操作。
   *     两条并排放在这里是有意的:同一个 `font-*` 类,在一档上是噪音、在另一档
   *     上是唯一的层级信号,判据是那一档的 token 有没有自带 weight。
   *
   * **第三个角色是 2026-09-10 加的,加它的动作同时删掉了一条豁免。**
   * `app/notifications/page.tsx:277` 此前是 `H2_ROLE_EXEMPTIONS` 的唯一条目,
   * 理由写的是「规则的证据从没覆盖过这个案例」;补上角色就是补上证据,于是
   * 那条豁免按它自己写的规矩作废了。证据的厚度记在 PageShell.tsx 那一条里:
   * 作为 `<h2>` 只有这一个,而同一个排版在 `<h3>` 上还有 5 处。
   *
   * 扫描面覆盖 `app/` **与 `src/components/`**。2026-09-07 那次普查只扫了 `app/`,
   * 报出 19 个 `<h2>`,实际 38 个(`84ff41c` 复核;当时提交信息里写的 32 也是
   * 错的)—— 漏掉的 13 个全在 `src/components/`,而「漏掉」和「没有违例」在报告
   * 里长得一模一样。所以下面先断言扫描面本身。
   */
  it("pins every <h2> to one of the four roles (three in the shell, the dossier column head in the desk)", () => {
    const files = ["app", path.join("src", "components")].flatMap((root) =>
      collectTsx(path.join(FRONTEND, root), () => true)
    );
    // 扫描面的下限。regex 打错或走错目录时,`offenders` 会是空数组 —— 一条
    // 永远绿的检查比没有检查更坏,所以这里先证明它确实看到了东西。
    expect(files.length).toBeGreaterThan(100);

    const found: { file: string; line: number; tag: string; steps: string[] }[] = [];
    for (const file of files) {
      const src = blankComments(readFileSync(file, "utf8"));
      const re = /<h2\b[\s\S]*?>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        found.push({
          file: path.relative(FRONTEND, file).split(path.sep).join("/"),
          line: lineAt(src, m.index),
          tag: m[0],
          steps: [...new Set(m[0].match(/(?<![\w-])text-(?:2xs|xs|sm|md|lg|xl|display-lg|display)(?![\w-])/g) ?? [])],
        });
      }
    }
    // 25,不是 30。这是扫描面的下限,不是规矩本身:2026-09-25 详情页改版把
    // 调度 / 联审 / 审批流 / 个人资料上的手写 `<h2>` 换成了 `LedgerHeading`
    // (src/components/souls/detail/SoulLedgerSections.tsx),它渲染的 `<h2>`
    // 只在那一个文件里出现一次,于是字面计数从 30 以上落到 29。落差是「同一个
    // 标签改由一个组件画」,不是扫描漏了目录 —— 下一行对 `src/` 的断言仍在守那个。
    expect(found.length).toBeGreaterThanOrEqual(25);
    // 具体地断言 `src/components/` 那一半在场 —— 它是上一轮整个漏掉的那一半。
    expect(found.filter((h) => h.file.startsWith("src/")).length).toBeGreaterThanOrEqual(10);

    const offenders: string[] = [];
    const exemptionsHit = new Set<string>();
    for (const h of found) {
      const step = h.steps.length === 1 ? h.steps[0] : null;
      let why: string | null = null;
      // 第四个角色(用户 2026-11-13 定,第三十批「卷宗」):卷宗栏头 —— 案卷摞的分组头、卷里与侧栏的小标、总簿每栏的
      // 文明名。排版由 `src/components/desk/desk.module.css` 的类给(照稿 12/14px 常规字重的淡色栏头),所以标签上
      // 不写任何 text-* 档;用 `data-h2-role="column"` 声明,而且只许出现在 `src/components/desk/` 里。
      const columnRole = /\bdata-h2-role="column"/.test(h.tag);
      if (columnRole) {
        if (!h.file.startsWith("src/components/desk/")) {
          why = `data-h2-role="column" outside src/components/desk/ — the dossier column head is the desk's role`;
        } else if (h.steps.length > 0) {
          why = `a dossier column head takes its type from desk.module.css, not ${h.steps.join(", ")}`;
        }
      } else if (step === null) {
        why =
          `pins ${h.steps.length} type steps (${h.steps.join(", ") || "none"}) — ` +
          `an <h2> declares exactly one`;
      } else if (step === "text-2xs" && !/\buppercase\b/.test(h.tag)) {
        why = `text-2xs without uppercase — the eyebrow role is an uppercase label, not an 11px title`;
      } else if (step === "text-2xs" && /(?<![\w:-])font-mono\b/.test(h.tag)) {
        // 2026-10-01 用户拍板:区块标签用界面字体。此前界面字体 24 处、等宽 11 处,角色没钉字体。
        // 等宽是壳的 eyebrow 的(它不是标题),不是区块标签的。
        why = `font-mono on a section label — the label is set in the interface face; font-mono belongs to the shell's eyebrow`;
      } else if (step === "text-lg" && /\bfont-semibold\b/.test(h.tag)) {
        why =
          `font-semibold on text-lg is a no-op — --text-lg--font-weight is already 600, ` +
          `so this renders byte-identical and reads as "it would be light without me"`;
      } else if (step === "text-sm" && !/\bfont-medium\b/.test(h.tag)) {
        // 与上一条相反的方向,故意挨着放:`--text-sm` 没有伴生 weight,所以
        // 这里的 font-medium 是**唯一**把行标题和它下面那条 <p> 分开的东西。
        why =
          `text-sm without font-medium — the list-row title role is "text-sm font-medium", ` +
          `and unlike text-lg this weight is load-bearing: --text-sm has no companion ` +
          `--text-sm--font-weight, so without it the heading renders at the same 400 as the ` +
          `<p> beneath it`;
      } else if (step !== "text-2xs" && step !== "text-lg" && step !== "text-sm") {
        why =
          `${step} is none of the three roles (eyebrow = text-2xs uppercase, ` +
          `panel title = text-lg, list-row title = text-sm font-medium)`;
      }
      if (why === null) continue;

      const exempt = H2_ROLE_EXEMPTIONS.get(h.file);
      if (exempt !== undefined && h.tag.includes(exempt)) {
        exemptionsHit.add(h.file);
        continue;
      }
      offenders.push(`${h.file}:${h.line}  ${why}`);
    }

    const stale = [...H2_ROLE_EXEMPTIONS.keys()].filter((f) => !exemptionsHit.has(f));
    if (stale.length > 0) {
      throw new Error(
        `H2_ROLE_EXEMPTIONS lists a heading that no longer exists in that shape. ` +
          `The entry is now a claim about code that is not there — delete it (and its ` +
          `reason) rather than leaving a white-list nobody re-derives.\n\n` +
          stale.join("\n")
      );
    }
    if (offenders.length > 0) {
      throw new Error(
        `<h2> has exactly three roles and each pins one step: the eyebrow label is ` +
          `"text-2xs uppercase", the panel title is "text-lg" (its 600 comes from ` +
          `--text-lg--font-weight, so font-semibold beside it is a no-op), and the ` +
          `list-row title is "text-sm font-medium" (--text-sm has no companion weight, ` +
          `so there the font-medium is required, not redundant). The rule is ` +
          `written in src/components/ui/PageShell.tsx's file header.\n\n` +
          offenders.join("\n")
      );
    }
    expect(offenders).toEqual([]);
  });

  /**
   * 规则一之二:`<h3>` 用的是**同样的三个角色**,同样的三档。
   *
   *     区块标签 (eyebrow)  text-2xs uppercase     面板/区段里每一组上方那行小字
   *     面板标题             text-md              这一整块浮层/抽屉/callout 自己的题
   *     列表行标题           text-sm font-medium  列表/网格里每一行的题头
   *
   * **为什么是同样三个,而不是「比 h2 小一级」的另一套。** 2026-09-10 用这条守卫
   * 自己的 `collectTsx` / `blankComments` 数了 `app/` 与 `src/components/` 的全部
   * `<h3>`:**18 个**,四档 —— text-2xs uppercase、text-sm font-medium、
   * text-sm(4 处 semibold / 1 处 medium)、text-md,另有 2 处**一个 `text-0N` 都
   * 不写**。读上下文之后,18 个落进的语义槽只有三个,而且**每一个槽都已经有
   * 一处逐字符吻合 `<h2>` 那一档的 `<h3>`**:
   *
   *     区块标签    JudgmentQueueContext 的几处,text-2xs uppercase
   *     面板标题    workflow/page/TemplatePreview.tsx:145,text-md(它的行注释就写着
   *                 「06 是区块标题那一档」)
   *     列表行标题  organizations:142 与 permissions/RolesGrid.tsx:40,text-sm font-medium
   *
   * 所以这套体系不是从五个样本归纳出来的 —— 每一档都有见证,而普查里**没有出现
   * 第四种语义**。反过来说也成立:排版档跟着**角色**走,不跟着标签深度走。同一个
   * 「列表行标题」在没有中间面板时写作 `<h2>`、在面板里写作 `<h3>`,那是文档大纲
   * 的深度问题,不是"这行标题该多大"的问题;让档位跟着标签走,等于把 `<h2>` 这一
   * 轮刚拆掉的耦合原样装回去。
   *
   * **这一轮据此改了三处、五处记进豁免。**
   *
   *   改了(缺陷,与选哪一档无关):
   *     - `AppLayout.tsx:382`、`MatrixLegend.tsx:27` 此前**一个 `text-0N` 都没有**,
   *       字号来自祖先的一个工具类(MatrixLegend 的外层是 `text-sm`,于是它的
   *       "标题"和自己下面的说明段落同为 13px)。刻度存在的全部理由就是字号从刻度
   *       来 —— 两处都补成面板标题档 `text-md`,并删掉那句 `font-semibold`(空操作)。
   *       320px 的浮层上放 22px 标题不是本轮新定的:同宽的 `SettingsDrawer` 抽屉
   *       标题本来就是 `<h2 className="text-md">`。
   *     - `SettingsDrawer.tsx` 的 386/419/464 是"主题 / 强调色 / 导航模式"三个
   *       **设置分组的组头**,不是列表行 —— 它们和上面那五个 `text-2xs uppercase`
   *       的队列面板组头连 `text-ink-muted` 和 `mb-3` 都逐字相同,只是写成了
   *       13px medium。改成 `text-2xs uppercase`。
   *
   *   **这三处顺带证伪了一句已经写进 `PageShell.tsx` 的话。** 那里 2026-09-10 记着
   *   「同一天扫 `<h3>`,`text-sm font-medium` 有 5 处,**全是同一种东西**」——
   *   其中三处是设置抽屉的组头,是区块标签不是列表行。`<h2>` 第三个角色的证据
   *   因此不是"六次",是**三次**(notifications 的 `<h2>` 加 organizations、
   *   RolesGrid 两个 `<h3>`);那句话已按实测改掉。角色本身仍然成立,厚度不同。
   *
   *   没改(见 `H3_ROLE_EXEMPTIONS` 上方那段):列表行标题这一档在 `<h3>` 上是
   *   3:5 的两种约定,两边都自洽、中间没有结构分界线,任何一边都没有缺陷可判。
   *
   * 断言顺序和 `<h2>` 那条一样:**先证明扫到了东西**,再证明没有违规 —— 正则打错
   * 或走错目录时 `offenders` 会是干干净净的空数组。
   */
  it("pins every <h3> to the same three roles, and records the one step it could not settle", () => {
    const files = ["app", path.join("src", "components")].flatMap((root) =>
      collectTsx(path.join(FRONTEND, root), () => true)
    );
    expect(files.length).toBeGreaterThan(100);

    const found: { file: string; line: number; tag: string; steps: string[] }[] = [];
    for (const file of files) {
      const src = blankComments(readFileSync(file, "utf8"));
      const re = /<h3\b[\s\S]*?>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        found.push({
          file: path.relative(FRONTEND, file).split(path.sep).join("/"),
          line: lineAt(src, m.index),
          tag: m[0],
          steps: [...new Set(m[0].match(/(?<![\w-])text-(?:2xs|xs|sm|md|lg|xl|display-lg|display)(?![\w-])/g) ?? [])],
        });
      }
    }
    // 扫描面的下限。`<h3>` 比 `<h2>` 少(2026-09-10 实测 18 个,其中 13 个在
    // `src/components/`),所以下限也低 —— 但两边都要有,因为「漏掉半棵树」和
    // 「没有违例」在报告里长得一模一样,而 `<h2>` 那一轮就是这么漏掉 13 个的。
    expect(found.length).toBeGreaterThanOrEqual(15);
    expect(found.filter((h) => h.file.startsWith("src/")).length).toBeGreaterThanOrEqual(8);
    // `app/` 的下限 2026-09-25 由 3 降到 2:/realms 的每界域一张卡片(卡内一个 <h3>)
    // 换成了树表 —— 那个 <h3> 连同卡片一起没了,不是被改成了别的标签。
    // 2026-09-30 再降到 1:/actors 陪审折叠行的 <h3> 在 <button> 里(无效 HTML),改成了 <span>。
    expect(found.filter((h) => h.file.startsWith("app/")).length).toBeGreaterThanOrEqual(1);

    // 三个角色**各自**都要真的在树上被看到。少了任何一档,这条守卫对那一档就是
    // 从未运行过的,而它照样绿 —— 和下面 density 那条的 `observed` 是同一个理由。
    const conforming = (step: string, extra: (_tag: string) => boolean) =>
      found.filter((h) => h.steps.length === 1 && h.steps[0] === step && extra(h.tag)).length;
    expect(conforming("text-2xs", (t) => /\buppercase\b/.test(t))).toBeGreaterThan(0);
    expect(conforming("text-lg", () => true)).toBeGreaterThan(0);
    expect(conforming("text-sm", (t) => /\bfont-medium\b/.test(t))).toBeGreaterThan(0);

    const offenders: string[] = [];
    const exemptionsHit = new Set<string>();
    for (const h of found) {
      const step = h.steps.length === 1 ? h.steps[0] : null;
      let why: string | null = null;
      if (step === null) {
        // 0 档最坏:字号跟着祖先的工具类走,于是"标题"可能和它下面的正文同号。
        // AppLayout 的通知弹层与 MatrixLegend 的图例框此前正是这样。
        why =
          `pins ${h.steps.length} type steps (${h.steps.join(", ") || "none"}) — ` +
          `an <h3> declares exactly one, and a heading with none takes its size from ` +
          `whatever utility class an ancestor happens to carry`;
      } else if (step === "text-2xs" && !/\buppercase\b/.test(h.tag)) {
        why = `text-2xs without uppercase — the eyebrow role is an uppercase label, not an 11px title`;
      } else if (step === "text-2xs" && /(?<![\w:-])font-mono\b/.test(h.tag)) {
        // 2026-10-01 用户拍板:区块标签用界面字体。此前界面字体 24 处、等宽 11 处,角色没钉字体。
        // 等宽是壳的 eyebrow 的(它不是标题),不是区块标签的。
        why = `font-mono on a section label — the label is set in the interface face; font-mono belongs to the shell's eyebrow`;
      } else if (step === "text-lg" && /\bfont-semibold\b/.test(h.tag)) {
        why =
          `font-semibold on text-lg is a no-op — --text-lg--font-weight is already 600, ` +
          `so this renders byte-identical and reads as "it would be light without me"`;
      } else if (step === "text-sm" && !/\bfont-medium\b/.test(h.tag)) {
        why =
          `text-sm without font-medium — the list-row title role is "text-sm font-medium", ` +
          `and --text-sm has no companion --text-sm--font-weight, so without it the heading ` +
          `renders at the same 400 as the text beneath it`;
      } else if (step !== "text-2xs" && step !== "text-lg" && step !== "text-sm") {
        why =
          `${step} is none of the three roles (eyebrow = text-2xs uppercase, ` +
          `panel title = text-lg, list-row title = text-sm font-medium)`;
      }
      if (why === null) continue;

      const exempt = H3_ROLE_EXEMPTIONS.get(h.file);
      if (exempt !== undefined && h.tag.includes(exempt)) {
        exemptionsHit.add(h.file);
        continue;
      }
      offenders.push(`${h.file}:${h.line}  ${why}`);
    }

    const stale = [...H3_ROLE_EXEMPTIONS.keys()].filter((f) => !exemptionsHit.has(f));
    if (stale.length > 0) {
      throw new Error(
        `H3_ROLE_EXEMPTIONS lists a heading that no longer exists in that shape. ` +
          `The entry is now a claim about code that is not there — delete it (and its ` +
          `reason) rather than leaving a white-list nobody re-derives.\n\n` +
          stale.join("\n")
      );
    }
    if (offenders.length > 0) {
      throw new Error(
        `<h3> carries the same three roles as <h2>, at the same three steps: the eyebrow ` +
          `label is "text-2xs uppercase", the panel title is "text-lg", and the list-row ` +
          `title is "text-sm font-medium". The step follows the ROLE, not the heading ` +
          `depth — a row title written <h3> because it sits inside a panel is the same ` +
          `row title. The rule is written in src/components/ui/PageShell.tsx's file header.\n\n` +
          offenders.join("\n")
      );
    }
    expect(offenders).toEqual([]);
  });

  /**
   * 规则二:正文槽里**顶层区块之间**的节奏,挂在壳的 `density` 上。
   *
   *     density="table"(默认)   space-y-6    24px
   *     density="document"       space-y-10   40px
   *
   * 壳给的是四周内边距,区块之间那一格是页面自己写的 `<div className="space-y-*">`
   * —— 而 2026-09-07 实测它分成两派、同一个槽位。壳不能自己接管它(它看不见
   * children 是什么,DataTable 路由的正文只有一个孩子,而任何有两个以上未包裹
   * 孩子的路由都会被静默重排),所以值由页面写、规矩由这里执行。
   *
   * `loading.tsx` 一并扫,密度取**同目录 `page.tsx`** 的:骨架屏没有壳,两边不
   * 一致正是「加载一结束就跳一格」那条缺陷,而它恰好是 density 这组测试写来防的。
   * 上一轮的普查就漏了 `app/permissions/loading.tsx`。
   *
   * 断言写成「不许出现另一档的值」而不是「必须出现本档的值」:大多数路由一处
   * `space-y-*` 都没有(正文只有一个孩子),要求在场会把它们全判成违规。
   */
  it("keeps the top-level section rhythm on the density the shell declares", () => {
    const APP = path.join(FRONTEND, "app");
    const files = collectTsx(APP, (n) => n === "page.tsx" || n === "loading.tsx");
    expect(files.filter((f) => path.basename(f) === "page.tsx").length).toBeGreaterThan(20);
    expect(files.filter((f) => path.basename(f) === "loading.tsx").length).toBeGreaterThan(10);

    // document 档 v1 是 space-y-10(40);规范 v2 A2 的刻度里没有 40(2/4/8/12/16/24/32/48),
    // spacing-rhythm 守卫也不再放行 10,所以换成 48 = space-y-12。2026-09-30 全树唯一一处
    // document 档区块间距是 app/corpus/page.tsx。
    const RHYTHM = { table: "space-y-6", document: "space-y-12" } as const;
    const offenders: string[] = [];
    const observed = { table: 0, document: 0 };

    for (const file of files) {
      const owner =
        path.basename(file) === "loading.tsx"
          ? path.join(path.dirname(file), "page.tsx")
          : file;
      // 少数 loading.tsx 没有同目录的 page.tsx(路由段只做布局)——没有壳可问,
      // 就没有可执行的规矩。
      if (!existsSync(owner)) continue;
      const density = /density="document"/.test(readFileSync(owner, "utf8"))
        ? "document"
        : "table";
      const right = RHYTHM[density];
      const wrong = density === "document" ? RHYTHM.table : RHYTHM.document;

      const src = blankComments(readFileSync(file, "utf8"));
      const wrongRe = new RegExp(`\\b${wrong}\\b`, "g");
      let m: RegExpExecArray | null;
      while ((m = wrongRe.exec(src)) !== null) {
        offenders.push(
          `${path.relative(APP, file).split(path.sep).join("/")}:${lineAt(src, m.index)}  ` +
            `${wrong} under density="${density}" — that density's rhythm is ${right}`
        );
      }
      if (new RegExp(`\\b${right}\\b`).test(src)) observed[density] += 1;
    }

    // 两档都要真的在树上被看到。只观察到一档时,这条守卫对另一档是**从未运行过**
    // 的,而它照样是绿的 —— 那正是这个仓库反复踩到的失败形状。
    expect(observed.table).toBeGreaterThan(0);
    expect(observed.document).toBeGreaterThan(0);

    if (offenders.length > 0) {
      throw new Error(
        `A route's top-level section rhythm disagrees with the density its PageShell ` +
          `declares. density="table" (the default) is space-y-6; density="document" is ` +
          `space-y-10. Either the shell is the wrong density for this route, or the ` +
          `spacing was picked by eye. The rule is written in ` +
          `src/components/ui/PageShell.tsx on the density prop.\n\n` +
          offenders.join("\n")
      );
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * `<h1>` 的规矩,与上面 `<h2>` / `<h3>` 的三个角色配成一张完整的标题表。
 *
 * **一个角色,一档:页面标题 = `text-lg`(20px,600 来自 `--text-lg--font-weight`)。**
 * **字体是 `font-title`(Noto Serif SC 600,规范 v3 2026-10-01):每个字面 `<h1>` 都要写它。**
 * 这是壳自己的选择(`PageShell.tsx` 的 `<h1 className="text-lg …">`),但壳只管
 * 用了它的页面。2026-10-01 扫 `app/` + `src/components/` 的字面 `<h1>`:壳外还有
 * 七处,用了 13 / 15 / 20 / 20→28 四种档 —— `PermissionDenied` 的拒绝页标题是
 * 13px `text-sm`,比它所替代的那一页里随便一个面板标题(15px)还小。那一轮把
 * 13 / 15 的三处改成 `text-lg`,并删掉 `not-found` 上 `text-lg` 旁边空操作的
 * `font-semibold`(同一个 600,和 `<h2>` 那条 `text-md font-semibold` 是同一个论证)。
 *
 * 壳自己的 `<h1>`(第三十批「卷宗」的页头 `PageHead`)是两档:门页 `text-head` 24/32、卷宗页 `text-dossier`
 * 32/40,下面单独登记,大号文字由 `plaqueTitleStaysLargeText.test.ts` 管。(此前的匾题字 `Plaque` 的 `<Title>`
 * 按实测宽度降档,随身份带一起撤掉。)
 *
 * 不在这里管的一种 `<h1>`,有别的东西在管:
 *   - `app/global-error.tsx`:它**替换掉根 layout**,`globals.css` 不保证加载,
 *     所以只能用行内 `style`。这里单独断言它写的是 `1.25rem`(= 20px,与 `text-lg`
 *     同值),而不是放它走 —— 否则那一处就是一个没有任何东西看着的标题。
 */
/**
 * 封面标题:首页 hero,`text-xl md:text-display-lg`(手机 28、md 起 56)。
 * 原本是一条等决定的豁免;2026-10-01 用户拍板保留 28px,于是从豁免升成正式角色。
 * 2026-10-03 A10 落地页改版:Design 画 88,不在字级表里;用户定取表内最大一档 display-lg 56。
 * 它只许出现在落地页(`src/components/landing/Landing.tsx`),而且必须真的出现 —— 一个从没被看到的角色是一条空守卫。
 */
const H1_COVER = { file: "src/components/landing/Landing.tsx", steps: "text-xl md:text-display-lg" };
/**
 * 登录标题:「登录」font-title 28/36(A9 §二,Design 2026-10-03)。登录页此前的 `<h1>` 是匾题字
 * (40,上面那条豁免管它);A9 撤掉了那条墨色宽带,`<h1>` 落到表单标题上,字号照稿是 28。
 * 同样只许在那一个文件、必须真的出现一次。
 * 登录第二步 `/login/verify`(A12:标题「两步验证」font-title 28/36)沿用同一档,同一规则。
 */
/**
 * 总簿的标题(Design 第三十批第 2 步):卷宗页那一档 `text-dossier` 32/40,但不在壳的 `PageHead` 里 ——
 * 总簿是中性皮(品牌金顶线、天平水印,`data-skin="neutral"`),`PageHead` 的顶线与水印跟着此刻的殿走。
 * 与登录、封面同一个写法:只许在这一个文件、必须真的出现一次。
 */
const H1_ZONGBU = { file: "src/components/desk/Zongbu.tsx", steps: "text-dossier" };
// The officer e-mail reset pages sit in the same LoginShell and take the login title step.
const H1_LOGIN = {
  files: [
    "app/(auth)/login/page.tsx",
    "app/(auth)/login/verify/page.tsx",
    "app/(auth)/forgot-password/page.tsx",
    "app/(auth)/reset-password/page.tsx",
    "app/(auth)/verify-email/page.tsx",
    "app/(auth)/accept-invite/page.tsx",
  ],
  steps: "text-xl",
};

describe("页面标题 <h1>", () => {
  it("pins every literal <h1> outside the shell to the page-title step, text-lg", () => {
    const files = ["app", path.join("src", "components")].flatMap((root) =>
      collectTsx(path.join(FRONTEND, root), () => true)
    );
    expect(files.length).toBeGreaterThan(100);

    const found: { file: string; line: number; tag: string; steps: string[] }[] = [];
    for (const file of files) {
      const src = blankComments(readFileSync(file, "utf8"));
      const re = /<h1\b[\s\S]*?>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        found.push({
          file: path.relative(FRONTEND, file).split(path.sep).join("/"),
          line: lineAt(src, m.index),
          tag: m[0],
          steps: [
            ...new Set(m[0].match(/(?<![\w-])(?:[a-z]+:)?text-(?:2xs|xs|sm|md|lg|xl|display-lg|display|head|dossier)(?![\w-])/g) ?? []),
          ],
        });
      }
    }
    // 下限:读到零个会让下面的循环一条都不跑而照样绿。2026-10-01 起是六处(第三十批起壳里是两处:门页、卷宗页):壳、首页封面、
    // 语料、审判台、global-error,加 `PageError.tsx` 的 `StatusCard` —— 403 / 404 / 500
    // 共用那一块卡,于是 not-found / PermissionDenied /
    // welcome/error(2026-12-28 已删)各自的字面 `<h1>` 合进了它那一处(此前是七处)。
    expect(found.length).toBeGreaterThanOrEqual(6);
    expect(found.some((h) => h.file === "src/components/ui/PageError.tsx")).toBe(true);
    expect(found.some((h) => h.file === "src/components/ui/PageShell.tsx")).toBe(true);

    const offenders: string[] = [];
    const shellSteps: string[] = [];
    let coverSeen = 0;
    let zongbuSeen = 0;
    const loginSeen = new Set<string>();
    for (const h of found) {
      if (h.file === "app/global-error.tsx") {
        if (!/fontSize:\s*"1\.25rem"/.test(h.tag)) {
          offenders.push(`${h.file}:${h.line}  global-error's inline fontSize must stay "1.25rem" (= text-lg's 20px)`);
        }
        continue;
      }
      if (!/(?<![\w-])font-title(?![\w-])/.test(h.tag)) {
        offenders.push(`${h.file}:${h.line}  a page title is set in font-title (Noto Serif SC 600)`);
      }
      if (h.steps.join(" ") === H1_COVER.steps) {
        if (h.file === H1_COVER.file) coverSeen += 1;
        else offenders.push(`${h.file}:${h.line}  the cover title (text-xl md:text-display-lg) belongs to ${H1_COVER.file} only`);
        continue;
      }
      // 第三十批「卷宗」:壳的页头(`PageHead`)有两档 —— 门页 text-head 24/32、卷宗页 text-dossier 32/40;
      // 这两档只给壳,壳也只用这两档。
      if (h.file === "src/components/ui/PageShell.tsx") {
        shellSteps.push(h.steps.join(" "));
        continue;
      }
      if (h.file === H1_ZONGBU.file) {
        zongbuSeen += 1;
        if (h.steps.join(" ") !== H1_ZONGBU.steps) offenders.push(`${h.file}:${h.line}  the 总簿 title is ${H1_ZONGBU.steps} (32/40)`);
        continue;
      }
      if (h.steps.some((st) => st === "text-head" || st === "text-dossier")) {
        offenders.push(`${h.file}:${h.line}  text-head / text-dossier belong to the shell's page head only`);
        continue;
      }
      if (H1_LOGIN.files.includes(h.file)) {
        loginSeen.add(h.file);
        if (h.steps.join(" ") !== H1_LOGIN.steps) offenders.push(`${h.file}:${h.line}  the login title is ${H1_LOGIN.steps} (A9: 28/36)`);
        continue;
      }
      let why: string | null = null;
      if (h.steps.length !== 1 || h.steps[0] !== "text-lg") {
        why = `uses ${h.steps.join(", ") || "no type step"} — a page title is text-lg`;
      } else if (/\bfont-semibold\b/.test(h.tag)) {
        why = `font-semibold beside text-lg is a no-op — --text-lg--font-weight is already 600`;
      }
      if (why) offenders.push(`${h.file}:${h.line}  ${why}`);
    }

    expect(coverSeen).toBe(1);
    expect(zongbuSeen).toBe(1);
    expect(loginSeen.size).toBe(H1_LOGIN.files.length);
    expect(shellSteps.sort()).toEqual(["text-dossier", "text-head"]);
    if (offenders.length > 0) {
      throw new Error(
        `<h1> outside the shell is the page title and has one step: text-lg (20px / 600). The shell's page head ` +
          `has its own two (text-head / text-dossier), guarded by plaqueTitleStaysLargeText.\n\n` + offenders.join("\n")
      );
    }
    expect(offenders).toEqual([]);
  });
});
