"use client";

import { localName } from "@soulledger/core/domain/localName";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { sealGoesToApproval } from "@soulledger/core/domain/verdictNames";
import { thisLifeLabel } from "@soulledger/core/domain/lifeLabel";
import { courtLabel, signingCourt } from "@soulledger/core/domain/courts";
import { use, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { crossTenantJudgmentsApi, judgmentApi, soulsApi } from "@soulledger/core/api";
import { fetchFailureOf } from "@soulledger/core/api/client";
import { recordCounts } from "@soulledger/core/api/ledgerQuantities";
import { concludeRefusalOf } from "@soulledger/core/api/judgment";
import { judgmentKeys, soulKeys, crossJudgmentKeys, statuteKeys } from "@soulledger/core/query_keys";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { usePrefetchNeighbours } from "@/src/hooks/usePrefetchRecord";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { DomainEnum, DomainText, IdentifierChip, MissingValue } from "@/src/components/ui/DomainValue";
import {
  JudgmentGroundsPanel,
  JudgmentSectionHead,
} from "@/src/components/judgment/JudgmentGroundsPanel";
import { JudgmentComments } from "@/src/components/judgment/JudgmentComments";
import { CaseAttachments } from "@/src/components/judgment/CaseAttachments";
import { CaseAttachmentsPrintList } from "@/src/components/judgment/CaseAttachmentsPrintList";
import { JudgmentEvidenceColumn } from "@/src/components/judgment/JudgmentEvidenceColumn";
import { JudgmentEvidenceAdmission } from "@/src/components/judgment/JudgmentEvidenceAdmission";
import { OffenceField, WangsiPanel, untimelyLine } from "@/src/components/judgment/DiyuCaseFields";
import {
  DraftConflictBanner,
  DraftStatusLine,
  DraftSavedAt,
  useDraftAutosave,
} from "@/src/components/judgment/JudgmentDraftAutosave";
import { PageShell } from "@/src/components/ui/PageShell";
import { BackLink } from "@/src/components/ui/BackLink";
import { PrintFrame } from "@/src/components/print/PrintFrame";
import { PageSpinner } from "@/src/components/ui/Spinner";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError } from "@/src/components/ui/PageError";
import { Button, buttonVariants } from "@/src/components/ui/Button";
import { Badge } from "@/src/components/ui/Badge";
import { reincarnationApi, type ConcludeJudgmentPayload, type Reincarnation } from "@soulledger/core/api";
import { isAtCityGod } from "@soulledger/core/domain/cityGods";
import { SoulReadingPanel } from "@/src/components/souls/SoulReadingPanel";
import {
  CitationChips,
  CiteFromCorpus,
  ConcludedBalance,
  Kbd,
  PrecedentsPanel,
  QueueBar,
  StatuteSearch,
  VERDICT_KEY_CLASS,
  VERDICT_KEY_CHOSEN,
  VERDICT_KEY_COMPACT,
  VerdictKeyContent,
} from "@/src/components/judgment/JudgmentDesk";
import { VerdictDocument } from "@/src/components/judgment/VerdictDocument";
import {
  JudgmentConfirmLayer,
  MaterialDock,
  type DeskMaterial,
} from "@/src/components/judgment/JudgmentDeskStage";
import { useHotkeys, useShortcutHelp } from "@/src/lib/hotkeys";
import { FROM_PARAM, sourceFrom, withFrom } from "@/src/lib/backSource";
import { verdictGlyph } from "@/src/lib/verdictGlyph";
import type { SentenceRequestChanges } from "@soulledger/core/api/sentence-plans";
import { formatHistoricalDate, formatIsoDay, isHeldUntilFatedDate, duatStageNow } from "@soulledger/core/domain/dates";
import { useTenant } from "@/src/contexts/TenantContext";
import { useRecordOpened } from "@/src/lib/recentOpened";
import { usePermissions } from "@/src/hooks/usePermissions";
import { useMenuButtonConfig } from "@/src/hooks/useMenuButtonConfig";
import { AmendmentPlanChanges } from "@/src/components/sentence-plan/AmendmentPlanChanges";
import { NegativeConfessionPanel } from "@/src/components/judgment/NegativeConfessionPanel";
import { ReopenCancelledButton } from "@/src/components/judgment/ReopenCancelledButton";
import { WithdrawConclusionButton } from "@/src/components/judgment/WithdrawConclusionButton";
import {
  EMPTY_DRAFT,
  draftIsEmpty,
  draftToChanges,
  type ChangesDraft,
} from "@/src/components/sentence-plan/PlanChangesEditor";
import { OpenCrossJudgment } from "@/src/components/cross-judgments/OpenCrossJudgment";
import { FlowStationPicker, useFlowPreview } from "@/src/components/workflow/segments/FlowStationPicker";
import { segmentRefusalOf, segmentRefusalText } from "@soulledger/core/domain/workflowSegments";
import { CrossJudgmentBlockedNotice, isCrossJudgmentOpen } from "@/src/components/judgment/CrossJudgmentBlockedNotice";
import {
  EMPTY_PLACEMENT,
  JudgmentPlacement,
  PlacementReadback,
  placementFor,
  placementFromDraft,
  useLongTermReasonMissing,
  type Placement,
} from "@/src/components/judgment/JudgmentPlacement";
import { useArchiveJudgment, useCaseAttachments, useDeferJudgment, useJudgmentNextAfter, useJudgmentPrevious, useNegativeConfessions, useUnarchiveJudgment, useUndeferJudgment } from "@soulledger/core/hooks/useJudgments";
import { ArchiveBanner, ArchiveDialog } from "@/src/components/archive/ArchiveParts";
import { OwnerOrgField } from "@/src/components/organizations/OwnerOrgField";
import { DeferDialog, claimRefusalMessage } from "@/src/components/judgment/JudgmentClaimDialogs";
import { DeleteCaseButton } from "@/src/components/judgment/DeleteCase";
import { AskRehearingButton, RehearingLine } from "@/src/components/judgment/Rehearing";
import { ReassignRequestLine, ReassignToButton, ReleaseForButton, reassignRequestShown, releaseForShown } from "@/src/components/judgment/ReassignRequest";
import {
  EMPTY_REASONS,
  RejectReasonPanel,
  isIncurable,
  reasonPayload,
  reasonsReady,
  reasonsShown,
  type ReasonDraft,
} from "@/src/components/judgment/RejectReasonPanel";
import { useShellCommands, type ShellCommand } from "@/src/lib/shellCommands";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { hasRebirth } from "@/src/lib/hasRebirth";
import { sourceLabel } from "@/src/components/desk/deskRules";
import { DossierSpine } from "@/src/components/dossier/DossierSpine";
import { DossierSeal } from "@/src/components/dossier/DossierSeal";
import { DossierTabs } from "@/src/components/dossier/DossierTabs";
import { DossierLedger } from "@/src/components/dossier/DossierLedger";
import { hallOf } from "@/src/components/dossier/spineModel";
import { useSpineNow } from "@/src/components/dossier/useSpineNow";
import { dossierWhere } from "@/src/components/dossier/dossierWhere";
import { dossierTabHrefs } from "@/src/components/dossier/dossierTabHrefs";
import { dossier } from "@/src/components/dossier/styles";
import { rebirthFormNamespace, verdictNamespace, verdictText } from "@/src/lib/domainNames";
import { StatuteSuggestions } from "@/src/components/ai/StatuteSuggestions";
import { VerdictDraftPanel } from "@/src/components/ai/VerdictDraftPanel";

/**
 * 判决书 —— the judgment detail page.
 *
 * This page is the product's climax and rendered as a generic settings form:
 * the four verdicts were a `grid-cols-2` of radio cards painted
 * `amber-500/40 border` / `red-600/40 border` / `blue-500/40 border` /
 * `border-purple-500/40`, the confession was `<p className="italic">` in a pair
 * of quotes, and the evidence was `JSON.stringify` in a `<pre>`.
 *
 * ── THE FOUR VERDICT TOKENS, AND WHY THE PALETTE WAS A DEFECT ─────────────
 * `app/globals.css` says on the block that declares
 * `--color-verdict-{passed,failed,purgatory,retry}` why each value is what it
 * is: passed is GREEN and not the accent amber "so a passed verdict stops
 * rendering in the same colour as every button", and retry moved from 270° to
 * 330° because 270° sat 15° from `--color-status-disposed`. The radio cards
 * broke both at once — `amber-500` put PASSED back on the button colour and
 * `purple-500` put RETRY back beside DISPOSED — and being raw Tailwind they
 * did not follow the theme either. Every verdict colour here is now the token.
 *
 * ── STRUCTURE: 卷宗页(Design 第三十批 第 3 步,2026-11-13)──────────────────
 * 灵魂详情与审判台合成一份卷宗:页头是人名(`PageShell kind="dossier"`,唯一的 h1),下面是脊(`DossierSpine`,
 * 灵魂此刻在哪一站)与一行页签(卷宗 · 功过 · 事件 · 轮回 · 受刑,后四节在 `/souls/{id}` 上)。左栏「卷」:本世 · 来源 ·
 * 经手 · 殿 · 界域 …、功过(`DossierLedger`,各家记号)、前世,下面是资料舱(供词 / 功过记录 / 律条引用)、
 * 文书卡、附件、评议。右栏「台」(`--judge-w`):去处 1–4、判词(自动保存)、发落、引律条、虚线印、落印 ⌘⏎ ——
 * 落印仍在盖印确认层里(`JudgmentConfirmLayer`):主按钮或 ⌘⏎ 进层,层里再确认才发 `conclude/`。落印后右栏原地
 * 换成判词、实印 96(`DossierSeal`)、日期与经手人、「看判词全文」。v3 的 F「展开全案」与平板的草稿开关随之退场。
 * `/souls/{id}` 仍是灵魂的档案页(同样的页头、脊与页签);案卷台的「打开卷宗」来这里。
 * The four verdicts are still four clauses of one choice: 1–4 choose
 * (`src/lib/hotkeys.ts`). The other three stay fully legible: a verdict is
 * compared against the ones not given.
 *
 * Wired to the backend since the claim / evidence / draft round: 丙 is the
 * current life's merit and demerit records with an admission toggle (Space on
 * the focused row; not admitting asks for a reason) and the server's admitted
 * balance; 丁 autosaves (`useDraftAutosave`) and stops on a 409 with the
 * server's version on screen rather than overwriting it; 据 carries 先例; the
 * QueueBar takes S to defer (the queue's own key, 第三类 F 组).
 *
 * 戊 · 发落 (original judgments): destination and term, from
 * `judgmentApi.destinations` filtered by the chosen verdict — nothing chosen
 * sends nothing, i.e. automatic routing. K opens 「上一件」 (`/judgment/previous/`),
 * J 「下一件」 (`/judgment/next/?after=`, the same order walked forward).
 *
 * Still left out rather than faked: the 5-second undo (the user decided
 * against it — `conclude/` stays immediate).
 *
 * ── WHAT THE DESIGN ASKED FOR AND THE PAYLOAD CANNOT PROVIDE ──────────────
 * Written down rather than invented — a judgment printing a number nobody
 * recorded is the exact failure this codebase keeps finding:
 *   * A CASE NUMBER (`JDG-0042`). `JudgmentSerializer` has no such field; the
 *     identity is a UUID, and `JDG-` + a slice of it would be a case number
 *     that looks issued and was not. So this page's title is the SOUL'S NAME
 *     and the id sits once in the header sub-line, copyable — which is what
 *     all four clauses of IDENTIFIER_POLICY ask for anyway.
 *   * 刑期 (a sentence term) and 会审比数 (a panel vote). No fields.
 *   * 去向 — the realm a verdict routes to. Real, but not on this endpoint:
 *     `judgment.queue.realm_options_hint` says the realm is routed from the
 *     verdict, and the options ride only on `/judgment/next/`. A clause row
 *     carries no destination rather than one filled from a second request.
 *   * 中文名 beside the verdict name, and a gloss per verdict. The bundles
 *     carry one label per member and this pass may not add keys.
 */

type VerdictMember = "PASSED" | "FAILED" | "PURGATORY" | "RETRY";

/** The main clauses, in order: the two that end the matter, the one that
 *  suspends it, the one that sends it back. */
const VERDICTS: readonly VerdictMember[] = ["PASSED", "FAILED", "PURGATORY", "RETRY"];

/**
 * 没选过、也没有存过草稿的案子,中轴先落在「待定」上(v3 原型 `useState<Verdict>("待定")`,
 * 2026-10-01 用户拍板照 v3)。它是 `Verdict.PURGATORY`,`conclude/` 的四个合法值之一,每个文明的
 * 发落都有它的去处(`apps/disposition/services.py`:待定 = 结论未定,留在候审处)。
 * 预选不算「动过」:不触发自动保存,存过的草稿裁决仍然优先。
 */
const DEFAULT_VERDICT: VerdictMember = "PURGATORY";

const NO_LIVES: Reincarnation[] = [];

/**
 * 埃及称心的案子,通过 / 不过用天平的说法(规范 v4 S06 `desk.eg.*`)。第三个键(`PURGATORY`)按文明叫
 * (Design 第十一批 1a,`verdictNamespace`):欧洲炼狱、埃及天平摇摆、地府与希腊存疑 —— 它是裁决,不是「放进待定」。
 */
const WEIGHED_LABEL: Partial<Record<VerdictMember, string>> = {
  PASSED: "desk.eg.pass",
  FAILED: "desk.eg.fail",
};

interface PageProps {
  params: Promise<{ id: string }>;
}

const DESK_SHORTCUTS = [
  { key: "1–4", label: "shortcuts.pick_verdict" },
  { key: "⌘⏎", label: "shortcuts.conclude" },
  { key: "J / K", label: "shortcuts.next_prev_case" },
  { key: "S", label: "judgment.claim.defer" },
] as const;

export default function JudgmentDetailPage({ params }: PageProps) {
  const { id } = use(params);
  /** 来源队列(链接上的 `?from=`,见 src/lib/backSource.ts);没写就是审判列表。J / K 带着它走。 */
  const from = sourceFrom(useSearchParams()?.get(FROM_PARAM));
  const back = from ?? "/judgment";
  const { t, locale, formatDate, formatDateTime } = useI18n();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [selectedVerdict, setSelectedVerdict] = useState<string>("");
  const [notes, setNotes] = useState("");
  const [createWorkflow, setCreateWorkflow] = useState(false);
  /** 本次会话里落过几次判;0 = 进页时已结案,印直接是落定的样子,不播。 */
  const [stamp, setStamp] = useState(0);
  const [planDraft, setPlanDraft] = useState<ChangesDraft>(EMPTY_DRAFT);
  const [placement, setPlacement] = useState<Placement>(EMPTY_PLACEMENT);
  /** v4 S10:「不过」的理由与希腊落印的文书 / 可医标记,在盖印确认层第 1 步里选。 */
  const [reasonDraft, setReasonDraft] = useState<ReasonDraft>(EMPTY_REASONS);
  /** 放进待定的理由框(v4 D5:仍必填)。S 键、进度条上的按钮、⌘K 的「放进待定分组」都开它。 */
  const [deferAsking, setDeferAsking] = useState(false);
  /** 盖印确认层(盖在卷宗之上)。 */
  const [confirming, setConfirming] = useState(false);
  const [material, setMaterial] = useState<DeskMaterial>("evidence");
  const previousLink = useRef<HTMLAnchorElement>(null);
  const nextLink = useRef<HTMLAnchorElement>(null);
  const { user } = useTenant();
  const { hasPermission } = usePermissions();
  // 案卷附件(W4):只为页脚那句「附件原件见系统」知道有没有附件;与区块里是同一个查询(react-query 合并请求)。
  const canReadAttachments = hasPermission("judgment.read");
  const hasAttachments = (useCaseAttachments(id, { enabled: canReadAttachments }).data?.count ?? 0) > 0;
  const createWorkflowId = useId();
  const notesId = useId();
  const clausesId = useId();

  // Both keys come from the factories. They were `["judgment", id]` and
  // `["soul", judgment?.soul]` — singular, so they diverged from
  // `judgmentKeys.detail` / `soulKeys.detail` at the FIRST segment and no
  // invalidation could ever reach them. The soul one is the visible loss: the
  // WS soul handler invalidates `soulKeys.all`, which prefix-matches
  // `["souls","detail",id]` and matched nothing at `["soul", id]`, so a state
  // change pushed while a judge had this page open left the soul panel stale.
  const { data: judgment, isLoading, error, refetch } = useQuery({
    queryKey: judgmentKeys.detail(id),
    queryFn: () => judgmentApi.get(id).then((res) => res.data),
  });

  const { data: soulData } = useQuery({
    // `?? ""` never runs a request: `enabled` gates it on the same value.
    queryKey: soulKeys.detail(judgment?.soul ?? ""),
    queryFn: () => soulsApi.get(judgment!.soul).then((res) => res.data),
    enabled: !!judgment?.soul,
  });

  /* 挂着的跨域审判(第四十批 W-a):载入时就看它结束没有 —— 没结束,结案按钮置灰、上面一句为什么。
     与跨域审判详情页同一把缓存键。原审判在发起方(原属)这边,读得到。 */
  const crossId = judgment?.cross_judgment_id ?? null;
  const { data: cross } = useQuery({
    queryKey: crossJudgmentKeys.detail(crossId ?? ""),
    queryFn: () => crossTenantJudgmentsApi.get(crossId!).then((res) => res.data),
    enabled: !!crossId && !judgment?.is_final,
  });
  /* 第四十三批:原审判挂着还没结束的跨域审判时不再挡结案 —— 结案必须生成审批流程,跨域审判并进流程里(外域按顺序
     接在后面)。勾选框锁成勾上。只有不是原审判的(加减项审判)仍按旧规矩挡。 */
  const crossOpen = isCrossJudgmentOpen(cross);
  const crossForced = crossOpen && (judgment?.kind ?? "ORIGINAL") === "ORIGINAL";
  const crossBlocked = crossOpen && !crossForced;
  /* 埃及:每件案子都称心(docs/02 §5,2026-10-27)。天平给的裁决是唯一能落的「通过 / 不通过」,「待定 / 重审」=
     天平摇摆、另开一次称量、不发落;原审判的称心流程必走,走完才执行。服务端同样拒收。 */
  const weighing = judgment?.admitted_balance?.weighing ?? null;
  const weighedCase = judgment?.judgment_method === "HEART_WEIGHING" && judgment?.kind !== "AMENDMENT";
  /* 「通过」预先置灰并说明(2026-10-29):罪目是五逆(审查 J,400 `five_heinous_must_fail`),或埃及有一条否定告白
     记为「不实」(审查 S,400 `untruthful_confession`)。告白合计与下面的告白面板同一个缓存。服务端同样拒收。 */
  const { data: confessionsHeard } = useNegativeConfessions(id, { enabled: weighedCase });
  const passedBarredBy =
    judgment?.offence === "FIVE_HEINOUS"
      ? "judgment.detail.passed_barred_five_heinous"
      : (confessionsHeard?.tally?.untruthful ?? 0) > 0
        ? judgment?.barred_verdicts?.PURGATORY === "wavering_used"
          ? "judgment.detail.passed_barred_untruthful_final"
          : "judgment.detail.passed_barred_untruthful"
        : null;
  /* 此刻落不了的裁决:欧洲按已采信的罪(未悔的大罪去不了天堂与炼狱……),各文明按再审过几次;服务端按结案那一条规则算好。 */
  const barredByGravity = judgment?.barred_verdicts;
  const weighingForced = weighedCase && (judgment?.kind ?? "ORIGINAL") === "ORIGINAL";
  /* 原审一律走审批流程(用户 2026-10-29,四文明):流程走完才执行处置,驳回就重开一案。服务端同样拒收不带流程的原审结案
     (400 `approval_flow_required`)。重开、申诉改判、加减项不是原审,照旧可选。 */
  const originalForced = (judgment?.kind ?? "ORIGINAL") === "ORIGINAL";
  const withWorkflow = createWorkflow || crossForced || weighingForced || originalForced;
  // 落印后进入审批,还是即定(再审裁决不建流程):确认层、落印提示照它说话,不一律说「不可撤回」。
  const sealFlows = sealGoesToApproval(withWorkflow, judgment?.civilization, selectedVerdict);
  /** W-1a 选站:确认层第 2 步里取消勾选的站(站序)。确认层的步数也在这里(⌘⏎ 按步走)。 */
  const [skipOrders, setSkipOrders] = useState<Set<string>>(new Set());
  const [confirmStep, setConfirmStep] = useState<1 | 2>(1);
  /* 第四十五批:本域的流程没有一站能跳过(希腊常规流程)时不进选站那一步 ——「结案」还是「结案」,没有「下一步」。
     与第 2 步的选站列表同一个 query。没取到之前照旧走两步。 */
  const flowPreview = useFlowPreview({ judgment: id }, sealFlows && !!judgment && !judgment.is_final);
  const noPick = flowPreview.data?.nothing_to_pick === true;
  /** 提交时才被 409 `cross_judgment_open` 挡下(并发):确认层里换成同一句话。 */
  const [crossRefused, setCrossRefused] = useState(false);

  const concludeMutation = useMutation({
    mutationFn: (payload: ConcludeJudgmentPayload) => judgmentApi.conclude(id, payload),
    /* THE PAGE STAYS. It used to `router.push("/judgment")` here.
     *
     * The seal drop (`JudgmentConfirmLayer`, 320ms ease-drop) is designed for
     * one moment, and navigating away on success meant no operator had ever
     * seen it happen — the old seal band flipped to its sealed state on a page
     * that was already being torn down. A judgment is the one thing in this application
     * that is supposed to leave a record you can look at; sending the judge to
     * a list the instant they render it is the opposite of that.
     *
     * Invalidating the detail key is what flips `isFinal`, and every branch
     * this page has for a concluded judgment — the sealed band, the ordered
     * clause, the citations block, the hidden verdict form — is already
     * written and already tested. `judgmentKeys.all` also covers the list
     * behind the back link, which is now the only way out and should be right
     * when it is reached. */
    onSuccess: () => {
      setStamp((n) => n + 1); // 落判即盖印:落印带翻成结案态时,印按这一次的 key 落下
      queryClient.invalidateQueries({ queryKey: judgmentKeys.all });
      queryClient.invalidateQueries({ queryKey: statuteKeys.all }); // 再审另开一案时引用跟着抄过去,`citation_count` 变了
      // 不进审批的两种:再审裁决另开一案,非原审不要流程的当场落定 —— 都不说「待审批」。
      showToast(
        t(sealFlows ? "judgment.detail.conclude_success" : withWorkflow ? "judgment.detail.conclude_success_retry" : "judgment.desk.recorded"),
        "success"
      );
    },
    onError: (err: unknown) => {
      // 分类在 core(`concludeRefusalOf`);这里只决定每一类在页面上做什么。
      const refusal = concludeRefusalOf(err);
      switch (refusal?.kind) {
        case "placement":
          if (isAmendment) {
            // 加减项审判没有 戊 那一节:说的是计划改动里的一站。
            showToast(t(`judgment.placement.errors.${refusal.code}`), "error");
            return;
          }
          // 发落被拒:画在 戊 那一节(placementRefusal),并重取占用 —— 手上的名单可能旧了。
          setConfirming(false); // 拒绝写在 戊 那一节里,确认层盖着它就看不见
          queryClient.invalidateQueries({ queryKey: [...judgmentKeys.all, "destinations", id] });
          return;
        case "cross_open":
          if (!crossId) break;
          setCrossRefused(true);
          queryClient.invalidateQueries({ queryKey: crossJudgmentKeys.detail(crossId) });
          return;
        case "plan":
          // An amendment's plan changes refused (same transaction, nothing written): say which rule, translated.
          showToast(t(`sentence_plan.errors.${refusal.code}`), "error");
          return;
        case "weighing":
          showToast(t(`judgment.weighing.errors.${refusal.code}`), "error");
          return;
        case "fail_reason":
          // 理由面板发出前已拦;到这里是并发或规则变了。译好的一句,层留着让人改。
          showToast(t(`judgment.fail_reason_errors.${refusal.code}`), "error");
          return;
        case "not_concludable":
          // 候审未到(枉死城 / 木乃伊 / 到不了殿 / 未渡河 / 还在城隍那里):与认领的拒绝同一组码、同一句译文。
          queryClient.invalidateQueries({ queryKey: judgmentKeys.detail(id) }); // 规则在服务端:重取 `conclude_refusal`,键就灰了
          showToast(claimRefusalMessage(err, t), "error");
          return;
      }
      // 第四十三批的选站拒绝(终审 / 驳回目标 / 跨域审判要流程):译好的一句,不是后端的英文。
      const segmentRefusal = segmentRefusalText(t, segmentRefusalOf(err));
      if (segmentRefusal) {
        showToast(segmentRefusal, "error");
        return;
      }
      showToast(t("judgment.detail.conclude_error"), "error"); // 认不出的码不回显后端英文
    },
  });

  /**
   * Whether the operator has typed in the notes box. A ref, not state: it
   * changes nothing on screen, it only decides who owns the field.
   *
   * The effect below runs on every new `judgment` object, and that is every
   * refetch — a window refocus, a network recovery, the realtime layer
   * invalidating `judgmentKeys.all` on any judgment push. Unguarded, it wrote
   * the server's `notes` over whatever the judge was in the middle of typing
   * (FL-06). The server is the source until the field is touched; after that
   * the field is the operator's. `JudgmentDetailPage.notesDraft.test.tsx`
   * holds both halves.
   */
  const notesTouched = useRef(false);
  /** Same rule for the chosen verdict: the saved draft's choice seeds it until the operator picks one. */
  const verdictTouched = useRef(false);
  /** And for 戊 · 发落: the saved draft's destination / term seed it until the operator changes them. */
  const placementTouched = useRef(false);

  useEffect(() => {
    if (judgment) {
      if (!notesTouched.current) setNotes(judgment.notes || "");
      if (judgment.verdict) {
        setSelectedVerdict(judgment.verdict);
      } else if (!verdictTouched.current) {
        setSelectedVerdict(judgment.draft_verdict || judgment.admitted_balance?.weighing?.weighed_verdict || DEFAULT_VERDICT);
      }
      const savedPlacement = placementFromDraft(judgment);
      if (!placementTouched.current && savedPlacement) setPlacement(savedPlacement);
    }
  }, [judgment]);

  /* 落不了的裁决不停在它上面(草稿或天平预选的,或告白合计晚一步到):退回第一个落得了的,先问「待定」。 */
  useEffect(() => {
    if (judgment?.verdict || !selectedVerdict) return;
    const barred = (v: string) => (v === "PASSED" && !!passedBarredBy) || !!barredByGravity?.[v];
    if (barred(selectedVerdict)) setSelectedVerdict(([DEFAULT_VERDICT, "PASSED", "FAILED"] as const).find((v) => !barred(v)) ?? "");
  }, [judgment?.verdict, selectedVerdict, passedBarredBy, barredByGravity]);

  const isAmendment = judgment?.kind === "AMENDMENT" && !!judgment?.amends_plan_id;
  const isOriginal = (judgment?.kind ?? "ORIGINAL") === "ORIGINAL";
  const civ = judgment?.civilization ?? "";
  /** 理由面板只给原审(后端只在原审要求理由,`fail_reasons.check(required=…)`)。 */
  const reasonsPanel = isOriginal && reasonsShown(civ, selectedVerdict);
  const reasonsOk = !isOriginal || reasonsReady(civ, selectedVerdict, reasonDraft);
  const incurable = isOriginal && isIncurable(civ, selectedVerdict, reasonDraft);
  /** 决定去处的那一条理由:地府的罪目、欧洲的「否认灵魂不灭」。别的文明与「其他」不改去处。 */
  const routingReason =
    isOriginal && selectedVerdict === "FAILED" && (civ === "CHINESE" || civ === "EUROPEAN") && reasonDraft.reasons[0] !== "OTHER"
      ? reasonDraft.reasons[0]
      : undefined;
  const longTermReasonMissing = useLongTermReasonMissing(
    id, isOriginal && !incurable && !judgment?.is_final ? selectedVerdict : "", placement, routingReason);
  const myTenant = user?.tenant?.code ?? null;
  const soulHome = soulData?.home_tenant?.code ?? soulData?.tenant_code ?? null;
  /* 开联审(§2.1):原属的 ORIGINAL 审判,持 cross_judgment.create;按钮只在未结案的结案区里。服务端再判一次。 */
  const canOpenCross =
    !!judgment &&
    (judgment.kind ?? "ORIGINAL") === "ORIGINAL" &&
    hasPermission("cross_judgment.create") &&
    myTenant !== null &&
    myTenant === soulHome;

  /** 加减项审判(情况 1)的改动:没改动 → undefined(不生成请求);有改动却不完整 → null,并已提示。 */
  function amendmentChanges(): SentenceRequestChanges | undefined | null {
    if (!isAmendment || draftIsEmpty(planDraft)) return undefined;
    const changes = draftToChanges(planDraft);
    if (changes === null) showToast(t("sentence_plan.errors.invalid_changes"), "error");
    return changes;
  }

  /** 埃及:天平给了「通过」就不能判「不通过」,反之亦然(待定 / 重审 = 天平摇摆,总可以选)。 */
  function contradictsScale(member: string) {
    return !!weighing && (member === "PASSED" || member === "FAILED") && member !== weighing.weighed_verdict;
  }

  /** Why this verdict cannot be chosen, as an i18n key, or null. */
  function barredBy(member: string): string | null {
    if (member === "PASSED" && passedBarredBy) return passedBarredBy;
    if (barredByGravity?.[member]) return `sentence_plan.errors.${barredByGravity[member]}`;
    return contradictsScale(member) ? "judgment.weighing.contradicts" : null;
  }

  function handleConclude() {
    if (!selectedVerdict) {
      showToast(t("judgment.detail.select_verdict"), "error");
      return;
    }
    // v4 S10:原审的理由没选够就不发(后端同一条,400 fail_reason_required 等)。
    if (!reasonsOk) {
      showToast(t("judgment.fail_reason_errors.fail_reason_required"), "error");
      return;
    }
    if (longTermReasonMissing) {
      showToast(t("judgment.placement.errors.long_term_reason_required"), "error");
      return;
    }
    // 加减项审判(情况 1):改动随裁决一起交,系统生成一条请求给原审判官;没改动就不带(不生成请求)。
    const planChanges = amendmentChanges();
    if (planChanges === null) return;
    concludeMutation.mutate({
      verdict: selectedVerdict,
      notes,
      create_workflow: withWorkflow,
      ...(sealFlows && skipOrders.size ? { skip_node_orders: [...skipOrders].map(Number) } : {}),
      ...(planChanges ? { plan_changes: planChanges } : {}),
      // 不可医者永罚于塔尔塔罗斯(D7):不带去处、年数、永久与否,由服务端落到塔尔塔罗斯。
      ...(isOriginal && !incurable ? placementFor(placement, selectedVerdict) : {}),
      ...(isOriginal ? reasonPayload(civ, selectedVerdict, reasonDraft) : {}),
    });
  }

  const canExecute = hasPermission("judgment.execute");
  /* 别人认领中、自己又不持 judgment.assign:编辑控件(案由、草稿、采信、引条文、否认告白、附件、发落)一概不画 ——
     服务端同一条规则(`claims.assert_may_edit`,序列化器的 `can_edit`)会 403 `not_claimant`。持 judgment.assign 的照常
     可改,页头另有一句「此操作会留痕」。 */
  const canEditCase = canExecute && judgment?.can_edit !== false;
  const overridingClaim =
    canEditCase && !judgment?.is_final && judgment?.claimed_by != null && judgment.claimed_by !== user?.id;
  // 枉死申诉的登记与审核是 `wangsi.execute`(2026-10-29 从 judgment.execute 拆出);冤情等级照旧经审判 PATCH(judgment.execute)。
  const canWangsi = canEditCase && hasPermission("wangsi.execute");
  // 城隍初审中(第五十三批 J-1):十殿不能认领、暂缓、结案(服务端 409 `at_city_god`),按钮置灰并说原因。
  const atCityGod = isAtCityGod(judgment?.city_god_status);
  // 有人请求改派:能改派的人在页头读到请求,主动作是「改派给…」(App O-a)。
  // 改派请求:谁都看到那一行;只有能改派的人(`judgment.assign`)页头有「改派给…」(第五十九批 N5)。
  const reassignAsked = !!judgment && reassignRequestShown(judgment, user?.id);
  const canReassignTo = reassignAsked && hasPermission("judgment.assign");
  // 别人手上的案子:持 judgment.assign 的人「替{name}放回」(App O-a)。
  const releaseFor = !!judgment && releaseForShown(judgment, user?.id, hasPermission("judgment.assign"));
  // 城隍以外的「还不能结案」(枉死城 / 木乃伊 / 到不了殿 / 未渡河):服务端算好的码,与结案的拒绝同一条规则。
  const concludeHeld = !!judgment?.conclude_refusal && !atCityGod;
  const buttonOn = useMenuButtonConfig();
  // 没有裁决的案子可以删(进回收站);有裁决的只能归档。和服务端同一条:能改这件案子的人才能删。
  const canDelete = !!judgment && !judgment.verdict && !judgment.is_final && canEditCase && hasPermission("judgment.execute") && buttonOn("judgment.delete");
  const archiveMutation = useArchiveJudgment();
  const unarchiveMutation = useUnarchiveJudgment();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const undefer = useUndeferJudgment();

  /** 主按钮 / ⌘⏎:先进确认层,落判在层里。与落判同一道门:选了裁决才进。 */
  function openConfirm() {
    if (!canEditCase) return; // ⌘⏎ 也不进:别人认领的案子结不了(服务端 lock_for_conclude 同一条)
    if (!selectedVerdict) {
      showToast(t("judgment.detail.select_verdict"), "error");
      return;
    }
    // 判词必填(服务端同一条,400 `note_required`)。
    if (!notes.trim()) {
      showToast(t("judgment.fail_reason_errors.note_required"), "error");
      document.getElementById(notesId)?.focus();
      return;
    }
    // 改动不完整就不进层:先在 戊 改好,再走盖印。
    if (amendmentChanges() === null) return;
    concludeMutation.reset(); // 每次进层从头来:上一次的结果(含被拒)不属于这一次
    setCrossRefused(false);
    setConfirmStep(1);
    setConfirming(true);
  }

  /* 丁 · 判词自动保存。只在动过之后存;409 停下并把对方的版本交给冲突条(见 useDraftAutosave)。 */
  const draft = useDraftAutosave({
    judgmentId: id,
    notes,
    verdict: selectedVerdict,
    placement,
    enabled: !!judgment && !judgment.is_final && canEditCase,
  });
  const chooseVerdict = (member: string) => {
    if (barredBy(member) || !canEditCase) return; // 快捷键也不能选天平没给的、或被拒收的裁决;别人认领的也不能选
    verdictTouched.current = true;
    setSelectedVerdict(member);
    draft.markEdited();
  };

  /* 卷 · 乙 功过 与 前世:与灵魂账页同一对端点、同一对键(`soulKeys` 之下),所以两页共享缓存,
     别处推来的 `soulKeys.all` 失效也够得到这里。 */
  const soulId = judgment?.soul ?? "";
  const { data: ledgerData } = useQuery({
    queryKey: soulKeys.ledger(soulId),
    queryFn: () => soulsApi.karma(soulId).then((res) => res.data),
    enabled: !!soulId,
    staleTime: 30_000,
  });
  // 与灵魂页「轮回记录」同一把键、同一份整页响应(D6,2026-10-30):这里只 `select` 出数组。
  // 此前这里另用 `soulKeys.reincarnations` 存数组,同一个请求在两页各发一次、各缓存一份。
  const { data: priorLives = NO_LIVES } = useQuery({
    queryKey: soulKeys.reincarnationTimeline(soulId),
    queryFn: async () => (await reincarnationApi.list({ soul: soulId })).data,
    select: (page): Reincarnation[] => page.results,
    enabled: !!soulId,
    staleTime: 30_000,
  });
  /* 卷宗脊(第三十批第 3 步):灵魂此刻在哪一站 —— 地府读十三站与这件案子的殿,其余读灵魂的行程。 */
  const spine = useSpineNow({
    soulId,
    civilization: judgment?.civilization,
    currentState: soulData?.current_state,
    diyuStation: soulData?.diyu_station,
    court: judgment?.court,
  });
  const spineCiv = spine.civ;
  const soulTabHref = dossierTabHrefs(soulId, `/judgment/${id}`);

  /* 据 · 引用 / 撤回:`/judgment/{id}/citations/`,持 judgment.execute。成功后两族失效 ——
     详情里的 `citations` 在 `judgmentKeys.all` 下,语料页的 `citation_count` 在 `statuteKeys.all` 下。 */
  const groundsChanged = () => {
    void queryClient.invalidateQueries({ queryKey: statuteKeys.all });
    return queryClient.invalidateQueries({ queryKey: judgmentKeys.all });
  };
  const citeMutation = useMutation({
    mutationFn: (statuteId: string) => judgmentApi.cite(id, statuteId),
    onSuccess: groundsChanged,
    onError: () => showToast(t("judgment.desk.cite_error"), "error"),
  });
  const unciteMutation = useMutation({
    mutationFn: (statuteId: string) => judgmentApi.uncite(id, statuteId),
    onSuccess: groundsChanged,
    onError: () => showToast(t("judgment.desk.cite_error"), "error"),
  });

  /* 裁决键 1–4 选定;⌘⏎ 第一下进确认层,层里再一下落判。焦点在判词框里时 1–4 不接(那是在写字),⌘⏎ 接。
     两下都过同一道门:持 judgment.execute、已选裁决、不在提交中。确认层开着时 1–4 不改裁决 ——
     层上写着的就是要落的那一个。 */
  const deskOpen = !!judgment && !judgment.is_final;
  useShortcutHelp(DESK_SHORTCUTS, deskOpen);
  useHotkeys(
    {
      ...Object.fromEntries(
        VERDICTS.map((member, i) => [String(i + 1), () => { if (!confirming) chooseVerdict(member); }])
      ),
      "mod+Enter": () => {
        if (!canExecute || atCityGod || concludeHeld || !selectedVerdict || concludeMutation.isPending || crossBlocked || crossRefused) return;
        if (confirming && (!reasonsOk || longTermReasonMissing)) return; // 理由没选够:「不过 · 落印」是灰的,⌘⏎ 同样不接
        if (confirming && sealFlows && !noPick && confirmStep === 1) setConfirmStep(2);
        else if (confirming) handleConclude();
        else openConfirm();
      },
    },
    deskOpen
  );

  /* 放进待定(v4 S06 / D5):S、进度条上的按钮、⌘K 都开同一个理由框;放好就换下一件(J 那一条链接),
     「撤回」在判栏顶上的待定条与队列的待定分组里。别人认领、城隍初审中、已在待定的不给。 */
  const defer = useDeferJudgment();
  const canDefer = deskOpen && canEditCase && !atCityGod && !judgment?.deferred_at;
  useHotkeys({ s: () => setDeferAsking(true) }, canDefer && !deferAsking && !confirming);

  /* ⌘K 的判决类指令(v4 S02):只对当前这一件。「通过」与点键一样进盖印确认层(落印在层里);「不过」进层先选理由。
     处理函数每次渲染都换,所以经 ref 调最新的那一个,登记的列表只随文字与可用与否变。 */
  const commandRun = useRef<{ verdict: (member: VerdictMember) => void; defer: () => void }>({ verdict: () => {}, defer: () => {} });
  commandRun.current = {
    verdict: (member) => {
      if (barredBy(member) || !canEditCase || atCityGod || concludeHeld || crossBlocked) return;
      chooseVerdict(member);
      openConfirm();
    },
    defer: () => setDeferAsking(true),
  };
  const commandSoul = soulData?.name || judgment?.soul_name || "";
  const commandCase = judgment?.case_number ?? "";
  const verdictCommandsOn = deskOpen && canEditCase && !atCityGod && !concludeHeld && !crossBlocked;
  const passBarred = !!barredBy("PASSED");
  const failBarred = !!barredBy("FAILED");
  const shellCommands = useMemo<ShellCommand[]>(
    () => [
      ...(verdictCommandsOn && !passBarred
        ? [{
            id: "desk-pass",
            label: t("cmdk.verdict.pass", { soul: commandSoul }),
            hint: t(withWorkflow ? "cmdk.verdict.pass_hint_flow" : "cmdk.verdict.pass_hint", { case: commandCase }),
            verdict: true,
            run: () => commandRun.current.verdict("PASSED"),
          }]
        : []),
      ...(verdictCommandsOn && !failBarred
        ? [{
            id: "desk-fail",
            label: t("cmdk.verdict.fail", { soul: commandSoul }),
            hint: t("cmdk.verdict.fail_hint"),
            verdict: true,
            run: () => commandRun.current.verdict("FAILED"),
          }]
        : []),
      ...(canDefer ? [{ id: "desk-defer", label: t("cmdk.defer"), run: () => commandRun.current.defer() }] : []),
    ],
    [t, commandSoul, commandCase, verdictCommandsOn, passBarred, failBarred, canDefer, withWorkflow],
  );
  useShellCommands(shellCommands);

  /* K 上一件:与 `next/` 同一队列;打字时不接(useHotkeys)。结案后也能回看上一件。 */
  const { data: previous } = useJudgmentPrevious(id);
  const previousId = previous?.judgment?.id ?? null;
  useHotkeys({ k: () => previousLink.current?.click() }, !!previousId && !confirming);
  /* J 下一件:同一队列、同一顺序往后一步(我认领在前,再先进先出,暂缓不在其中);与 K 同样的规矩。 */
  const { data: nextCase } = useJudgmentNextAfter(id);
  const nextId = nextCase?.judgment?.id ?? null;
  useHotkeys({ j: () => nextLink.current?.click() }, !!nextId && !confirming);
  usePrefetchNeighbours(nextId, previousId);

  /* A known route, so a link and not a router.back() button — the source queue when the link said so. */
  const backLink = (
    <BackLink href={back}>{t("judgment.detail.back_to_list")}</BackLink>
  );

  // 身份带:题「审判台」(v3 `pageTitle`;面包屑末段是「详情」)。右栏是案号(v3 `identity-case`),
  // 可复制,本页只这一处(用户 2026-10-02;CASE_NUMBER_POLICY)—— 页头 eyebrow 不再重复。
  // 殿名:这个案子的殿;案子没记殿(`court` 是空串)就写刑名司。
  const hall = useHall(courtLabel(t, judgment && signingCourt(judgment), locale) || t("plaque.office.trials"));
  usePlaque({ title: t("plaque.desk"), hall, caseNumber: judgment?.case_number });
  // 「最近打开」记每一种进来的方式,不只搜索面板(D5)。与搜索面板记的是同一行字。
  useRecordOpened(
    user?.id,
    judgment
      ? { kind: "judgment", id: judgment.id, href: `/judgment/${judgment.id}`, title: judgment.case_number, sub: [judgment.soul_name, courtLabel(t, judgment.court, locale)].filter(Boolean).join(" · ") }
      : null
  );

  if (isLoading) {
    return <PageSpinner label={t("judgment.detail.loading")} />;
  }

  // `error` used to be OR'd into the not-found branch, so a 500 or a
  // cross-tenant 403 rendered "审判未找到" — a sentence that says the record
  // does not exist, about a record that may well exist and simply could not be
  // fetched. Retry is the useful offer for the first case and misleading for
  // the second, which is why they are two branches.
  // 数据范围(B8):404 / 403 是「无权查看或已不存在」—— 不给重试,也不说是哪一种(说「无权」等于承认它在)。
  if (error) {
    return (
      <PageShell
      density="document" variant="page" title={t("judgment.title")} backLink={backLink}>
        {fetchFailureOf(error) === "gone" ? (
          <EmptyState title={t("state.gone_title")} reason={t("state.gone_body")} />
        ) : (
          <QueryError onRetry={() => refetch()} error={error} />
        )}
      </PageShell>
    );
  }

  if (!judgment) {
    return (
      <PageShell
      density="document" variant="page" title={t("judgment.title")} backLink={backLink}>
        <EmptyState
          title={t("judgment.detail.not_found")}
          action={
            <Link href={back} className="text-sm text-[oklch(var(--color-ink-muted))] hover:text-[oklch(var(--color-ink))] transition-colors">
              {t("common.back_to_list")}
            </Link>
          }
        />
      </PageShell>
    );
  }

  const isFinal = judgment.is_final;
  const ordered = (judgment.verdict ?? "") as VerdictMember | "";
  const soulName = soulData?.name || judgment.soul_name;
  const citations = judgment.citations ?? [];
  const citedIds = new Set(citations.map((c) => c.statute.id));
  // 引用律条与采信要先认领(服务端 409 `not_claimed`):没人认领的案子只给一句话,不给控件。
  const canEditGrounds = !isFinal && canEditCase && !!judgment.claimed_by;
  // 再审裁决(重审、地府的存疑、埃及的天平摇摆)不是终局:另开了一案,没有可打印的文书。
  const hearsAgain = isFinal && originalForced && !sealGoesToApproval(true, judgment.civilization, judgment.verdict);
  const earlyDeath = judgment.duat_stage === "EARLY_DEATH";
  const signer = localName(judgment, locale, "judge_name") || (judgment.sealed_on_behalf ? "" : judgment.concluded_by_name);
  const sealedNote = earlyDeath
    ? "caseDesk.dossier.judge.sealed_note_early_death"
    : hearsAgain
      ? "caseDesk.dossier.judge.sealed_note_retry"
      : (() => {
          const base = judgment.workflow ? "caseDesk.dossier.judge.sealed_note_flow" : "caseDesk.dossier.judge.sealed_note";
          const own = civKey(t, base, judgment.civilization);
          return own === base && judgment.verdict === "PASSED" ? `${base}_passed` : own;
        })();
  const concludeRefusal = concludeRefusalOf(concludeMutation.error);
  const placementRefusal = concludeRefusal?.kind === "placement" ? concludeRefusal.code : null;

  /**
   * Hoisted out of the JSX on purpose, and not for tidiness.
   *
   * §4.6's contract rule looks for the nearest `title=` above an enum render,
   * and PageShell's own `title` prop sits a line or two from anything put in
   * `eyebrow` / `subtitle` / `actions`. An enum rendered inline in a shell slot
   * can therefore be read against `title={t("…")}` — a translation, which is
   * exactly the "title that says nothing" the rule rejects. Naming the node
   * first puts distance between the two and leaves the assertion at full
   * strength; weakening a guard to fit a layout is the wrong trade.
   */
  const eyebrow = (
    <span className="inline-flex items-center gap-3">
      {t("judgment.title")}
      {/* IDENTIFIER_POLICY, all four clauses: the entity this page is about,
          once, in the header sub-line, after the human name, and copyable. */}
      <IdentifierChip id={judgment.id} variant="inline" />
    </span>
  );

  const civilisation = (
    <DomainEnum namespace="souls.civilizations" value={judgment.civilization} />
  );

  /* 卷的头三行(与案卷台摊开的那一份同一套字段):本世(生卒与出生地)、来源、经手。 */
  const hist = (d: Parameters<typeof formatHistoricalDate>[0] | null | undefined) => (d ? (formatHistoricalDate(d, locale) ?? "") : "");
  const lifeLine = soulData
    ? [
        soulData.birth_date
          ? soulData.origin_location
            ? t("caseDesk.juan.born_at", { date: hist(soulData.birth_date), place: soulData.origin_location })
            : t("caseDesk.juan.born", { date: hist(soulData.birth_date) })
          : "",
        soulData.death_date ? t("caseDesk.juan.died", { date: hist(soulData.death_date) }) : "",
      ]
        .filter(Boolean)
        .join(" · ") || null
    : null;
  const sourceLine = [sourceLabel(t, judgment), judgment.city_god_name].filter(Boolean).join(" · ");

  /* 人名下面那一行的「在哪」:站 · 界域 · 殿(第三十批第 3 步样张),与脊同一份 `spineNow`。 */
  const where = dossierWhere(t, spine.now, { diyuStation: soulData?.diyu_station, court: judgment.court, locale });
  const subtitle = (
    <span className="inline-flex flex-wrap items-center gap-2">
      {where.length > 0 && (
        <>
          <span data-testid="dossier-where">{where.join(" · ")}</span>
          <span aria-hidden="true" className="text-[oklch(var(--color-ink-subtle))]">·</span>
        </>
      )}
      {civilisation}
      <span aria-hidden="true" className="text-[oklch(var(--color-ink-subtle))]">·</span>
      <span className="font-mono tabular-nums">{formatDate(judgment.created_at)}</span>
      {/* 枉死(第五十一批 F-3):候审期间多一行「枉死 · 候至 日期 · 在枉死城」,到期后收成「枉死」;
          申诉属实提前释放后是「枉死 · 日期 已提前释放」(第五十七批 D-2b)。枉死城块头写同一句。 */}
      {judgment.untimely && (
        <span data-testid="desk-untimely" className="basis-full text-[oklch(var(--color-ink))]">
          {untimelyLine(judgment, t, formatDate, locale)}
        </span>
      )}
      {/* 埃及入殿前(review P2-9):木乃伊 70 天期间带「候至 日期」,到期后只留阶段名。 */}
      {duatStageNow(judgment) && (
        <span data-testid="desk-duat" className="basis-full text-[oklch(var(--color-ink))]">
          <DomainEnum namespace="judgment.duat_stage" value={judgment.duat_stage} />
          {isHeldUntilFatedDate(judgment) && ` · ${t("judgment.held_until", { date: formatIsoDay(judgment.held_until, locale) })}`}
        </span>
      )}
      {atCityGod && (
        <span data-testid="desk-at-city-god" className="basis-full flex flex-wrap items-center gap-2 text-[oklch(var(--color-ink))]">
          <Badge tone="warning">{t("judgment.at_city_god")}</Badge>
          {judgment.city_god_name} · <DomainEnum namespace="cityGodCases.status" value={judgment.city_god_status} />
        </span>
      )}
      {/* 别人认领的案子(fix-be1 遗留):不能改的人看到为什么没有编辑控件;持 judgment.assign 越过的人知道会留痕。 */}
      {canExecute && !isFinal && judgment.can_edit === false && (
        <span data-testid="desk-not-claimant" className="basis-full text-[oklch(var(--color-ink-muted))]">
          {t("judgment.claim.not_yours_readonly", { name: judgment.claimed_by_name ?? "" })}
        </span>
      )}
      {reassignAsked && <ReassignRequestLine judgment={judgment} />}
      {judgment.rehearing && !isFinal && (
        <RehearingLine judgmentId={judgment.id} rehearing={judgment.rehearing} canDecide={hasPermission("judgment.assign")} />
      )}
      {overridingClaim && (
        <span data-testid="desk-claim-override" role="note" className="basis-full text-[oklch(var(--color-ink))]">
          <span aria-hidden="true">! </span>
          {t("judgment.claim.override_recorded", { name: judgment.claimed_by_name ?? "" })}
        </span>
      )}
      {judgment.city_god_status === "SENT_ON" && judgment.sent_on_at && (
        <span data-testid="desk-sent-on" className="basis-full text-[oklch(var(--color-ink-muted))]">
          <span aria-hidden="true">▷ </span>
          {t("cityGodCases.sent_on_line", { city_god: judgment.city_god_name ?? "", date: formatDateTime(judgment.sent_on_at) })}
          {judgment.city_god_note && <span className="block pl-4 text-[oklch(var(--color-ink))]">{judgment.city_god_note}</span>}
        </span>
      )}
    </span>
  );

  const CURSOR_LINK =
    "tap inline-flex items-center gap-2 font-mono text-xs text-[oklch(var(--color-ink-muted))] hover:text-[oklch(var(--color-ink))]";
  const notesShown = isFinal ? judgment.notes : notes;

  const showPlacement =
    !isFinal && isOriginal && canEditCase && !incurable && !(weighedCase && (selectedVerdict === "PURGATORY" || selectedVerdict === "RETRY"));
  const offenceField =
    judgment.civilization === "CHINESE" ? <OffenceField judgment={judgment} editable={!isFinal && canEditCase} /> : null;

  const materials: Record<DeskMaterial, { label: string; node: ReactNode }> = {
    confession: {
      label: t("judgment.detail.confession"),
      node: (
        <>
          {/* 案由(`summary`):官员写的概述,与下面灵魂的供词是两回事。未结案且持 judgment.execute 才可改;其余只读,空则不画。 */}
          {!isFinal && canEditCase ? (
            <CaseSummaryField id={id} value={judgment.summary ?? ""} />
          ) : judgment.summary ? (
            <div className="mb-4">
              <p className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">{t("officer_app.case.summary")}</p>
              <p className="mt-1 max-w-[72ch] whitespace-pre-wrap text-sm text-[oklch(var(--color-ink))]">{judgment.summary}</p>
            </div>
          ) : null}
          {/* SERIF = WORDS SOMEONE SAID. That contrast replaces the `italic` +
              curly quotes this paragraph used to carry: a confession in italic
              reads as an aside, and italic is then unavailable for what italic
              is for. */}
          {judgment.confession ? (
            <p className="max-w-[72ch] font-serif text-md font-normal text-[oklch(var(--color-ink))]">{judgment.confession}</p>
          ) : (
            <p className="text-sm text-[oklch(var(--color-ink-subtle))]">
              <MissingValue kind="unrecorded" />
            </p>
          )}
          {/* 埃及称心:四十二条否定告白逐条记录(2026-10-28)。不称心的案子组件自己不画。 */}
          {judgment.judgment_method === "HEART_WEIGHING" && (
            <NegativeConfessionPanel
              judgmentId={judgment.id}
              canRecord={canEditGrounds}
              claimFirst={!isFinal && canEditCase && !judgment.claimed_by}
            />
          )}
        </>
      ),
    },
    evidence: {
      label: t("judgment.desk.tab_evidence"),
      node: (
        <>
          <JudgmentEvidenceAdmission
            judgmentId={judgment.id}
            records={ledgerData?.records}
            admissions={judgment.evidence_admissions ?? []}
            balance={judgment.admitted_balance}
            canRule={!isFinal && canEditCase}
            recordsSinceOpening={judgment.records_since_opening}
          />
          {/* `evidence_json` is the case's own free-form record, separate from the ledger
              evidence above; shown only when the case carries any. */}
          {Object.keys(judgment.evidence_json ?? {}).length > 0 && (
            <div className="mt-6">
              <JudgmentEvidenceColumn evidence={judgment.evidence_json} mark="" />
            </div>
          )}
        </>
      ),
    },
    law: {
      label: t("judgment.desk.tab_law"),
      node: (
        <>
          {/* 引用签在右栏「引律条」那一格(第三十批第 3 步);这里是依据全文、检索与先例。 */}
          {/* 据 · 依据条文. Shown once the case is decided — INCLUDING when it cited nothing,
              which is the informative case: a concluded verdict with no stated
              basis is a fact to show, not a box to hide. On an open case, only
              once grounds exist, so a pending proceeding grows no empty panel. */}
          {(isFinal || citations.length > 0) && (
            <div className="mt-4">
              <JudgmentGroundsPanel citations={citations} />
            </div>
          )}
          {/* AI 建议援引(src/components/ai/StatuteSuggestions.tsx):判官勾选才经同一个 citeMutation 写入。 */}
          {!isFinal && (
            <StatuteSuggestions
              judgmentId={judgment.id}
              canCite={!!canEditGrounds}
              cited={citedIds}
              onCite={(statuteId) => citeMutation.mutateAsync(statuteId)}
            />
          )}
          {/* 据 · 检索:只在未结案时有事可做(引用一条律条)。 */}
          {!isFinal && (
            <div className="mt-6">
              <JudgmentSectionHead title={t("judgment.desk.statute_search")} />
              <StatuteSearch
                civilization={judgment.civilization}
                cited={citedIds}
                onCite={canEditGrounds ? (statuteId) => citeMutation.mutate(statuteId) : undefined}
              />
              <PrecedentsPanel judgmentId={judgment.id} civilization={judgment.civilization} />
            </div>
          )}
        </>
      ),
    },
  };

  return (
    <>
    {!isFinal && <QueueBar judgmentId={judgment.id} />}
    {/* 语料页「插入审判台」带着 ?cite= 进来:确认后引用;并记下这是最后打开的未结案。 */}
    <CiteFromCorpus judgment={judgment} canCite={canEditGrounds} onCite={(statuteId) => citeMutation.mutate(statuteId)} />
    <PrintFrame hall={hall} reference={judgment.case_number} referenceLabel={t("print.case_no")} note={hasAttachments ? t("case.attachments.print_footer") : undefined}>
    <PageShell
      density="document"
      variant="full"
      kind="dossier"
      backLink={backLink}
      eyebrow={eyebrow}
      spine={<DossierSpine civ={spineCiv} now={spine.now} />}
      tabs={<DossierTabs current="dossier" civilization={judgment?.civilization} hrefs={soulTabHref} counts={{ merits: ledgerData?.record_count ?? null, lives: priorLives.length }} />}
      /* Clause 4: the id never substitutes for a name — a judgment with no
         recorded soul name reads as unrecorded, not as its primary key. */
      title={<DomainText value={soulName} />}
      subtitle={subtitle}
      actions={
        previousId || nextId || isFinal || canDefer || canReassignTo || releaseFor || canDelete ? (
          <span className="inline-flex items-center gap-4">
            {/* 审批被驳回 / 撤回的原审:标出来,链到重新审的那一案。 */}
            {judgment.voided && (
              <span data-testid="judgment-voided" className="inline-flex items-center gap-2 text-sm">
                <Badge tone="warning">{t(`caseDesk.dossier.judge.voided_${judgment.voided.ending.toLowerCase()}`)}</Badge>
                {judgment.voided.retrial && (
                  <Link href={`/judgment/${judgment.voided.retrial}`} className="underline underline-offset-2">
                    {t("caseDesk.dossier.judge.voided_retrial", { case: judgment.voided.retrial_case_number ?? "" })}
                  </Link>
                )}
              </span>
            )}
            {canReassignTo && <ReassignToButton judgmentId={judgment.id} />}
            {releaseFor && <ReleaseForButton judgmentId={judgment.id} holder={judgment.claimed_by_name ?? ""} />}
            {/* 「放进待定」是页头的一个动作,不是第五个裁决(Design 第十一批 1a);理由框见下(D5 仍必填)。 */}
            {canDefer && (
              <Button type="button" variant="secondary" size="sm" className="gap-2" data-testid="desk-defer" onClick={() => setDeferAsking(true)}>
                <Kbd>S</Kbd>
                {t("judgment.claim.defer")}
              </Button>
            )}
            {/* 有裁决的审判不能删,只能归档(后端 `archive` 只收有裁决的)。 */}
            {judgment.verdict && !judgment.is_archived && canExecute && buttonOn("judgment.archive") && (
              <Button type="button" variant="secondary" size="sm" onClick={() => setArchiveOpen(true)}>
                {t("records.archive.confirm")}
              </Button>
            )}
            {canDelete && <DeleteCaseButton judgmentId={judgment.id} caseNumber={judgment.case_number} back={back} />}
            {/* 原审流程被联审撤销、发落卡住:殿主「重开一案」(fix-be1 遗留)。 */}
            {judgment.flow_cancelled && hasPermission("judgment.assign") && <ReopenCancelledButton judgmentId={judgment.id} />}
            {/* 落印后、审批人动手前:落印的判官「撤回落印」;误标的早夭由殿管理员撤回(服务端定窗口,`can_withdraw`)。 */}
            {judgment.can_withdraw && <WithdrawConclusionButton judgmentId={judgment.id} earlyDeath={earlyDeath} />}
            {/* 判词(结案后的文书)可以打印;未结案的草稿不是文书,不给入口。 */}
            {isFinal && !judgment.voided && !hearsAgain && (
              <Button type="button" variant="secondary" size="sm" onClick={() => window.print()}>
                {t("print.button")}
              </Button>
            )}
            {previousId && (
              <Link ref={previousLink} href={withFrom(`/judgment/${previousId}`, from)} className={CURSOR_LINK}>
                <Kbd>K</Kbd>
                {t("judgment.desk.previous")}
              </Link>
            )}
            {nextId && (
              <Link ref={nextLink} href={withFrom(`/judgment/${nextId}`, from)} className={CURSOR_LINK}>
                <Kbd>J</Kbd>
                {t("judgment.desk.next")}
              </Link>
            )}
          </span>
        ) : undefined
      }
    >
      <ArchiveBanner
        record={judgment}
        onUnarchive={canExecute ? () => unarchiveMutation.mutate(id) : undefined}
        pending={unarchiveMutation.isPending}
      />
      {/* 所属机构(数据范围 B3a):持 judgment.assign 可改,已结案的也可以。 */}
      <OwnerOrgField
        orgId={judgment.owner_org}
        orgName={localName(judgment, locale, "owner_org_name")}
        tenantId={null}
        canChange={hasPermission("judgment.assign") && !judgment.is_archived}
        onSave={async (orgId) => {
          await judgmentApi.update(id, { owner_org: orgId });
          await queryClient.invalidateQueries({ queryKey: judgmentKeys.all });
        }}
      />
      <ArchiveDialog
        isOpen={archiveOpen}
        name={judgment.case_number}
        onClose={() => setArchiveOpen(false)}
        onConfirm={(reason) => archiveMutation.mutate({ id, reason }, { onSuccess: () => setArchiveOpen(false) })}
        isPending={archiveMutation.isPending}
      />
      {/* 卷宗页(Design 第三十批 第 3 步):左「卷」—— 记下来的(本世 · 来源 · 经手 · 功过 · 供词 …,宋体语域),
          右「台」—— 判这件事(去处 1–4 · 判词 · 引律条 · 虚线印 · 落印)。落印之后右栏原地换成判词、实印、日期与经手人。
          一份 DOM,窄于 1024 时两栏叠成一栏(台在卷下面)。 */}
      <div data-testid="judgment-desk" className={dossier.body}>
        {/* ── 卷 ─────────────────────────────────────────────────────────── */}
        <div className="min-w-0 flex flex-col gap-6">
          <section id="desk-soul" aria-label={t("judgment.queue.case")} className="min-w-0 scroll-mt-28">
            <dl className={dossier.juan}>
              <JuanRow label={t("caseDesk.juan.life")}>{lifeLine ?? <MissingValue kind="unrecorded" />}</JuanRow>
              <JuanRow label={t("caseDesk.juan.source")}>{sourceLine}</JuanRow>
              <JuanRow label={t("caseDesk.juan.handler")}>
                {judgment.claimed_by_name
                  ? judgment.claimed_at
                    ? t("caseDesk.juan.claimed", { name: judgment.claimed_by_name, date: formatDate(judgment.claimed_at) })
                    : judgment.claimed_by_name
                  : judgment.concluded_by_name
                    ? t("caseDesk.juan.sealed_by_officer", { name: judgment.concluded_by_name })
                    : isFinal
                      ? <MissingValue kind="inapplicable" />
                      : t("caseDesk.juan.unclaimed")}
              </JuanRow>
              <JuanRow label={t("judgment.detail.civilization")}>{civilisation}</JuanRow>
              <JuanRow label={t("judgment.detail.court")}>
                <DomainText value={courtLabel(t, signingCourt(judgment), locale)} />
              </JuanRow>
              {/* 所在界域(案子挂的那一站 `realm_id`,没挂写「未记录」)· 审判方式 · 世次 / 种类。 */}
              <JuanRow label={t("judgment.detail.current_realm")}>
                <DomainText value={judgment.realm_name} />
              </JuanRow>
              <JuanRow label={t("judgment.detail.method")}>
                <DomainEnum namespace="judgment.methods" value={judgment.judgment_method} />
              </JuanRow>
              <JuanRow label={t("judgment.claim.col_cycle_kind")}>
                <span data-testid="desk-life-kind">
                  {judgment.cycle == null ? <MissingValue kind="unrecorded" /> : (thisLifeLabel(t, judgment.civilization, judgment.cycle + 1) ?? t("souls.detail.life_number", { n: String(judgment.cycle + 1) }))}
                  {" / "}
                  <DomainEnum namespace="judgment.claim.kinds" value={judgment.kind} />
                </span>
              </JuanRow>
              <JuanRow label={t("judgment.detail.concluded_at")}>
                {judgment.concluded_at ? (
                  <span className="font-mono tabular-nums">{formatDateTime(judgment.concluded_at)}</span>
                ) : (
                  <MissingValue kind="unrecorded" />
                )}
              </JuanRow>
            </dl>
            {/* 枉死城(第五十七批 D-2):只在枉死的案子上,放在身份这一组下面。未结案且持 judgment.execute 才可改。 */}
            {judgment.untimely && <WangsiPanel judgment={judgment} editable={!isFinal && canWangsi} viewerId={user?.id} />}

            {/* 功过:记号 + 带号的数(第 3 步第 4 条),下面是 `/souls/{id}/karma/` 的 reading —— 与灵魂账页同一个面板,
                功过格是收 / 支 / 结三列压双线,别的文明各按自己的读法。 */}
            <div className="mt-2">
              {/* 结案了:判决依据的是结案时的值,所以它在上、用双线收住;现值在下(第三类 F 组 2.3)。 */}
              {isFinal && judgment.admitted_balance?.balance != null && (
                <ConcludedBalance
                  snapshot={judgment.admitted_balance.balance}
                  current={judgment.admitted_balance.current_balance}
                  recordedAfter={
                    judgment.concluded_at
                      ? (ledgerData?.records ?? []).filter(
                          (r) =>
                            (r.type === "MERIT" || r.type === "DEMERIT") &&
                            recordCounts(r) &&
                            r.recorded_at > (judgment.concluded_at as string)
                        ).length
                      : 0
                  }
                />
              )}
              <DossierLedger
                civilization={judgment.civilization}
                records={ledgerData?.records}
                merit={ledgerData?.merit_score}
                demerit={ledgerData?.demerit_score}
                allHref={soulTabHref.merits}
              />
              {ledgerData?.reading ? (
                <div className="pt-4">
                  <SoulReadingPanel
                    reading={ledgerData.reading}
                    meritScore={ledgerData.merit_score}
                    demeritScore={ledgerData.demerit_score}
                    karmicBalance={ledgerData.karmic_balance}
                  />
                </div>
              ) : null}
            </div>

            <div className={hasRebirth(judgment.civilization) || priorLives.length > 0 ? "mt-6" : "hidden"}>
              <JudgmentSectionHead title={t("judgment.queue.prior_cycles")} meta={String(priorLives.length)} />
              {priorLives.length === 0 ? (
                <p className="py-2 text-sm text-[oklch(var(--color-ink-subtle))]">{t("judgment.queue.cycles_empty")}</p>
              ) : (
                <ul>
                  {priorLives.map((life) => (
                    <li key={life.id} className="py-2 border-b border-[oklch(var(--color-rule))] text-sm">
                      <div className="flex justify-between gap-2">
                        <span>{t("judgment.queue.cycle")} {life.cycle_count}</span>
                        <span className="font-mono text-xs tabular-nums text-[oklch(var(--color-ink-subtle))]">
                          {formatDate(life.reincarnated_at)}
                        </span>
                      </div>
                      <div className="text-[oklch(var(--color-ink-muted))] truncate" title={life.new_identity || undefined}>
                        <DomainEnum namespace={rebirthFormNamespace(t, judgment.civilization, life.rebirth_form)} value={life.rebirth_form} />
                        {life.new_identity && ` · ${life.new_identity}`}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {/* 资料舱 · 供词 / 功过记录 / 律条引用 */}
          <div id="desk-materials" className="min-w-0 scroll-mt-28">
            <MaterialDock active={material} onActive={setMaterial} panels={materials} />
          </div>
          {/* 判决文书(v4 S06 文书卡 / S15):取最后一次盖印;未结案或裁决不是 通过 / 不过 / 待定 时组件自己不画。
              右栏的「看判词全文」跳到这里。 */}
          {isFinal && !judgment.voided && (
            <section id="desk-doc-card" data-testid="desk-doc-card" aria-label={t("desk.doc_card")} className="min-w-0 scroll-mt-28">
              <JudgmentSectionHead title={t("desk.doc_card")} />
              <VerdictDocument judgment={judgment} soul={soulData} />
            </section>
          )}
          {/* 案卷附件(W4)与评议:次要信息,默认收起;写不写只看 judgment.read(服务端同一码名),结案后照样可写。 */}
          {canReadAttachments && (
            <div className="min-w-0">
              <CaseAttachments judgmentId={id} canWrite={canEditCase} />
            </div>
          )}
          <JudgmentComments id={id} canWrite={hasPermission("judgment.read")} concludedAt={judgment.concluded_at} />
          {/* 打印时正文之后的「附件清单」一页;屏幕上不显示。 */}
          <div className="min-w-0">
            <CaseAttachmentsPrintList judgmentId={id} enabled={canReadAttachments} />
          </div>
        </div>

        {/* ── 台 ─────────────────────────────────────────────────────────── */}
        <section aria-labelledby={clausesId} data-testid="current-decision" data-print-ruling="" className={dossier.judge}>
          {judgment.deferred_at && !isFinal && (
            <p data-testid="deferred-note" className="border-l-3 border-[oklch(var(--color-warning))] pl-3 text-sm text-[oklch(var(--color-ink-muted))]">
              {t("judgment.desk.deferred_note", { reason: judgment.defer_reason ?? "" })}
              {canExecute && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="ml-3"
                  data-testid="undefer"
                  loading={undefer.isPending}
                  onClick={() =>
                    undefer.mutate(judgment.id, {
                      onSuccess: () => showToast(t("judgment.claim.done_undefer"), "success"),
                      onError: (err) => showToast(claimRefusalMessage(err, t), "error"),
                    })
                  }
                >
                  {t("action.undo")}
                </Button>
              )}
            </p>
          )}
          <h2 id={clausesId} className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">
            {t(isFinal ? "caseDesk.dossier.judge.sealed_head" : "caseDesk.dossier.judge.head")}
          </h2>

          {isFinal ? (
            /* 落印之后:判词、实印 96、落印日期与经手人、看判词全文。这一次会话里刚落的印播一次落印(`stamp`)。 */
            <div className="flex flex-col gap-3">
              <p data-testid="current-ruling" className="font-title text-xl text-[oklch(var(--color-ink))]">
                {ordered && <span aria-hidden="true" className="mr-2 font-normal">{verdictGlyph(ordered)}</span>}
                <DomainEnum namespace={verdictNamespace(t, judgment.civilization, judgment.verdict)} value={judgment.verdict} />
              </p>
              {judgment.notes ? (
                <blockquote className={dossier.verdictWords}>{judgment.notes}</blockquote>
              ) : (
                <p className="text-sm text-[oklch(var(--color-ink-subtle))]">
                  <MissingValue kind="unrecorded" />
                </p>
              )}
              <div className={dossier.sealBox}>
                <DossierSeal civ={spineCiv} hall={hallOf(judgment.court)} stamp={stamp > 0} />
                <div className="flex min-w-0 flex-col items-start gap-2">
                  {/* 主审 · 结案时间。 */}
                  <p
                    data-testid="sealed-by"
                    className="max-w-full truncate font-mono text-xs text-[oklch(var(--color-ink-subtle))]"
                    title={
                      [signer, judgment.concluded_at && formatDateTime(judgment.concluded_at)]
                        .filter(Boolean)
                        .join(" · ") || undefined
                    }
                  >
                    {judgment.concluded_at ? (
                      <span className="tabular-nums">{formatDateTime(judgment.concluded_at)}</span>
                    ) : (
                      <MissingValue kind="unrecorded" />
                    )}
                    <span aria-hidden="true" className="mx-2">·</span>
                    <DomainText value={signer} />
                  </p>
                  {judgment.sealed_on_behalf && (
                    <p data-testid="sealed-on-behalf" className="text-xs text-[oklch(var(--color-ink-subtle))]">
                      {t("caseDesk.dossier.judge.sealed_on_behalf", { name: judgment.concluded_by_name ?? "" })}
                    </p>
                  )}
                  {judgment.voided ? (
                    <p>{t("caseDesk.dossier.judge.voided_note")}</p>
                  ) : (
                    <>
                      {!hearsAgain && <Badge tone="neutral">{t("judgment.detail.final")}</Badge>}
                      <p data-testid="sealed-note">{t(sealedNote)}</p>
                      {!hearsAgain && (
                        <a href="#desk-doc-card" data-print-hide="" className="tap text-sm text-[oklch(var(--color-ink))] underline underline-offset-2">
                          {t("caseDesk.dossier.judge.full_text")}
                        </a>
                      )}
                    </>
                  )}
                </div>
              </div>
              {judgment.weighing_result && (
                <p data-testid="weighing-recorded" className="text-xs text-[oklch(var(--color-ink-subtle))]">
                  {t("judgment.weighing.recorded", {
                    result: t(`judgment.weighing.result.${judgment.weighing_result}`),
                    weight: String(judgment.heart_weight ?? 0),
                  })}
                </p>
              )}
            </div>
          ) : (
            <>
              {/* 此刻选定的那一个,读屏念出来;看得见的「选定」是下面那一行的墨框。总有一个:没选过时是预选的「待定」。 */}
              <p data-testid="current-ruling" aria-live="polite" className="sr-only">
                {selectedVerdict && (
                  <>
                    {verdictGlyph(selectedVerdict as VerdictMember)}{" "}
                    <DomainEnum namespace={verdictNamespace(t, judgment.civilization, selectedVerdict)} value={selectedVerdict} />
                  </>
                )}
              </p>

              {/* ── 去处 1–4:字形 + 文字 + 数字键,不靠颜色;选定 = 墨色描框(第 3 步 `.opt.on`)。 ── */}
              <ol data-testid="verdict-bar" data-print-hide="" className="grid grid-cols-1 gap-2" role="group" aria-labelledby={clausesId}>
                {VERDICTS.map((member, index) => {
                  const isChosen = selectedVerdict === member;
                  const barred = barredBy(member);
                  const weighedLabel = weighedCase ? WEIGHED_LABEL[member] : undefined;
                  return (
                    <li key={member}>
                      {/* The radio is `sr-only`, so the label carries the focus ring on the same `--color-focus` token. */}
                      <label
                        title={barred ? t(barred) : undefined}
                        data-chosen={isChosen || undefined}
                        className={`${VERDICT_KEY_CLASS} ${VERDICT_KEY_COMPACT} min-h-(--opt-h) bg-[oklch(var(--color-surface-1))] ${isChosen ? VERDICT_KEY_CHOSEN : ""} ${barred ? "cursor-not-allowed opacity-40" : "cursor-pointer"} focus-within:outline-solid focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[oklch(var(--color-focus))]`}
                      >
                        <input
                          type="radio"
                          name="verdict"
                          value={member}
                          checked={isChosen}
                          disabled={barred !== null || !canEditCase}
                          onChange={(event) => chooseVerdict(event.target.value)}
                          className="sr-only"
                        />
                        <VerdictKeyContent
                          code={member}
                          keyHint={String(index + 1)}
                          label={weighedLabel && t(weighedLabel)}
                          namespace={verdictNamespace(t, judgment.civilization, member)}
                        />
                      </label>
                    </li>
                  );
                })}
              </ol>
              {passedBarredBy && (
                <p data-testid="verdict-passed-barred" className="text-xs text-[oklch(var(--color-ink-subtle))]">
                  {t(passedBarredBy)}
                </p>
              )}
              {[...new Set(Object.values(barredByGravity ?? {}))].map((code) => (
                <p key={code} data-testid="verdict-gravity-barred" className="text-xs text-[oklch(var(--color-ink-subtle))]">
                  {t(`sentence_plan.errors.${code}`)}
                </p>
              ))}
              {barredByGravity?.RETRY === "retry_needs_lead" && judgment.claimed_by === user?.id && judgment.rehearing?.state !== "PENDING" && (
                <AskRehearingButton judgmentId={judgment.id} />
              )}
              {/* 地府的「存疑」与「重审」去处一样(另开一案),差在为什么:写出来(2027-01-01)。 */}
              {judgment.civilization === "CHINESE" && (
                <p data-testid="hears-again-hint" className="text-xs text-[oklch(var(--color-ink-subtle))]">{t("judgment.detail.hears_again_hint")}</p>
              )}
              {/* 埃及:天平此刻的读数(按本案采信的证据)。 */}
              {weighing && (
                <p data-testid="weighing-scale" className="text-xs text-[oklch(var(--color-ink-subtle))]">
                  <span className="mb-1 block text-2xs uppercase">{t("desk.reading")}</span>
                  {t("judgment.weighing.scale", { weight: String(weighing.heart_weight), counterweight: String(weighing.counterweight) })}
                  {" · "}
                  {t(weighing.weighed_verdict === "FAILED" && !weighing.heavier_than_feather ? "judgment.weighing.decided_by_denial" : "judgment.weighing.gives", { verdict: verdictText(t, judgment.civilization, weighing.weighed_verdict) })}
                  <span className="mt-1 block">{t("judgment.weighing.wavering_hint")}</span>
                </p>
              )}

              {/* ── 判词(宋体)与 戊 · 发落 ─────────────────────────────── */}
              <div id="desk-draft" className="min-w-0 scroll-mt-28">
                <div className="flex items-baseline justify-between gap-2">
                  <p aria-hidden="true" className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">
                    {t("caseDesk.dossier.judge.words")}
                  </p>
                  {!draft.conflict && <DraftSavedAt savedAt={judgment.draft_saved_at} />}
                </div>
                {!canEditCase ? (
                  /* 判词是「有人说过的话」,所以衬线。不能改的人读草稿。 */
                  notesShown ? (
                    <blockquote className={`mt-2 ${dossier.verdictWords}`}>{notesShown}</blockquote>
                  ) : (
                    <p className="text-sm text-[oklch(var(--color-ink-subtle))] mt-2">
                      <MissingValue kind="unrecorded" />
                    </p>
                  )
                ) : (
                  <>
                    <label htmlFor={notesId} className="sr-only">
                      {t("judgment.detail.notes")}
                    </label>
                    <textarea
                      id={notesId}
                      value={notes}
                      onChange={(event) => {
                        notesTouched.current = true;
                        setNotes(event.target.value);
                        draft.markEdited();
                      }}
                      rows={4}
                      placeholder={t("judgment.detail.notes_placeholder")}
                      className="block w-full mt-2 rounded-control border border-[oklch(var(--color-line-strong))] bg-(--field) px-3 py-2 font-serif text-md font-normal text-[oklch(var(--color-ink))] placeholder:text-[oklch(var(--color-ink-subtle))] transition-[border-color] duration-state focus-visible:border-[oklch(var(--color-ink))] resize-y"
                    />
                    {/* AI 判词草稿(src/components/ai/VerdictDraftPanel.tsx):先选裁决才能起草,放进来后照旧自动保存。 */}
                    {canEditCase && (
                      <VerdictDraftPanel
                        judgmentId={judgment.id}
                        verdict={selectedVerdict}
                        currentText={notes}
                        onInsert={(text) => {
                          notesTouched.current = true;
                          setNotes(text);
                          draft.markEdited();
                        }}
                      />
                    )}
                    {/* During a conflict the last saved time is the OTHER version's baseline, not this text's. */}
                    {!draft.conflict && <DraftStatusLine status={draft.status} saves={draft.saves} />}
                    {draft.conflict && (
                      <DraftConflictBanner
                        civilization={judgment.civilization}
                        current={draft.conflict}
                        onUseServer={() => {
                          const theirs = draft.acceptTheirs();
                          if (!theirs) return;
                          setNotes(theirs.notes);
                          setSelectedVerdict(theirs.draft_verdict ?? DEFAULT_VERDICT);
                          setPlacement(placementFromDraft(theirs) ?? EMPTY_PLACEMENT);
                        }}
                        onKeepMine={draft.keepMine}
                      />
                    )}
                  </>
                )}

                {/* 戊 · 发落:原审判选目的地与刑期;加减项审判的发落是计划改动。地府的罪目在最上面(第五十七批 D-1)。 */}
                {showPlacement ? (
                  <JudgmentPlacement
                    lead={offenceField}
                    noTerm={judgment.civilization === "EGYPTIAN"}
                    civilization={judgment.civilization}
                    judgmentId={judgment.id}
                    verdict={selectedVerdict}
                    failReason={routingReason}
                    value={placement}
                    onChange={(next) => {
                      concludeMutation.reset(); // 改了发落,上一次的拒绝就不再是这一份的
                      placementTouched.current = true;
                      setPlacement(next);
                      draft.markEdited();
                    }}
                    refusal={placementRefusal}
                    savedAt={draft.status === "idle" && !draft.conflict ? judgment.draft_saved_at : null}
                  />
                ) : (
                  /* 没有发落一节(不能改、加减项)时,罪目只读一行,照样在这里。 */
                  offenceField && <div className="mt-4">{offenceField}</div>
                )}
                {isAmendment && myTenant && (
                  <AmendmentPlanChanges
                    planId={judgment.amends_plan_id as string}
                    tenantCode={myTenant}
                    draft={planDraft}
                    onChange={setPlanDraft}
                  />
                )}
              </div>

              {/* ── 引律条:引用签在这里,检索与先例在左栏资料舱「律条引用」里。 ── */}
              <div data-print-hide="">
                <p className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">{t("caseDesk.dossier.judge.cited")}</p>
                <CitationChips
                  citations={citations}
                  onRemove={canEditGrounds ? (statuteId) => unciteMutation.mutate(statuteId) : undefined}
                />
                {!isFinal && canEditCase && !judgment.claimed_by && (
                  <p data-testid="cite-claim-first" className="text-xs text-[oklch(var(--color-ink-subtle))]">{t("judgment.claim.first_to_cite")}</p>
                )}
                {canEditGrounds && (
                  <a
                    href="#desk-materials"
                    data-testid="cite-more"
                    onClick={() => setMaterial("law")}
                    className={`${buttonVariants({ variant: "ghost", size: "sm" })} mt-2`}
                  >
                    {`+ ${t("caseDesk.dossier.judge.cited")}`}
                  </a>
                )}
              </div>

              {/* ── 印与落印:落印前是虚线预览;主按钮进盖印确认层,落判在层里。 ─────── */}
              <div data-print-hide="" className={dossier.sealBox}>
                <DossierSeal civ={spineCiv} hall={hallOf(signingCourt(judgment, selectedVerdict))} pending />
                <p>{t(sealFlows ? "caseDesk.dossier.judge.hint_flow" : withWorkflow ? "caseDesk.dossier.judge.hint_retry" : "caseDesk.dossier.judge.hint")}</p>
              </div>
              <div data-print-hide="" className="flex flex-col gap-2">
                {crossBlocked && crossId && <CrossJudgmentBlockedNotice crossId={crossId} cross={cross} />}
                <RequirePermission permissions="judgment.execute">
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    className="w-full gap-2"
                    onClick={openConfirm}
                    disabled={!selectedVerdict || !notes.trim() || crossBlocked || atCityGod || concludeHeld || !canEditCase}
                  >
                    {t("caseDesk.dossier.judge.seal")}
                    <Kbd>⌘⏎</Kbd>
                  </Button>
                </RequirePermission>
                {atCityGod && (
                  <p data-testid="desk-at-city-god-reason" className="text-sm text-[oklch(var(--color-ink-muted))]">
                    {t("judgment.error.at_city_god")}{" "}
                    <Link href={`/city-god-cases?city_god=${judgment.city_god ?? ""}`} className="underline underline-offset-2">
                      {t("cityGodCases.go_to_review")}
                    </Link>
                  </p>
                )}
                {concludeHeld && (
                  <p data-testid="desk-held-reason" className="text-sm text-[oklch(var(--color-ink-muted))]">
                    {claimRefusalMessage({ response: { data: { code: judgment.conclude_refusal, held_until: judgment.held_until } } }, t)}
                  </p>
                )}
              </div>

              {/* ── 审批流 · 联审 ─────────────────────────────────────────── */}
              <div data-print-hide="" className="flex flex-col gap-4 border-t border-[oklch(var(--color-line))] pt-4">
                <div className="flex items-start gap-2 min-w-0">
                  <input
                    id={createWorkflowId}
                    type="checkbox"
                    checked={sealFlows}
                    disabled={crossForced || weighingForced || originalForced}
                    onChange={(event) => setCreateWorkflow(event.target.checked)}
                    className="mt-1 h-4 w-4 shrink-0 accent-[oklch(var(--color-accent))]"
                  />
                  <label htmlFor={createWorkflowId} className="cursor-pointer min-w-0">
                    <span className="text-sm text-[oklch(var(--color-ink))] block">{t("judgment.detail.create_workflow")}</span>
                    <span className="text-xs text-[oklch(var(--color-ink-subtle))] block mt-1 max-w-prose">
                      {withWorkflow && !sealFlows
                        ? t("judgment.detail.workflow_not_for_retry")
                        : weighingForced
                        ? t("judgment.weighing.workflow_forced")
                        : crossForced
                          ? t("workflow.pick.cross_forced")
                          : originalForced
                            ? t("judgment.detail.workflow_forced_original")
                            : t("judgment.detail.create_workflow_hint")}
                    </span>
                  </label>
                </div>
                {/* 已挂着联审就不再给「开联审」(一份审判只能有一场,服务端会拒),换成去那一场的链接,谁都看得到。 */}
                {judgment.cross_judgment_id ? (
                  <Link
                    href={`/cross-judgments/${judgment.cross_judgment_id}`}
                    data-testid="judgment-cross-link"
                    className={`${buttonVariants({ variant: "secondary", size: "sm" })} self-start`}
                  >
                    {t("sentence_plan.cross.view")}
                  </Link>
                ) : (
                  canOpenCross && <OpenCrossJudgment judgmentId={judgment.id} soulName={soulName} />
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </PageShell>
    </PrintFrame>
    {!isFinal || concludeMutation.isSuccess ? (
      <JudgmentConfirmLayer
        open={confirming}
        onClose={() => setConfirming(false)}
        verdict={selectedVerdict}
        verdictNamespace={verdictNamespace(t, judgment.civilization, selectedVerdict)}
        chooseFirst={isOriginal && judgment.civilization === "GREEK" && selectedVerdict === "PASSED"}
        court={signingCourt(judgment, selectedVerdict)}
        toApproval={sealFlows}
        heardAgain={withWorkflow && !sealFlows}
        step={confirmStep}
        onStep={setConfirmStep}
        stations={
          sealFlows && !isFinal && !noPick ? (
            <FlowStationPicker params={{ judgment: id }} skipped={skipOrders} onChange={setSkipOrders} />
          ) : undefined
        }
        pending={concludeMutation.isPending}
        done={concludeMutation.isSuccess}
        stampKey={stamp}
        onConfirm={handleConclude}
        refusal={crossRefused && crossId ? <CrossJudgmentBlockedNotice crossId={crossId} cross={cross} /> : undefined}
        reasons={
          reasonsPanel && !isFinal ? (
            <RejectReasonPanel
              civilization={judgment.civilization}
              verdict={selectedVerdict}
              soulName={soulName || ""}
              value={reasonDraft}
              onChange={(next) => {
                concludeMutation.reset();
                setReasonDraft(next);
              }}
              deniedImmortality={soulData?.denied_immortality && !soulData.denial_repented}
              // The server bars 「通过」 for exactly this fact (`refuse_against_gravity`).
              mortalSin={judgment.barred_verdicts?.PASSED === "mortal_sin_unrepented"}
              neutralInLife={soulData?.neutral_in_life}
              falseConfessions={(confessionsHeard?.items ?? []).filter((c) => c.truthful === false)}
            />
          ) : undefined
        }
        reasonsReady={reasonsOk && !longTermReasonMissing}
        placement={
          isOriginal && !isFinal ? (
            <PlacementReadback
              judgmentId={id}
              verdict={selectedVerdict}
              value={placement}
              failReason={routingReason}
              noTerm={judgment.civilization === "EGYPTIAN"}
              permanent={incurable}
              onChange={(next) => {
                concludeMutation.reset();
                setPlacement(next);
              }}
            />
          ) : undefined
        }
      />
    ) : null}
    <DeferDialog
      isOpen={deferAsking}
      count={1}
      pending={defer.isPending}
      onCancel={() => setDeferAsking(false)}
      onConfirm={(reason) =>
        defer.mutate(
          { id: judgment.id, reason },
          {
            onSuccess: () => {
              setDeferAsking(false);
              showToast(t("desk.deferred_toast"), "success");
              nextLink.current?.click(); // 直接换下一件(v4 S06);没有下一件就留在这里,判栏顶上出待定条
            },
            onError: (err) => showToast(claimRefusalMessage(err, t), "error"),
          }
        )
      }
    />
    </>
  );
}

/** 卷的一行:字段名单独一栏,值是「卷」语域(宋体 16/28)。 */
function JuanRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={dossier.juanRow}>
      <dt className={dossier.juanKey}>{label}</dt>
      <dd className={dossier.juanVal}>{children}</dd>
    </div>
  );
}

/** 案由输入框:失焦时存(只在改动过时),存成后让详情与列表失效。 */
function CaseSummaryField({ id, value }: { id: string; value: string }) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const fieldId = useId();
  const [text, setText] = useState(value);
  const save = useMutation({
    mutationFn: (summary: string) => judgmentApi.update(id, { summary }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: judgmentKeys.all }),
    onError: () => showToast(t("common.error"), "error"),
  });
  return (
    <div className="mb-4">
      <label htmlFor={fieldId} className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">
        {t("officer_app.case.summary")}
      </label>
      <textarea
        id={fieldId}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          if (text !== value) save.mutate(text);
        }}
        rows={3}
        className="block w-full mt-1 rounded-control border border-[oklch(var(--color-line-strong))] bg-[oklch(var(--color-surface-1))] px-3 py-2 text-sm text-[oklch(var(--color-ink))] transition-[border-color] duration-state focus-visible:border-[oklch(var(--color-ink))] resize-y"
      />
    </div>
  );
}
