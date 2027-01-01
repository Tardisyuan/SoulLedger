"use client";

import { courtLabel } from "@soulledger/core/domain/courts";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Dialog } from "@base-ui/react/dialog";
import { Search } from "lucide-react";
import { judgmentApi, soulsApi, usersApi, type Judgment, type PaginatedResponse, type SoulListItem, type Statute, type Tenant, type User } from "@soulledger/core/api";
import { useTenantNames } from "@soulledger/core/hooks/useTenants";
import { citationOf } from "@soulledger/core/config/statuteCitation";
import { useI18n } from "@/src/contexts/I18nContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { useOfflineRefusal } from "@/src/hooks/useOfflineRefusal";
import { usePermissions } from "@/src/hooks/usePermissions";
import { isDirectory, type SidebarMenu } from "@/src/hooks/useSidebarMenus";
import { menuTranslationKey } from "@/src/lib/menuI18n";
import { roleLabel, tenantLabel } from "@/src/lib/domainNames";
import { shortIdentifier } from "@/src/lib/domainDisplay";
import { DomainEnum } from "@/src/components/ui/DomainValue";
import { SoulStateBadge, VerdictBadge } from "@/src/components/ui/StatusBadge";
import { useRegisteredCommands } from "@/src/lib/shellCommands";
import { pushRecent, readRecent, type RecentItem } from "@/src/lib/recentOpened";
import { GlobalSearchEntries, isSearchShortcut, takePendingOpen } from "./GlobalSearchEntry";
import { isMac } from "@/src/lib/platformKeys";
import { openShortcutHelp } from "./ShortcutHelp";

/**
 * 全局搜索(规范 v3 A8,`docs/design-handoff/v3-pages/A8-search.md`,在 archive/docs 分支)。
 *
 * 六类,顺序写死:案件 → 灵魂 → 律条 → 官员 → 殿 → 页面。官员只给能管用户的人,殿只给打得开殿司管理的人(5-小8),
 * 从「够得着的殿」清单里筛。前四类各走自己列表接口的 `?search=`,各自返回、
 * 各自显示,谁也不等谁;某类 403 整类不出现,其它失败只这一类显示「加载失败 · 重试」。
 * 「页面」从已加载的侧栏菜单里筛,不发请求。没输入时列最近打开的 5 条(按用户存在本地)。
 *
 * 不自动跳:完整案号那一条排在案件组第一、标「案号完全一致」并默认选中,还是要按一下 ↵。
 *
 * 规范 v4(第七批 S02)把它扩成「搜索 + 指令」:最上面多一组「指令」(`cmdk.group.commands`),是当前页面
 * 经 `useShellCommands` 登记的指令(审判台的通过 / 不过 / 放进待定),外加壳自己的一条「键盘快捷键」。
 * 指令只在输入时按文字筛出来;判决类排在最上,回车即执行,和点页面上那个按钮一样。
 * Tab 换一类(跳到下一组的第一条,Shift+Tab 反过来);底栏 ↑↓ 选择 · ↵ 执行 · Tab 换一类。
 */

export const SEARCH_DEBOUNCE_MS = 200;
export const GROUP_LIMIT = 5;
const LIST_PAGE: Partial<Record<Kind, string>> = { judgment: "/judgment", soul: "/souls", statute: "/corpus", user: "/users" };
/** 说明与提示里的案号示例(Design 的原文)。放在代码里而不是语言包:它是一个编号,不是一句话。 */
const CASE_NUMBER_EXAMPLE = "CN-2026-0042";

type Kind = "command" | "judgment" | "soul" | "statute" | "user" | "hall" | "page";
export const GROUP_ORDER: readonly Kind[] = ["command", "judgment", "soul", "statute", "user", "hall", "page"];
const GROUP_LABEL: Record<Kind, string> = {
  command: "cmdk.group.commands",
  judgment: "search.group_judgments",
  soul: "search.group_souls",
  statute: "search.group_statutes",
  user: "search.group_users",
  hall: "search.group_halls",
  page: "search.group_pages",
};
const VIEW_ALL: Partial<Record<Kind, string>> = {
  judgment: "search.view_all_judgments",
  soul: "search.view_all_souls",
  statute: "search.view_all_statutes",
  user: "search.view_all_users",
};

interface Option {
  key: string;
  href: string;
  /** 打开时记进「最近打开」的那一条;「查看全部」与指令没有。 */
  recent?: RecentItem;
  /** 指令:选中就执行,不跳页。 */
  run?: () => void;
  node: ReactNode;
  /** 律条两行,行高 64;其余 48。 */
  tall?: boolean;
  viewAll?: boolean;
}

/** 命中字:600 + 下划线,**不用颜色**(Design §3)。大小写不敏感。 */
export function Hit({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + needle.length)) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(
      <span key={at} data-search-hit="" className="font-semibold underline underline-offset-3">
        {text.slice(at, at + needle.length)}
      </span>
    );
    from = at + needle.length;
  }
  parts.push(text.slice(from));
  return <>{parts.map((p, i) => <Fragment key={i}>{p}</Fragment>)}</>;
}

/** 律条第二行:命中处居中 —— 从命中前 24 个字起截,前面补省略号;尾部交给 CSS 一行省略。 */
function excerpt(text: string, q: string): string {
  const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  return at > 24 ? `…${text.slice(at - 24)}` : text;
}

function flattenPages(menus: readonly SidebarMenu[]): SidebarMenu[] {
  return menus.flatMap((m) => [...(!isDirectory(m) && m.path ? [m] : []), ...flattenPages(m.children ?? [])]);
}

const isForbidden = (error: unknown) => (error as { response?: { status?: number } } | null)?.response?.status === 403;

const MUTED = "text-[oklch(var(--color-ink-muted))]";
const SUBTLE = "text-[oklch(var(--color-ink-subtle))]";
const LINE_STRONG = "border-[oklch(var(--color-line-strong))]";
const KEYCAP = `border ${LINE_STRONG} px-2 font-mono text-xs ${MUTED}`;

export function GlobalSearch({ menus }: { menus: readonly SidebarMenu[] }) {
  const { t, locale } = useI18n();
  const { user } = useTenant();
  const router = useRouter();
  const refuseOffline = useOfflineRefusal();
  // 审判与律条要 judgment.read,灵魂要 soul.read:不持码就不发(rbac-web L-6),那一组也不出现 —— 与 403 时一样。
  const { hasPermission, isAdmin } = usePermissions();
  const allowed: Partial<Record<Kind, boolean>> = { judgment: hasPermission("judgment.read"), soul: hasPermission("soul.read"), statute: hasPermission("judgment.read"), user: hasPermission("user.manage"), hall: isAdmin };
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [term, setTerm] = useState("");
  /** 用户用 ↑↓ / 指针挑过的那一行;没挑过就是第一行(完整案号那一条因此默认选中)。 */
  const [picked, setPicked] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentItem[]>([]);
  const desktopEntry = useRef<HTMLButtonElement>(null);
  const mobileEntry = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();

  const show = (from?: HTMLButtonElement | null) => {
    const narrow = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 768px)").matches;
    opener.current = from ?? (narrow ? mobileEntry.current : desktopEntry.current);
    setRecent(readRecent(user?.id));
    setInput("");
    setTerm("");
    setPicked(null);
    setOpen(true);
  };

  // ⌘K / Ctrl K(不用 `/`:律条和表单里常在打字)。修饰键组合,在输入框里也接。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isSearchShortcut(e)) return;
      e.preventDefault();
      if (!open) show();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // This component arrives by `next/dynamic`; a press on the placeholder before then opens it now.
  useEffect(() => {
    const pending = takePendingOpen();
    if (pending) show(pending === "desktop" ? desktopEntry.current : pending === "mobile" ? mobileEntry.current : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setTerm(input.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [input]);

  const enabled = open && term.length > 0;
  const common = { enabled, placeholderData: keepPreviousData, retry: false, staleTime: 30_000 } as const;
  const judgments = useQuery({
    ...common,
    enabled: enabled && !!allowed.judgment,
    queryKey: ["global-search", "judgment", term],
    queryFn: async () => (await judgmentApi.list({ search: term })).data,
  });
  const souls = useQuery({
    ...common,
    enabled: enabled && !!allowed.soul,
    queryKey: ["global-search", "soul", term],
    queryFn: async () => (await soulsApi.list({ search: term })).data,
  });
  const statutes = useQuery({
    ...common,
    enabled: enabled && !!allowed.statute,
    queryKey: ["global-search", "statute", term],
    queryFn: async () => (await judgmentApi.statutes({ search: term })).data,
  });
  const users = useQuery({
    ...common,
    enabled: enabled && !!allowed.user,
    queryKey: ["global-search", "user", term],
    queryFn: async () => (await usersApi.list({ search: term })).data,
  });
  // 全部够得着的殿(后端收窄),与各处的殿名对照表同一份;条数不多,在这里筛。
  const halls = useTenantNames({ enabled: enabled && !!allowed.hall, staleTime: 30_000 });
  const hallHits = useMemo(() => {
    const q = term.toLowerCase();
    const results = (halls.data ?? []).filter((h) =>
      [h.code, tenantLabel(t, h, locale), h.hall_name, h.hall_name_en, h.display_name, h.display_name_en].some((s) => s?.toLowerCase().includes(q)));
    return halls.data && { count: results.length, results };
  }, [halls.data, term, t, locale]);
  const pages = useMemo(() => {
    const q = term.toLowerCase();
    if (!q) return [];
    return flattenPages(menus).filter((m) => {
      const key = menuTranslationKey(m);
      return [m.name, m.name_en ?? "", m.path ?? "", key ? t(key) : ""].some((s) => s.toLowerCase().includes(q));
    });
  }, [menus, term, t]);

  const registered = useRegisteredCommands();
  const commands = useMemo(() => {
    const q = term.toLowerCase();
    if (!q) return [];
    const all: { id: string; label: string; hint?: string; run: () => void }[] = [
      ...registered,
      { id: "shortcuts", label: t("shortcuts.title"), run: openShortcutHelp },
    ];
    return all.filter((c) => [c.label, c.hint ?? ""].some((s) => s.toLowerCase().includes(q)));
  }, [registered, term, t]);
  const hasVerdicts = registered.some((c) => c.verdict);

  const close = () => setOpen(false);
  const go = (option: Option, newTab: boolean) => {
    if (option.run) {
      close();
      option.run();
      return;
    }
    // 断网:说一句,面板与输入都留着,联网后再按一次。
    if (!newTab && refuseOffline()) return;
    if (option.recent) {
      pushRecent(user?.id, option.recent);
      setRecent(readRecent(user?.id));
    }
    if (newTab) {
      window.open(option.href, "_blank", "noopener,noreferrer");
      return;
    }
    close();
    router.push(option.href);
  };

  const pending = input.trim() !== term;
  const searching = input.trim().length > 0;
  const corpusName = (c: string) => t(`judgment.statute_corpus.${c}`);

  /** 一类的状态。`loading` 只在这一类还没有任何结果可留时出现(首次:骨架);之后保留上一次的结果。 */
  type Section =
    | { kind: Kind; state: "hidden" }
    | { kind: Kind; state: "loading" }
    | { kind: Kind; state: "error"; retry: () => void }
    | { kind: Kind; state: "ok"; options: Option[]; total: number };

  function remote<T>(
    kind: Kind,
    query: { isError: boolean; error: unknown; data?: Pick<PaginatedResponse<T>, "count" | "results">; refetch: () => unknown },
    toOption: (row: T) => Option,
    order: (rows: T[]) => T[] = (rows) => rows
  ): Section {
    if (allowed[kind] === false) return { kind, state: "hidden" };
    if (query.isError) return isForbidden(query.error) ? { kind, state: "hidden" } : { kind, state: "error", retry: () => void query.refetch() };
    if (!query.data) return { kind, state: "loading" };
    const options = order(query.data.results).slice(0, GROUP_LIMIT).map(toOption);
    const total = query.data.count;
    if (total > GROUP_LIMIT && VIEW_ALL[kind]) {
      const href = `${LIST_PAGE[kind]}?q=${encodeURIComponent(term)}`;
      options.push({
        key: `${kind}:all`,
        href,
        viewAll: true,
        node: <span className={`text-sm ${MUTED}`}>{t(VIEW_ALL[kind]!, { n: String(total) })}</span>,
      });
    }
    return { kind, state: "ok", options, total };
  }

  const exact = (j: Judgment) => !!term && j.case_number?.toLowerCase() === term.toLowerCase();
  const sections: Section[] = !searching
    ? []
    : [
        {
          kind: "command",
          state: "ok",
          total: commands.length,
          options: commands.map((c) => ({
            key: `command:${c.id}`,
            href: "",
            run: c.run,
            node: (
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="min-w-0 truncate" title={c.label}><Hit text={c.label} q={term} /></span>
                {c.hint ? <span className={`min-w-0 truncate text-sm ${MUTED}`} title={c.hint}>{c.hint}</span> : null}
              </span>
            ),
          })),
        },
        remote<Judgment>("judgment", judgments, (j) => ({
          key: `judgment:${j.id}`,
          href: `/judgment/${j.id}`,
          recent: { kind: "judgment", id: j.id, href: `/judgment/${j.id}`, title: j.case_number, sub: [j.soul_name, courtLabel(t, j.court, locale)].filter(Boolean).join(" · ") },
          node: (
            <>
              <span className="min-w-0 flex-1 truncate" title={[j.case_number, j.soul_name, courtLabel(t, j.court, locale)].filter(Boolean).join(" · ")}>
                <span className="font-mono"><Hit text={j.case_number ?? ""} q={term} /></span>
                <span className={MUTED}> · <Hit text={j.soul_name ?? ""} q={term} />{j.court ? ` · ${courtLabel(t, j.court, locale)}` : ""}</span>
              </span>
              {exact(j) && (
                <span data-testid="search-exact-case" className="shrink-0 bg-[oklch(var(--color-ink))] px-2 text-xs text-[oklch(var(--color-surface-1))]">
                  {t("search.exact_case")}
                </span>
              )}
              {j.verdict && <VerdictBadge verdict={j.verdict} civilization={j.civilization} className="shrink-0" />}
            </>
          ),
          // 完整案号那一条排第一(案件组本来就在最前,所以它就是第一行、默认选中)。
        }), (rows) => [...rows].sort((a, b) => Number(exact(b)) - Number(exact(a)))),
        remote<SoulListItem>("soul", souls, (s) => ({
          key: `soul:${s.id}`,
          href: `/souls/${s.id}`,
          recent: { kind: "soul", id: s.id, href: `/souls/${s.id}`, title: s.name, sub: shortIdentifier(s.id) },
          node: (
            <>
              <span className="min-w-0 flex-1 truncate" title={`${s.name} · ${shortIdentifier(s.id)}`}>
                <Hit text={s.name} q={term} />
                <span className={`text-sm ${MUTED}`}>
                  {" · "}<span className="font-mono">{shortIdentifier(s.id)}</span>{" · "}
                  <DomainEnum namespace="souls.civilizations" value={s.civilization} />
                </span>
              </span>
              <SoulStateBadge state={s.current_state} className="shrink-0" />
            </>
          ),
        })),
        remote<Statute>("statute", statutes, (s) => {
          const citation = citationOf(s, corpusName);
          return {
            key: `statute:${s.id}`,
            href: `/corpus?article=${s.id}`,
            tall: true,
            recent: { kind: "statute", id: s.id, href: `/corpus?article=${s.id}`, title: citation, sub: s.display_title },
            node: (
              <span className="min-w-0 flex-1">
                <span className="block truncate" title={`${citation} ${s.display_title ?? ""}`}>
                  {citation} <Hit text={s.display_title ?? ""} q={term} />
                </span>
                <span className={`block truncate font-serif text-sm ${MUTED}`} title={s.display_text ?? ""}>
                  <Hit text={excerpt(s.display_text ?? "", term)} q={term} />
                </span>
              </span>
            ),
          };
        }),
        remote<User>("user", users, (u) => {
          const sub = [u.display_name !== u.username ? u.display_name : "", u.tenant ? tenantLabel(t, u.tenant, locale) : "", roleLabel(t, u.role)].filter(Boolean).join(" · ");
          const href = `/users?username=${encodeURIComponent(u.username)}`;
          return {
            key: `user:${u.id}`,
            href,
            recent: { kind: "user", id: String(u.id), href, title: u.username, sub },
            node: (
              <span className="min-w-0 flex-1 truncate" title={`${u.username} · ${sub}`}>
                <Hit text={u.username} q={term} />
                <span className={`text-sm ${MUTED}`}> · <Hit text={sub} q={term} /></span>
              </span>
            ),
          };
        }),
        remote<Tenant>("hall", { isError: halls.isError, error: halls.error, data: hallHits, refetch: halls.refetch }, (h) => {
          const title = tenantLabel(t, h, locale);
          const href = `/tenants?hall=${encodeURIComponent(h.code)}`;
          return {
            key: `hall:${h.code}`,
            href,
            recent: { kind: "hall", id: h.code, href, title, sub: h.code },
            node: (
              <span className="min-w-0 flex-1 truncate" title={`${title} · ${h.code}`}>
                <Hit text={title} q={term} />
                <span className={`text-sm ${MUTED}`}> · <span className="font-mono"><Hit text={h.code} q={term} /></span>{h.is_active === false ? ` · ${t("tenants.inactive")}` : ""}</span>
              </span>
            ),
          };
        }),
        pending && !term
          ? { kind: "page", state: "loading" }
          : {
              kind: "page",
              state: "ok",
              total: pages.length,
              options: pages.slice(0, GROUP_LIMIT).map((m) => ({
                key: `page:${m.id}`,
                href: m.path!,
                recent: { kind: "page", id: String(m.id), href: m.path!, title: m.name, sub: m.path! },
                node: (
                  <span className="min-w-0 flex-1 truncate" title={`${m.name} · ${m.path}`}>
                    <Hit text={m.name} q={term} />
                    <span className={`font-mono text-sm ${MUTED}`}> · <Hit text={m.path!} q={term} /></span>
                  </span>
                ),
              })),
            },
      ];

  const recentOptions: Option[] = recent.map((r) => ({
    key: `recent:${r.kind}:${r.id}`,
    href: r.href,
    recent: r,
    node: (
      <>
        <span className="min-w-0 flex-1 truncate" title={[r.title, r.sub].filter(Boolean).join(" · ")}>
          {r.kind === "judgment" ? <span className="font-mono">{r.title}</span> : r.title}
          {r.sub ? <span className={`text-sm ${MUTED}`}> · {r.sub}</span> : null}
        </span>
        <span className={`shrink-0 text-2xs ${SUBTLE}`}>{t(GROUP_LABEL[r.kind])}</span>
      </>
    ),
  }));

  const visible = sections.filter((s) => s.state !== "hidden" && !(s.state === "ok" && s.options.length === 0));
  const options: Option[] = searching
    ? visible.flatMap((s) => (s.state === "ok" ? s.options : []))
    : recentOptions;
  const activeKey = picked && options.some((o) => o.key === picked) ? picked : options[0]?.key ?? null;
  const activeIndex = options.findIndex((o) => o.key === activeKey);
  const optionId = (key: string) => `${listboxId}-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const settled = sections.length > 0 && sections.every((s) => s.state === "hidden" || s.state === "ok") && !pending;
  const noResults = searching && settled && options.length === 0;
  const anyShown = visible.some((s) => s.state === "ok");
  const busy = searching && anyShown && (pending || judgments.isFetching || souls.isFetching || statutes.isFetching || users.isFetching || halls.isFetching);
  const announce = searching && !pending
    ? sections
        .filter((s): s is Extract<Section, { state: "ok" }> => s.state === "ok")
        // 指令组只是页面登记的几条;没有时不播报「指令 0 条」。
        .filter((s) => !(s.kind === "command" && s.total === 0))
        .map((s) => t("search.announce_group", { group: t(GROUP_LABEL[s.kind]), n: String(s.total) }))
        .join(" · ")
    : "";

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!options.length) return;
      const next = e.key === "ArrowDown" ? Math.min(activeIndex + 1, options.length - 1) : Math.max(activeIndex - 1, 0);
      setPicked(options[next].key);
      document.getElementById(optionId(options[next].key))?.scrollIntoView?.({ block: "nearest" });
    } else if (e.key === "Tab" && !e.altKey && !e.metaKey && !e.ctrlKey && searching) {
      // Tab 换一类:下一组(Shift+Tab 上一组)的第一条;只有一组时不拦,焦点照常走。
      const heads = visible.flatMap((s) => (s.state === "ok" && s.options.length ? [s.options[0].key] : []));
      if (heads.length < 2) return;
      e.preventDefault();
      const kindOf = (key: string) => key.split(":")[0];
      const at = Math.max(0, heads.findIndex((k) => activeKey !== null && kindOf(k) === kindOf(activeKey)));
      const next = heads[(at + (e.shiftKey ? heads.length - 1 : 1)) % heads.length];
      setPicked(next);
      document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" });
    } else if (e.key === "Enter" && activeIndex !== -1) {
      e.preventDefault();
      go(options[activeIndex], e.metaKey || e.ctrlKey);
    }
  };

  const renderOption = (o: Option) => {
    const selected = o.key === activeKey;
    return (
      <div
        key={o.key}
        id={optionId(o.key)}
        role="option"
        aria-selected={selected}
        data-option-key={o.key}
        tabIndex={-1}
        onPointerMove={() => setPicked(o.key)}
        // mousedown + preventDefault:焦点留在输入框(combobox 的焦点从不离开它),↑↓ 照常接着用。
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          go(o, e.metaKey || e.ctrlKey);
        }}
        className={`flex cursor-pointer items-center gap-3 px-4 py-1 text-[oklch(var(--color-ink))] ${
          o.viewAll ? "min-h-10" : o.tall ? "min-h-16" : "min-h-12"
        } ${selected ? "bg-[oklch(var(--color-surface-2))]" : ""}`}
      >
        {o.node}
        {selected && <span aria-hidden="true" className={`shrink-0 font-mono text-sm ${MUTED} max-[768px]:hidden`}>↵</span>}
      </div>
    );
  };

  const groupHeading = (id: string, label: string, count?: ReactNode) => (
    <div id={id} className={`flex items-baseline gap-2 px-4 pb-1 pt-2 text-2xs ${SUBTLE}`}>
      <span>{label}</span>
      {count !== undefined && <span className="font-mono tracking-normal">{count}</span>}
    </div>
  );

  const renderSection = (s: Section) => {
    if (s.state === "hidden" || (s.state === "ok" && s.options.length === 0)) return null;
    const headingId = `${listboxId}-${s.kind}-label`;
    const label = t(GROUP_LABEL[s.kind]);
    return (
      <div key={s.kind} role="group" aria-labelledby={headingId} data-search-group={s.kind} className="pb-2">
        {s.state === "ok"
          ? groupHeading(headingId, label, s.total > GROUP_LIMIT ? t("search.count_more", { shown: String(GROUP_LIMIT), n: String(s.total) }) : s.total)
          : groupHeading(headingId, label)}
        {s.state === "loading" &&
          [0, 1, 2].map((i) => (
            <div key={i} data-testid="search-skeleton" aria-hidden="true" className="flex min-h-12 items-center gap-3 px-4">
              <span className="h-3 w-24 bg-[oklch(var(--color-surface-2))]" />
              <span className="h-3 w-48 bg-[oklch(var(--color-surface-2))]" />
            </div>
          ))}
        {s.state === "error" && (
          <div data-testid="search-group-error" className="flex min-h-12 items-center gap-3 px-4">
            <span className="shrink-0 text-sm text-[oklch(var(--color-danger))]">! {t("search.load_failed")}</span>
            <span className={`min-w-0 flex-1 truncate text-sm ${MUTED}`}>{t("search.others_unaffected")}</span>
            <button
              type="button"
              onClick={s.retry}
              className={`h-9 shrink-0 rounded-control border ${LINE_STRONG} px-3 text-sm font-medium text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]`}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
        {s.state === "ok" && s.options.map(renderOption)}
      </div>
    );
  };


  return (
    <>
      <GlobalSearchEntries onOpen={(from) => show(from)} desktopRef={desktopEntry} mobileRef={mobileEntry} />

      <Dialog.Root open={open} onOpenChange={(next) => { if (!next) close(); }}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-dialog bg-[oklch(var(--color-scrim)/var(--scrim-alpha))] transition-opacity duration-fast ease-enter data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-press data-ending-style:ease-exit" />
          <Dialog.Viewport className="fixed inset-0 z-dialog flex items-start justify-center min-[769px]:pt-[96px]">
            {/* 开 160 ease-enter,−4→0;关 80 ease-exit,不位移。≤768 全屏:开 240 自下 16 上滑,关 160。
                减少动效:不带 data-motion,全局那条 1ms 规则让它瞬时。 */}
            <Dialog.Popup
              initialFocus={inputRef}
              finalFocus={opener}
              data-testid="global-search"
              className={`flex h-dvh w-full flex-col bg-[oklch(var(--color-surface-1))] text-md font-normal transition-[opacity,translate] duration-fast ease-enter data-starting-style:-translate-y-1 data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-press data-ending-style:ease-exit max-[768px]:duration-base max-[768px]:data-starting-style:translate-y-4 max-[768px]:data-ending-style:translate-y-4 max-[768px]:data-ending-style:duration-fast min-[769px]:h-auto min-[769px]:max-h-[560px] min-[769px]:w-[640px] min-[769px]:rounded-panel min-[769px]:border ${LINE_STRONG} min-[769px]:shadow-overlay`}
            >
              <Dialog.Title className="sr-only">{t("search.dialog_label")}</Dialog.Title>
              <div className="flex h-14 shrink-0 items-center gap-3 border-b border-[oklch(var(--color-line))] px-4">
                <Search aria-hidden="true" size={20} strokeWidth={1.5} className={`shrink-0 ${MUTED}`} />
                <input
                  ref={inputRef}
                  type="text"
                  role="combobox"
                  aria-expanded={options.length > 0}
                  aria-controls={listboxId}
                  aria-autocomplete="list"
                  aria-activedescendant={activeKey ? optionId(activeKey) : undefined}
                  aria-label={t("search.dialog_label")}
                  enterKeyHint="search"
                  autoComplete="off"
                  spellCheck={false}
                  value={input}
                  placeholder={t("cmdk.placeholder")}
                  onChange={(e) => { setInput(e.target.value); setPicked(null); }}
                  onKeyDown={onKeyDown}
                  className="h-full min-w-0 flex-1 bg-transparent text-md font-normal text-[oklch(var(--color-ink))] outline-none placeholder:text-[oklch(var(--color-ink-subtle))]"
                />
                <Dialog.Close className={`${KEYCAP} max-[768px]:hidden`}>esc</Dialog.Close>
                <Dialog.Close className="h-11 shrink-0 text-sm font-medium text-[oklch(var(--color-ink))] min-[769px]:hidden">{t("search.cancel")}</Dialog.Close>
              </div>
              <div aria-hidden="true" className="h-0.5 shrink-0 overflow-hidden bg-[oklch(var(--color-surface-2))]">
                {busy && <div data-testid="search-progress" className="h-full w-[38%] animate-search-progress bg-[oklch(var(--color-ink)/0.6)]" />}
              </div>

              <div role="listbox" id={listboxId} aria-label={t("search.dialog_label")} className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-2">
                {searching ? (
                  GROUP_ORDER.map((kind) => sections.find((s) => s.kind === kind)).map((s) => s && renderSection(s))
                ) : recentOptions.length > 0 ? (
                  <div role="group" aria-labelledby={`${listboxId}-recent-label`}>
                    {groupHeading(`${listboxId}-recent-label`, t("search.group_recent"))}
                    {recentOptions.map(renderOption)}
                  </div>
                ) : null}
              </div>
              {noResults && (
                <div data-testid="search-no-results" className="flex flex-col gap-2 px-6 pb-6 pt-8">
                  <p className="font-title text-lg text-[oklch(var(--color-ink))]">{t("search.no_results_title", { q: term })}</p>
                  <p className={`text-sm ${MUTED}`}>{t("search.no_results_body", { example: CASE_NUMBER_EXAMPLE })}</p>
                </div>
              )}
              {!searching && (
                <p className={`px-4 py-3 text-sm ${SUBTLE}`}>{t("search.hint", { example: CASE_NUMBER_EXAMPLE })}</p>
              )}
              <p role="status" className="sr-only">{announce}</p>
              <div className={`hidden h-9 shrink-0 items-center gap-6 border-t border-[oklch(var(--color-line))] px-4 font-mono text-xs ${MUTED} min-[769px]:flex`}>
                <span>{t("cmdk.key.select")}</span>
                <span>{t("cmdk.key.run")}</span>
                <span>{t("cmdk.key.switch")}</span>
                <span>{isMac() ? "⌘↵" : "Ctrl ↵"} {t("search.footer_new_tab")}</span>
                {hasVerdicts ? (
                  <span className="ml-auto min-w-0 truncate font-sans" title={t("cmdk.verdict_scope")}>{t("cmdk.verdict_scope")}</span>
                ) : (
                  <span className="ml-auto">esc {t("common.close")}</span>
                )}
              </div>
            </Dialog.Popup>
          </Dialog.Viewport>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
