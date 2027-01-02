"use client";

import { useEffect, useRef, useState } from "react";
import { useUnsavedGuard } from "@/src/hooks/useUnsavedGuard";
import { useKeyLabel } from "@/src/lib/platformKeys";
import Link from "next/link";
import dynamic from "next/dynamic";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dossiersApi } from "@soulledger/core/api/dossiers";
import { concludeRefusalOf, judgmentApi, type JudgmentQueueSource } from "@soulledger/core/api/judgment";
import { UNDO_MS, useStagedCommit } from "@soulledger/core/hooks/useJudgmentQueue";
import { useDeferJudgment, useReassignJudgment, useUndeferJudgment } from "@soulledger/core/hooks/useJudgments";
import { QUEUE_SHORTCUTS } from "@/src/lib/queueShortcuts";
import { judgmentKeys, statuteKeys } from "@soulledger/core/query_keys";
import { courtLabel } from "@soulledger/core/domain/courts";
import { formatIsoDay } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { useToast } from "@/src/contexts/ToastContext";
import { useInitialUrlFilters, useUrlFilters, type UrlFieldRule } from "@/src/lib/useUrlFilters";
import { usePermissions } from "@/src/hooks/usePermissions";
import { Badge } from "@/src/components/ui/Badge";
import { Button } from "@/src/components/ui/Button";
import { CaseNumber, DomainEnum } from "@/src/components/ui/DomainValue";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { isTypingTarget, useHotkeys, useShortcutHelp } from "@/src/lib/hotkeys";
import { useOverflowEnd } from "@/src/hooks/useOverflowEnd";
import { ActionsMenu } from "@/components/ui/data-grid/ActionsMenu";
import { DESK_GROUPS, deskTag, heldBeforeClaim, matchesSearch, onDeskCount, overviewParts, rowNotes, sourceChips, sourceLabel, step } from "./deskRules";
import { DeferDialog, ReassignDialog, claimRefusalMessage } from "@/src/components/judgment/JudgmentClaimDialogs";
import { SealReadbackDialog, sealReadbackEnabled } from "@/src/components/judgment/SealReadback";
import { verdictNamespace } from "@/src/lib/domainNames";
import { OpenCase } from "./OpenCase";
import type { DeskVerdictDraft } from "./VerdictRail";
import { MOTION_DURATIONS, MOTION_EASINGS } from "@/lib/motion";
import { useWideViewport } from "@/src/hooks/useWideViewport";
import s from "./desk.module.css";

/**
 * 案卷台(Design 第三十批 第 2 步):门栏(AppLayout 的 `DoorRail`)右边,左是案卷摞(340,第四十六批),中间摊开的一份,右是判栏。
 * 摞:标题、概览行、来源 chip、搜索(`/`)、四组 —— 我认领 / 待定 / 待认领 / 他人手上(最后,只读)。
 * 全站唯一一件一件判的地方(2026-12-28:分诊 `/judgment/queue` 并进来,旧网址跳到这里;批量与查找在 `/judgment`)。
 * 键:J / K 上下一件、↵ 打开卷宗、C 认领、S 放进待定(只读的人是下一件)、R 放回本次待定的、W 发起审批流程(非原审)、/ 搜索;打字时不接,单键总开关关掉时也不接(`lib/hotkeys.ts`)。
 * 393:一栏;点开一件是整屏(一次导航,`?case=<id>`,系统返回回到摞),「‹ 案卷台」回来,「第 n / N 件」。
 *
 * 与官员端 `mobile-officer/src/screens/queue.tsx` 同一套规矩;来源读服务端的 `source`(`deskRules.sourceOf`)。
 *
 * 摞读一个请求:`GET /dossiers/desk/`(四组头几件 + 计数 + 本月已结;此前是四个分组列表、两次 queue-counts 与 hall-stats)。
 * 四组由服务端出自同一个快照、互斥,不再在前端去重。
 *
 * 就地判(用户 2026-11-14,fe-ia §3.5):右栏是判栏(`VerdictRail`,懒加载)。1–4 选、⌘⏎ 落印:
 * 落印即这一行划线滑出(400ms,减少动态时 120ms 淡出)、选中当场到下一件(第六十六批:不等滑完,紧接着的第二印照收),裁决在 5 秒撤回窗口(`useStagedCommit`)到点、落下一印、
 * 或离开本页时才发 `conclude/`;⌘Z(U 照旧)或撤回条收回。撤回条在判栏底部,盖住落印区(第四十六批第 4 条)。偏好「落印前先确认」打开时改走回读层(`SealReadback.tsx`),当场发、不计时。
 * 选中一件约 150ms 后预取下一件的卷宗,J 落下时不等。
 */
/** 判栏只在这一页、只在桌面用到:不进案卷台的首屏包(fe-perf:懒加载)。 */
const VerdictRail = dynamic(() => import("./VerdictRail"), { ssr: false, loading: () => null });

/**
 * 落印后这一行离开摞的时长(第四十六批第一节第 3 条;第六十批 P5 对齐四档):划线 80 → 左移 24px 并淡出 160(出曲线)
 * → 行高收起 160,共 400,落印那一刻开始划线。三段的时长写在 desk.module.css 的
 * `.row[data-leaving]`,改一处要改两处(motionBatch60.test.ts 核对)。
 * 第六十六批:这是行在摞上还画着的时长,选中不等它 —— 落印当场就移到下一件,滑出的那一行已经不是「当前件」,
 * 判栏也已换成下一件(当前件从不在 `gone` 里,所以判栏没有「已落印」的样子)。
 */
export const SEAL_LEAVE_MS = 400;
/** 减少动态时:不移动,划线后 120ms 淡出,行高立即收起。 */
export const SEAL_LEAVE_REDUCED_MS = 120;
/** 选中后多久预取下一件的卷宗(fe-ia §6 / fe-perf):按住 J 一路扫过时不为每一件都发。 */
export const PREFETCH_DELAY_MS = 150;

type DeskSeal = DeskVerdictDraft & { id: string; name: string; caseNumber: string; civilization: string };

type T = (key: string, vars?: Record<string, string>) => string;

/** 结案被拒的那一句:与审判台同一组分类(`concludeRefusalOf`),认领一族的码走同一张译文表。 */
function concludeFailure(t: T, e: unknown): string {
  const r = concludeRefusalOf(e);
  if (r?.kind === "weighing") return t(`judgment.weighing.errors.${r.code}`);
  if (r?.kind === "fail_reason") return t(`judgment.fail_reason_errors.${r.code}`);
  if (r?.kind === "plan") return t(`sentence_plan.errors.${r.code}`);
  return claimRefusalMessage(e, t);
}

/**
 * 来源 chip 进地址(`?source=`,2026-11-15 列表筛选进网址的规矩,与 /judgment 同一个 `useUrlFilters`):链接与刷新回到同一摞。
 * 地址没写时用这位官员上次选的(本浏览器,按账号分开存;官员端 `memory.ts` 的 readQueueSource 同一个意思)。
 */
const DESK_URL_FIELDS = { source: ["queue", "city_god", "cross"] } satisfies Record<string, UrlFieldRule>;
const asSource = (v: string): JudgmentQueueSource | "all" => (v ? (v as JudgmentQueueSource) : "all");

const orEmpty = (s: string | null | undefined) => s ?? "";
const reducedMotion = () => !!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;

export function CaseDesk() {
  const { t, locale } = useI18n();
  const k = useKeyLabel();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const { hasPermission } = usePermissions();
  const canClaim = hasPermission("judgment.execute");
  const { user } = useTenant();
  const fromUrl = useInitialUrlFilters(DESK_URL_FIELDS).values;
  const [source, setSource] = useState<JudgmentQueueSource | "all">(asSource(fromUrl.source));
  useUrlFilters({
    storageKey: `soulledger.desk.filters.${user?.id ?? ""}`,
    fields: DESK_URL_FIELDS,
    remember: ["source"],
    values: { source: source === "all" ? "" : source },
    page: 1,
    restore: (v) => setSource(asSource(v.source)),
  });
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  // 窄屏「点开一件」是一次导航(fe-mobile 3.2):`?case=<id>` 进历史,系统返回 / 边缘右滑回到摞,滚动位置由浏览器还原。
  // 所以「开着」由网址推出,不是 state;桌面不写网址(选中不进历史),带着 `?case=` 打开时照它选中。
  const pathname = usePathname();
  const caseParam = useSearchParams()?.get("case") ?? null;
  const phoneOpen = caseParam !== null;
  const wide = useWideViewport(769);
  /** 这一件是本页 push 进历史的:「‹ 案卷台」就退一步,与系统返回同一个结果;直接打开的链接没有这一步,换成 replace。 */
  const pushedCase = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const chipsRef = useOverflowEnd<HTMLDivElement>();

  // 换来源时留着上一屏(`keepPreviousData`):概览与 chip 用的是不筛的数,不该在重取时闪空。
  const desk = useQuery({
    queryKey: judgmentKeys.desk(source === "all" ? undefined : source),
    queryFn: async () => (await dossiersApi.desk(source === "all" ? undefined : source)).data,
    placeholderData: keepPreviousData,
  });
  const counts = desk.data?.counts ?? null;
  const monthPct = desk.data?.month_done_pct ?? null;

  // 落了印的(撤回窗口里、请求在路上、已结而摞还没重取):不在摞上;正在滑出的行还画着(`leaving`),但不能再选中、
  // 不算进「第 n / N 件」—— 选中在落印那一刻已经到了下一件。接连落印时可以有几行同时在滑出。
  const [gone, setGone] = useState<readonly string[]>([]);
  const [leaving, setLeaving] = useState<readonly string[]>([]);
  const leaveTimers = useRef(new Map<string, number>());
  const groups = DESK_GROUPS.map((group) => {
    const g = desk.data?.groups.find((x) => x.group === group);
    const rows = g?.rows ?? [];
    const onDesk = (r: (typeof rows)[number]) => matchesSearch(r, query) && (!gone.includes(r.id) || leaving.includes(r.id));
    return { group, total: g?.total ?? 0, rows: rows.filter(onDesk) };
  });
  const flat = groups.flatMap((g) => g.rows.map((row) => ({ row, group: g.group })));
  const ids = flat.flatMap((f) => (gone.includes(f.row.id) ? [] : [f.row.id]));
  const chosen = caseParam ?? picked;
  const currentId = chosen && ids.includes(chosen) ? chosen : (ids[0] ?? null);
  const current = flat.find((f) => f.row.id === currentId) ?? null;
  const position = current ? { n: ids.indexOf(current.row.id) + 1, total: ids.length } : null;

  const loading = desk.isPending;
  const failed = desk.isError;

  // 鼠标点选换一件时卷宗淡入并上移 8px(与换页同一条「page-enter」:240ms 进场曲线)。不重新挂载 OpenCase,
  // 所以页签与滚动之外的本地状态不丢;减少动态效果时不播(全站的 1ms 规则管不到 Web Animations)。
  // 第六十六批:键盘换件(J / K)、落印后移到下一件、撤回都不播,直接换;上一段还没播完又换件时也不播,
  // 并把那一段直接播完 —— 按住 J 扫卷时内容不跳。
  const caseRef = useRef<HTMLElement>(null);
  const shownId = current?.row.id ?? null;
  const firstShown = useRef(true);
  /** 下一次换件是不是鼠标点的(`select(id, true)`);每次 `select` 都重写,所以只管紧接着的那一次。 */
  const fadeNext = useRef(false);
  const fade = useRef<Animation | null>(null);
  useEffect(() => {
    if (!shownId) return;
    const byMouse = fadeNext.current;
    fadeNext.current = false;
    if (firstShown.current) {
      firstShown.current = false;
      return;
    }
    const el = caseRef.current;
    if (!el) return;
    el.scrollTop = 0; // not a motion: with reduced motion too, a new case starts at its top
    if (!el.animate || reducedMotion()) return;
    const midway = fade.current?.playState === "running";
    fade.current?.finish();
    if (byMouse && !midway) {
      fade.current = el.animate(
        [
          { opacity: 0, transform: "translateY(8px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: MOTION_DURATIONS.base * 1000, easing: `cubic-bezier(${MOTION_EASINGS.enter.join(", ")})` },
      );
    }
  }, [shownId]);

  /** 开 / 关一件只换 `?case=`,别的参数(`?source=`)留着。读 `window.location`:来源刚换时 `useUrlFilters` 还在防抖里。 */
  const caseHref = (id: string | null) => {
    const params = new URLSearchParams(window.location.search);
    if (id) params.set("case", id);
    else params.delete("case");
    const qs = params.toString();
    return qs ? `${pathname}?${qs}` : pathname;
  };
  /** `byMouse`:点了摞上的一行或「下一件」,卷宗淡入;键盘与程序换件不淡入(见上)。 */
  const select = (id: string | null, byMouse = false) => {
    if (!id) return;
    fadeNext.current = byMouse;
    setPicked(id);
    // 开着的一件换成下一件:换掉网址里的那一件,不多压一层历史。
    if (caseParam !== null) router.replace(caseHref(id), { scroll: false });
    rowRefs.current.get(id)?.scrollIntoView?.({ block: "nearest" });
  };
  const open = (id: string | null) => {
    if (id) router.push(`/judgment/${id}`);
  };

  const move = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: "claim" | "release" }) => (kind === "claim" ? judgmentApi.claim(id) : judgmentApi.release(id)),
    // 认领被拒(别人先认领、候审中……)说出原因,与审判队列同一份文案;放回失败只说没能放回。
    onError: (e: unknown, { kind }) => showToast(kind === "claim" ? claimRefusalMessage(e, t) : t("officer_app.desk.release_failed"), "error"),
    onSettled: () => queryClient.invalidateQueries({ queryKey: judgmentKeys.all }),
  });
  const claimable = !!current && canClaim && current.group === "unclaimed" && !heldBeforeClaim(current.row);
  const releasable = !!current && canClaim && current.group === "mine";

  // ── 就地判 ─────────────────────────────────────────────────────────────
  /** 撤回回来的那一件:判栏带着当时的裁决与判词重新打开。 */
  const [restored, setRestored] = useState<DeskSeal | null>(null);
  /** 偏好「落印前先确认」打开时,等回读层答复的那一印。 */
  const [asking, setAsking] = useState<DeskSeal | null>(null);
  const [sealNote, setSealNote] = useState("");
  const currentRef = useRef(currentId);
  useEffect(() => {
    currentRef.current = currentId;
  });

  const sendSeal = (v: DeskSeal) =>
    judgmentApi.conclude(v.id, { verdict: v.verdict, notes: v.notes, ...(v.createWorkflow ? { create_workflow: true } : {}) }).then(
      () => {
        void queryClient.invalidateQueries({ queryKey: judgmentKeys.all });
        void queryClient.invalidateQueries({ queryKey: statuteKeys.all }); // 再审另开一案时引用跟着抄过去
      },
      (e: unknown) => {
        // 没落下(或说不清):这一件回到摞上,说清是哪一件、为什么。
        setGone((prev) => prev.filter((x) => x !== v.id));
        showToast(`${t("caseDesk.verdict.commit_error", { name: v.name })} ${concludeFailure(t, e)}`, "error");
      },
    );
  // W 不勾 = 不说(`create_workflow` 不带),从不发 false:原审由服务端按全部站生成审批流(第四十三批)。
  const sealWindow = useStagedCommit<DeskSeal>((v) => void sendSeal(v));

  /** 这一行停止滑出(滑完,或撤回):从 `leaving` 里拿掉,它的计时器作废。 */
  const stopLeaving = (id: string) => {
    window.clearTimeout(leaveTimers.current.get(id));
    leaveTimers.current.delete(id);
    setLeaving((prev) => prev.filter((x) => x !== id));
  };
  /** 这一行划线滑出;选中当场落到它后面那一件(没有就前一件),不等滑完(第六十六批)。 */
  const leave = (v: DeskSeal) => {
    const rest = ids.filter((x) => x !== v.id);
    const next = rest[Math.min(Math.max(ids.indexOf(v.id), 0), rest.length - 1)] ?? null;
    const nextName = flat.find((f) => f.row.id === next)?.row.soul_name ?? "";
    setGone((prev) => (prev.includes(v.id) ? prev : [...prev, v.id]));
    setLeaving((prev) => (prev.includes(v.id) ? prev : [...prev, v.id]));
    setSealNote(next ? t("caseDesk.verdict.announce", { name: v.name, next: nextName }) : t("caseDesk.verdict.announce_last", { name: v.name }));
    if (currentRef.current === v.id && next) select(next);
    window.clearTimeout(leaveTimers.current.get(v.id));
    leaveTimers.current.set(v.id, window.setTimeout(() => stopLeaving(v.id), reducedMotion() ? SEAL_LEAVE_REDUCED_MS : SEAL_LEAVE_MS));
  };
  useEffect(() => {
    const timers = leaveTimers.current;
    return () => timers.forEach((h) => window.clearTimeout(h));
  }, []);

  const seal = (d: DeskVerdictDraft) => {
    if (!current || gone.includes(current.row.id)) return;
    const { row } = current;
    const v: DeskSeal = { ...d, id: row.id, name: orEmpty(row.soul_name), caseNumber: orEmpty(row.case_number), civilization: orEmpty(row.civilization) };
    setRestored(null);
    if (sealReadbackEnabled()) {
      setAsking(v);
      return;
    }
    sealWindow.stage(v);
    leave(v);
  };
  /** 回读层里按了「落印」:当场发,没有撤回窗口。 */
  const confirmAsked = () => {
    const v = asking;
    setAsking(null);
    if (!v) return;
    void sendSeal(v);
    leave(v);
  };
  const undo = () => {
    const v = sealWindow.undo();
    if (!v) return;
    // Undone mid-slide: the row stops leaving and comes back, and the selection goes back to it.
    stopLeaving(v.id);
    setGone((prev) => prev.filter((x) => x !== v.id));
    setRestored(v);
    setSealNote(t("caseDesk.verdict.undone", { name: v.name }));
    select(v.id);
  };

  // 窗口里关标签页,这一印就没发出去:先问(站内离开会把它发出去,见 `useStagedCommit`)。
  useUnsavedGuard(Boolean(sealWindow.staged));

  // 选中一件 150ms 后预取下一件的卷宗(判栏与 OpenCase 读同一把键);已在缓存里且新鲜的不再发。
  const nextId = step(ids, currentId, 1);
  useEffect(() => {
    if (!nextId || nextId === currentId) return;
    const handle = window.setTimeout(() => {
      void queryClient.prefetchQuery({ queryKey: judgmentKeys.dossier(nextId), queryFn: async () => (await dossiersApi.get(nextId)).data, staleTime: 30_000 });
    }, PREFETCH_DELAY_MS);
    return () => window.clearTimeout(handle);
  }, [nextId, currentId, queryClient]);

  // ── 放进待定 · 改派(2026-12-28 分诊并进来时带过来的两样)────────────────────
  // 两样都是真请求;成功后选中到下一件,这一件随摞重取去它的新一组(改派走的不再在我台上)。
  const canAssign = hasPermission("judgment.assign");
  const holdable = !!current && canClaim && (current.group === "mine" || current.group === "unclaimed");
  const defer = useDeferJudgment();
  const reassign = useReassignJudgment();
  const [holding, setHolding] = useState<string | null>(null);
  /** 本次在台上放进待定的(R 全部放回)。只记在这一页,刷新即清;待定本身在服务端。 */
  const undefer = useUndeferJudgment();
  const [heldHere, setHeldHere] = useState<readonly string[]>([]);
  const [reassigning, setReassigning] = useState<{ id: string; name: string } | null>(null);
  const nextAfter = (id: string) => {
    if (currentRef.current === id) select(step(ids, id, ids.indexOf(id) === ids.length - 1 ? -1 : 1));
  };
  const refused = (e: unknown) => showToast(claimRefusalMessage(e, t), "error");
  const confirmHold = (reason: string) => {
    if (!holding) return;
    const id = holding;
    defer.mutate(
      { id, reason },
      {
        onSuccess: () => {
          setHolding(null);
          setHeldHere((prev) => [...prev.filter((x) => x !== id), id]);
          nextAfter(id);
          showToast(t("desk.deferred_toast"), "success");
        },
        onError: refused,
      },
    );
  };
  const restoreHeld = async () => {
    if (undefer.isPending || heldHere.length === 0) return;
    const results = await Promise.allSettled(heldHere.map((id) => undefer.mutateAsync(id)));
    // 已经不在待定里的(别人先放回了)也算放回;别的失败留在名单里,可以再按一次。
    const code = (e: unknown) => (e as { response?: { data?: { code?: string } } })?.response?.data?.code;
    const failed = results.flatMap((r, i) => (r.status === "rejected" && code(r.reason) !== "not_deferred" ? [{ id: heldHere[i], reason: r.reason as unknown }] : []));
    setHeldHere(failed.map((f) => f.id));
    if (failed.length) refused(failed[0].reason);
    else showToast(t("judgment.claim.done_restore", { n: String(heldHere.length) }), "success");
  };
  const confirmReassign = (to: number, toName: string) => {
    if (!reassigning) return;
    const { id, name } = reassigning;
    reassign.mutate(
      { id, to },
      {
        onSuccess: () => {
          setReassigning(null);
          nextAfter(id);
          showToast(t("judgment.queue.reassigned", { name, to: toName }), "success");
        },
        onError: refused,
      },
    );
  };

  /** 有一层开着(回读、待定理由、改派):台上的单键归层。 */
  const layerOpen = asking !== null || holding !== null || reassigning !== null;

  // `?case=` 指的那一件不在摞上(结了案、被来源筛掉、排在每组头几件之后):打开它的卷宗,不拿别的一件顶替。
  // 只看进来时的那一次:之后在台上落印、改派走的也会不在摞上,那时照常到下一件。
  const [landing] = useState(caseParam);
  const landed = useRef(false);
  const deskGroups = desk.data?.groups;
  useEffect(() => {
    if (landed.current || !deskGroups) return;
    landed.current = true;
    if (landing && !deskGroups.some((g) => g.rows.some((r) => r.id === landing))) router.replace(`/judgment/${landing}`);
  }, [deskGroups, landing, router]);

  useShortcutHelp(QUEUE_SHORTCUTS);
  useHotkeys({
    j: () => select(step(ids, currentId, 1)),
    k: () => select(step(ids, currentId, -1)),
    c: () => {
      if (current && claimable && !move.isPending) move.mutate({ id: current.row.id, kind: "claim" });
    },
    // 只读的人按 S 只是看下一件(用户 2026-11-14),能判的人是放进待定、要写理由。
    s: () => {
      if (!canClaim) select(step(ids, currentId, 1));
      else if (current && holdable) setHolding(current.row.id);
    },
    r: () => void restoreHeld(),
    ...(sealWindow.staged ? { u: undo, "mod+z": undo } : {}),
    "/": () => searchRef.current?.focus(),
  }, !layerOpen);
  // ↵ 不走 useHotkeys:它对所有按钮都会 preventDefault,而焦点在 chip、链接上时 ↵ 应当照常按下那个控件。
  // 只在焦点在页面本身或摞上的一行时打开卷宗。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing || isTypingTarget(e.target)) return;
      const el = e.target as HTMLElement | null;
      const onPage = !el || el === document.body || el.id === "main" || el.dataset?.deskRow !== undefined;
      if (!onPage || !currentId) return;
      e.preventDefault();
      open(currentId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const overview = overviewParts(t, onDeskCount(counts), counts?.overdue ?? null, monthPct);
  const chips = sourceChips(t, counts);
  const elsewhere = chips.flatMap((c) => (c.kind === "link" ? [c] : []));
  const day = (iso: string) => formatIsoDay(iso, locale);
  const announce = current && position ? `${t("officer_app.desk.position", { n: String(position.n), total: String(position.total) })} · ${current.row.soul_name}` : "";

  return (
    <div className={s.desk} data-open={phoneOpen && current ? "" : undefined} data-testid="case-desk">
      <section className={s.stack} aria-labelledby="desk-title">
        <div className={s.stackHead}>
          {/* 栏头,不是标题:这一页的 <h1> 是右边摊开那一份的人名(PageHead)。窄屏的列表不画那一份,它就是这一页的标题(用户 2026-12-31)。 */}
          <p id="desk-title" className={s.stackTitle} role={wide ? undefined : "heading"} aria-level={wide ? undefined : 1}>
            {t("officer_app.desk.title")}
          </p>
          {overview.length ? (
            <p className={s.overview} data-testid="desk-overview">
              {overview.map((p, i) => (
                <span key={p.text} className={p.neg ? s.neg : undefined}>
                  {i ? ` · ${p.text}` : p.text}
                </span>
              ))}
            </p>
          ) : null}
          {/* 来源一行,不折行(用户 2026-11-14:七个 chip 在 360 栏里折成三行)。就地筛的 chip(全部、本台各来源)一行横滑;
              带 › 的去别的页,桌面收进「更多来源 ▾」(同一份数与网址),393 照旧排在同一行横滑里 —— 两种都在 DOM 里,CSS 按宽度藏一种。 */}
          {chips.length > 1 ? (
            <div className={s.sources}>
              <div ref={chipsRef} className={s.chips} data-testid="desk-sources" role="group" aria-label={t("caseDesk.sources_label")}>
                {chips.map((c) =>
                  c.kind === "filter" ? (
                    <button
                      key={c.key}
                      type="button"
                      className={`${s.chip} tab-mark`}
                      aria-pressed={source === c.key}
                      onClick={() => setSource(c.key === source ? "all" : c.key)}
                      data-testid={`desk-source-${c.key}`}
                    >
                      {c.label}
                      <span className={s.chipCount}>{c.count}</span>
                    </button>
                  ) : (
                    <Link key={c.key} href={c.href} className={`${s.chip} ${s.linkChip}`} data-testid={`desk-source-${c.key}`}>
                      {c.label}
                      <span className={s.chipCount}>{c.count}</span>
                      <span aria-hidden="true">›</span>
                    </Link>
                  ),
                )}
              </div>
              {elsewhere.length ? (
                <div className={s.more}>
                  <ActionsMenu
                    menuLabel={t("caseDesk.more_sources")}
                    trigger={{ label: `${t("caseDesk.more_sources")} ▾`, className: s.chip, testId: "desk-sources-more" }}
                    items={elsewhere.map((c) => ({
                      key: c.key,
                      label: (
                        <>
                          <span>{c.label}</span>
                          <span className={`${s.chipCount} ml-auto pl-4`}>{c.count}</span>
                          <span aria-hidden="true" className="pl-2">›</span>
                        </>
                      ),
                      onSelect: () => router.push(c.href),
                    }))}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
          <div className={s.searchRow}>
            <input
              ref={searchRef}
              type="search"
              className={s.search}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("caseDesk.search_placeholder")}
              aria-label={t("caseDesk.search_placeholder")}
              aria-keyshortcuts="/"
              data-testid="desk-search"
            />
            <span className={s.kbd} aria-hidden="true">
              /
            </span>
            {/* 走到第几件(分诊的进度);393 上在摊开那一份的顶条里。 */}
            {position ? (
              <span className={`${s.position} ${s.hideNarrow}`} data-testid="desk-progress">
                {t("officer_app.desk.position", { n: String(position.n), total: String(position.total) })}
              </span>
            ) : null}
          </div>
          {/* 本次在台上做了多少(分诊的「已裁决」与「本次延后」)。落印即计,撤回或没提交成的减回去(`gone`)。 */}
          {gone.length || heldHere.length ? (
            <div className={s.sitting} data-testid="desk-sitting">
              {gone.length ? <span data-testid="desk-decided">{t("judgment.queue.session_decided", { n: String(gone.length) })}</span> : null}
              {heldHere.length ? (
                <>
                  <span>{t("judgment.queue.session_deferred", { n: String(heldHere.length) })}</span>
                  <Button size="sm" variant="secondary" className="gap-2" disabled={undefer.isPending} onClick={() => void restoreHeld()} aria-keyshortcuts="R" data-testid="desk-restore">
                    {t("judgment.claim.key_restore")}
                    <span className={s.kbd} aria-hidden="true">
                      R
                    </span>
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        {failed && !desk.data ? (
          <p className={s.note} role="alert">
            {t("caseDesk.load_failed")}{" "}
            <Button size="sm" onClick={() => void desk.refetch()}>
              {t("common.retry")}
            </Button>
          </p>
        ) : loading && flat.length === 0 ? (
          <p className={s.note}>{t("common.loading")}</p>
        ) : flat.length === 0 ? (
          <div data-testid="desk-empty">
            {query ? (
              <p className={s.note}>{t("caseDesk.search_none")}</p>
            ) : (
              <EmptyState title={t("officer_app.desk.empty_title")} reason={t("officer_app.desk.empty_body")} />
            )}
          </div>
        ) : (
          groups.map(({ group, total, rows }) =>
            rows.length === 0 ? null : (
              <section key={group} data-testid={`desk-group-${group}`} aria-labelledby={`desk-group-${group}`}>
                <h2 id={`desk-group-${group}`} data-h2-role="column" className={s.groupHead}>
                  <span>{t(`officer_app.desk.groups.${group}`)}</span>
                  <span className={s.groupCount}>{String(query ? rows.length : total)}</span>
                </h2>
                <ul className={s.rows}>
                  {rows.map((row) => {
                    const tag = deskTag(t, row, group);
                    const line = [sourceLabel(t, row), courtLabel(t, row.court, locale), ...rowNotes(t, row, group, tag.deadline, day)].filter(Boolean).join(" · ");
                    return (
                      <li key={row.id}>
                        <button
                          type="button"
                          ref={(el) => {
                            if (el) rowRefs.current.set(row.id, el);
                            else rowRefs.current.delete(row.id);
                          }}
                          className={s.row}
                          aria-current={row.id === currentId ? "true" : undefined}
                          data-desk-row=""
                          data-leaving={leaving.includes(row.id) ? "" : undefined}
                          data-testid={`desk-row-${row.id}`}
                          onClick={() => {
                            select(row.id, true);
                            if (window.matchMedia?.("(max-width: 768px)")?.matches) {
                              pushedCase.current = true;
                              router.push(caseHref(row.id));
                            }
                          }}
                        >
                          <span className={s.rowName}>{row.soul_name}</span>
                          <span className={s.rowRight}>
                            <Badge tone={tag.tone} glyph={tag.glyph || undefined}>
                              {tag.text}
                            </Badge>
                            <span className={s.caseNo}>
                              <CaseNumber value={row.case_number} plain />
                            </span>
                          </span>
                          <span className={s.rowLine} title={line}>
                            {line}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ),
          )
        )}
      </section>

      <section ref={caseRef} className={s.case} aria-label={t("caseDesk.open_case")} data-testid="desk-case">
        {current && position ? (
          <OpenCase
            row={current.row}
            group={current.group}
            position={position}
            onBack={() => {
              if (pushedCase.current) {
                pushedCase.current = false;
                router.back();
              } else router.replace(caseHref(null), { scroll: false });
            }}
            onNext={() => select(step(ids, currentId, 1), true)}
            onOpen={() => open(current.row.id)}
            claim={claimable ? { busy: move.isPending, run: () => move.mutate({ id: current.row.id, kind: "claim" }) } : null}
            hold={holdable ? { busy: defer.isPending, run: () => setHolding(current.row.id) } : null}
            reassign={canAssign ? { busy: reassign.isPending, run: () => setReassigning({ id: current.row.id, name: orEmpty(current.row.soul_name) }) } : null}
            release={releasable ? { busy: move.isPending, run: () => move.mutate({ id: current.row.id, kind: "release" }) } : null}
          />
        ) : (
          <p className={s.empty}>{t("caseDesk.pick")}</p>
        )}
      </section>

      {/* 判栏(第四十六批第一节):最右一栏,底 surface-1,左边一条 1px 线通到底,不加阴影。栏头一行「判栏 · 1–4 · ⌘⏎」。
          <1280 收成卷宗下面的判决条(1–4 与落印一行);393 不画(窄屏照旧打开卷宗)。 */}
      <aside className={s.side} aria-label={t("caseDesk.verdict.rail")} data-testid="desk-side">
        <h2 id="desk-rail-head" data-h2-role="column" className={s.railHead}>
          <span>{t("caseDesk.verdict.rail")}</span>
          <span className={s.railKeys} aria-hidden="true">
            {`1–4 · ${k("⌘⏎")}`}
          </span>
        </h2>
        {current ? (
          <VerdictRail
            key={current.row.id}
            row={current.row}
            group={current.group}
            claim={claimable ? { busy: move.isPending, run: () => move.mutate({ id: current.row.id, kind: "claim" }) } : null}
            draft={restored?.id === current.row.id ? restored : null}
            paused={layerOpen}
            onSeal={seal}
            onOpen={() => open(current.row.id)}
          />
        ) : null}
        {/* 撤回条(第 4 条):判栏底部,盖住落印区,不用全局 toast。两行字 + 描边的「撤回 ⌘Z」;底边 2px、墨 60% 的线 5 秒线性缩完。
            悬停不暂停:到时提交是真的期限。 */}
        {sealWindow.staged ? (
          <div className={s.undo} data-testid="desk-undo">
            <span className={s.undoWhat}>
              {`${sealWindow.staged.name} · `}
              <DomainEnum namespace={verdictNamespace(t, sealWindow.staged.civilization, sealWindow.staged.verdict)} value={sealWindow.staged.verdict} />
            </span>
            <span className={s.undoNote}>{t("judgment.queue.sealed", { n: String(UNDO_MS / 1000) })}</span>
            <Button size="sm" variant="secondary" className={s.undoButton} onClick={undo} aria-keyshortcuts="Meta+Z Control+Z U" data-testid="desk-undo-button">
              {t("judgment.queue.undo")}
              <span className={s.kbd} aria-hidden="true">
                {k("⌘Z")}
              </span>
            </Button>
            <span key={sealWindow.staged.id} className={s.undoClock} style={{ animationDuration: `${UNDO_MS}ms` }} aria-hidden="true" />
          </div>
        ) : null}
      </aside>

      <SealReadbackDialog item={asking} onCancel={() => setAsking(null)} onConfirm={confirmAsked} />
      <DeferDialog isOpen={holding !== null} count={1} pending={defer.isPending} onCancel={() => setHolding(null)} onConfirm={confirmHold} />
      <ReassignDialog
        isOpen={reassigning !== null}
        ids={reassigning ? [reassigning.id] : []}
        count={1}
        pending={reassign.isPending}
        onCancel={() => setReassigning(null)}
        onConfirm={confirmReassign}
      />
      <p className="sr-only" aria-live="polite" data-testid="desk-seal-announce">
        {sealNote}
      </p>

      <p className="sr-only" aria-live="polite" data-testid="desk-announce">
        {announce}
      </p>
    </div>
  );
}
