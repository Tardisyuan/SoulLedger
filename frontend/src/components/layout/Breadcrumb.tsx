"use client";

import { Suspense } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { useI18n } from "@/src/contexts/I18nContext";
import { FROM_PARAM, sourceFrom } from "@/src/lib/backSource";
import { isDirectory, type SidebarMenu } from "@/src/hooks/useSidebarMenus";
import { menuGlossParts } from "@/src/lib/menuI18n";
import { useHallCivilization } from "@/src/components/plaque/useHall";
import { DOORS, PAGES, pageOf, type DoorId } from "@/src/lib/doors";

/**
 * 页头里那一条面包屑。原先长在 AppLayout.tsx 里，随文件一起越过 500 行的上限
 * 之后搬到这里；代码逐字未改。
 */
/** 形如 42 或 uuid 的路径段，面包屑里显示为「详情」而不是原始 id。 */
/** Routes named by their full path; the audit sub-pages take their tab's name (2026-10-17). */
const PATH_LABELS: Record<string, string> = {
  "/audit/logins": "audit.tabs.logins",
  "/audit/sessions": "audit.tabs.sessions",
  "/audit/permissions": "audit.tabs.permissions",
  "/audit/stats": "audit.tabs.stats",
  "/events": "nav.soul_events",
  "/sentence-plans": "breadcrumb.menu.sentence_plans",
  "/rebirths": "rebirths.title",
  "/death-sync/api-keys": "death_sync.api_keys.title",
  "/death-sync/webhooks": "death_sync.webhooks.title",
  "/about/system": "about.system_title",
};

const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-)/i;

/**
 * 在菜单树里找出与当前路径最匹配的一条链路（从分组到叶子）。
 * 取 path 最长的匹配项，这样 /social/follows 命中「关注」而不是「动态」。
 */
function matchTrail(items: SidebarMenu[], pathname: string): SidebarMenu[] {
  let best: SidebarMenu[] = [];
  let bestLen = -1;

  const walk = (nodes: SidebarMenu[], trail: SidebarMenu[]) => {
    for (const node of nodes) {
      const next = [...trail, node];
      const p = node.path;
      if (p && (pathname === p || pathname.startsWith(p + "/"))) {
        if (p.length > bestLen) {
          best = next;
          bestLen = p.length;
        }
      }
      const kids = node.children as SidebarMenu[] | undefined;
      if (kids?.length) walk(kids, next);
    }
  };

  walk(items, []);
  return best;
}

/**
 * 有子页面、自己却没有 page.tsx 的路径前缀。面包屑按路径段补出的中间层默认是
 * 链接,而这几个前缀没有页面:/admin/stats 上那段「admin」指向 /admin,Next
 * 预取 `/admin?_rsc=…` 得到 404。它们照样显示,只是不给链接。
 *
 * `AppLayout.test.tsx` 从 app/ 目录推导同一个集合并断言相等 —— 新增一个无页
 * 的中间层而不登记在这里,那条测试会红。
 */
export const PAGELESS_PREFIXES: ReadonlySet<string> = new Set(["/admin", "/social/profile"]);
const linkable = (href: string) => (PAGELESS_PREFIXES.has(href) ? undefined : href);

// 面包屑段落的中文原名旁边配的译名（见 src/lib/menuI18n.ts 里的解释：菜单名
// 是数据库自由文本，没有 i18n 字段，导航本身永远保持中文原文；面包屑和页面
// H1 是仅有的两处例外，补一个"译名 中文原名"的对照）。
export type Crumb = { label: string; gloss?: string; href?: string };

/** 当前路由的面包屑各段。面包屑画全部;末段与页面 `<h1>` 相同时 `Breadcrumb` 省掉它(第三十批)。 */
export function useBreadcrumbs(menus: SidebarMenu[], door?: DoorId | null): Crumb[] {
  const pathname = usePathname();
  const { t, locale } = useI18n();
  const hallCiv = useHallCivilization();

  // t() 找不到 key 时会原样返回 key，这里补一个真正的兜底。
  const label = (key: string, fallback: string) => {
    const value = t(key);
    return value === key ? fallback : value;
  };

  // 路由段先查 breadcrumb.<段>，再查侧栏同名菜单项 breadcrumb.menu.<段>（- 换 _），
  // 最后才落回原始段：菜单树没加载或没收录该路由时（/judgment/<id> 的首段），
  // 此前显示的是英文原文 "judgment"。
  // A path whose last segment means something else alone (`/audit/permissions` is not the
  // /permissions page) or that already has its own name elsewhere is looked up by its full path first.
  const segmentLabel = (segment: string, path: string) =>
    ID_SEGMENT.test(segment)
      ? label("breadcrumb.detail", "详情")
      : PATH_LABELS[path]
        ? t(PATH_LABELS[path])
        : label(`breadcrumb.${segment}`, label(`breadcrumb.menu.${segment.replace(/-/g, "_")}`, segment));

  // 不是菜单项的门内页(案卷台、枉死申诉、总簿)按门写:门 › 门的首页 › 这一页(Design 第三十六批 第一节第 2 条)。菜单树里它们只能借住到前缀的菜单项下。
  // 门在中文里写门上的字(审),别的语言写门名(Cases,`nav.doors.*.label`;第三十八批:文字里提到门写门名,不画图标)。
  const gated = pageOf(pathname);
  if (gated?.gate && gated.labelKey && gated.path === pathname) {
    const door = DOORS[gated.door];
    const home = PAGES.find((p) => p.path === door.home);
    const doorCrumb: Crumb = { label: t(locale === "zh-Hans" ? `caseDesk.rail.${door.key}_glyph` : `nav.doors.${door.nav}.label`) };
    const homeCrumb: Crumb[] = home?.labelKey && home.path !== pathname ? [{ label: t(home.labelKey), href: home.path }] : [];
    return [doorCrumb, ...homeCrumb, { label: t(gated.labelKey) }];
  }

  const trail = matchTrail(menus, pathname);
  const crumbs: Crumb[] = [];

  if (trail.length > 0) {
    for (const node of trail) {
      // 借住在别的门里的页用它在那扇门里的名字(界域在「律」里叫「冥界图」),与门内标签、标题同一个。
      const alt = node.path === gated?.path && door && gated.door !== door ? gated.altLabelKey : undefined;
      const { primary, gloss } = alt ? { primary: t(alt), gloss: undefined } : menuGlossParts(node, locale, t, hallCiv);
      crumbs.push({
        // 分组目录没有页面，不给链接
        label: primary,
        gloss,
        href: isDirectory(node) ? undefined : node.path,
      });
    }
    // 菜单里没有登记的更深层路由（/menus/buttons、/dispatch/propose、
    // /souls/<id> …）按剩余的路径段补上，避免"进去了看不出自己在哪"。
    const matched = trail[trail.length - 1];
    if (matched.path && pathname !== matched.path) {
      const rest = pathname.slice(matched.path.length).split("/").filter(Boolean);
      rest.forEach((segment, i) => {
        crumbs.push({
          label: segmentLabel(segment, `${matched.path}/${rest.slice(0, i + 1).join("/")}`),
          href:
            i < rest.length - 1
              ? linkable(`${matched.path}/${rest.slice(0, i + 1).join("/")}`)
              : undefined,
        });
      });
    }
  } else {
    // 菜单树里完全没有的路径（例如已移出侧边栏的 /profile、/notifications）
    pathname
      .split("/")
      .filter(Boolean)
      .forEach((segment, i, all) => {
        crumbs.push({
          label: segmentLabel(segment, `/${all.slice(0, i + 1).join("/")}`),
          href: i < all.length - 1 ? linkable(`/${all.slice(0, i + 1).join("/")}`) : undefined,
        });
      });
  }

  return crumbs;
}

/**
 * 面包屑前的返回键(v3 `breadcrumbs > button`):回到来源,不走浏览器历史。来源是链接上显式写的
 * `?from=`(见 src/lib/backSource.ts);没写就是面包屑里最近一段有页面的上级。两样都没有
 * (顶层页)就不画。`useSearchParams` 要一个 Suspense 边界,否则整站的静态渲染都会退出 ——
 * 所以它单独成一个组件,包在 Breadcrumb 里的 Suspense 中。
 */
function BackToSource({ crumbs, label }: { crumbs: Crumb[]; label: string }) {
  const from = sourceFrom(useSearchParams()?.get(FROM_PARAM));
  const parent = crumbs.slice(0, -1).reverse().find((c) => c.href)?.href;
  const href = from ?? parent;
  if (!href) return null;
  return (
    <Link
      href={href}
      aria-label={label}
      title={label}
      data-testid="breadcrumb-back"
      className="grid size-11 shrink-0 place-items-center text-[oklch(var(--color-ink-muted))] hover:text-[oklch(var(--color-ink))]"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
    </Link>
  );
}

/**
 * `heading`:页面此刻的 `<h1>` 文字(PageShell 经 AppLayout 报上来)。末段与它相同时不画末段 —— 第三十批
 * 「卷宗」只有一个标题,同一句话不在工具条上再说一遍(Design v4 第三十批第一节第 1 条)。返回键仍按全部各段找上级。
 */
export function Breadcrumb({ menus, heading, door }: { menus: SidebarMenu[]; heading?: string | null; /** 这一页此刻落在哪扇门里(`useDoorPages`)。 */ door?: DoorId | null }) {
  const { t } = useI18n();
  const all = useBreadcrumbs(menus, door);
  const crumbs = heading && all.length > 1 && all[all.length - 1].label === heading ? all.slice(0, -1) : all;
  // 末段因为与标题相同而没画时,剩下的最后一段是上级:照旧是链接,不标成当前页(枉死申诉曾把「案卷台」标成当前页,用户 2026-12-31)。
  const cut = crumbs.length < all.length;
  const label = (key: string, fallback: string) => {
    const value = t(key);
    return value === key ? fallback : value;
  };
  if (crumbs.length === 0) return <div className="flex-1" />;

  return (
    <nav
      aria-label={label("breadcrumb.aria_label", "面包屑导航")}
      className="flex flex-1 min-w-0 items-center"
    >
      <Suspense fallback={null}>
        <BackToSource crumbs={all} label={label("breadcrumb.back", "返回")} />
      </Suspense>
      {/* 规范 v3「工具条 · 面包屑」:界面字 12、斜杠分隔、间距 8;上级 ink-muted(链接悬停
          ink 加下划线),当前页 ink、不可点(aria-current),放不下就截断。不再有首页图标 ——
          导航第一项就是概览。v2 住在匾上时一律 onMain;搬到中性工具条后回到 ink 系列。 */}
      <ol className="flex items-center gap-2 text-xs min-w-0 overflow-hidden text-[oklch(var(--color-ink-muted))]">
        {crumbs.map((crumb, i) => {
          const isLast = i === crumbs.length - 1;
          return (
            /* Below sm only the current page: three crumbs in ~150px read 「灵… / 灵 / i」(2026-11-08, 375px); the back
               arrow beside them is the way up. */
            <li key={`${crumb.label}-${i}`} className={`flex items-center gap-1 min-w-0 ${isLast ? "" : "max-sm:hidden"}`}>
              {i > 0 ? (
                <span aria-hidden="true" className="shrink-0 max-sm:hidden">
                  /
                </span>
              ) : null}
              {crumb.href && (cut || !isLast) ? (
                <Link
                  href={crumb.href}
                  prefetch={true}
                  /* `title`,和站内其余 15 处承载数据的截断同一个理由。
                   *
                   * 这两处是 **393px 下唯一真正会溢出的截断** —— 2026-09-05 在
                   * mobile-chrome 上逐元素量过 `scrollWidth > clientWidth`,
                   * 八条路由里只有面包屑的两段命中(80>55 / 63>55),那 15 处数据值
                   * 一处都没有(移动端是单列,容器相对内容反而更宽)。
                   *
                   * 它们也是 `truncatedValuesAreRecoverable.test.ts` **看不见**的
                   * 两处:那条规则按行匹配,而它自己的表头写明了代价 ——「跨行写开的
                   * 元素这条规则看不见」。这里就是那个代价的实例。 */
                  title={crumb.label}
                  className="truncate pointer-coarse:leading-11 underline-offset-2 hover:text-[oklch(var(--color-ink))] hover:underline"
                >
                  {crumb.label}
                  {crumb.gloss && (
                    <span className="ml-1">{crumb.gloss}</span>
                  )}
                </Link>
              ) : (
                <span
                  title={crumb.label}
                  className={`truncate ${isLast && !cut ? "text-[oklch(var(--color-ink))]" : ""}`}
                  aria-current={isLast && !cut ? "page" : undefined}
                >
                  {crumb.label}
                  {crumb.gloss && (
                    <span className="ml-1 font-normal">{crumb.gloss}</span>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
