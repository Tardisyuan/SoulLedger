import type { UserFilters } from "./api/index";

export const userKeys = {
  all: ["users"] as const,
  list: (params?: UserFilters) => [...userKeys.all, "list", params] as const,
  detail: (id: string) => [...userKeys.all, "detail", id] as const,
};

export const soulKeys = {
  all: ["souls"] as const,
  list: (params?: Record<string, string | number | undefined>) => [...soulKeys.all, "list", params] as const,
  detail: (id: string) => [...soulKeys.all, "detail", id] as const,
  ledger: (id: string) => [...soulKeys.all, "ledger", id] as const,
  /** 行程. Under `souls` so a state change that invalidates the soul refreshes its route. */
  path: (id: string) => [...soulKeys.all, "path", id] as const,
  /** 勾魂牒(只地府)。Under `souls` for the same reason: a hand-over changes the soul. */
  capture: (id: string) => [...soulKeys.all, "capture", id] as const,
  /** 待发勾魂牒(`capture-warrants/due/`,全殿):发牒或登记死亡都会让一行离开,所以也在 `souls` 下。 */
  captureDue: () => [...soulKeys.all, "capture-due"] as const,
  /** 全殿某个状态的牒,一页。 */
  captureByStatus: (status: string, page: number) => [...soulKeys.all, "capture-by-status", status, page] as const,
  /** 继承(功德 / 业力从前世带来的部分)。 */
  inheritance: (id: string) => [...soulKeys.all, "inheritance", id] as const,
  /** 一个灵魂的转生记录,第一页的整页响应(带 count)。灵魂页与审判详情共用;要数组的一边用 `select`。 */
  reincarnationTimeline: (id: string) => [...soulKeys.all, "reincarnations", "timeline", id] as const,
};

/**
 * 界域。一个请求一把键:不分文明的全表与按文明的表各一把,用的人共用缓存(此前同一个
 * `GET /realms/` 挂在三把键下,各取一次)。在押人数(`occupancy`)另在 `realms` 下,改容量时一起失效。
 */
export const realmKeys = {
  all: ["realms"] as const,
  list: (civilization?: string) => [...realmKeys.all, "list", civilization ?? "all"] as const,
  occupancy: () => [...realmKeys.all, "occupancy"] as const,
};

/**
 * 殿(租户)。新建、停用、改设置都失效 `all`,名单、分页表、概况、MFA 角色都在它下面。
 */
export const tenantKeys = {
  all: ["tenants"] as const,
  /** 全部殿(取遍所有分页):下拉、筛选、殿名对照表共用这一份。 */
  names: ["tenants", "names"] as const,
  page: (page: number) => ["tenants", "list", page] as const,
  overview: ["tenants", "overview"] as const,
  setupGaps: ["tenants", "setup-gaps"] as const,
  mfaRoles: (code: string) => ["tenants", code, "mfa-roles"] as const,
};

/** 机构:机构页、用户弹层、用户页筛选、数据范围共用一份(取遍所有分页)。 */
export const organizationKeys = {
  all: ["organizations"] as const,
};

/** 联审。 */
export const crossJudgmentKeys = {
  all: ["cross-judgments"] as const,
  list: (page: number, params: Record<string, string>) => ["cross-judgments", page, params] as const,
  detail: (id: string) => ["cross-judgments", "detail", id] as const,
  seatableActors: (id: string, tenantCode: string, role: string) =>
    ["cross-judgments", "seatable-actors", id, tenantCode, role] as const,
};

/** 仪表盘的待办条。选站之后失效 `all`。 */
export const todoKeys = {
  all: ["dashboard", "todo"] as const,
  item: (name: string) => ["dashboard", "todo", name] as const,
};

/**
 * The global recycle bin. Same literal `app/recycle-bin/page.tsx` has always
 * used for its list query (`["recycle-bin"]`), so invalidating this reaches it
 * without touching the page.
 */
export const recycleBinKeys = {
  all: ["recycle-bin"] as const,
};

/**
 * Dispatch records. `["dispatch", …]` is the literal the dispatch pages already
 * key their lists and detail on (`app/dispatch/**`), so an invalidate of `all`
 * reaches them unchanged.
 */
export const dispatchKeys = {
  all: ["dispatch"] as const,
  detail: (id: string) => [...dispatchKeys.all, "detail", id] as const,
  targetHalls: () => [...dispatchKeys.all, "target-halls"] as const,
  realmOptions: (targetTenantCode: string) => [...dispatchKeys.all, "realm-options", targetTenantCode] as const,
};

/** Death-sync registrations and summary (`app/death-sync/page.tsx` keys under `["death-sync", …]`). */
export const deathSyncKeys = {
  all: ["death-sync"] as const,
};

export const judgmentKeys = {
  all: ["judgments"] as const,
  list: (params?: Record<string, string>) => [...judgmentKeys.all, "list", params] as const,
  detail: (id: string) => [...judgmentKeys.all, "detail", id] as const,
  /**
   * The triage cursor. The skip list is part of the key on purpose: skipping
   * an item *is* the query changing, so TanStack refetches the head of the
   * queue with no imperative invalidate, and undo — which removes an id from
   * that list — walks straight back to a cached response.
   */
  queue: (skip: string[], at?: string) => [...judgmentKeys.all, "queue", { skip, at: at ?? null }] as const,
  /** 概览的数(`hall-stats/`);`civilization` 给了就是那一文明的(总簿分栏)。Under `all`: a conclusion's invalidate reaches it. */
  hallStats: (civilization?: string) =>
    (civilization ? [...judgmentKeys.all, "hall-stats", { civilization }] : [...judgmentKeys.all, "hall-stats"]) as readonly unknown[],
  /**
   * 「据 · 先例」. Under `judgmentKeys.all` because a verdict landing anywhere
   * in the tenant can change the ranking, and concluding already invalidates
   * that root.
   */
  precedents: (id: string, limit?: number) => [...judgmentKeys.all, "precedents", id, limit ?? null] as const,
  /** 「下一件」 after `after`. Under `all` so a conclusion's invalidate reaches it. */
  after: (after: string, skip: string[] = []) => [...judgmentKeys.all, "after", { after, skip }] as const,
  /** 「上一件」 from `at`. Under `all` so a conclusion's invalidate reaches it. */
  previous: (at: string, skip: string[] = []) => [...judgmentKeys.all, "previous", { at, skip }] as const,
  /** 评议. Under `all`: the realtime layer's invalidate of the root reaches a colleague's new comment. */
  comments: (id: string) => [...judgmentKeys.all, "comments", id] as const,
  /** 案卷附件。Under `all`: a colleague's upload or the case concluding (which locks deletion) reaches it. */
  attachments: (id: string) => [...judgmentKeys.all, "attachments", id] as const,
  negativeConfessions: (id: string) => [...judgmentKeys.all, "negative-confessions", id] as const,
  /** 「戊 · 发落」 options. Under `all`: a conclusion elsewhere changes occupancy. */
  destinations: (id: string, verdict: string, failReason?: string) =>
    [...judgmentKeys.all, "destinations", id, verdict, ...(failReason ? [failReason] : [])] as const,
  /** The four queue groups' sizes. Under `all` so a claim's invalidate reaches it. */
  queueCounts: (params?: { court?: string; search?: string; soul?: string; source?: string; civilization?: string }) =>
    [...judgmentKeys.all, "queue-counts", params ?? null] as const,
  /** 案台一屏(`GET /dossiers/desk/`)。Under `all`: a claim, release or conclusion's invalidate reaches it. */
  desk: (source?: string) => [...judgmentKeys.all, "desk", source ?? null] as const,
  /** 一份卷宗(`GET /dossiers/{id}/`)。Under `all` for the same reason. */
  dossier: (id: string) => [...judgmentKeys.all, "dossier", id] as const,
  /** The court filter's options. Under `all`: a new case in a new court should show up. */
  courts: () => [...judgmentKeys.all, "courts"] as const,
  /** Who the given cases may be reassigned to. Keyed by the ids: the tenant comes from the cases. */
  assignableOfficers: (ids: readonly string[]) => [...judgmentKeys.all, "assignable-officers", [...ids]] as const,
};

/**
 * The corpus. Its own root, not under `judgments`: the text is seeded and never edited, while every claim,
 * release and deferral invalidates `judgmentKeys.all` and used to refetch all nine pages of it. The one field
 * that moves is `citation_count`, so whatever files, withdraws, copies or bins a citation invalidates `all`.
 * `locale` is in the keys because `display_title` / `display_text` come back in the request's language.
 */
export const statuteKeys = {
  all: ["statutes"] as const,
  list: (locale: string, params?: Record<string, string>) => [...statuteKeys.all, "list", locale, params] as const,
  /** Type-ahead hits: an array, where `list` holds a page. */
  search: (locale: string, search: string, civilization = "") =>
    [...statuteKeys.all, "search", locale, civilization, search] as const,
  detail: (locale: string, id: string) => [...statuteKeys.all, "detail", locale, id] as const,
};

/** How long a corpus entry is fresh and kept (`statuteKeys`). */
export const STATUTE_CACHE = { staleTime: 60 * 60_000, gcTime: 2 * 60 * 60_000 } as const;

/**
 * `placeholderData` for a paged list whose last key segment is its filters: keep the last page on screen while the
 * next loads, but only for the same soul -- one soul's rows must never stand in for another's.
 */
export const keepPageOfSoul =
  (soul?: string) =>
  <T>(previous: T | undefined, previousQuery?: { queryKey: readonly unknown[] }): T | undefined =>
    (previousQuery?.queryKey[previousQuery.queryKey.length - 1] as { soul?: string } | undefined)?.soul === soul ? previous : undefined;

/** The gods are seeded; no route writes them. Keys carry the locale: the server localizes `display_name`. */
export const ACTOR_CACHE = { staleTime: 60 * 60_000, gcTime: 2 * 60 * 60_000 } as const;

export const workflowKeys = {
  all: ["workflows"] as const,
  list: (params?: Record<string, string>) => [...workflowKeys.all, "list", params] as const,
  detail: (id: string) => [...workflowKeys.all, "detail", id] as const,
  templates: {
    all: ["workflow-templates"] as const,
    list: (params?: Record<string, string>) => [...workflowKeys.templates.all, "list", params] as const,
    detail: (id: string) => [...workflowKeys.templates.all, "detail", id] as const,
    /** Under `detail(id)`, so a save's `invalidateQueries(all)` refreshes the history too. */
    versions: (id: string) => [...workflowKeys.templates.detail(id), "versions"] as const,
    approverPreview: (id: string, node: string, civilization: string) =>
      [...workflowKeys.templates.detail(id), "approver-preview", node, civilization] as const,
  },
};

export const dispositionKeys = {
  all: ["dispositions"] as const,
  list: (params?: Record<string, string | undefined>) => [...dispositionKeys.all, "list", params] as const,
};

/**
 * Menus are cached under TWO unrelated roots, and that is the whole reason this
 * factory exists.
 *
 * `["menus", …]` is the admin CRUD list on `/menus`. The sidebar is a different
 * request — `menusApi.all()` for ADMIN, `menusApi.list()` for everyone else,
 * normalised into a tree — so it has always had its own entry, and the entry is
 * role-scoped because the two endpoints return different shapes.
 *
 * The two roots share no prefix, so `invalidateQueries({queryKey: ["menus"]})`
 * does not touch the sidebar. Measured 2026-09-06: all three mutations on
 * `/menus` invalidated only `["menus"]`, and `useSidebarMenus` sets
 * `staleTime: 5 * 60 * 1000`, so an admin who added, renamed or deleted a menu
 * saw the old sidebar — and the old breadcrumbs, and the old `MenuGloss`
 * titles, which read the same cache entry — for up to five minutes. `AppLayout`
 * never unmounts, so nothing remounted to paper over it.
 *
 * `invalidateAll` exists so a caller cannot fix one root and forget the other,
 * which is the same failure `notificationKeys.unreadCount` was extracted to
 * prevent. Pinned by `menuCacheRootsAreInvalidatedTogether.test.ts`.
 */
export const menuKeys = {
  all: ["menus"] as const,
  // 兼任角色也进键(rbac-web 待拍板 14):兼了角色、侧栏能看的菜单就变了,只按主角色缓存会让新菜单晚 5 分钟出现。
  sidebar: (role?: string, signedIn?: boolean, extraRoles: readonly string[] = []) =>
    ["menus-sidebar", role, signedIn, [...extraRoles].sort().join(",")] as const,
  /**
   * Both roots a menu write touches. Spread into separate invalidate calls —
   * TanStack matches one key per call, so a single call cannot cover two roots.
   *
   * `buttons` is deliberately NOT here. Buttons are a separate resource
   * with its own page and its own root; `normalizeMenus` keeps only
   * `parent == null` rows, so buttons never enter the sidebar tree and a button
   * write has nothing to invalidate here.
   */
  invalidateAll: [["menus"], ["menus-sidebar"]] as const,
  /** Menu button configuration: the admin page's rows and what every gated button reads. */
  buttons: ["menu-buttons"] as const,
};

export const notificationKeys = {
  all: ["notifications"] as const,
  list: (params?: Record<string, string>) => [...notificationKeys.all, "list", params] as const,
  /**
   * The masthead badge. NOT under `all`: it is a separate endpoint with its own
   * cache entry, and putting it under `["notifications", …]` would make every
   * list invalidation refetch the badge too. It lives here rather than as a
   * literal in two files so the WS handler and the badge cannot drift apart —
   * which is exactly what happened to four other pairs (see eventHandlers.ts).
   */
  unreadCount: ["notifications-unread-count"] as const,
};

/**
 * One root for both resources, because scheduler writes touch both: a manual
 * run adds a TaskRun AND changes the job row's `last_run`; a PATCH or rebuild
 * changes rows whose runs the drawer may be showing. The realtime handler
 * invalidates `all`; `jobs` / `runs.list` are what the reads key under.
 */
export const schedulerKeys = {
  all: ["scheduler"] as const,
  jobs: ["scheduler", "jobs"] as const,
  systemStatus: ["scheduler", "system-status"] as const,
  runs: {
    all: ["scheduler", "runs"] as const,
    list: (params: Record<string, string | number | undefined>) => ["scheduler", "runs", "list", params] as const,
  },
};

/**
 * One root: a reset writes a credential AND changes the account row; a reveal
 * or delivery changes a credential a soul's account card may be summarising.
 *
 * There is deliberately no key for a revealed password. It is never cached.
 */
export const soulAccountKeys = {
  all: ["soul-accounts"] as const,
  chain: (soulId: string) => ["soul-accounts", "chain", soulId] as const,
  credentials: (params: Record<string, string | number | boolean | undefined>) => ["soul-accounts", "credentials", params] as const,
  rebirthApplications: (params: Record<string, string | number | undefined>) =>
    ["soul-accounts", "rebirth-applications", params] as const,
  cooldownShortenings: (params: Record<string, string | number | undefined>) =>
    ["soul-accounts", "cooldown-shortenings", params] as const,
  cooldownShortening: (id: string) => ["soul-accounts", "cooldown-shortening", id] as const,
  cooldownShorteningCounts: ["soul-accounts", "cooldown-shortening-counts"] as const,
};

/**
 * The officer moderation backend. One root: resolving a report can hide a post
 * (content queue), mute its author (mutes) and close sibling reports — every
 * write invalidates the whole tree rather than guessing which lists moved.
 */
export const socialModerationKeys = {
  all: ["social-moderation"] as const,
  reports: (params: Record<string, string | number | undefined>) => ["social-moderation", "reports", params] as const,
  content: (kind: "posts" | "comments", params: Record<string, string | number | undefined>) =>
    ["social-moderation", kind, params] as const,
  words: (params: Record<string, string | number | undefined>) => ["social-moderation", "words", params] as const,
  mutes: (params: Record<string, string | number | undefined>) => ["social-moderation", "mutes", params] as const,
  /** 「禁言…」's soul picker, by name. */
  muteSouls: (q: string) => ["social-moderation", "mute-souls", q] as const,
  /** Options of the mute list's executor filter. */
  muteExecutors: () => ["social-moderation", "mute-executors"] as const,
  handled: (params: Record<string, string | number | undefined>) => ["social-moderation", "handled", params] as const,
  /** One post or comment, full text — the review detail. Under `all`, so every write refreshes it. */
  item: (kind: "posts" | "comments", id: string) => ["social-moderation", "item", kind, id] as const,
};

/** The hall inbox (officer side of soul chat). One root; a reply invalidates all of it. */
export const soulInboxKeys = {
  all: ["soul-inbox"] as const,
  list: (params: Record<string, string | number | undefined>) => ["soul-inbox", "list", params] as const,
  lists: () => ["soul-inbox", "list"] as const,
  folders: () => ["soul-inbox", "folders"] as const,
  conversations: () => ["soul-inbox", "conversation"] as const,
  messages: (id: string) => ["soul-inbox", "messages", id] as const,
  draft: (id: string) => ["soul-inbox", "draft", id] as const,
  assignable: (id: string) => ["soul-inbox", "assignable", id] as const,
  templates: () => ["soul-inbox", "templates"] as const,
};

/**
 * Sentence plans (officer side). One root: deciding a request, withdrawing it
 * or cancelling the plan changes both the soul's plan panel and the inbox.
 */
export const sentencePlanKeys = {
  all: ["sentence-plans"] as const,
  list: (params: Record<string, string | number | boolean | undefined>) => ["sentence-plans", "list", params] as const,
  detail: (id: string) => ["sentence-plans", "detail", id] as const,
};

export const socialKeys = {
  all: ["social"] as const,
  posts: {
    all: ["social", "posts"] as const,
    list: (params?: Record<string, string | number | undefined>) =>
      [...socialKeys.posts.all, "list", params] as const,
    detail: (id: string) => [...socialKeys.posts.all, "detail", id] as const,
    feed: (params?: Record<string, string | number | undefined>) =>
      [...socialKeys.posts.all, "feed", params] as const,
  },
  comments: {
    all: ["social", "comments"] as const,
    list: (params?: Record<string, string | number | undefined>) =>
      [...socialKeys.comments.all, "list", params] as const,
  },
  follows: {
    all: ["social", "follows"] as const,
    following: ["social", "follows", "following"] as const,
    followers: ["social", "follows", "followers"] as const,
  },
  profiles: {
    all: ["social", "profiles"] as const,
    detail: (id: string) => [...socialKeys.profiles.all, "detail", id] as const,
    me: ["social", "profiles", "me"] as const,
  },
  mediaLimits: ["social", "media", "limits"] as const,
};

/**
 * The permissions page. The literals are the ones
 * `frontend/app/permissions/page.tsx` reads under (`["roles"]`,
 * `["role-permissions", "all", names]`), so an invalidation from these hooks reaches
 * the queries that page owns.
 */
export const permKeys = {
  /** The permission definitions list (`permApi.list`). */
  permissions: ["permissions"] as const,
  roles: ["roles"] as const,
  /** Prefix of every roles'-grants key — invalidate or patch with this one. */
  allRolePermissions: ["role-permissions"] as const,
  /** Every role's grants (`permApi.allRolePermissions`). Not keyed by role names, so it starts with the roles query;
   *  the permissions page refetches it when the roles name one it lacks (D6, 2026-10-30). */
  allRoleGrants: ["role-permissions", "all"] as const,
};

/** The officer console's 「问一问」 history (`/assist/conversations/`), one list per signed-in officer. */
export const officerAssistKeys = {
  all: ["officer-assist"] as const,
  /** Keyed by user so a second sign-in in the same tab never reads the first one's list. */
  conversations: (userId: number) => ["officer-assist", "conversations", userId] as const,
};

/**
 * 助手管理 (ADMIN only). One root: saving the config changes what the usage page
 * reads (`cap`) and what an eval preview prices; a hall toggle only its row list.
 */
export const assistAdminKeys = {
  all: ["assist-admin"] as const,
  config: ["assist-admin", "config"] as const,
  halls: ["assist-admin", "halls"] as const,
  embedding: ["assist-admin", "embedding"] as const,
  backup: ["assist-admin", "backup"] as const,
  runs: ["assist-admin", "eval-runs"] as const,
  run: (id: number) => ["assist-admin", "eval-runs", id] as const,
  usage: (month: string | undefined) => ["assist-admin", "usage", month ?? "current"] as const,
};

/** 登录设备(个人中心)。 */
export const signInSessionKeys = { all: ["auth", "sessions"] as const };

/** 审计。`actions` 是动作下拉的选项表(审计列表、权限变更、统计三页共用一份缓存)。 */
export const auditKeys = { actions: ["audit-actions"] as const };
