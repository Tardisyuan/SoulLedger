/**
 * 五门(Design 第三十批 第 4 步,用户 2026-11-13 拍板):审 案卷 · 册 名册 · 律 律令 · 司 殿司 · 人 人间。
 * 「我」不是门,是门栏底部的头像(窄屏、官员 App 是底栏最后一格)。
 *
 * 门的定义只有这一份(用户 2026-11-13,Q8):Web(`frontend/src/lib/doors.ts` → `DoorRail` / `DoorTabs`)
 * 与官员 App 的底栏(`mobile-officer/src/kit.tsx` 的 `TabBar` / `PageSwitch`)读同一份。纯数据加纯函数:
 *
 * 1. **角色看到哪几门**(`ROLE_DOORS`):门是固定的,按角色给,没有的门不出现(不画灰)。
 *    与 Design 表的不同(用户决定):守卫只有「册」—— 待发勾魂牒在册里(`alt`)。
 *    认不出的角色(管理员新建的)按菜单推:它看得到哪一门里的页,就有哪一门。
 * 2. **Web 的旧页落到哪一门**(`PAGES`,Design 第 3 节的对照表):每一页一个门、一个分节;门内的二级导航(`doorTabs`)
 *    就是这张表里、该门、**该用户菜单里有的**页 —— 菜单管理照旧决定一个角色在门内看到哪几页,只是不再决定门本身。
 *    不是菜单项的几页(案卷台、总簿、分诊)按自己的读码给(`gate`)。
 *    旧网址一个不改:对照表里的页都还在原地,只是换了门(哪一页被并进卷宗、总簿,等那一页做好再跳转)。
 * 3. **官员 App 的页落到哪一门**(`OFFICER_APP_DOORS`):同样的门、同样的顺序,只画有页的门。
 *
 * 留在各端的:点门去哪个网址、进站第一页(Web 的路由,`frontend/src/lib/doors.ts`);App 每页要哪几个权限码、
 * 底栏怎么画(`kit.tsx`)。
 */

export type DoorId = "desk" | "register" | "statutes" | "office" | "mortal";

/** 门栏上的顺序。 */
export const DOOR_ORDER: readonly DoorId[] = ["desk", "register", "statutes", "office", "mortal"];

/** 中文门上的字:Web 门栏的键(`caseDesk.rail.<key>_glyph`,沿用第 2 步的键)。门名不在这里,在 `DOOR_NAV_KEY`。 */
export const DOOR_RAIL_KEY: Readonly<Record<DoorId, string>> = {
  desk: "desk",
  register: "souls",
  statutes: "corpus",
  office: "hall",
  mortal: "moderation",
};

/**
 * 门名的键(第三十八批):`nav.doors.<key>.label`(门格下的词、面包屑、正文里提到门)与 `.title`(悬停提示)。
 * 「我」不是门,也有一格。册在这里叫 `roll`,与官员 App 的 `officer_app.doors.roll` 同名。
 */
export type DoorNavKey = "desk" | "roll" | "statutes" | "office" | "mortal" | "me";
export const DOOR_NAV_KEY: Readonly<Record<DoorId, DoorNavKey>> = {
  desk: "desk",
  register: "roll",
  statutes: "statutes",
  office: "office",
  mortal: "mortal",
};

/**
 * 英文与 egy 门格上的图标(第三十八批;第三十批第 4 步那一套):viewBox 24,线条(`fill: none`、`stroke: currentColor`、
 * 圆头圆角),描边由各端定(常态 1.6、选中 1.8;头像 1.7)。只看轮廓也分得开:两张叠起的卷宗、带书签的册、
 * 两头卷起的律卷、带柱的殿、两个对话框、一个人。中文不画图标,写门上的字。每门一组 `<path d>`,Web 与 App 各自画。
 */
export const DOOR_ICON: Readonly<Record<DoorNavKey, readonly string[]>> = {
  desk: ["M4 7h11l2 2v10H4z", "M7 4h11l2 2v10", "M7.5 12h6M7.5 15h4"],
  roll: ["M5 4h11a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2z", "M5 18a2 2 0 0 1 2-2h11", "M13 4v7l-2-1.5L9 11V4"],
  statutes: ["M7 5h10v14H7z", "M7 5a2 2 0 1 0-4 0v1h4M17 19a2 2 0 1 0 4 0v-1h-4", "M10 9h4M10 12h4M10 15h2"],
  office: ["M3 9l9-5 9 5", "M5 9h14M6 9v9M10 9v9M14 9v9M18 9v9M4 20h16"],
  mortal: ["M4 6h12v8H9l-4 3v-3H4z", "M16 9h4v7h-1v3l-3-3h-4v-2"],
  me: ["M15.5 9a3.5 3.5 0 1 1-7 0a3.5 3.5 0 1 1 7 0", "M5 20c1-4 4-6 7-6s6 2 7 6"],
};

export const ROLE_DOORS: Readonly<Record<string, readonly DoorId[]>> = {
  SYSTEM_ADMIN: ["desk", "register", "statutes", "office", "mortal"],
  ADMIN: ["desk", "register", "statutes", "office", "mortal"],
  JUDGE: ["desk", "register", "statutes"],
  GUARDIAN: ["register"],
  VIEWER: ["register", "statutes"],
  MODERATOR: ["mortal"],
};

/** 不是菜单项、按读码给的页。`admin` = 只给管理员(总簿)。 */
export type Gate = { permission: string } | "admin";

export type DoorPage = {
  path: string;
  door: DoorId;
  /** 门内的分节(`doors.section.*`);同一节的页挨着画,节与节之间一道细线。 */
  section: string;
  /** 主门不在这个人的门里、而这一门在时,落到这一门(守卫的待发勾魂牒、调拨)。 */
  alt?: DoorId;
  /** 不是菜单项:按这个给,不看菜单。 */
  gate?: Gate;
  /** 不是菜单项的页的标签键。菜单项的标签取菜单自己的(`menuGlossParts`)。 */
  labelKey?: string;
  /** 借住在 `alt` 门里时的标签键(同一份数据的另一面,如律里只读的「冥界图」)。 */
  altLabelKey?: string;
  /**
   * 这一页已经是那一页里的一个标签:看得见那一页的人,门内导航不再单列它(2026-12-28,「在线会话」在审计日志里)。
   * 只持这一页的码、进不去那一页的人,门里仍有它。
   */
  tabOf?: string;
  /** 只有地府有这一页(同 Web 菜单的 `hideOutsideDiyu`):别的文明的殿不摆。 */
  diyu?: true;
};

/**
 * Design 第 3 节的对照表(40 行),按门、按节排;节内顺序就是门内二级导航的顺序。
 * 不在表里的页(个人资料、通知、欢迎、关于)不属于任何门 —— 门栏底部的「我」点亮。
 * 子路由(`/souls/[id]`、`/audit/logins` …)按最长前缀落到表里的页上(`pageOf`)。
 */
export const PAGES: readonly DoorPage[] = [
  // 审 · 案卷台第一页、书信第二页(殿信箱,用户决定);概览数字收进案卷台顶行,旧的仪表盘仍在这里。
  { path: "/desk", door: "desk", section: "desk", gate: { permission: "judgment.read" }, labelKey: "officer_app.desk.title" },
  { path: "/soul-inbox", door: "desk", section: "desk" },
  { path: "/dashboard", door: "desk", section: "desk" },
  // 审 · 来源(案卷台的 chip 也去这几页)。转生申请是第七个来源(用户决定)。
  { path: "/judgment", door: "desk", section: "sources" },
  { path: "/judgment/appeals", door: "desk", section: "sources" },
  { path: "/cross-judgments", door: "desk", section: "sources" },
  { path: "/city-god-cases", door: "desk", section: "sources" },
  // 枉死申诉(2026-11-16):不是菜单项(菜单在后端迁移里),按审核的码名给;只有地府有枉死城。
  { path: "/judgment/wangsi", door: "desk", section: "sources", gate: { permission: "wangsi.execute" }, labelKey: "judgment.wangsi.queue_title", diyu: true },
  { path: "/judgment/capture-due", door: "desk", section: "sources", alt: "register" },
  { path: "/rebirth-applications", door: "desk", section: "sources" },
  // 册 · 名册与卷宗的几页(功过、事件、轮回、受刑)、年报。
  { path: "/souls", door: "register", section: "register" },
  { path: "/ledger", door: "register", section: "register" },
  { path: "/events", door: "register", section: "register" },
  { path: "/disposition", door: "register", section: "register" },
  { path: "/rebirths", door: "register", section: "register" },
  { path: "/sentence-plans", door: "register", section: "register" },
  { path: "/sentence-requests", door: "register", section: "register" },
  { path: "/dashboard/annual", door: "register", section: "register" },
  // 律
  { path: "/corpus", door: "statutes", section: "statutes" },
  { path: "/workflow", door: "statutes", section: "statutes" },
  // 司 · 总簿
  { path: "/desk/overview", door: "office", section: "ledger", gate: "admin", labelKey: "zongbu.title" },
  { path: "/halls", door: "office", section: "ledger" },
  { path: "/admin/stats", door: "office", section: "ledger" },
  // 司 · 殿司
  { path: "/tenants", door: "office", section: "hall" },
  // 界域:管理员在 司 · 殿司 里改;没有「司」的(判官、访客)在「律」里只读,叫「冥界图」(第三十六批 第一节第 4 条:
  // 查一个冥界有哪些站、哪条路怎么走,和查一条律是同一类事)。
  { path: "/realms", door: "office", section: "hall", alt: "statutes", altLabelKey: "overview.map.title" },
  { path: "/actors", door: "office", section: "hall" },
  { path: "/city-gods", door: "office", section: "hall" },
  { path: "/death-sync/tudi-gods", door: "office", section: "hall" },
  { path: "/organizations", door: "office", section: "hall" },
  { path: "/dispatch", door: "office", section: "hall", alt: "register" },
  // 司 · 用户、权限(菜单管理在权限下,用户决定保留)、审计与回收站
  { path: "/users", door: "office", section: "users" },
  { path: "/soul-credentials", door: "office", section: "users" },
  { path: "/permissions", door: "office", section: "permissions" },
  { path: "/menus", door: "office", section: "permissions" },
  { path: "/audit", door: "office", section: "audit" },
  { path: "/audit/sessions", door: "office", section: "audit", tabOf: "/audit" },
  { path: "/recycle-bin", door: "office", section: "audit" },
  // 司 · 系统
  { path: "/death-sync", door: "office", section: "system" },
  { path: "/scheduler", door: "office", section: "system" },
  { path: "/admin/assistant", door: "office", section: "system" },
  // 人间(朋友圈审核员):只给审核员与管理员(第三十六批 第一节第 4 条);判官直接打开朋友圈,页面回 403(`app/social/layout.tsx`)。
  { path: "/moderation", door: "mortal", section: "mortal" },
  { path: "/social", door: "mortal", section: "mortal" },
  { path: "/social/follows", door: "mortal", section: "mortal" },
];

const under = (pathname: string, path: string) => pathname === path || pathname.startsWith(path + "/");

/** 这条网址落在表里哪一页上(最长前缀)。 */
export function pageOf(pathname: string): DoorPage | null {
  let best: DoorPage | null = null;
  for (const page of PAGES) if (under(pathname, page.path) && (!best || page.path.length > best.path.length)) best = page;
  return best;
}

/** 这一页在这个人的门里落在哪一门:主门在就是主门,不在而 `alt` 在就是 `alt`,都不在是 null。 */
export function doorFor(page: DoorPage, doors: readonly DoorId[]): DoorId | null {
  if (doors.includes(page.door)) return page.door;
  return page.alt && doors.includes(page.alt) ? page.alt : null;
}

export type Viewer = {
  role?: string;
  extraRoles?: readonly string[];
  isAdmin: boolean;
  hasPermission: (codename: string) => boolean;
  /** 这个人菜单里的页(摊平,`visible=false` 的已去掉)。 */
  menuPaths: ReadonlySet<string>;
  /** 所在殿的文明;没有(系统管理员)时不按文明收。 */
  civilization?: string;
};

/** 这个人能看见表里这一页吗:菜单项看菜单,不是菜单项的看它自己的读码。 */
export function canSee(page: DoorPage, v: Viewer): boolean {
  if (page.diyu && v.civilization && v.civilization !== "CHINESE") return false;
  if (page.tabOf && v.menuPaths.has(page.tabOf)) return false;
  if (page.gate === "admin") return v.isAdmin;
  if (page.gate) return v.hasPermission(page.gate.permission);
  return v.menuPaths.has(page.path);
}

/** 门栏上的门,按 `DOOR_ORDER`。角色(含兼任的)认得就按表;一个都认不得,按菜单推。 */
export function doorsFor(v: Viewer): DoorId[] {
  const roles = [v.role, ...(v.extraRoles ?? [])].filter((r): r is string => !!r && r in ROLE_DOORS);
  const held = new Set<DoorId>(
    roles.length
      ? roles.flatMap((r) => ROLE_DOORS[r])
      : PAGES.filter((p) => canSee(p, v)).map((p) => p.door),
  );
  return DOOR_ORDER.filter((d) => held.has(d));
}

/** 门内的二级导航:落在这一门、这个人看得见的页,按表的顺序;借住进来的(`alt`)排在这一门自己的页后面。 */
export function doorTabs(door: DoorId, v: Viewer, doors: readonly DoorId[] = doorsFor(v)): DoorPage[] {
  const here = PAGES.filter((p) => doorFor(p, doors) === door && canSee(p, v));
  const own = here.filter((p) => p.door === door);
  // 借住的页不带原门的节名(守卫的「册」里不该出现「来源」),并进这一门最后一节。
  const lastSection = own[own.length - 1]?.section ?? door;
  return [...own, ...here.filter((p) => p.door !== door).map((p) => ({ ...p, section: lastSection }))];
}

/**
 * 官员 App 的页(`mobile-officer`):案卷台 `queue`、待办 `todo`、查询 `search`、我的 `me`、通知 `notices`。
 * 页的键不改:链接、推送、「问一问」都用它们。
 */
export type OfficerPage = "todo" | "queue" | "search" | "notices" | "me";
/** App 里门的键:语言包(`officer_app.doors.<key>.glyph` / `.label`)与 testID(`door-<key>`)。册在 App 里叫 `roll`。 */
export type OfficerDoorKey = "desk" | "roll" | "me";

/**
 * 官员 App 画哪几门、每门哪几页(第一页是点门去的那页)。与 Web 的不同都写在这张表里,不另起一套:
 * - 律 `null`:App 里没有律令的页(律条在案卷台上读)。
 * - 司、人间 `null`:殿司的管理页与朋友圈审核只在 Web。
 * - App 不按 `ROLE_DOORS` 给门,按权限码给页(`kit.tsx` 的 `TAB_CODES`):一门里有一页看得见就画这一门,
 *   所以守卫 / 访客(有 `soul.read`)有「册」,和 Web 一样;没有画灰的门。
 */
export const OFFICER_APP_DOORS: Readonly<Record<DoorId, { key: OfficerDoorKey; pages: readonly OfficerPage[] } | null>> = {
  desk: { key: "desk", pages: ["queue", "todo"] },
  register: { key: "roll", pages: ["search"] },
  statutes: null,
  office: null,
  mortal: null,
};
/** 底栏最后一格「我」(不是门):我的 + 通知,未读的点画在这一格上。人人都有。 */
export const OFFICER_APP_ME: { key: OfficerDoorKey; pages: readonly OfficerPage[] } = { key: "me", pages: ["me", "notices"] };

/** 官员 App 的底栏:有页的门按 `DOOR_ORDER`,再加「我」。 */
export const officerDoors = (): { key: OfficerDoorKey; pages: readonly OfficerPage[] }[] => [
  ...DOOR_ORDER.flatMap((d) => OFFICER_APP_DOORS[d] ?? []),
  OFFICER_APP_ME,
];
