"use client";

import { localName } from "@soulledger/core/domain/localName";
import { pad2 } from "@soulledger/core/domain/dates";
import { hasNoRebirth, thisLifeLabel } from "@soulledger/core/domain/lifeLabel";
import { courtLabel } from "@soulledger/core/domain/courts";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { useCallback, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter, useParams } from "next/navigation";
import { useI18n } from "@/src/contexts/I18nContext";
import { tenantLabel } from "@/src/lib/domainNames";
import { useToast } from "@/src/contexts/ToastContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { useRecordOpened } from "@/src/lib/recentOpened";
import {
  soulsApi,
  judgmentApi,
  dispositionApi,
  reincarnationApi,
  eventsApi,
  Judgment,
  Disposition,
  Reincarnation,
  SoulEvent,
  SoulRecordEntry,
} from "@soulledger/core/api";
import { ledgerApi, type LedgerInheritance } from "@soulledger/core/api/ledger";
import {
  rebirthBlockedOf,
  rebirthQuotaFullOf,
  proposePathRefusalOf,
  rebirthConsentRequiredOf,
  rebirthReasonRequiredOf,
  rebirthTermEndOf,
  soupNotTakenOf,
  soupRefusalOf,
  type RebirthQuotaFull,
} from "@soulledger/core/api/reincarnation";
import { REBIRTH_QUOTA_KEY, useRebirthQuota } from "@/src/components/souls/RebirthQuota";
import { useSoul, useSoulLedger, useDeleteSoul, useArchiveSoul, useUnarchiveSoul } from "@soulledger/core/hooks/useSouls";
import { isArchivableConflict } from "@soulledger/core/api";
import { fetchFailureOf, responseCode, problemDetail, responseStatus } from "@soulledger/core/api/client";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError } from "@/src/components/ui/PageError";
import { useJudgments } from "@soulledger/core/hooks/useJudgments";
import { useSoulAccountChain } from "@soulledger/core/hooks/useSoulAccounts";
import { useDispositions } from "@soulledger/core/hooks/useDispositions";
import { dispositionKeys, judgmentKeys, soulAccountKeys, soulKeys } from "@soulledger/core/query_keys";
import { releaseRefusalOf } from "@soulledger/core/api/disposition";
import { SoulEditModal } from "@/src/components/souls/SoulEditModal";
import { OwnerOrgField } from "@/src/components/organizations/OwnerOrgField";
import { SoulKarmaLedgerCard } from "@/src/components/souls/SoulKarmaLedgerCard";
import type { RebirthFormValue } from "@/src/components/souls/RebirthFormSelect";
import { SoulInfoCard } from "@/src/components/souls/detail/SoulInfoCard";
import { CapturePanel } from "@/src/components/souls/detail/CapturePanel";
import { DiyuStationStrip } from "@/src/components/souls/detail/DiyuRows";
import { TudiRegisterDeathDialog } from "@/src/components/tudi-gods/TudiRegisterDeathDialog";
import { mayRegisterUnder } from "@/src/components/tudi-gods/tudiDisplay";
import { untimelyLine } from "@/src/components/judgment/DiyuCaseFields";
import { SoulActionsCard } from "@/src/components/souls/detail/SoulActionsCard";
import { SoulHeaderActions } from "@/src/components/souls/detail/SoulHeaderActions";
import { SoulTimelineColumn } from "@/src/components/souls/detail/SoulTimelineColumn";
import { useMorePages } from "@/src/components/souls/detail/useMorePages";
import { SoulDeleteModal } from "@/src/components/souls/detail/SoulDeleteModal";
import { ArchiveBanner, ArchiveDialog } from "@/src/components/archive/ArchiveParts";
import { CorrectSettlementDialog } from "@/src/components/souls/detail/CorrectSettlementDialog";
import { LostBanner, LostTransitionDialog, latestLostEvent } from "@/src/components/souls/detail/LostTransitionDialog";
import { MarkDeadDialog } from "@/src/components/souls/detail/MarkDeadDialog";
import { StartWorkflowDialog } from "@/src/components/workflow/StartWorkflowDialog";
import { SoulJudgmentHistory } from "@/src/components/souls/detail/SoulLedgerSections";
import { SoulLedgerTabs } from "@/src/components/souls/detail/SoulLedgerTabs";
import { SoulBalance, SoulHeadingFigures, SoulMonogram } from "@/src/components/souls/detail/SoulFigures";
import { DateProblemsPanel } from "@/src/components/souls/DateProblemsPanel";
import { latest } from "@/src/components/souls/detail/soulProgress";
import { SoulLedgerBook } from "@/src/components/souls/SoulLedgerBook";
import { SoulAccountCard } from "@/src/components/soul-accounts/SoulAccountCard";
import { SentencePlanCard } from "@/src/components/sentence-plan/SentencePlanCard";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { usePermissions } from "@/src/hooks/usePermissions";
import { useConfirm } from "@/src/hooks/useConfirm";
import { useMenuButtonConfig } from "@/src/hooks/useMenuButtonConfig";
import { DomainEnum, IdentifierChip } from "@/src/components/ui/DomainValue";
import { resolveEnumDisplay, shortIdentifier } from "@/src/lib/domainDisplay";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { Skeleton } from "@/components/ui/skeleton";
import { formatHistoricalDate } from "@/lib/utils";
import { PageShell } from "@/src/components/ui/PageShell";
import { BackLink } from "@/src/components/ui/BackLink";
import { CivEmblem } from "@/src/components/brand/CivEmblem";
import { skinOfCivilization } from "@/src/lib/civSkin";
import { PrintFrame } from "@/src/components/print/PrintFrame";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { DOMAIN_BADGE, soulStateBadgeClass, soulStateGlyph } from "@/src/lib/soulStateBadge";
import { formatSoulCode } from "@soulledger/core/domain/soulCode";
import { DossierSpine } from "@/src/components/dossier/DossierSpine";
import { DossierTabs } from "@/src/components/dossier/DossierTabs";
import { dossierTabHrefs } from "@/src/components/dossier/dossierTabHrefs";
import { useSpineNow } from "@/src/components/dossier/useSpineNow";
import { dossierWhere } from "@/src/components/dossier/dossierWhere";
import { tudiGodListQuery } from "@soulledger/core/hooks/sharedQueries";

/** 详情页头上那两个徽章的形状。颜色由调用点给,形状只有一种。 */
/* D1:世数不是状态,更不给「轮回中」的色 —— 与状态徽章同一副 ink 字 / ink3 框。 */
const BADGE_SHAPE = "px-2 py-px font-mono text-2xs";

// 「还没到」的那一份,每种一个模块级常量。
// 这不是洁癖:这些数组是 prop,`?? []` 每次渲染都造一个新数组,而下游
// (SoulLifecycleTimeline 里六个 useMemo、DateProblemsPanel)全都按引用比。
// 从 useState 换成派生值时,identity 的稳定性是**原来就有**的性质,不是新加的
// 优化 —— 不写这几行就是在这次改动里悄悄弄丢它。
const NO_RECORDS: SoulRecordEntry[] = [];
const NO_JUDGMENTS: Judgment[] = [];
const NO_DISPOSITIONS: Disposition[] = [];
const NO_REINCARNATIONS: Reincarnation[] = [];
const NO_EVENTS: SoulEvent[] = [];

export default function SoulDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();
  // `tf` — translate with a code-level fallback for copy that has no key in
  // messages/*.json yet. It was declared here and drilled into four children as
  // a prop, which bought nothing: every one of them already called `useI18n()`
  // for `t`. It now lives on the context beside `t`, where "what happens when a
  // key is missing" is answered once for the app instead of once per page.
  const { t, tf, locale, formatDate } = useI18n();
  const { showToast } = useToast();
  const { tenantCode, user } = useTenant();
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isCorrectSettlementOpen, setIsCorrectSettlementOpen] = useState(false);
  const [lostDialog, setLostDialog] = useState<"mark" | "recall" | null>(null);
  // 「发起审批…」(W-11):⋯ 菜单里,持 `workflow.create` 才有;弹层里灵魂已填好且锁定。
  const [isStartWorkflowOpen, setIsStartWorkflowOpen] = useState(false);
  // 「以土地公名义登记死亡」(第五十七批 S-6):⋯ 菜单里,只地府、在世、持 `soul.die`,且能以某位土地公名义登记(下面 `mayRegisterByTudi`)。
  const [isTudiRegisterOpen, setIsTudiRegisterOpen] = useState(false);
  const [isMarkDeadOpen, setIsMarkDeadOpen] = useState(false);
  const [isOverflowMenuOpen, setIsOverflowMenuOpen] = useState(false);
  const { hasPermission } = usePermissions();
  // The rebirth destination. Was not state at all: handleReincarnate posted a
  // literal "HUMAN", so every soul this app ever reincarnated went into 人道
  // no matter what the six-path enum offered. HUMAN stays the default — 人道
  // is 苦乐参半 and the ordinary case — but it is now a default, not a fact.
  // null until the officer picks: then the 第十殿's suggestion (below, once the dispositions are in) stands.
  const [pickedRebirthForm, setRebirthForm] = useState<RebirthFormValue | null>(null);
  // 下一世部洲(第五十七批 S-3):只人道。"" = 同本世(本世登记了就照发本世的;后端收到空串会记成「不详」)。
  const [nextContinent, setNextContinent] = useState("");
  // 改了灵魂所愿的道要写原因(2026-10-29),随转世请求发出、记进转世事件。
  const [formReason, setFormReason] = useState("");
  // 办转世被配额拒了(409 rebirth_quota_full):那句话留在操作卡里,换一道就清掉。
  const [quotaRefusal, setQuotaRefusal] = useState<RebirthQuotaFull | null>(null);
  // 办转世被 409 `soup_not_taken` 拒了(地府的灵魂还没饮汤):灵魂留在轮回中,操作卡里的孟婆汤那一块写说明。
  const [soupRefused, setSoupRefused] = useState(false);
  // 改道被 409 `rebirth_path_consent_required` 拒过:说的是灵魂所愿的那一道没有它的名额,与此刻选着哪一道无关。
  const [consentRefused, setConsentRefused] = useState(false);
  const confirm = useConfirm();

  const deleteSoulMutation = useDeleteSoul();
  const archiveSoulMutation = useArchiveSoul();
  const unarchiveSoulMutation = useUnarchiveSoul();
  // 删除被 409 `archivable` 拒了:确认框换成「不能删、可以归档」;「改为归档…」再开归档对话框。
  const [deleteBlocked, setDeleteBlocked] = useState(false);
  const [isArchiveOpen, setIsArchiveOpen] = useState(false);
  const queryClient = useQueryClient();

  // ── 这一页的服务端状态 ────────────────────────────────────────────────
  //
  // 这七份读取原本是七个 `useState`,由一个手写的 `loadSoulData()` 在
  // `useEffect` 里一次性灌满。那样写的代价不是重复,是**聋**:
  // `useMarkSoulDead` / `useTransitionSoul` / `useAddSoulRecord` /
  // `useUpdateSoul` 都在 onSuccess 里 invalidate `soulKeys.detail(id)` 或
  // `soulKeys.all`,`handleSoulStateChanged`(实时推送)两个都发 —— 而
  // 一个 `useState` 里的副本听不见任何 invalidate。页面只好自己补:
  // `handleEditSuccess() { loadSoulData(); }`,补的是它自己发起的那一次,
  // 别人发起的那些一次都补不到。所以一个法官开着这一页时,别处推来的状态变更
  // 就停在他屏幕上不动 —— 而 `eventInvalidationReachesCache.test.ts` 全程是绿的,
  // 因为它自己往 `soulKeys.detail` 上塞数据再问缓存收没收到,而不是问屏幕。
  //
  // 隔壁 `app/judgment/[id]/page.tsx:150-157` 早就是对的,并且在注释里写了理由。
  // 两个详情页里有一个在缓存上、另一个在缓存旁边,现在两个都在上面。
  //
  // 四份走 packages/core 的 hook(键都出自 `soulKeys` / `judgmentKeys` /
  // `dispositionKeys` 工厂);records / reincarnations / events 在包里没有对应
  // 的 hook,所以在这里就地 `useQuery` —— 键仍然挂在 `soulKeys.all` 前缀下,
  // 这样一次 `invalidateQueries({ queryKey: soulKeys.all })` 能同时够到它们。
  // 复数形式是刻意的:见 eventInvalidationReachesCache.test.ts 末尾那条
  // 「没有源文件用工厂族的单数形式做键」。
  const soulQuery = useSoul(id);
  const ledgerQuery = useSoulLedger(id);
  // SoulRecordEntry, not SoulRecord — the latter is an alias for Soul itself,
  // which is not what /souls/{id}/records/ returns. And /souls/{id}/records/
  // answers with a bare array (the @action returns serializer.data directly),
  // so there is no `.results` here — all four list endpoints below (judgments,
  // dispositions, reincarnations, events) ARE paginated, and it is the other
  // way round for them.
  const recordsQuery = useQuery({
    queryKey: [...soulKeys.all, "records", id],
    queryFn: async (): Promise<SoulRecordEntry[]> => (await soulsApi.records(id)).data,
    enabled: !!id,
    staleTime: 30_000,
  });
  // 无 judgment.read 的人不发这个请求(只会拿到 403);身份带的案号一栏同样显示「—」。
  const canReadJudgments = hasPermission("judgment.read");
  const judgmentsQuery = useJudgments({ soul: id }, { enabled: canReadJudgments });
  const dispositionsQuery = useDispositions({ soul: id }, hasPermission("disposition.read"));
  // 存的是整页响应(带 count)。judgment/[id] 页用同一把键,在自己那边 `select` 出数组(2026-10-30 起共用)。
  const reincarnationsQuery = useQuery({
    queryKey: soulKeys.reincarnationTimeline(id),
    queryFn: async () => (await reincarnationApi.list({ soul: id })).data,
    enabled: !!id,
    staleTime: 30_000,
  });
  const eventsQuery = useQuery({
    queryKey: [...soulKeys.all, "events", "timeline", id],
    queryFn: async () => (await eventsApi.list({ soul: id })).data,
    enabled: !!id,
    staleTime: 30_000,
  });

  const soul = soulQuery.data ?? null;
  // 「以土地公名义登记死亡」:除 `tudi.register` 外,后端还要是某位土地公名下的官员或持 `tudi.manage`
  // (`tudi_views.register_death`)。不持 manage 时取土地公列表(与弹层同一个键)看自己名下有没有。
  const tudiCandidate = soul?.civilization === "CHINESE" && soul.current_state === "ALIVE" && hasPermission("tudi.register");
  const canManageTudi = hasPermission("tudi.manage");
  const tudiGods = useQuery({
    ...tudiGodListQuery(),
    enabled: tudiCandidate && !canManageTudi,
  });
  const mayRegisterByTudi =
    tudiCandidate && (canManageTudi || (tudiGods.data ?? []).some((g) => mayRegisterUnder(g, user?.id, false)));
  const accountChain = useSoulAccountChain(id, hasPermission("soul_account.read"));
  const ledger = ledgerQuery.data ?? null;
  const records = recordsQuery.data ?? NO_RECORDS;
  // 每种记录只取了第 1 页:「加载更多」把第 2..n 页接在后面,直到四种都取完 —— 不无声丢掉更早的记录。
  const [extraPages, setExtraPages] = useState(0);
  const moreJudgments = useMorePages(
    [...judgmentKeys.all, "soul-timeline", id],
    async (page) => (await judgmentApi.list({ soul: id, page: String(page) })).data,
    extraPages,
    canReadJudgments,
    judgmentsQuery.data?.count ?? 0,
    judgmentsQuery.data?.results.length ?? 0
  );
  const moreDispositions = useMorePages(
    [...dispositionKeys.all, "soul-timeline", id],
    async (page) => (await dispositionApi.list({ soul: id, page: String(page) })).data,
    extraPages,
    true,
    dispositionsQuery.data?.count ?? 0,
    dispositionsQuery.data?.results.length ?? 0
  );
  const moreReincarnations = useMorePages(
    soulKeys.reincarnationTimeline(id),
    async (page) => (await reincarnationApi.list({ soul: id, page: String(page) })).data,
    extraPages,
    true,
    reincarnationsQuery.data?.count ?? 0,
    reincarnationsQuery.data?.results.length ?? 0
  );
  const moreEvents = useMorePages(
    [...soulKeys.all, "events", "timeline", id],
    async (page) => (await eventsApi.list({ soul: id, page: String(page) })).data,
    extraPages,
    true,
    eventsQuery.data?.count ?? 0,
    eventsQuery.data?.results.length ?? 0
  );
  const judgments = useMemo(() => [...(judgmentsQuery.data?.results ?? NO_JUDGMENTS), ...moreJudgments.rows], [judgmentsQuery.data, moreJudgments.rows]);
  const dispositions = useMemo(() => [...(dispositionsQuery.data?.results ?? NO_DISPOSITIONS), ...moreDispositions.rows], [dispositionsQuery.data, moreDispositions.rows]);
  // 按功过给的六道建议(docs/07 §四,2026-10-27):没有申请的灵魂不改就按它办,改了要写原因(2027-01-01)。
  // 没有建议(功过为负而不到地狱道:畜生 / 饿鬼由官员定,用户 2026-10-27)时不预选,官员选了才能办。
  const suggestedRebirthForm = (soul?.suggested_rebirth_form ?? null) as RebirthFormValue | null;
  // 六道只属于地府(按原属文明,同后端 `rebirth_form_for`;2026-10-27 G-2):希腊的再生是饮忘川后回来,
  // 没有道可选,不显示选择器、不发 `rebirth_form`(后端记成 OTHER「六道之外」,发了一道反而 400)。
  const sixPaths = (soul?.home_civilization ?? soul?.civilization) === "CHINESE";
  // 灵魂本世已批准的转生申请里选的道(2026-10-29):默认选它,其次才是第十殿的建议。
  const desiredRebirthForm = (sixPaths ? soul?.desired_rebirth_form ?? null : null) as RebirthFormValue | null;
  const rebirthForm: RebirthFormValue | null = sixPaths
    ? (pickedRebirthForm ?? desiredRebirthForm ?? suggestedRebirthForm ?? null)
    : null;
  const defaultRebirthForm = desiredRebirthForm ?? suggestedRebirthForm;
  const formOverridden = !!defaultRebirthForm && !!rebirthForm && rebirthForm !== defaultRebirthForm;
  const reincarnations = useMemo(() => [...(reincarnationsQuery.data?.results ?? NO_REINCARNATIONS), ...moreReincarnations.rows], [reincarnationsQuery.data, moreReincarnations.rows]);
  const events = useMemo(() => [...(eventsQuery.data?.results ?? NO_EVENTS), ...moreEvents.rows], [eventsQuery.data, moreEvents.rows]);
  const loadedAll =
    (!canReadJudgments || judgments.length >= (judgmentsQuery.data?.count ?? 0)) &&
    dispositions.length >= (dispositionsQuery.data?.count ?? 0) &&
    reincarnations.length >= (reincarnationsQuery.data?.count ?? 0) &&
    events.length >= (eventsQuery.data?.count ?? 0);
  const loadingMore = moreJudgments.loading || moreDispositions.loading || moreReincarnations.loading || moreEvents.loading;
  const loadMoreFailed = moreJudgments.failed || moreDispositions.failed || moreReincarnations.failed || moreEvents.failed;

  // `isLoading`,不是 `isPending`:后者在 `enabled: false` 时也是 true,那会让
  // 一个没有 id 的路由永远停在骨架屏上。语义和原来那个 `loading` 一致 ——
  // 七份里还有没到的就是「加载中」。差别只有一处,而且是往好的方向:后台
  // 重取(invalidate 之后那次)不再把已经画好的内容换回骨架。
  const loading =
    soulQuery.isLoading ||
    ledgerQuery.isLoading ||
    recordsQuery.isLoading ||
    judgmentsQuery.isLoading ||
    dispositionsQuery.isLoading ||
    reincarnationsQuery.isLoading ||
    eventsQuery.isLoading;

  const failure =
    soulQuery.error ??
    ledgerQuery.error ??
    recordsQuery.error ??
    judgmentsQuery.error ??
    dispositionsQuery.error ??
    reincarnationsQuery.error ??
    eventsQuery.error ??
    null;

  /**
   * 「这个灵魂的服务端状态可能动了」—— 一处。
   *
   * 上面七份读取分属三个键族。`soulKeys.all` 前缀能够到其中五份(soul /
   * ledger / records / reincarnations / events),另外两份要各自的族。
   * 这不是 `loadSoulData` 换了个名字:它不取数据,它只把缓存标脏,于是**每一个
   * 在看这些键的组件**都会重取,而不只是这一页;并且没有在看的那些不会。
   */
  const refreshSoulViews = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: soulKeys.all });
    queryClient.invalidateQueries({ queryKey: judgmentKeys.all });
    queryClient.invalidateQueries({ queryKey: dispositionKeys.all });
    // 登记死亡会顺手开本世账号:「灵魂账号」一栏也要重取,否则停在「尚未开通」(走查 2026-12-30)。
    queryClient.invalidateQueries({ queryKey: soulAccountKeys.all });
  }, [queryClient]);

  // The three cosmologies do not share a mechanic, so this card cannot share a
  // name: CHINESE nets merit against demerit in a standing account, EGYPTIAN
  // weighs the heart once against a threshold, EUROPEAN judges then absolves.
  // `civilization` is UNKNOWN for a misconfigured tenant and undefined until
  // the soul loads; both land on the neutral label.
  const ledgerLabel = tf(`ledger.civ.${soul?.civilization}`, t("ledger.civ.UNKNOWN"));

  // 409 rebirth_not_applicable means this soul's cosmology is terminal
  // (Egyptian judgment ending at Aaru/Ammit, European ending at
  // Heaven/Hell/Purgatory-then-Heaven) — there is no next life, so that's
  // treated as a normal "no data" result (null) rather than a query error.
  // That keeps it out of retry and error-toast paths entirely.
  const inheritanceQuery = useQuery({
    queryKey: soulKeys.inheritance(id),
    queryFn: async (): Promise<LedgerInheritance | null> => {
      try {
        const res = await ledgerApi.inheritance(id);
        return res.data;
      } catch (e: unknown) {
        if (responseStatus(e) === 409) {
          return null;
        }
        throw e;
      }
    },
    // 没有来世的文明(欧洲、埃及)必答 409:不发(走查 2026-12-30)。
    enabled: !!id && !!soul && !hasNoRebirth(soul.civilization),
    staleTime: 30_000,
  });

  /** 409 `no_city_god`(本殿没有能收案的城隍)→ 那句说明;别的错误为 null。 */
  function noCityGod(err: unknown) {
    return responseCode(err) === "no_city_god" ? t("judgment.error.no_city_god") : null;
  }

  // ── 操作卡上的动作:每个一个 mutation ─────────────────────────────────
  //
  // 此前是一个 `actionLoading` 字符串 + 每个动作手写 try / finally 去置它、清它。
  // 现在「哪个动作在跑」就是各 mutation 的 `isPending`,下面 `actionLoading` 只是把它
  // 译回操作卡认的那个名字。失效与拒绝文案逐条照旧。

  const dieMutation = useMutation({
    // 日期由 MarkDeadDialog 定(F-DEATH-01):已录死亡日的不发(后端沿用),没录的发官员填的那天。
    mutationFn: ({ soulId, deathDate, location }: { soulId: string; deathDate?: string; location: string }) =>
      soulsApi.die(soulId, { ...(deathDate && { death_date: deathDate }), ...(location && { location }) }),
    onSuccess: () => {
      // 直接调 API 而不是用 `useMarkSoulDead`,是有意的:那个 hook 的 onError
      // 走 `notify` 报一句固定文案,而这里要显示后端给的 `detail`。
      // 它的 onSuccess 做的事就是下面这一行 —— 只是这里连判决/处置一起标脏,
      // 因为 Soul.die() 会顺手开一份判决(apps/souls/models.py)。
      setIsMarkDeadOpen(false);
      refreshSoulViews();
      // The success path said nothing at all until now, while every failure
      // path on this page toasts. So the only evidence that an irreversible
      // state change had landed was the action card swapping to a different
      // set of buttons — and that same card also swaps when a WebSocket push
      // from another operator changes the soul underneath you
      // (`handleSoulStateChanged`). One ambiguous signal for two different
      // causes is not a confirmation.
      showToast(t("souls.detail.mark_dead_success"), "success");
    },
    // 本殿没有能收案的城隍(409 `no_city_god`,2026-10-29):死亡不登记,说清要先设兜底城隍。
    // 日期与生年对不上(400,`apps.souls.dates` 的码):写那个码的话,不写后端的英文。
    onError: (e) => {
      const key = `souls.detail.date_problems.codes.${responseCode(e)}`;
      showToast(noCityGod(e) ?? (t(key) !== key ? t(key) : t("common.error")), "error");
    },
  });

  // 重算功过(`POST /ledger/calculate/<id>/`):把 Soul 上存的功 / 过按全部事项重新算一遍。
  // 页头的数读的就是 Soul 自己的 `merit_score` / `demerit_score`(SoulFigures),所以成功后标脏灵魂那一族。
  const recalculateMutation = useMutation({
    mutationFn: (soulId: string) => ledgerApi.recalculate(soulId),
    onSuccess: () => {
      refreshSoulViews();
      showToast(t("souls.detail.recalculate_success"), "success");
    },
    // 后端的 404 / 403 文案是英文的 `message`,这里统一用自己的一句。
    onError: () => showToast(t("souls.detail.recalculate_failed"), "error"),
  });

  const startJudgmentMutation = useMutation({
    mutationFn: async (target: NonNullable<typeof soul>) => {
      // Soul.die() already opens a judgment when it moves the soul to JUDGING
      // (apps/souls/models.py), so creating one here unconditionally left every
      // soul with a duplicate pending judgment alongside the real one. Reuse
      // the open judgment if there is one.
      //
      // Asked of the server, not found in `judgments`: that is page one (20
      // rows) of this soul's judgments, so an open one on page two was missed
      // and a duplicate created. `JudgmentFilter` takes `is_final`. (FL-19)
      const open = (await judgmentApi.list({ soul: target.id, is_final: "false" })).data.results[0];
      return open
        ? open.id
        : (await judgmentApi.create({ soul: target.id, civilization: target.civilization })).data.id;
    },
    onSuccess: (judgmentId) => router.push(`/judgment/${judgmentId}`),
    onError: (e) => showToast(noCityGod(e) ?? (problemDetail(e) || e?.message || "Failed"), "error"),
  });

  const reincarnateMutation = useMutation({
    // 不带 disposition_id(F-REB-01):转世只在候转世时办,那时本世处置都已执行;带一份未执行的必 409。
    mutationFn: () =>
      reincarnationApi.reborn({
        soul_id: soul?.id,
        // 不传 new_identity:服务端缺省用灵魂原名(`ReincarnationService.reborn`)。此前写死英文「名 (rebirth)」,
        // 而那个值会写回 `soul.name` —— 每转一世名字后面多一截英文。
        ...(sixPaths && rebirthForm ? { rebirth_form: rebirthForm } : {}),
        ...(formOverridden ? { rebirth_form_reason: formReason.trim() } : {}),
        ...(sixPaths && rebirthForm === "HUMAN" && (nextContinent || soul?.birth_continent)
          ? { rebirth_continent: nextContinent || soul?.birth_continent }
          : {}),
      }),
    onSuccess: () => {
      // 转生会写出一条新的处置执行记录,所以这里用三族全标脏的那一个。
      refreshSoulViews();
      // Same as `dieMutation` above: silent success, loud failure. Reincarnation
      // additionally ticks the `generation` badge, which moved with no word.
      showToast(t("souls.detail.reincarnate_success"), "success");
      void queryClient.invalidateQueries({ queryKey: REBIRTH_QUOTA_KEY });
    },
    onError: (e) => {
      // 这一道本月满了(并发时刚被用完):不弹 toast,同一句话出现在操作卡里,灵魂留在原处。
      if (soupNotTakenOf(e)) {
        setSoupRefused(true);
        refreshSoulViews();
        return;
      }
      const full = rebirthQuotaFullOf(e);
      if (full) {
        setQuotaRefusal(full);
        void queryClient.invalidateQueries({ queryKey: REBIRTH_QUOTA_KEY });
        return;
      }
      const blocked = rebirthBlockedOf(e);
      if (blocked) {
        const end = rebirthTermEndOf(e);
        showToast(
          // `plan_in_progress` 在地府仍说「受刑计划」(第十二批 1.2)。
          t(civKey(t, `reincarnation.error.${blocked}`, soul?.home_civilization ?? soul?.civilization), { name: soul?.name ?? "", date: end ? formatHistoricalDate(end) ?? "" : "" }),
          "error"
        );
        return;
      }
      // 所愿的道没有它的名额:操作卡里说明,按钮换成「提请改道」。
      if (rebirthConsentRequiredOf(e)) {
        setConsentRefused(true);
        refreshSoulViews();
        return;
      }
      const wanted = rebirthReasonRequiredOf(e);
      if (wanted) {
        const form = wanted.desired ?? wanted.suggested;
        showToast(
          t(wanted.desired ? "reincarnation.error.rebirth_form_reason_required" : "reincarnation.error.rebirth_form_reason_required_suggested", {
            name: soul?.name ?? "",
            form: form ? t(`reincarnation.forms.${form}`) : "",
          }),
          "error"
        );
        return;
      }
      // 四大部洲只在地府的人道、没有建议时要官员选(400);其余认不出的码写通用句,不回显后端英文。
      const code = responseCode(e);
      showToast(
        code === "rebirth_continent_not_applicable"
          ? t("reincarnation.error.rebirth_continent_not_applicable")
          : code === "rebirth_form_required"
            ? t("reincarnation.error.rebirth_form_required", { name: soul?.name ?? "" })
            : t("common.error"),
        "error"
      );
    },
  });

  const proposeMutation = useMutation({
    mutationFn: ({ soulId, form, reason }: { soulId: string; form: string; reason: string }) =>
      reincarnationApi.proposePath(soulId, form, reason),
    onSuccess: () => {
      refreshSoulViews();
      showToast(t("reincarnation.propose.sent"), "success");
    },
    onError: (e) => {
      const code = proposePathRefusalOf(e);
      showToast(code ? t(`reincarnation.propose.error.${code}`) : t("common.error"), "error");
      if (code) refreshSoulViews();
    },
  });

  const releaseMutation = useMutation({
    mutationFn: (dispositionId: string) => dispositionApi.release(dispositionId),
    onSuccess: () => {
      refreshSoulViews();
      showToast(t("disposition.release_success"), "success");
    },
    onError: (e) => showToast(t(`disposition.release_error.${releaseRefusalOf(e) ?? "generic"}`), "error"),
  });

  const drinkSoupMutation = useMutation({
    mutationFn: (target: { id: string; name: string }) => reincarnationApi.drinkSoup(target.id),
    onSuccess: (_data, target) => showToast(t("mengpoSoup.registered_toast", { name: target.name }), "success"),
    onError: (e) => {
      const code = soupRefusalOf(e);
      showToast(code ? t(`mengpoSoup.error.${code}`) : t("common.error"), "error");
    },
    onSettled: () => refreshSoulViews(),
  });

  // 操作卡认的名字;喝汤不占它(此前也不占)。
  const actionLoading = dieMutation.isPending
    ? "die"
    : recalculateMutation.isPending
      ? "recalculate"
      : startJudgmentMutation.isPending
        ? "judge"
        : reincarnateMutation.isPending || proposeMutation.isPending
          ? "reincarnate"
          : releaseMutation.isPending
            ? "release"
            : "";

  function handleDie() {
    if (soul) setIsMarkDeadOpen(true);
  }

  function handleRecalculate() {
    if (!soul) return;
    const soulId = soul.id;
    confirm.ask(t("souls.detail.recalculate_confirm", { name: soul.name }), () => recalculateMutation.mutate(soulId));
  }

  function handleStartJudgment() {
    if (!soul) return;
    startJudgmentMutation.mutate(soul);
  }

  function handleReincarnate() {
    if (sixPaths && !rebirthForm) return;
    if (formOverridden && !formReason.trim()) return;
    setQuotaRefusal(null);
    // 执行、饮汤、释放都先问一句,唯独这一步不能撤回却点了就办(走查 2026-12-30)。
    // 写明转进哪一道、哪一洲(走查 2027-01-01 小 6);希腊没有道可选。
    const continent = rebirthForm === "HUMAN" ? nextContinent || soul?.birth_continent : "";
    const to = rebirthForm
      ? [t(`reincarnation.forms.${rebirthForm}`), continent ? t(`souls.birth_continent.${continent}`) : ""].filter(Boolean).join(" · ")
      : "";
    const name = soul?.name ?? "";
    confirm.ask(
      to ? t("souls.detail.reincarnate_confirm_to", { name, to }) : t("souls.detail.reincarnate_confirm", { name }),
      () => reincarnateMutation.mutate()
    );
  }

  function handleProposePath() {
    if (!soul || !rebirthForm || !formReason.trim()) return;
    proposeMutation.mutate({ soulId: soul.id, form: rebirthForm, reason: formReason.trim() });
  }

  function handleRelease(dispositionId: string) {
    releaseMutation.mutate(dispositionId);
  }

  // 孟婆汤那一块等它办完才收起确认(`SoupBlock` 的 busy),所以这一个要返回 Promise;失败已由 onError 报过。
  async function handleDrinkSoup() {
    if (!soul) return;
    await drinkSoupMutation.mutateAsync({ id: soul.id, name: soul.name }).catch(() => undefined);
  }

  function handleDeleteConfirm() {
    if (!soul) return;
    setIsDeleteModalOpen(true);
  }

  async function handleDelete(reason: string) {
    if (!soul) return;
    try {
      await deleteSoulMutation.mutateAsync({ id: soul.id, reason });
      router.push("/souls");
    } catch (error) {
      // 其他失败由 hook 报;可归档的 409 在这里换屏。
      if (isArchivableConflict(error)) setDeleteBlocked(true);
    }
  }

  function closeDeleteModal() {
    setIsDeleteModalOpen(false);
    setDeleteBlocked(false);
  }

  function handleArchive(reason: string) {
    if (!soul) return;
    archiveSoulMutation.mutate(
      { id: soul.id, reason },
      { onSuccess: () => { setIsArchiveOpen(false); closeDeleteModal(); } },
    );
  }

  // 身份带:题「灵魂详情」(v3 `soul-product`;面包屑末段是原始 id)。灵魂不对应单个案子,右栏写
  // 它最相关的一场:有未结的写未结那场,否则写最近一场已结的,后面跟「未结 / 已结」,点进审判详情;
  // 一场都没有就是「案号 —」。未结 = 无裁决且未终局(`open_judgments`,apps/judgment/models.py:
  // `verdict IS NULL AND is_final = False`),同一个灵魂同时只有一场。没读到列表(加载中 / 出错)
  // 不下结论,不画这一栏。「全部 N 场 ›」没做:审判列表页还不认 `?soul=`(后端的筛选有)。
  const hall = useHall(t("plaque.office.records"));
  const isOpenJudgment = (j: Judgment) => j.verdict === null && !j.is_final;
  const shownJudgment =
    judgments.find(isOpenJudgment) ?? latest(judgments.filter((j) => !isOpenJudgment(j)), (j) => j.created_at);
  const caseRef =
    !canReadJudgments || (judgmentsQuery.isSuccess && !shownJudgment)
      ? {}
      : shownJudgment
        ? {
            number: shownJudgment.case_number,
            href: `/judgment/${shownJudgment.id}`,
            label: t(isOpenJudgment(shownJudgment) ? "souls.detail.case_open" : "souls.detail.case_closed"),
            // 不止一场才有「全部 N 场 ›」;N 是列表接口的总数(`count`),不是这一页的条数。
            ...((judgmentsQuery.data?.count ?? 0) > 1
              ? { allHref: `/judgment?soul=${encodeURIComponent(id)}`, allCount: judgmentsQuery.data?.count }
              : {}),
          }
        : undefined;
  usePlaque({ title: t("plaque.soul"), hall, caseRef });
  // 「最近打开」记每一种进来的方式,不只搜索面板(D5)。与搜索面板记的是同一行字。
  useRecordOpened(user?.id, soulQuery.data ? { kind: "soul", id: soulQuery.data.id, href: `/souls/${soulQuery.data.id}`, title: soulQuery.data.name, sub: shortIdentifier(soulQuery.data.id) } : null);
  /* 卷宗脊与页签(第三十批第 3 步):与审判页同一份页头。脊的「现在」:地府读十三站与最相关那一场的殿,其余读行程。
     页签的后四节是本页的锚点;卷宗 = 这一页。 */
  const spine = useSpineNow({
    soulId: id,
    civilization: soul?.civilization,
    currentState: soul?.current_state,
    diyuStation: soul?.diyu_station,
    court: shownJudgment?.court,
  });
  const where = dossierWhere(t, spine.now, { diyuStation: soul?.diyu_station, locale });
  const tabHrefs = dossierTabHrefs(id, `/souls/${encodeURIComponent(id)}`);
  // 菜单按钮配置(第四十批 W-b):编辑与删除另要配置允许。在下面的提前返回之前取(hook 顺序)。
  const buttonOn = useMenuButtonConfig();
  // 本月转世配额(第五十一批 Q-3):只在真有转世可办时才问。
  const rebirthQuota = useRebirthQuota(soul?.current_state === "REINCARNATING").data;

  // Error state - only show when we have actual data fetch error, not during initial load
  // 数据范围(B8):灵魂本身读到 404 / 403 是「无权查看或已不存在」,不回显后端那句英文。
  if (failure && !soul && fetchFailureOf(soulQuery.error) === "gone") {
    return (
      <PageShell
        variant="page"
        title={t("plaque.soul")}
        backLink={
          <BackLink href="/souls">{t("souls.detail.back_to_list")}</BackLink>
        }
      >
        <EmptyState title={t("state.gone_title")} reason={t("state.gone_body")} />
      </PageShell>
    );
  }
  // 其余失败(500、断网、超时)是系统出错,不是「灵魂未找到」;也不回显后端或 axios 的英文。
  if (failure && !soul) {
    return (
      <PageShell
        variant="page"
        title={t("plaque.soul")}
        backLink={
          <BackLink href="/souls">{t("souls.detail.back_to_list")}</BackLink>
        }
      >
        <QueryError onRetry={refreshSoulViews} error={failure} />
      </PageShell>
    );
  }

  // Generation badge: cycle_count on a reincarnation record is "how many
  // times this soul has already been reborn" (0-indexed relative to the
  // original life), so the soul's current life number is the highest one
  // plus one. A soul that has never reincarnated has no reincarnation
  // records at all — showing "Life 1" on every never-reincarnated soul
  // (the overwhelming majority) would just be noise, so the badge is
  // omitted rather than defaulting to 1.
  const generation = reincarnations.length > 0
    ? Math.max(...reincarnations.map((r) => r.cycle_count)) + 1
    : null;

  // birth_date is the soul's original birth (the identity in birth_name),
  // not the current life's — a reincarnated soul has no recorded birth date
  // for its current identity. death_date is the most recent life's death
  // (null while alive), so a single trailing "—" reads as "ongoing" rather
  // than as a second empty placeholder.
  const birthDisplay = formatHistoricalDate(soul?.birth_date, locale);
  const deathDisplay = formatHistoricalDate(soul?.death_date, locale);
  const dateRangeText = birthDisplay
    ? deathDisplay
      ? `${birthDisplay} — ${deathDisplay}`
      : `${birthDisplay} —`
    : null;

  // 下面这四块提到 `return` 之前存成 const,理由是机械的而不是审美的:
  // src/__tests__/domainDisplayContract.test.tsx 的 §4.6 规则找的是枚举渲染
  // **上方最近的 `title=`**,而 PageShell 有一个叫 `title` 的 **prop** ——
  // 它是页面标题,不是 HTML 属性。把带枚举的节点直接内联进 PageShell 的插槽,
  // 那个 prop 就成了窗口里最近的 `title=`,规则会判定「原始成员没走 title」
  // 而报红 —— 而且那不是误报,真正的 `title={soul?.current_state}` 确实在它
  // 够不到的地方。提出来之后,每个窗口里唯一的 `title=` 都是 HTML 属性。
  // 暂居只读(2026-09-18):原属租户的官员看得到暂居在外的灵魂,但写操作后端一律 404。
  // 不给写按钮,比给了再失败诚实。暂居地自己的官员不受影响。
  const lastJudgment = latest(judgments, (j) => j.created_at);
  const readOnlyAway = Boolean(soul?.is_residing && soul.home_tenant && soul.home_tenant.code === tenantCode);

  const backLink = (
    <BackLink href="/souls">{t("souls.detail.back_to_list")}</BackLink>
  );

  // 标题:当前世的名字是这个灵魂今天被叫作什么。状态与世数挪到副标题行首
  // (v3 原型:名字下面一行「◇ 审判中」),身边不再有裸枚举文本。
  const headerTitle = loading ? <Skeleton className="h-7 w-48" /> : soul?.name;

  // 状态:字形 + 文字,不用颜色(v3)。§4.6 逐字:这个徽章曾经写着「ALIVE — 存活」,
  // 原始枚举和它的译名并排。枚举现在只住在 `title` 里 —— 排查的人看得见,读页面的人看不见。
  const stateBadge = (
    <span
      title={soul?.current_state}
      data-testid="soul-state"
      className={`${BADGE_SHAPE} ${soulStateBadgeClass(soul?.current_state)}`}
    >
      <span aria-hidden="true">{soulStateGlyph(soul?.current_state)} </span>
      {resolveEnumDisplay(t, "souls.states", soul?.current_state).label ?? t("common.value.unrecorded")}
    </span>
  );

  // 副标题:状态、世数、文明、这个灵魂出生时用的那个名字(只在它与标题不同时出现 ——
  // 同名就只是噪音)、属于那同一个出生身份的生卒区间、暂居。
  // `Skeleton` renders a <div>, and PageShell's subtitle slot renders a <p>.
  // React reported it by name: "In HTML, <div> cannot be a descendant of <p>",
  // followed by "Hydration failed because the server rendered HTML didn't
  // match the client" -- the subtree was thrown away and re-rendered on every
  // load of this page. (Not the known dev-server Skeleton noise in MEMORY.md:
  // that one is a concurrent on-demand-compile artefact. This reproduced on a
  // single worker, every time, with React naming the tag nesting.)
  const headerSubtitle = loading ? (
    <Skeleton as="span" className="inline-block h-4 w-64" />
  ) : (
    <span className="flex items-center gap-2 flex-wrap">
      {stateBadge}
      {/* 「在哪」:站 · 界域(第三十批第 3 步),与脊同一份 `spineNow`;殿已在这一行后面(最近一份判决),不重复。 */}
      {where.length > 0 && <span data-testid="dossier-where">{where.join(" · ")}</span>}
      {generation !== null && (
        <span className={`${BADGE_SHAPE} ${DOMAIN_BADGE}`} title={soul?.civilization ?? undefined}>
          {thisLifeLabel(t, soul?.civilization, generation) ?? tf("souls.detail.generation", "Life {{n}}", { n: String(generation) })}
        </span>
      )}
      <DomainEnum namespace="souls.civilizations" value={soul?.civilization} />
      {/* 规范 v1 页头副行「文明 · 殿 · 判官」:殿与判官取最近一份判决的
          `court` / `judge_name`。没有判决、或判决没写,就不出现 —— 这是摘要,
          空着的那一格在「全部审判」里有它的 MissingValue。 */}
      {[courtLabel(t, lastJudgment?.court, locale), localName(lastJudgment, locale, "judge_name")].filter(Boolean).map((part, i) => (
        <span key={i} className="contents">
          <span aria-hidden="true">·</span>
          <span>{part}</span>
        </span>
      ))}
      {/* previous_identity 与 dateRangeText 合并成一句(Stage 3 文档缺陷 #4)
          —— 生卒日期属于 birth_name 那一世,不属于标题上那个当前名字,拆成
          两段独立的尾巴会让这份归属变得含糊。下面生命周期脊柱上的分世带负责
          完整的多世拆分;这里只是一句摘要。 */}
      {soul?.birth_name && soul.birth_name !== soul.name && (
        <>
          <span aria-hidden="true">·</span>
          <span>
            {tf("souls.detail.previous_identity", "Formerly {{name}}", { name: soul.birth_name })}
            {dateRangeText ? ` (${dateRangeText})` : ""}
          </span>
        </>
      )}
      {/* 暂居(2026-09-17:调拨不是迁籍)。上面的文明是此刻管辖的文明;原属写在这里,
          因为转生资格按它算 —— 只看页头的文明会以为这个灵魂没有下一世。 */}
      {soul?.is_residing && soul.home_tenant && (
        <>
          <span aria-hidden="true">·</span>
          {readOnlyAway ? (
            <span data-testid="soul-residing-read-only" title={soul.tenant_code}>
              {tf("souls.detail.residing_read_only", "Residing in {{tenant}} · read-only", { tenant: tenantLabel(t, { code: soul.tenant_code }, locale) })}
            </span>
          ) : (
            <span data-testid="soul-residing" title={soul.home_tenant.code}>
              {tf("souls.detail.residing", "Residing here · home: {{tenant}}", { tenant: tenantLabel(t, soul.home_tenant, locale) })}
            </span>
          )}
        </>
      )}
      {(!soul?.birth_name || soul.birth_name === soul.name) && dateRangeText && (
        <>
          <span aria-hidden="true">·</span>
          <span>{dateRangeText}</span>
        </>
      )}
    </span>
  );

  // eyebrow「灵魂 / ID」(v3 `SOUL / SL-…`)。全站唯一展示 UUID 的地方 —— 见
  // src/lib/domainDisplay.ts 的 IDENTIFIER_POLICY:页面所讲的那个实体,一次,在页头,
  // 可复制,且永不代替名字。
  const eyebrow = soul?.id ? (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <span>{t("souls.detail.profile.eyebrow")}</span>
      <span aria-hidden="true" data-print-hide="">/</span>
      <IdentifierChip id={soul.id} ariaLabel={tf("souls.detail.copy_id_aria", "Copy soul ID")} />
    </span>
  ) : undefined;

  // 更正结案:后端按码名 `soul.correct_settlement`(默认只有 ADMIN 持有)+ 只收 SETTLED;
  // 两条都不满足就连菜单项都没有,而不是点了再吃 400 / 403。
  const canCorrectSettlement = Boolean(soul && soul.current_state === "SETTLED" && hasPermission("soul.correct_settlement"));
  // 标记失踪 / 召回(第五十批):`soul.transition`,没有就不出现(不置灰)。
  const canTransition = hasPermission("soul.transition");
  // 已归档的详情只读:编辑、删除、状态动作都不显示,取消归档只在顶部横条里。
  const archived = Boolean(soul?.is_archived);
  const headerActions = !loading && soul && !readOnlyAway && !archived ? (
    <SoulHeaderActions
      /* 菜单按钮配置关掉的就不交给它;权限门在组件里照旧。 */
      onEdit={buttonOn("souls.edit") && hasPermission("soul.update") ? () => setIsEditModalOpen(true) : undefined}
      onDelete={buttonOn("souls.delete") ? handleDeleteConfirm : undefined}
      onCorrectSettlement={canCorrectSettlement ? () => setIsCorrectSettlementOpen(true) : undefined}
      onMarkLost={soul.current_state === "DISPOSED" && canTransition ? () => setLostDialog("mark") : undefined}
      onRecall={soul.current_state === "LOST" && canTransition ? () => setLostDialog("recall") : undefined}
      onRecalculate={hasPermission("ledger.calculate") ? handleRecalculate : undefined}
      onStartWorkflow={hasPermission("workflow.create") ? () => setIsStartWorkflowOpen(true) : undefined}
      onRegisterByTudi={mayRegisterByTudi ? () => setIsTudiRegisterOpen(true) : undefined}
      isOverflowMenuOpen={isOverflowMenuOpen}
      setIsOverflowMenuOpen={setIsOverflowMenuOpen}
    />
  ) : null;

  // 「全部功过记录」:业力总账(文明读法、原始 / 衰减后、一生图、下一世继承)在上,
  // 逐条账页(功过台账)跟在它自己的合计下面。
  const recordsPanel = loading ? (
    <div className="space-y-3 p-6">
      <Skeleton className="h-4 w-24" />
      <Skeleton className="h-6 w-full" />
      <Skeleton className="h-6 w-full" />
    </div>
  ) : ledger ? (
    <div className="space-y-6 p-6">
      <SoulKarmaLedgerCard
        ledgerLabel={ledgerLabel}
        reading={ledger.reading}
        meritScore={ledger.merit_score}
        demeritScore={ledger.demerit_score}
        karmicBalance={ledger.karmic_balance}
        recordCount={ledger.record_count}
        records={ledger.records}
        inheritance={inheritanceQuery.data ?? null}
        life={
          soul
            ? {
                index: soul.life_index ?? 0,
                civilization: soul.civilization,
                inheritedMerit: soul.inherited_merit,
                inheritedDemerit: soul.inherited_demerit,
              }
            : null
        }
      />
      <SoulLedgerBook
        records={ledger.records}
        civilization={soul?.civilization}
        edit={soul && !archived && hasPermission("ledger.manage") ? { soulId: soul.id, civilization: soul.civilization, soulState: soul.current_state, soulName: soul.name } : undefined}
        decide={soul && !readOnlyAway && !archived && hasPermission("judgment.execute") ? { soulId: soul.id, userId: user?.id } : undefined}
      />
    </div>
  ) : (
    <div className="p-6">
      <h3 title={soul?.civilization} className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))] mb-2">{ledgerLabel}</h3>
      <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("souls.detail.no_ledger")}</p>
    </div>
  );

  const judgmentsPanel = loading ? (
    <div className="space-y-3 p-6">
      <Skeleton className="h-6 w-full" />
      <Skeleton className="h-6 w-full" />
    </div>
  ) : (
    <SoulJudgmentHistory judgments={judgments} />
  );

  // 页脚:当前这一世账号的灵魂编号(账号卡用的是同一份查询,键相同,不多发请求);
  // 没开通账号、没有读账号的权限或还没加载到,就印灵魂名 —— 每页都认得出是谁的档案。永不印内部 UUID。
  const currentAccount = accountChain.data?.find((a) => a.retired_at === null);
  const printRef = currentAccount ? formatSoulCode(currentAccount.soul_code) : (soul?.name ?? null);
  return (
    <PrintFrame hall={hall} reference={printRef} referenceLabel={currentAccount ? t("print.soul_no") : ""}>
    <PageShell
      variant="page"
      kind="dossier"
      backLink={backLink}
      eyebrow={eyebrow}
      spine={<DossierSpine civ={spine.civ} now={spine.now} />}
      tabs={
        <DossierTabs
          current="dossier"
          hrefs={tabHrefs}
          civilization={soul?.civilization}
          counts={{ merits: ledger ? ledger.record_count : null, events: eventsQuery.data?.count ?? null, lives: reincarnationsQuery.data?.count ?? null }}
        />
      }
      leading={loading ? <Skeleton className="h-13 w-13 md:h-16 md:w-16" /> : <SoulMonogram name={soul?.name} />}
      title={headerTitle}
      subtitle={headerSubtitle}
      actions={headerActions}
      aside={
        soul && !loading ? (
          // 页头右侧一枚淡淡的天体仪(G 版,外环自己慢转,进页时淡入;2026-11-10 用户定把徽记效果铺到这里)。
          // 它自己占一格,排在功过的右边:此前垫在数字底下,第二个数读不清(用户 2026-12-31)。放不下的宽度(<1024)不画。
          <div className="flex items-center gap-4">
            <SoulHeadingFigures soul={soul} />
            {skinOfCivilization(soul.civilization) && (
              <CivEmblem civ={skinOfCivilization(soul.civilization)!} size={136} className="soul-head-emblem shrink-0 -my-12 -mr-6 max-lg:hidden" />
            )}
          </div>
        ) : undefined
      }
    >
      {soul && !loading && (
        <ArchiveBanner
          record={soul}
          onUnarchive={hasPermission("soul.delete") ? () => unarchiveSoulMutation.mutate(soul.id) : undefined}
          pending={unarchiveSoulMutation.isPending}
        />
      )}

      {soul && !loading && soul.current_state === "LOST" && <LostBanner event={latestLostEvent(events)} />}

      {/* 所属机构(数据范围 B3a):持 soul.update 可改;暂居只读与已归档不给改。 */}
      {soul && !loading && (
        <OwnerOrgField
          orgId={soul.owner_org}
          orgName={localName(soul, locale, "owner_org_name")}
          tenantId={soul.tenant}
          canChange={hasPermission("soul.update") && !readOnlyAway && !archived}
          onSave={async (orgId) => {
            await soulsApi.update(soul.id, { owner_org: orgId });
            refreshSoulViews();
          }}
        />
      )}

      {/* 日期问题 —— 没有就什么都不画。放在最前:坏日期动摇下面每一份读数与每一条记录。 */}
      {!loading && soul && (
        <DateProblemsPanel
          soulId={soul.id}
          soulProblems={soul.date_problems}
          records={records}
          onChanged={refreshSoulViews}
        />
      )}

      {/* 十三站行程条(第五十七批 S-1):身份栏之上满宽,只地府;不在路上只一行灰字。 */}
      {soul && !loading && (
        <DiyuStationStrip soul={soul} canMove={canTransition && !readOnlyAway && !archived} />
      )}

      {/* v3 三栏(原型 `.soul-detail-grid`):身份 | 账页 | 功过。
          1024:身份 | 账页,功过接在身份栏下面(原型是落到两栏之下占满一行 —— 中栏比原型长得多,那样会把功过推到页底,见报告「需要拍板」);768:身份 | 功过,账页占第二行;
          768 以下单栏,按身份、功过、账页的顺序(原型注 03)。 */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-[190px_minmax(0,1fr)] lg:grid-rows-[auto_1fr] xl:grid-cols-[220px_minmax(0,1fr)_220px]">
        <div className="order-1 min-w-0 space-y-4 lg:col-start-1 lg:row-start-1">
          <SoulInfoCard soul={soul} loading={loading} birthDisplay={birthDisplay} deathDisplay={deathDisplay} />
          {soul && soul.civilization === "CHINESE" && !readOnlyAway && !archived && (
            <CapturePanel soul={soul} canIssue={hasPermission("capture.issue")} canExecute={hasPermission("capture.execute")} />
          )}

          {!readOnlyAway && !archived && (
            <SoulActionsCard
              soul={soul}
              loading={loading}
              actionLoading={actionLoading}
              dispositions={dispositions}
              reincarnations={reincarnations}
              sixPaths={sixPaths}
              rebirthForm={rebirthForm}
              nextContinent={nextContinent}
              onNextContinentChange={setNextContinent}
              suggestedRebirthForm={suggestedRebirthForm}
              desiredRebirthForm={desiredRebirthForm}
              formReason={formReason}
              onFormReasonChange={setFormReason}
              onRebirthFormChange={(form) => {
                setRebirthForm(form);
                setQuotaRefusal(null);
              }}
              quotaRefusal={quotaRefusal}
              soupRefused={soupRefused}
              consentRefused={consentRefused}
              onProposePath={handleProposePath}
              onDrinkSoup={handleDrinkSoup}
              quota={rebirthQuota}
              untimely={shownJudgment?.untimely && isOpenJudgment(shownJudgment) ? untimelyLine(shownJudgment, t, formatDate, locale) : ""}
              onDie={handleDie}
              onStartJudgment={handleStartJudgment}
              onReincarnate={handleReincarnate}
              onRelease={handleRelease}
            />
          )}
        </div>

        <div className="order-3 min-w-0 space-y-4 md:col-span-full lg:col-span-1 lg:col-start-2 lg:row-span-2 lg:row-start-1">
          <div id="dossier-merits" className="scroll-mt-28">
            <SoulLedgerTabs
              judgmentCount={judgments.length}
              recordCount={ledger ? ledger.record_count : null}
              judgments={judgmentsPanel}
              records={recordsPanel}
            />
          </div>

          <div id="dossier-events" className="scroll-mt-28">
            <SoulTimelineColumn
              soul={soul}
              loading={loading}
              ledger={ledger}
              judgments={judgments}
              dispositions={dispositions}
              reincarnations={reincarnations}
              events={events}
              hasMore={!loadedAll}
              loadingMore={loadingMore}
              loadMoreFailed={loadMoreFailed}
              onLoadMore={() => setExtraPages((n) => n + 1)}
              birthDisplay={birthDisplay}
              deathDisplay={deathDisplay}
              onOpenJudgmentQueue={(judgmentId) => router.push(`/desk?case=${judgmentId}`)}
            />
          </div>

          {/* 灵魂账号 — docs/ARCHITECTURE-soul-app-and-domain-split.md 2026-09-17「链式账号」. */}
          {soul && (
            <RequirePermission permissions="soul_account.read">
              <SoulAccountCard soul={soul} />
            </RequirePermission>
          )}

          {/* 受刑计划(docs/ARCHITECTURE-sentence-plan.md §9 阶段 4)。暂居在外、本页只读时也显示:
              原属仍是这份计划的主人,撤销与决定请求都在原属。 */}
          {soul && (
            <RequirePermission permissions="judgment.read">
              <div id="dossier-sentence" className="scroll-mt-28">
                <SentencePlanCard soulId={soul.id} civilization={soul.home_civilization ?? soul.civilization} />
              </div>
            </RequirePermission>
          )}
        </div>

        {soul && !loading && (
          <div className="order-2 min-w-0 lg:col-start-1 lg:row-start-2 lg:self-start xl:col-start-3 xl:row-start-1">
            <SoulBalance soul={soul} />
          </div>
        )}
      </div>

      {/* Edit Modal */}
      {soul && (
        <SoulEditModal
          isOpen={isEditModalOpen}
          onClose={() => setIsEditModalOpen(false)}
          soul={soul}
          // 这里原来是 `handleEditSuccess`,而它只是 `loadSoulData()`。
          // `useUpdateSoul` 自己就 invalidate 了 `soulKeys.all`,前缀能够到这一页
          // 的五份 souls 读取,所以那次重取是页面在重复 hook 已经做过的事。
          // 判决/处置这里**不**标脏也是想清楚的:这张表单写的是 name /
          // birth_date / origin_location / current_state 四个字段,不产生也不
          // 修改任何 Judgment 或 Disposition 行。
          // 这个 prop 现在没有页面侧的活可干了;`SoulEditModal` 的签名要求它,
          // 而那个文件不在这次改动的范围内。它变成空的这件事由
          // SoulDetailPage.cacheInvalidation.test.tsx 最后一条守着:那条用真的
          // 弹窗、真的 useUpdateSoul 走一遍,断言页面自己把新名字换上来。
          onUpdated={() => {}}
        />
      )}

      <SoulDeleteModal
        isOpen={isDeleteModalOpen}
        onClose={closeDeleteModal}
        onConfirm={handleDelete}
        isPending={deleteSoulMutation.isPending}
        name={soul?.name ?? ""}
        archivable={deleteBlocked}
        onArchive={() => setIsArchiveOpen(true)}
      />
      <ArchiveDialog
        isOpen={isArchiveOpen}
        name={soul?.name ?? ""}
        onClose={() => setIsArchiveOpen(false)}
        onConfirm={handleArchive}
        reasonRequired
        isPending={archiveSoulMutation.isPending}
      />

      {/* 更正结案写出一条 SETTLEMENT_CORRECTED 事件,所以成功后三族全标脏(`refreshSoulViews`),
          不只重取这一个灵魂。 */}
      {soul && (
        <CorrectSettlementDialog
          soulId={soul.id}
          isOpen={isCorrectSettlementOpen}
          onClose={() => setIsCorrectSettlementOpen(false)}
          onCorrected={refreshSoulViews}
        />
      )}

      {soul && lostDialog && (
        <LostTransitionDialog
          mode={lostDialog}
          soulId={soul.id}
          soulName={soul.name}
          isOpen
          onClose={() => setLostDialog(null)}
          onDone={refreshSoulViews}
        />
      )}

      {soul && (
        <StartWorkflowDialog
          isOpen={isStartWorkflowOpen}
          onClose={() => setIsStartWorkflowOpen(false)}
          lockedSoul={soul}
        />
      )}

      {soul && isMarkDeadOpen && (
        <MarkDeadDialog
          soulName={soul.name}
          recordedDeath={soul.death_date ? deathDisplay || null : null}
          bornOn={
            // 公元前或只有年月的生日不在这里比,后端拦。
            soul.birth_date && soul.birth_date.year > 0 && soul.birth_date.month && soul.birth_date.day
              ? `${String(soul.birth_date.year).padStart(4, "0")}-${pad2(soul.birth_date.month)}-${pad2(soul.birth_date.day)}`
              : null
          }
          busy={dieMutation.isPending}
          isOpen
          onClose={() => setIsMarkDeadOpen(false)}
          onConfirm={(deathDate, location) => dieMutation.mutate({ soulId: soul.id, deathDate, location })}
        />
      )}

      {soul && isTudiRegisterOpen && (
        <TudiRegisterDeathDialog soul={soul} onClose={() => setIsTudiRegisterOpen(false)} />
      )}

      {/* Custom Confirm Dialog */}
      <ConfirmDialog
        {...confirm.dialogProps}
        title={t("common.confirm")}
        variant="warning"
      />
    </PageShell>
    </PrintFrame>
  );
}

// IdChip used to live here. It is now <IdentifierChip> in
// src/components/ui/DomainValue.tsx, next to the policy that says when an
// identifier may be rendered at all (BRIEF §4.6).
