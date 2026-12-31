"use client";

import { useCallback, useState, useEffect, useId, useMemo, useRef, type CSSProperties, type DragEvent } from "react";
import { useUnsavedGuard } from "@/src/hooks/useUnsavedGuard";
import { flushSync } from "react-dom";
import { responseCode } from "@soulledger/core/api/client";
/**
 * WHAT gsap COSTS HERE, MEASURED, SO THE TRADE CAN BE RE-JUDGED LATER.
 *
 * This editor is code-split (`LazyWorkflowEditor`), so the bill lands on this
 * route and no other. Built with gsap installed but not imported, then with:
 *
 *     raw    223,658 → 318,888    +95,230  (+42.6%)
 *     gzip    70,376 → 105,905    +35,529  (+50.1%)
 *
 * Half again, in gzip, for one transition. It was approved on the grounds that
 * a re-layout without it tells the operator nothing about which node went
 * where — information, not decoration — and that reasoning stands only while
 * this stays the single animated thing in the file. It is the whole of the
 * project's animation budget; the next one has to argue against this number
 * rather than against zero.
 *
 * Core + Flip only. Verified by grepping the built chunk: the one
 * `ScrollTrigger` hit is gsap-core's optional-hookup name lookup, and the
 * `Draggable`/`Observer` hits are react-flow's own `nodesDraggable` and
 * `ResizeObserver`. No MorphSVG, SplitText, ScrollSmoother, MotionPath,
 * Inertia or DrawSVG rides along.
 */
import { gsap } from "gsap";
import { Flip } from "gsap/Flip";
import {
  ReactFlow,
  Node,
  Edge,
  Background,
  useNodesState,
  useEdgesState,
  Connection,
  addEdge,
  NodeChange,
  BackgroundVariant,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  workflowApi,
  type ConditionClause,
  type ReplacedTemplate,
  type TemplateBranch,
  type TemplateSigner,
  type TemplateValidationIssue,
  type WorkflowTemplate,
} from "@soulledger/core/api";
import { workflowKeys } from "@soulledger/core/query_keys";
import {
  CIVILIZATION_OPTIONS,
  isCivilizationOption,
  type CivilizationOption,
} from "@soulledger/core/config/civilizations";
import { useI18n } from "@/src/contexts/I18nContext";
// Both stay under src/components/workflow/ deliberately: xyflow renders
// `markerEnd` into a standalone <marker> defs tree where `oklch(var(--…))` does
// not resolve, so the literal hex values here are a ruled exception — and
// eslint.config.mjs's HEX_ALLOW grants it by PATH PREFIX. A file of this
// editor's moved anywhere else goes red on its first arrow colour.
import { edgeTypes, nodeTypes } from "@/src/components/workflow/EditableNode";
import {
  PALETTE_DRAG_TYPE,
  PALETTE_TYPES,
  WorkflowInspector,
  WorkflowLinearPreview,
  nodeName,
  WorkflowPalette,
  WorkflowReadOnlyList,
  issueText,
  type InspectorTab,
  type PaletteType,
} from "@/src/components/workflow/WorkflowEditorPanels";
import { Popover } from "@base-ui/react/popover";
import { Button } from "@/src/components/ui/Button";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { Badge } from "@/src/components/ui/Badge";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { TAB_BASE, TAB_ON, TAB_OFF } from "@/src/lib/tabClasses";
import {
  EXIT_HANDLE_PREFIX,
  SAVE_BLOCKING,
  autoRouteExits,
  branchOf,
  kindOf,
  exitRegion,
  isAutoRoute,
  nodeRoles,
  validateFlow,
  whenOf,
} from "@/src/components/workflow/workflowValidation";
import { branchRegion, originRegionLabel, type OriginRegionMember } from "@soulledger/core/domain/originRegion";
import { defaultClause, whenText } from "@/src/components/workflow/workflowConditions";
import {
  ApproverPreviewSection,
  AutoRouteSection,
  ExitConditionsSection,
  VersionHistorySection,
} from "@/src/components/workflow/WorkflowInspectorExtras";
import { useTenant } from "@/src/contexts/TenantContext";
import { tenantLabel } from "@/src/lib/domainNames";
import { useTenantNames } from "@soulledger/core/hooks/useTenants";
import { useWideViewport } from "@/src/hooks/useWideViewport";
import {
  ISSUE_FIELD,
  NodeEditForm,
  nodeNameFieldId,
  type FieldKey,
  type NodeDataUpdates,
} from "@/src/components/workflow/NodeEditForm";
import { useToast } from "@/src/contexts/ToastContext";
import type { TemplatePreviewData } from "@/src/components/workflow/page/types";
import { QueryError } from "@/src/components/ui/PageError";
import { MOTION_DURATIONS, MOTION_EASINGS, cubicBezier, prefersReducedMotion } from "@/lib/motion";
import {
  appendPosition,
  countGraphChanges,
  edgeArrow,
  extendedData,
  layoutNodes,
  presetTemplateToFlow,
  savedTemplateToFlow,
  NODE_WIDTH,
  NODE_HEIGHT,
  type TemplateNode,
} from "@/src/components/workflow/workflowEditorGraph";

// Re-exported, not relocated as far as callers are concerned: `TemplateNode`
// has been part of this module's surface since before the split.
export type { TemplateNode };

// Guarded rather than bare: this module is imported during Next's prerender of
// `/workflow`, and plugin registration has no meaning without a document.
// `registerPlugin` is idempotent, so running it once per module evaluation is
// the whole of the setup.
if (typeof window !== "undefined") {
  gsap.registerPlugin(Flip);
}

/**
 * How long a node takes to travel to its new place.
 *
 * Long enough to be followed by eye across the width of the canvas, short
 * enough that pressing the button twice is not a wait. It is the only tunable
 * in this animation; there is deliberately no stagger, no entrance and no
 * easing on anything that did not move, because the ONE thing this transition
 * exists to say is "that card went there".
 *
 * The spec's `slow` tier (320) on the standard curve: 第五十八批 put every duration on the four tiers (the
 * route draw's 450 went to 320 the same way). The curve is the token's own bezier as a function, which gsap
 * takes as an `ease`; CustomEase would do the same for another plugin's bytes on the budget above.
 */
const LAYOUT_TRAVEL_SECONDS = MOTION_DURATIONS.slow;
const LAYOUT_TRAVEL_EASE = cubicBezier(...MOTION_EASINGS.standard);

/**
 * The rectangle a set of nodes occupies, in the LAYOUT's own coordinates —
 * the same space `layoutNodes` returns and `position` is written in, with no
 * viewport `translate`/`scale` in it.
 *
 * The size fallbacks match `workflowEditorGraph.ts`'s own `sizeOf`: xyflow's
 * `measured` after a render, the assumed card otherwise. This is called with
 * `layoutNodes`'s output, which carries `measured` through unchanged from the
 * nodes it was given, so on the button's path the numbers are the real ones.
 */
function layoutBounds(nodes: Node[]): { x: number; y: number; width: number; height: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    const w = n.measured?.width ?? NODE_WIDTH;
    const h = n.measured?.height ?? NODE_HEIGHT;
    minX = Math.min(minX, n.position.x);
    minY = Math.min(minY, n.position.y);
    maxX = Math.max(maxX, n.position.x + w);
    maxY = Math.max(maxY, n.position.y + h);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Would `bounds` be wholly on screen, under the viewport the operator is
 * currently looking through?
 *
 * xyflow's viewport is `translate(x, y) scale(zoom)`, so a layout coordinate
 * lands at `coord * zoom + offset` in the pane's own pixels. The pane spans
 * `[0, width] × [0, height]`.
 *
 * INCLUSIVE AT THE BOUNDARY, deliberately: a graph whose left edge is exactly
 * at 0 or whose right edge is exactly at the pane width is fully visible, and
 * fitting it would move the viewport to show something the operator can
 * already see. The comparison is `>= 0` / `<= size` and not a tolerance,
 * because there is no measurement noise here — both sides are numbers this
 * module computed, not rects read back off the DOM.
 */
function fitsInside(
  bounds: { x: number; y: number; width: number; height: number },
  viewport: { x: number; y: number; zoom: number },
  pane: { width: number; height: number }
): boolean {
  const left = bounds.x * viewport.zoom + viewport.x;
  const top = bounds.y * viewport.zoom + viewport.y;
  const right = (bounds.x + bounds.width) * viewport.zoom + viewport.x;
  const bottom = (bounds.y + bounds.height) * viewport.zoom + viewport.y;
  return left >= 0 && top >= 0 && right <= pane.width && bottom <= pane.height;
}

/**
 * THE NODE EDIT MODAL HAD NO KEYBOARD PATH AT ALL.
 *
 * `onNodeDoubleClick` was the only way in, so an operator without a mouse could
 * not edit a single node of a template. What follows is the way in; `E` is the
 * key, and every part of that choice is load-bearing:
 *
 *   - NOT Enter and NOT Space. `@xyflow/system` exports
 *     `elementSelectionKeys = ['Enter', ' ', 'Escape']` and the node wrapper's
 *     own `onKeyDown` (index.mjs ~2173) hands those three to `handleNodeClick`.
 *     Claiming Enter or Space would mean either fighting that handler or
 *     replacing it, and replacing it also costs the arrow-key node nudging it
 *     implements in the same function.
 *   - A single letter, because that is the scheme this app already has:
 *     the case desk (`CaseDesk.tsx`) rules a verdict on 1/2/3/4 and takes U,
 *     N, S, C, J and K. `E` collides with none of them, and the two surfaces are
 *     never on screen together anyway.
 *
 * The guards below are the case desk's, deliberately the same
 * shape rather than a second convention: modifiers out first, then text entry.
 */
const EDIT_NODE_KEY = "e";

/**
 * `aria-keyshortcuts` announces `E` on every node, which is the half of
 * discoverability that reaches a screen reader. The visible half is the `<kbd>`
 * in the hint under the palette.
 *
 * Passed through `domAttributes` — xyflow spreads it onto the wrapper AFTER its
 * own attributes (index.mjs 2240). That ordering is why this object carries
 * nothing else: anything xyflow already sets there would be silently replaced
 * rather than merged. It cannot carry `onKeyDown` in any case — the react
 * `Node` type omits `keyof DOMAttributes` from `domAttributes`, so every DOM
 * event handler is excluded by the type, not merely by convention.
 *
 * Module scope so the identity never changes; `<ReactFlow nodes>` is diffed.
 */
const NODE_DOM_ATTRIBUTES = { "aria-keyshortcuts": "E" } as const;

/**
 * The accessible name of one card, built out of what the card already shows.
 *
 * The three fields are the ones `EditableNode.tsx` renders as text, IN THAT
 * ORDER, and the node type is the RAW member (`TRIAL`) because that is what the
 * card displays — a translated name here would leave the accessible name
 * saying something the visible label does not (WCAG 2.5.3). Nothing here is new
 * copy, so no bundle key was added.
 *
 * `, ` and not the ` · ` this file uses elsewhere: the node names in the shipped
 * presets ARE middot-separated ("秦广王 · 分流"), so a middot join produces
 * "秦广王 · 分流 · TRIAL · 第一殿", in which the field boundaries are
 * unrecoverable. A comma is also where screen readers pause.
 *
 * FALLS BACK TO THE ID AND NEVER TO "". An empty `aria-label` is worse than no
 * `aria-label`: it silences the element's other naming paths instead of
 * deferring to them, so a node whose fields are all blank would announce as
 * nothing at all. `presetTemplateToFlow` defaults `label` to `""`, so that node
 * is reachable, not hypothetical.
 */
function nodeAriaLabel(node: Node): string {
  const parts = [node.data.label, node.data.nodeType, node.data.courtCode]
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => value.length > 0);
  return parts.length > 0 ? parts.join(", ") : node.id;
}

/** One cell of the canvas zoom bar: 36 × 36, 44 on touch (v4 第十四批). */
const ZOOM_BUTTON = "w-9 h-full pointer-coarse:w-11 border-l first:border-l-0 border-[oklch(var(--color-line))] hover:bg-[oklch(var(--color-surface-2))]";

/** Room for the floating bar above and the zoom bar below whenever the canvas fits. */
const FIT_OPTIONS = { padding: { top: "64px", bottom: "64px", left: "24px", right: "24px" } } as const;

/** The template bar's prefixed selects and version menu (v4 第十四批): a 36-high box (48 on touch). */
const TOOL_SELECT =
  "flex shrink-0 items-center gap-2 h-(--control-h-md) pl-3 pr-2 rounded-control border border-[oklch(var(--color-line-strong))] bg-[oklch(var(--color-surface-1))] focus-within:border-[oklch(var(--color-ink))]";

/** The template bar's two name fields, the same 36-high box. */
const TOOL_INPUT =
  "shrink-0 h-(--control-h-md) px-3 rounded-control bg-[oklch(var(--color-surface-1))] border border-[oklch(var(--color-line-strong))] text-sm font-medium text-[oklch(var(--color-ink))] placeholder:text-[oklch(var(--color-ink-subtle))] focus:border-[oklch(var(--color-ink))]";

/**
 * The case types each civilization has — the backend's `VALID_CASE_TYPES_BY_CIVILIZATION`
 * (`backend/apps/workflow/templates.py`), which a template save refuses outside of with 400
 * `case_type_not_for_civilization` (2026-10-29). The picker lists only these, so a template no workflow can be
 * built for is not offered. `backend/tests/test_workflow_preset_case_types.py` reads this table as text and holds
 * it equal to the backend's: keep one `CIV: ["A", "B"],` line per civilization.
 */
const CASE_TYPES_BY_CIVILIZATION: Record<CivilizationOption, readonly string[]> = {
  CHINESE: ["ROUTINE", "APPEAL", "CROSS_REALM", "SPECIAL"],
  EUROPEAN: ["CANONIZATION", "PURGATORY_REVIEW", "HERESY_TRIAL", "ROUTINE", "APPEAL"],
  EGYPTIAN: ["HEART_WEIGHING", "DIVINE_TRIAL", "ROUTINE", "APPEAL"],
  GREEK: ["ROUTINE"],
};

/** The save / publish refusal code for a case type the civilization does not have. */
function caseTypeRefused(error: unknown): boolean {
  return responseCode(error) === "case_type_not_for_civilization";
}

export interface WorkflowTemplateInput {
  name_en?: string;
  description_en?: string;
  name: string;
  description: string;
  civilization: CivilizationOption;
  case_type: string;
  /** The hall a new template is for: only an administrator bound to none names it (backend `hall_required`). */
  tenant?: number;
  /**
   * 本模板默认的急缓：0=普通, 1=紧急, 2=特急。对应后端
   * `WorkflowTemplate.priority`，是 `ApprovalWorkflow.priority` 的默认值——
   * 建流程时调用方没有显式指定，就落到这个值。
   *
   * 它必须在 POST 的 body 里，否则 DRF 会把这个键**静默丢掉**并照样答 201：
   * 预设里写着 `priority: 1` 的三套「紧急审判流程」会存成 0，而没有任何地方
   * 会报错。
   */
  priority: number;
  nodes: TemplateNode[];
}

/** A template opened from the gallery. The header fields are the page's
 *  `TemplatePreviewData`; the node rows are not narrowed, because presets,
 *  saved templates and the page preview each spell them differently and
 *  `presetTemplateToFlow` reads every field defensively. */
type PresetTemplate = Omit<TemplatePreviewData, "nodes_json" | "nodes"> & {
  nodes_json?: object[];
  nodes?: object[];
};

export default function WorkflowEditor({
  templateId,
  initialTemplateData,
  onClose,
  onSave,
}: {
  templateId?: string;
  initialTemplateData?: PresetTemplate | null;
  onClose?: () => void;
  onSave?: (template: WorkflowTemplateInput) => void;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const { showToast } = useToast();

  // Unique prefix so field ids never collide across multiple
  // WorkflowEditor instances mounted at once.
  const formId = useId();
  const templatePriorityId = `${formId}-template-priority`;
  const validationId = `${formId}-validation`;
  /**
   * Design C · 03: the canvas is editable at ≥ 1024 px only. Below that the
   * editor renders the read-only view — notice, linear preview, validation and
   * properties — and mounts neither xyflow nor the save control. jsdom has no
   * `matchMedia` and reads as wide, which is the view every jest suite here
   * was written against.
   */
  const wide = useWideViewport();

  // State
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesStateChange] = useEdgesState<Edge>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  /** v4 第十四批 inspector tab; 「! 校验 · N」 opens 问题, a card click opens 属性. */
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("props");
  /** Below 1024 (v4 第十四批 §5): one column, three tabs — 线性预览 / 问题 N / 属性. */
  const [narrowTab, setNarrowTab] = useState<"preview" | InspectorTab>("preview");
  /** The exit the 出口 section is on — drawn in the accent on the canvas. */
  const [activeEdgeId, setActiveEdgeId] = useState<string | null>(null);
  /** The viewport zoom, shown in the bottom-left zoom bar. */
  const [zoom, setZoom] = useState(1);

  // Form state - initialized from query data
  const [templateName, setTemplateName] = useState("");
  const [templateDescription, setTemplateDescription] = useState("");
  const [templateNameEn, setTemplateNameEn] = useState("");
  const [templateDescriptionEn, setTemplateDescriptionEn] = useState("");
  // GREEK is in the union because `GREEK_ROUTINE` is one of the presets this
  // editor can be opened with. The two guards below only call `setTemplateCiv`
  // for a value they recognise and otherwise leave the state at its "CHINESE"
  // default — so omitting a civilization here does not fail, it silently
  // relabels somebody else's flow, and saving would file Aeacus, Rhadamanthus
  // and Plato's Minos under the Chinese ten courts.
  const [templateCiv, setTemplateCiv] = useState<CivilizationOption>("CHINESE");
  // 新模板归哪座殿:有殿的人归自己的殿;没有殿的管理员在本文明有几座殿时要选(只有一座时后端自己定)。
  const [templateHall, setTemplateHall] = useState<number | undefined>(undefined);
  const { user } = useTenant();
  const choosesHall = !templateId && !!user && !user.tenant;
  const hallsQuery = useTenantNames({ enabled: choosesHall });
  const hallChoices = choosesHall
    ? (hallsQuery.data ?? []).filter((h) => h.civilization === templateCiv && h.is_active)
    : [];
  const hallMissing = hallChoices.length > 1 && !hallChoices.some((h) => h.id === templateHall);
  const caseTypes = CASE_TYPES_BY_CIVILIZATION[templateCiv];
  const [templateCaseType, setTemplateCaseType] = useState("ROUTINE");
  // 0=普通 by default, the same floor the model column has.
  const [templatePriority, setTemplatePriority] = useState(0);
  // 有没改动没存(设计参照 2026-11-15 §9):关标签页时让浏览器先问。改画布的入口都先调 `stopLayoutTravel`,
  // 拖动走 `onNodesChangeHandler`,模板栏的字段走它那一行的 onChangeCapture;存草稿 / 发布后清掉。
  const [dirty, setDirty] = useState(false);
  useUnsavedGuard(dirty);

  // Load existing template if editing
  //
  // `isError` and `isLoading` are destructured because the SAVE PATH DEPENDS ON
  // THEM. This query used to hand back `data` alone, and the failure then read
  // like this: the GET 404s or 500s, the populate effect below never fires
  // because `existingTemplate` stays undefined, and the editor renders a blank
  // canvas with a blank name — indistinguishable from "new template". But
  // `templateId` is still set, so `saveMutation` takes its `update` branch
  // (:296) and 保存模板 is enabled. One click PUTs a nameless, node-less
  // template over the real one. A failed READ turning into a destructive WRITE
  // is the whole defect; the blank canvas is only how it looks.
  //
  // The pattern is already in this component's own parent —
  // `app/workflow/page.tsx:394` guards the instances list with
  // `isWorkflowsError ? <QueryError onRetry={…}/>`. The editor is the branch
  // next to it that never got the same treatment.
  //
  // `isLoading` rather than `isPending`: with `enabled: !!templateId` a
  // disabled query sits at `isPending: true` forever, so `isPending` would
  // disable saving on the NEW-template path too — the one path where there is
  // nothing to overwrite and nothing to wait for.
  const {
    data: existingTemplate,
    isError: isTemplateError,
    error: templateError,
    isLoading: isTemplateLoading,
    refetch: refetchTemplate,
  } = useQuery({
    // `workflowKeys.templates.detail(id)` → ["workflow-templates", "detail", id].
    // This was a hand-written ["workflow-template", id] — SINGULAR — while the
    // save below invalidates ["workflow-templates"], PLURAL. One character, and
    // the prefix match missed: saving a template left its own detail entry stale,
    // so reopening the same
    // template within `gcTime` re-read the pre-save data, filled the form from it,
    // and set `initRef` — so the refetched copy was never written back. The user's
    // own edit reappeared as the *old* version.
    queryKey: workflowKeys.templates.detail(templateId ?? ""),
    queryFn: async () => {
      const res = await workflowApi.templates.get(templateId!);
      return res.data;
    },
    enabled: !!templateId,
  });

  // Populate form when template loads - use ref to track initialization
  const initRef = useRef(false);

  // The canvas, so the auto-layout transition can find the node wrappers
  // without reaching across the whole document — two editors can be mounted at
  // once (the same reason `formId` exists), and a `document.querySelectorAll`
  // here would animate the other one's cards too.
  const canvasRef = useRef<HTMLDivElement>(null);
  /**
   * xyflow's own instance, the only way to read or write the viewport.
   *
   * Captured from `onInit` rather than `useReactFlow()`: that hook has to be
   * called UNDER a provider, and this component is the one rendering
   * `<ReactFlow>` — the provider `<ReactFlow>` mounts internally is its child,
   * not its ancestor. Reaching the hook would mean splitting this component in
   * two around a `<ReactFlowProvider>`; `onInit` hands over the same object
   * with no re-shaping of the tree.
   *
   * Stays null wherever `<ReactFlow>` is stubbed (the three jest suites), and
   * every read of it is guarded — the viewport is not a thing jsdom has.
   */
  const flowRef = useRef<ReactFlowInstance | null>(null);
  // The running travel, kept so a second press can interrupt it and so an
  // editor that unmounts mid-flight does not leave gsap writing to detached
  // nodes.
  const layoutFlipRef = useRef<gsap.core.Timeline | null>(null);

  /**
   * Whether a layout travel is in flight. Drives two things and nothing else:
   * the "re-arranging" status beside the button, and the dimming of the edges
   * (see the ReactFlow wrapper). NOT a loading flag — `layoutNodes` is
   * synchronous and has already finished by the time this turns true; the
   * 450ms is travel, not waiting, and calling it "loading" would tell the
   * operator something untrue.
   */
  const [relayouting, setRelayouting] = useState(false);
  /**
   * 重排**结束**时说一句,而不是只在动画期间说「正在重排」。
   *
   * `relayouting` 只在带动画的那条分支上被设(`setRelayouting(true)` 在
   * 减少动效的早退之后),所以一个要求了 `prefers-reduced-motion` 的操作员
   * 按下自动布局时,九张卡片瞬移到新位置,而读屏**一个字都没有**。
   *
   * 两条分支都设这一句,内容是结果不是过程 ——「已重新排布 N 个节点」。
   * 动画那条在 `onComplete` 里设,所以先听到「正在重排」再听到结果;
   * 瞬时那条直接设结果。
   */
  const [layoutDone, setLayoutDone] = useState("");

  /**
   * Stop a travel in flight, WITHOUT winding it to its end.
   *
   * THIS EXISTS BECAUSE `.kill()` USED TO LIVE IN ONLY TWO PLACES — unmount
   * and `autoLayout` itself — while four other handlers mutate the same nodes
   * gsap is mid-way through animating: `addNode`, `deleteSelectedNode`,
   * `updateNodeData` and `onConnect` all `setNodes`/`setEdges` and none of
   * them stopped the tween. Delete a node 200ms into a travel and gsap keeps
   * writing transforms toward the old target — on a wrapper xyflow has since
   * re-keyed or removed. Every mutation entry point calls this first now.
   *
   * `kill()` and not `progress(1)`: winding to the end would plant the cards
   * at coordinates the mutation is about to invalidate anyway.
   */
  const stopLayoutTravel = useCallback(() => {
    setDirty(true);
    layoutFlipRef.current?.kill();
    layoutFlipRef.current = null;
    setRelayouting(false);
    // 被打断的重排没有结果可报 —— 留着上一次的句子,会让读屏在一次
    // 「什么都没发生」之后念出一个数字。
    setLayoutDone("");
  }, []);

  useEffect(() => {
    return () => {
      layoutFlipRef.current?.kill();
    };
  }, []);

  // Reset init flag when templateId changes
  useEffect(() => {
    initRef.current = false;
  }, [templateId]);

  // Populate form when template loads or templateId changes
  useEffect(() => {
    if (!initRef.current && existingTemplate) {
      initRef.current = true;
      const civ = existingTemplate.civilization;
      setTemplateName(existingTemplate.name || "");
      setTemplateDescription(existingTemplate.description || "");
      setTemplateNameEn(existingTemplate.name_en || "");
      setTemplateDescriptionEn(existingTemplate.description_en || "");
      // Validate civilization value against the one list, not a hand-written
      // or-chain: an unrecognised value leaves the state at its "CHINESE"
      // default, so a member missing from the check is a silent relabelling.
      if (isCivilizationOption(civ)) {
        setTemplateCiv(civ);
      }
      setTemplateCaseType(existingTemplate.case_type || "ROUTINE");
      // `?? 0`, not `|| 0`: they agree today, but `||` would also swallow a
      // genuine 0 if the scale ever grew a falsy member, and reading a stored
      // priority is exactly the place a silent 0 costs the most.
      setTemplatePriority(existingTemplate.priority ?? 0);

      const flow = savedTemplateToFlow(existingTemplate.nodes || []);
      setNodes(flow.nodes);
      setEdges(flow.edges);
    }
  }, [existingTemplate, templateId, setNodes, setEdges]);

  // Handle initial template data (for predefined templates)
  useEffect(() => {
    if (!initRef.current && initialTemplateData && !templateId) {
      initRef.current = true;
      const civ = initialTemplateData.civilization;
      setTemplateName(initialTemplateData.name || "");
      setTemplateDescription(initialTemplateData.description || "");
      setTemplateNameEn(initialTemplateData.name_en || "");
      setTemplateDescriptionEn(initialTemplateData.description_en || "");
      if (isCivilizationOption(civ)) {
        setTemplateCiv(civ);
      }
      setTemplateCaseType(initialTemplateData.case_type || initialTemplateData.caseType || "ROUTINE");
      // The preset's own default urgency — `priority: 1` on the three
      // 紧急审判流程 presets. Without this line the editor would open them at 0
      // and save them back at 0, which is the value the whole column exists to
      // stop being the only expressible one.
      setTemplatePriority(initialTemplateData.priority ?? 0);

      const nodesData = initialTemplateData.nodes_json || initialTemplateData.nodes || [];
      const flow = presetTemplateToFlow(nodesData);
      setNodes(flow.nodes);
      setEdges(flow.edges);
    }
  }, [initialTemplateData, templateId, setNodes, setEdges]);

  /**
   * 自动分流还没连的出口照样存成分支,去处留空(第四十七批):草稿收空去处,发布时校验拦下;
   * 读回时靠这两条按地域的分支认出它 —— 三条都没连时它没有一条边。不详是 `on_pass`,没连就是 null。
   */
  const autoRouteBranches = (n: Node, branches: TemplateBranch[]): TemplateBranch[] => {
    if (n.data.autoRoute !== true || n.data.kind !== "NOTIFY") return branches;
    const missing = (["EUROPE", "ASIA"] as const).filter((r) => !branches.some((b) => branchRegion(b.when) === r));
    return [
      ...branches,
      ...missing.map((r) => ({ id: r.toLowerCase(), when: [{ fact: "origin_region", op: "in", value: [r] }], target: "" }) as TemplateBranch),
    ];
  };

  // Convert React Flow nodes to template nodes
  const getTemplateNodes = useCallback((): TemplateNode[] => {
    /**
     * The canvas edges, read back as routing.
     *
     * `sourceHandle` is what makes this possible: each node has a `pass` and a
     * `fail` source handle, so an edge already carries which outcome it
     * belongs to. Before routing existed, `onConnect` produced edges with no
     * such distinction and this function sent only `node_order` — every drawn
     * branch was discarded on save and the reload rebuilt a straight chain.
     *
     * Last edge wins per (source, handle). The canvas allows more than one
     * edge from a handle and the model holds exactly one target, so something
     * has to choose; taking the most recent matches what the operator just
     * did rather than what they did first.
     */
    const routing = new Map<string, { on_pass?: string; on_fail?: string; branches?: TemplateBranch[] }>();
    for (const edge of edges) {
      if (!edge.source || !edge.target) continue;
      const current = routing.get(edge.source) ?? {};
      // A PASS edge carrying a condition is a BRANCH, not the node's
      // `on_pass`: each keeps its own target, and they are tried in the order
      // drawn before the default. `branchId` survives the round trip.
      const when = whenOf(edge);
      if (branchOf(edge) === "pass" && when !== undefined) {
        const branchId = (edge.data as { branchId?: string } | undefined)?.branchId ?? edge.id;
        routing.set(edge.source, {
          ...current,
          branches: [...(current.branches ?? []), { id: branchId, when, target: edge.target }],
        });
        continue;
      }
      const field = edge.sourceHandle === "fail" ? "on_fail" : "on_pass";
      routing.set(edge.source, { ...current, [field]: edge.target });
    }

    return nodes.map((n, idx) => ({
      id: n.id,
      node_name: n.data.label as string,
      name_en: ((n.data.labelEn as string | undefined) ?? "").trim(),
      node_type: n.data.nodeType as TemplateNode["node_type"],
      court_code: (n.data.courtCode as string) || "",
      approver_role: (n.data.approverRole as string) || "",
      approver_type: (n.data.approverType as TemplateNode["approver_type"]) || "ROLE",
      node_order: idx + 1,
      // `?? null`, not `|| undefined`: the serializer declares these with
      // `allow_null`, and sending null is how a node says "no route here" —
      // omitting the key would leave whatever was stored before.
      on_pass: routing.get(n.id)?.on_pass ?? null,
      on_fail: routing.get(n.id)?.on_fail ?? null,
      branches: autoRouteBranches(n, routing.get(n.id)?.branches ?? []),
      // 驳回到 / 超时 / 会签 (0020, 0021). `|| null` on the timeout action: the
      // serializer's ChoiceField takes null for "none", and "" is what the
      // form holds.
      kind: (n.data.kind as TemplateNode["kind"]) ?? "APPROVAL",
      // Signers and threshold only on a 会签, the escalation role only on
      // ESCALATE — the shaping the old modal did on 保存. The inspector form
      // writes live and keeps them in `data` across a 类别 switch, so they
      // are dropped here, where the payload is built.
      signers: n.data.kind === "COUNTERSIGN" ? ((n.data.signers as TemplateSigner[] | undefined) ?? []) : [],
      threshold: n.data.kind === "COUNTERSIGN" ? ((n.data.threshold as number | null | undefined) ?? null) : null,
      reject_to: (n.data.rejectTo as string | null | undefined) ?? null,
      timeout_hours: (n.data.timeoutHours as number | null | undefined) ?? null,
      timeout_action: ((n.data.timeoutAction as TemplateNode["timeout_action"]) || null),
      timeout_role: n.data.timeoutAction === "ESCALATE" ? (n.data.timeoutRole as string | undefined) || null : null,
      // Rounded because these are pixels on a canvas, not measurements: the
      // drag handler produces long floats and storing them makes every save a
      // diff even when nothing moved.
      position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
    }));
    // `edges` belongs here, and its absence was a shipped defect rather than
    // untidiness. Memoised on `[nodes]` alone, this closure kept whatever
    // `edges` were in scope the last time `nodes` changed identity — so an
    // operator who drew a branch and hit save without also moving or editing
    // a node saved `on_pass`/`on_fail: null` and got a 201 back. Every
    // other edge-producing path (`addNode`) sets nodes in the same commit,
    // which is why it never surfaced. Pinned by
    // `src/__tests__/workflowEditorEdgeRouting.test.tsx`.
    //
    // No loop risk: this is called from `handleSave` and the mutation's
    // `onSuccess`, never from an effect, so a new identity costs nothing.
  }, [nodes, edges]);

  /**
   * The id a save writes to. `templateId` for an existing template; for a new
   * one, the id the first save created — so that 发布 after a failed publish,
   * or a second 存草稿, updates that template instead of creating another.
   */
  const createdIdRef = useRef<string | null>(null);
  const writeDraft = useCallback(async (data: WorkflowTemplateInput): Promise<WorkflowTemplate> => {
    const id = templateId ?? createdIdRef.current;
    const res = id ? await workflowApi.templates.update(id, data) : await workflowApi.templates.create(data);
    if (!id && res.data?.id) createdIdRef.current = res.data.id;
    return res.data;
  }, [templateId]);
  const finish = useCallback(() => {
    setDirty(false);
    onSave?.({
      name: templateName,
      name_en: templateNameEn.trim(),
      description: templateDescription,
      description_en: templateDescriptionEn.trim(),
      civilization: templateCiv,
      case_type: templateCaseType,
      priority: templatePriority,
      nodes: getTemplateNodes(),
    });
  }, [onSave, templateName, templateNameEn, templateDescription, templateDescriptionEn, templateCiv, templateCaseType, templatePriority, getTemplateNodes]);

  // 存草稿. A save writes the template's DRAFT version (backend 0018): it
  // changes what the editor reopens, never what a workflow runs on.
  const saveMutation = useMutation({
    mutationFn: writeDraft,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: workflowKeys.templates.all });
      showToast(t("workflow.editor.saved"), "success");
      finish();
    },
    onError: (error: unknown) => {
      showToast(t(caseTypeRefused(error) ? "workflow.editor.case_type_not_for_civilization" : "workflow.editor.save_failed"), "error");
    },
  });

  /** The flows a publish would take out of service, while the operator is asked about it. */
  const [replaces, setReplaces] = useState<ReplacedTemplate[] | null>(null);
  // 发布: save the canvas as the draft, then put that draft into service. Two
  // requests, in that order, so what is published is exactly what is on screen.
  const publishMutation = useMutation({
    mutationFn: async ({ data, confirm }: { data: WorkflowTemplateInput; confirm: boolean }) => {
      const saved = await writeDraft(data);
      const res = await workflowApi.templates.publish(saved.id, confirm);
      return res.data;
    },
    onSuccess: (template) => {
      setReplaces(null);
      queryClient.invalidateQueries({ queryKey: workflowKeys.templates.all });
      showToast(t("workflow.editor.published", { n: String(template?.published_version ?? "") }), "success");
      finish();
    },
    onError: (error: unknown) => {
      queryClient.invalidateQueries({ queryKey: workflowKeys.templates.all });
      const refused = (error as { response?: { data?: { issues?: TemplateValidationIssue[]; replaces?: ReplacedTemplate[] } } })
        ?.response?.data;
      // Another flow of this case type is in service: say which, and publish once they agree.
      if (responseCode(error) === "replaces_active" && refused?.replaces) return setReplaces(refused.replaces);
      setReplaces(null);
      const issues = refused?.issues;
      const stuck = (Array.isArray(issues) ? issues : []).filter((i) => i.code === "nobody_can_act").map((i) => String(i.name ?? ""));
      showToast(
        stuck.length > 0
          ? t("workflow.editor.publish_unstaffed", { nodes: stuck.join(locale === "zh-Hans" ? "、" : ", ") })
          : Array.isArray(issues)
          ? t("workflow.editor.publish_rejected", { n: String(issues.length) })
          : caseTypeRefused(error)
            ? t("workflow.editor.case_type_not_for_civilization")
            : t("workflow.editor.publish_failed"),
        "error"
      );
    },
  });

  // Add a new node
  //
  // `nodeType` and `position` come from the palette: a click appends a node of
  // that type where 「添加节点」 would put it, a drop puts it where it landed.
  // The toolbar button passes neither and gets TRIAL at the append position,
  // exactly as before.
  const addNode = useCallback((kind: PaletteType = "APPROVAL", position?: { x: number; y: number }) => {
    stopLayoutTravel();
    const newId = `node-${Date.now()}`;
    // 自动分流(第四十七批 W-1):存的是 NOTIFY,`autoRoute` 让三条出口都没连时也认得它;默认名照第四十五批。
    const autoRoute = kind === "AUTO_ROUTE";
    const newNode: Node = {
      id: newId,
      type: "editableNode",
      position: position ?? appendPosition(nodes),
      data: {
        id: newId,
        label: autoRoute ? t("workflow.editor.auto_route.default_name") : `${t("workflow.editor.new_node")} ${nodes.length + 1}`,
        nodeType: kind === "END" ? "FINAL" : "TRIAL",
        courtCode: "",
        approverRole: "",
        approverType: autoRoute ? "SYSTEM" : "ROLE",
        ...extendedData({ kind: autoRoute ? "NOTIFY" : kind }),
        ...(autoRoute && { autoRoute: true }),
      },
    };

    // An edge from the last node that can have one: 结束 has no way out (`end_has_exit`), so a node
    // appended after it is fed by the last non-结束 node (第四十七批 W-1; it used to wire 结束 itself).
    // When that node already has a plain 通过 edge (it led to 结束), that edge is re-pointed at the new
    // node rather than doubled: two 通过 edges from one node is `duplicate_route`, which blocks a save.
    const from = [...nodes].reverse().find((n) => kindOf(n) !== "END");
    const plainPass = from && edges.find((e) => e.source === from.id && branchOf(e) === "pass" && whenOf(e) === undefined);
    const link: Edge | null = from ? { id: `e${from.id}-${newId}`, source: from.id, target: newId, ...edgeArrow() } : null;

    setNodes((nds) => [...nds, newNode]);
    setEdges((eds) =>
      !link ? eds : plainPass ? eds.map((e) => (e.id === plainPass.id ? { ...e, id: link.id, target: newId } : e)) : [...eds, link]
    );
    return newId;
    // `t` names the new node ("新节点 3"). Its identity changes only when the
    // locale changes or a lazy message bundle lands (see I18nContext's `t`,
    // memoised on `[locale, loadedBundles]`), and this is a click handler, not
    // an effect — a fresh identity re-renders one button and nothing else.
  }, [nodes, edges, setNodes, setEdges, t, stopLayoutTravel]);

  /**
   * Bring the new layout back on screen — BUT ONLY IF IT WOULD NOT BE.
   *
   * THE DEFECT THIS CLOSES. `<ReactFlow fitView>` as a bare prop fits ONCE, on
   * init. Before dagre landed, every node sat at x: 250 in a single column, so
   * a re-layout could not push anything sideways and the init fit was enough
   * for the editor's whole life. `rankdir: "TB"` spreads branches left and
   * right, so pressing the button can now put cards outside the pane with
   * nothing to bring them back.
   *
   * WHY NOT FIT EVERY TIME, which is one line shorter. The 450ms travel exists
   * to say WHICH card went WHERE, and a zoom-and-pan on every press drowns
   * that out — the whole picture moves, so nothing in it reads as having
   * moved. A press that merely re-arranges within the visible area must leave
   * the viewport alone, and `fitsInside` is the whole of that decision.
   *
   * `fitBounds` AND NOT `fitView`. At 12.10.2 `fitView()` is ASYNC AND
   * DEFERRED — read out of the shipped bundle rather than assumed:
   * `useReactFlow`'s entry is `fitView: async (options) => { … setState({
   * fitViewQueued: true, … }); batchContext.nodeQueue.push(…) }`, and the
   * queue handler can push the actual fit into a `requestAnimationFrame`. So
   * it moves the viewport a commit or more after this handler returns, which
   * lands it squarely between the capture and the tween — see the block in
   * `autoLayout` for what that looks like on screen.
   *
   * `fitBounds` instead goes straight to `panZoom.setViewport` →
   * `setTransform`, whose `getD3Transition` returns the PLAIN selection when
   * no `duration` is given, so d3 writes the transform and xyflow's store
   * update has run before this function returns. It also takes the rectangle
   * we hand it, which lets the fit be computed from the layout we are ABOUT to
   * apply rather than the one still on screen — the thing `fitView` cannot do
   * from here at all.
   *
   * The promise is dropped on purpose. With no duration `getD3Transition`
   * calls the `onEnd` resolver immediately, so there is nothing left to wait
   * for, and awaiting would push the rest of the handler into a microtask.
   *
   * Returns nothing and mutates nothing else: callers decide whether the
   * viewport write gets its own commit (`flushSync`) or shares one.
   */
  const fitIfOverflowing = useCallback((next: Node[]) => {
    const flow = flowRef.current;
    const pane = canvasRef.current;
    // Both null under the jest stubs, which render no viewport at all.
    if (!flow || !pane || next.length === 0) return;
    const bounds = layoutBounds(next);
    const { width, height } = pane.getBoundingClientRect();
    if (fitsInside(bounds, flow.getViewport(), { width, height })) return;
    // `fitBounds` takes a ratio only (no per-side px); 0.15 keeps the cards off the two bars in practice.
    void flow.fitBounds(bounds, { padding: 0.15 });
  }, []);

  /**
   * Re-run the layout over everything. The ONLY thing that moves a node the
   * operator placed.
   *
   * The hydration paths lay out nodes that have no stored position and leave
   * the rest alone, on purpose — a template reloads looking exactly as it was
   * left. That makes this button the single moment in the editor's life at
   * which an already-placed node changes coordinates, which is what the
   * transition below narrates. `layoutNodes` is called with no pinned set, so
   * nothing is exempt.
   *
   * WHY THE NODES TRAVEL INSTEAD OF TELEPORTING. A re-layout of a ten-node
   * template moves nine of them at once. Teleported, the operator is shown a
   * new picture and has to re-find every card in it; the 450ms of travel is
   * the only thing that says WHICH card became which. That is the whole of the
   * justification, and it is why nothing else in this editor is animated.
   *
   * WHY `flushSync` AND NOT `useLayoutEffect`. Flip needs the old rects
   * measured before the DOM moves and the tween started after it has. The
   * obvious hook does not work here: `<ReactFlow nodes={…}>` does not position
   * anything itself — `StoreUpdater` copies the prop into xyflow's zustand
   * store from its OWN `useLayoutEffect`, and the wrappers that carry the
   * `transform` re-render from that store in a LATER pass. A `useLayoutEffect`
   * in this component runs in the same commit as that copy, i.e. one pass too
   * early, and would measure the nodes still at their old coordinates and
   * animate nothing. `flushSync` drives the whole cascade — our render,
   * StoreUpdater's effect, the store-driven re-render — to a committed DOM
   * before it returns, which is the only point at which "after" is true.
   * Verified in chromium, not reasoned about: see
   * `e2e/workflow-auto-layout-motion.spec.ts`.
   *
   * WHAT ZOOM DOES, AND WHY IT DOES NOT MATTER. `Flip.getState` records
   * `getBoundingClientRect`, which inside xyflow's `scale()`d viewport is
   * multiplied by the zoom (a 180×110 card reports 90×46 at zoom 0.5 — the
   * same trap `workflowEditorGraph.ts` records for measurement). It cancels
   * out here because capture and animation happen in ONE synchronous handler:
   * the zoom cannot change in between, so both rects are contaminated by the
   * same factor and the delta Flip derives is in the same space it applies it
   * in. gsap converts that screen-space delta into the element's own
   * coordinate space through the parent's matrix, so what lands on the wrapper
   * is xyflow's own untransformed `translate()` — asserted at zoom ≈ 0.3 by
   * the e2e above, which reads the final `transform` back and compares it to
   * the coordinates the save payload carries.
   *
   * WHAT THIS DOES NOT ANIMATE, SEEN AND ACCEPTED RATHER THAN MISSED. Only the
   * node wrappers travel. xyflow draws edges as SVG paths recomputed from its
   * store, which holds the new coordinates from the first frame, so for the
   * 450ms of travel the connectors sit at their FINAL geometry while the cards
   * are still on their way — looked at in chromium mid-flight on the ten-court
   * preset, they read as arrows a little too short to reach the card below.
   * There is no Flip-shaped fix: a path is not positioned by a transform, and
   * the alternative — re-running `setNodes` every frame so xyflow redraws the
   * edges itself — is a re-render per frame per node and stops being a Flip
   * animation at all. The cards are the subject of the sentence this
   * transition exists to say, so the cards are what moves.
   */
  const autoLayout = useCallback(() => {
    const next = layoutNodes(nodes, edges);
    // Nothing to narrate if nothing moved — pressing the button on an
    // already-laid-out canvas must not produce 450ms of theatre. `layoutNodes`
    // maps over `nodes`, so index i is the same node on both sides.
    const moved = next.some(
      (n, i) =>
        n.position.x !== nodes[i].position.x || n.position.y !== nodes[i].position.y
    );

    if (!moved || prefersReducedMotion()) {
      /*
       * ONE COMMIT, so the instant path stays instant. No `flushSync` here:
       * the viewport write and the node write are both made inside this
       * handler, React batches them, and the operator is shown the new layout
       * already framed — never the old layout at the new zoom for a frame,
       * which is the "motion" this branch exists to avoid.
       *
       * The `!moved` case fits too, and that is not an oversight. "Nothing
       * moved" only says the layout is unchanged; it says nothing about
       * whether the operator has since panned it off screen, and the button is
       * the gesture that has to bring it back. The guard above is about not
       * animating, not about not looking.
       */
      fitIfOverflowing(next);
      setNodes(next);
      // 结果播报,这条分支此前完全沉默 —— `setRelayouting(true)` 在下面,
      // 也就是在这个 early return 之后。一个要求了减少动效的操作员按下自动
      // 布局,九张卡片瞬移,而读屏一个字都没有。
      //
      // `!moved` 也走这里,而那时说「已重新排布 N 个节点」是真话:布局确实
      // 重新算过了,只是结果和原来一样;它同时还可能把视口拉了回来
      // (`fitIfOverflowing`),那正是操作员按这个按钮想要的。
      setLayoutDone(t("workflow.editor.relayout_done", { n: String(next.length) }));
      return;
    }

    // The wrappers xyflow puts the position `transform` on. Scoped to this
    // editor's own canvas, not the document: two editors can be mounted at
    // once. There is deliberately NO `cards.length === 0` branch beside the
    // guard above — it was written, and then removed for failing to earn its
    // place: with it mutated out, `WorkflowEditor.test.tsx` and
    // `workflowEditorEdgeRouting.test.tsx` (whose stubs render no wrappers at
    // all, so the list really is empty there) came back 17 passed. gsap
    // handles an empty target list on its own, and a branch nothing can
    // distinguish is a branch that reads as load-bearing without being it.
    const cards = Array.from(
      canvasRef.current?.querySelectorAll<HTMLElement>(".react-flow__node") ?? []
    );

    // A second press mid-flight: kill the running tween WITHOUT winding it to
    // its end, so `getState` below records the cards where they visually are
    // and the new travel continues from there rather than from a jump.
    stopLayoutTravel();

    /*
     * THE FIT GETS ITS OWN `flushSync`, AND THAT IS THE WHOLE OF THE ORDERING.
     *
     * `Flip.getState` records SCREEN-space rects and the viewport carries its
     * own `translate()/scale()`, so the obvious worry is where the fit sits
     * relative to the capture. Five placements were run in chromium on the
     * ten-court preset zoomed to 1.49 (a temporary `window.__fitOrder` switch,
     * sampling `.react-flow__viewport`'s matrix and two cards' client rects
     * once per animation frame). The answer is not the one the question
     * expects.
     *
     * THREE OF THEM ARE INDISTINGUISHABLE, TO THE TENTH OF A PIXEL: this one;
     * the fit between `flushSync(setNodes)` and `Flip.from`; and the fit after
     * `Flip.from`. All three start card n10 travelling at y=886.7 and walk it
     * the same way, and no card's WIDTH changes at any frame. The reason is
     * the one the zoom paragraph above already gives: gsap stores the delta in
     * the element's own coordinate space, which the ancestor `scale()` divides
     * out, so it does not matter WHICH viewport capture and `Flip.from` were
     * measured under — only that it was the SAME one for both.
     *
     * WHAT BREAKS IS THE VIEWPORT COMMITTING BETWEEN THEM, and that is what
     * the `flushSync` here prevents. `fitBounds` writes xyflow's store
     * synchronously, but the `transform` on `.react-flow__viewport` is a
     * React-rendered style — so a bare `fitIfOverflowing(next)` on this line
     * leaves the commit pending, and the `flushSync(setNodes)` two lines down
     * flushes it: capture in the old viewport, `Flip.from` in the new one, and
     * the delta gsap derives is part re-layout and part camera. Measured, that
     * is not a subtle artifact — n10 sets off from y=1515 in a pane that spans
     * 289–730, i.e. the cards are flung off screen and crawl back over the
     * whole 450ms, with the edges (already at final geometry) left hanging in
     * the middle. `flow.fitView()` in place of `fitBounds` produces the same
     * wreck for the same reason, one commit later.
     *
     * So: commit the viewport, THEN capture. Of the three orderings that work,
     * this is the one whose correctness does not depend on no one ever adding
     * another `flushSync` between the capture and the tween.
     */
    flushSync(() => fitIfOverflowing(next));

    const before = Flip.getState(cards);
    setRelayouting(true);
    setLayoutDone("");
    flushSync(() => setNodes(next));
    layoutFlipRef.current = Flip.from(before, {
      duration: LAYOUT_TRAVEL_SECONDS,
      ease: LAYOUT_TRAVEL_EASE,
      // `onComplete` only. `onInterrupt` would fire on the kill inside
      // `stopLayoutTravel`, which already clears the flag itself — routing it
      // through both would make the ordering of two writes matter.
      onComplete: () => {
        setRelayouting(false);
        setLayoutDone(t("workflow.editor.relayout_done", { n: String(next.length) }));
      },
    });
  }, [nodes, edges, setNodes, stopLayoutTravel, fitIfOverflowing, t]);

  // Delete selected node
  const deleteSelectedNode = useCallback(() => {
    stopLayoutTravel();
    if (!selectedNodeId) return;

    setNodes((nds) => nds.filter((n) => n.id !== selectedNodeId));
    setEdges((eds) =>
      eds.filter((e) => e.source !== selectedNodeId && e.target !== selectedNodeId)
    );
    setSelectedNodeId(null);
  }, [selectedNodeId, setNodes, setEdges, stopLayoutTravel]);

  /**
   * Select a node from outside the canvas — the linear preview and the issue
   * list. Writes xyflow's own `selected` flag too, so the card shows the focus
   * ring the canvas would have given it.
   */
  const selectNode = useCallback(
    (nodeId: string) => {
      stopLayoutTravel();
      setSelectedNodeId(nodeId);
      setNodes((nds) => nds.map((n) => (!!n.selected === (n.id === nodeId) ? n : { ...n, selected: n.id === nodeId })));
    },
    [setNodes, stopLayoutTravel]
  );

  /**
   * 「定位 →」 on a 问题 card (v4 第十四批 §3): select the node and put it in the middle of the canvas, at the
   * current zoom. `setCenter` with no duration writes the viewport at once; null under the jest stubs.
   */
  const locateNode = useCallback(
    (nodeId: string) => {
      selectNode(nodeId);
      const flow = flowRef.current;
      const at = flow?.getNode(nodeId);
      if (!flow || !at) return;
      void flow.setCenter(
        at.position.x + (at.measured?.width ?? NODE_WIDTH) / 2,
        at.position.y + (at.measured?.height ?? NODE_HEIGHT) / 2,
        { zoom: flow.getZoom() }
      );
    },
    [selectNode]
  );

  /**
   * 编辑节点 — `E` on a card, or a double-click: select the node, open the
   * inspector's 属性 tab and put focus in its first field (名称). The form is
   * the inspector itself now (v3 A1, 用户 10-02), so there is nothing to open
   * and nothing to seed: `flushSync` commits the selection and the tab so the
   * field exists before it is focused.
   */
  const handleNodeEdit = useCallback(
    (nodeId: string) => {
      flushSync(() => {
        selectNode(nodeId);
        setInspectorTab("props");
      });
      document.getElementById(nodeNameFieldId(formId))?.focus();
    },
    [selectNode, formId]
  );

  /**
   * `E` on the focused node moves focus to that node's form in the inspector.
   *
   * ON THE CANVAS CONTAINER, not on the nodes and not on `window`.
   *
   *   - Not per node: xyflow's only route for that is `domAttributes`, whose
   *     type omits every DOM event handler (see `NODE_DOM_ATTRIBUTES`), and
   *     whose runtime spread happens AFTER the wrapper's own `onKeyDown` — so
   *     an `onKeyDown` smuggled past the type would REPLACE xyflow's, taking
   *     Enter/Space/Escape selection and arrow-key nudging with it. There is no
   *     `onNodeKeyDown` prop at 12.10.2; the `onNode*` surface is
   *     Click, DoubleClick, ContextMenu, the Drag trio and the Mouse trio.
   *   - Not `window`: two editors can be mounted at once (the reason `formId`
   *     and `canvasRef` exist), and a window listener in each would need an
   *     `activeElement` check to work out whose node was focused. Bubbling
   *     gives that scoping for free — the event only arrives here if focus is
   *     inside THIS canvas.
   *
   * Container-scoping is also why typing `E` in the toolbar's template-name
   * input cannot reach this: those inputs are not inside `canvasRef`. That,
   * plus the `.react-flow__node` lookup below, is the whole of the defence —
   * see the note at that lookup for the guard that was written for this and
   * then removed for being unfalsifiable.
   */
  const onCanvasKeyDown = useCallback(
    (event: KeyboardEvent) => {
      // Modifiers first, exactly as the case desk does it: Cmd/Ctrl+E
      // belongs to the browser and Alt+E to the OS menu bar. Shift is NOT
      // listed — `event.key` is then "E", which lowercases to the same key.
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() !== EDIT_NODE_KEY) return;
      // NO `isTextEntry` GUARD HERE, AND THAT IS THE MEASURED DECISION.
      // One was written, and removed for failing to earn its place: deleting
      // it left `WorkflowEditor.test.tsx` at 26 passed and `e2e/workflow.spec`
      // at 14 passed, with md5 confirming the deletion reached disk. The case
      // it would defend is already carried by the `.react-flow__node` lookup
      // below — every text control in this editor (the toolbar fields, the
      // inspector form) sits OUTSIDE the canvas, so `closest` returns null first,
      // and no card contains an input. `does NOT open when E is typed into the
      // template-name input` goes red when that lookup is removed, which is
      // where the toolbar case actually lives.
      //
      // The day a card grows an inline rename, put the guard back — `E` would
      // otherwise be a letter the operator cannot type. It is two lines, and
      // it will then be provable, which is the only state this repo trusts a
      // check in. Same reasoning as the `cards.length === 0` branch removed
      // from `autoLayout` in this file.

      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      // `data-id` is xyflow's own attribute on the wrapper (index.mjs 2240),
      // the same one `e2e/workflow-auto-layout-motion.spec.ts` reads cards by.
      // `closest` rather than the element itself so a focusable descendant of a
      // card still counts, and so that `E` pressed on the zoom Controls or an
      // edge — both inside this container — finds no node and does nothing.
      const nodeId = target.closest(".react-flow__node")?.getAttribute("data-id");
      if (!nodeId) return;

      event.preventDefault();
      handleNodeEdit(nodeId);
    },
    [handleNodeEdit]
  );

  /**
   * Bound with `addEventListener` on the canvas element rather than as an
   * `onKeyDown` prop on the same <div>, and the difference is not stylistic.
   *
   * `jsx-a11y/no-static-element-interactions` rejects the prop form — correctly:
   * a <div> carrying a key handler is normally a control someone forgot to make
   * focusable, and the rule's remedy is a role and a `tabIndex`. Both would be
   * WRONG here. This element is not the control; the focusable things are the
   * node wrappers inside it, which xyflow already gives `tabIndex: 0` and
   * `role="group"`. Giving their container a role of its own would put a second
   * stop in the tab order that does nothing, and silencing the rule with a
   * disable comment would leave that argument nowhere but in a comment.
   *
   * Same event, same bubbling, same scope — this is a delegated listener, which
   * is what the code always was.
   */
  useEffect(() => {
    const pane = canvasRef.current;
    if (!pane) return;
    pane.addEventListener("keydown", onCanvasKeyDown);
    return () => pane.removeEventListener("keydown", onCanvasKeyDown);
    // `wide`: the canvas element only exists in the wide view, so crossing
    // the breakpoint has to re-bind.
  }, [onCanvasKeyDown, wide]);

  /**
   * The nodes as xyflow renders them: ours, plus the two a11y fields the
   * wrapper reads. Derived here rather than written into `data` by
   * `workflowEditorGraph.ts`'s two builders, because `updateNodeData` renames a
   * node WITHOUT going through either of them — a name baked in at build time
   * would keep announcing the node's old name after every edit, and nothing
   * would go red.
   *
   * Memoised on `[nodes]` so the array identity is as stable as the state it
   * derives from; `<ReactFlow nodes>` is copied into xyflow's store on every
   * identity change.
   */
  // Annotated `Node[]` rather than inferred: `<ReactFlow>` takes its node
  // generic FROM THIS PROP, so the literal shape of this array (`ariaLabel:
  // string`, not `string | undefined`) would otherwise re-type the whole
  // instance and `flowRef`'s `ReactFlowInstance` would no longer accept it.
  const roles = useMemo(() => nodeRoles(nodes, edges), [nodes, edges]);
  const issues = useMemo(() => validateFlow(nodes, edges), [nodes, edges]);
  const issueNodes = useMemo(() => new Set(issues.map((i) => i.nodeId)), [issues]);

  // The card's display-only fields ride in `data` here and nowhere else, for
  // the same reason as the a11y fields: `getTemplateNodes` reads `nodes`, not
  // this array, so nothing below reaches the save payload.
  const hasUnconnectedExit = useMemo(
    () => nodes.some((n) => isAutoRoute(n, edges) && autoRouteExits(n.id, edges).some((x) => !x.edge)),
    [nodes, edges]
  );
  const a11yNodes = useMemo<Node[]>(
    () =>
      nodes.map((n, idx) => ({
        ...n,
        ariaLabel: nodeAriaLabel(n),
        domAttributes: NODE_DOM_ATTRIBUTES,
        data: {
          ...n.data,
          role: roles.get(n.id),
          ordinal: idx + 1,
          issueCount: issues.filter((i) => i.nodeId === n.id).length,
          issueCodes: issues.filter((i) => i.nodeId === n.id).map((i) => i.code),
          autoRoute: isAutoRoute(n, edges),
          // 没连的出口(第四十七批 W-1):卡片下画短桩 +「欧洲 · 未连」。
          unconnected: isAutoRoute(n, edges)
            ? autoRouteExits(n.id, edges)
                .filter((x) => !x.edge)
                .map((x) => ({ region: x.region, label: originRegionLabel(t, x.region, locale) }))
            : undefined,
        },
      })),
    [nodes, edges, roles, issues, t, locale]
  );

  /**
   * Edges as drawn: which outcome each carries, and whether it is labelled.
   * A branch is labelled on both arms — every FAIL edge, and the PASS edges of
   * a node that also has one; a plain chain carries no words. Derived rather
   * than stored for the same reason as `a11yNodes`.
   */
  const displayEdges = useMemo<Edge[]>(() => {
    const branching = new Set(edges.filter((e) => branchOf(e) === "fail").map((e) => e.source));
    // A node with a condition on any PASS edge: its conditional edges read
    // 「是 · 余额 < 0」 and its unconditional PASS edge 「否 · 默认」.
    const conditional = new Set(edges.filter((e) => whenOf(e) !== undefined).map((e) => e.source));
    // 自动分流的出口只写地域名(欧洲 / 亚洲 / 不详),不写「是 · 条件」「否 · 默认」(Design 第四十五批 W-3)。
    const autoRoutes = new Set(nodes.filter((n) => isAutoRoute(n, edges)).map((n) => n.id));
    return edges.map((e) => {
      const when = whenOf(e);
      const region = autoRoutes.has(e.source) ? exitRegion(e) : null;
      return {
        ...e,
        data: {
          ...e.data,
          branch: branchOf(e),
          labelled: branching.has(e.source) || conditional.has(e.source),
          conditionText: when?.length ? whenText(when, t, templateCiv) : undefined,
          isDefault: when === undefined && branchOf(e) === "pass" && conditional.has(e.source),
          regionText: region ? originRegionLabel(t, region, locale) : undefined,
          active: inspectorTab === "props" && e.id === activeEdgeId,
          // v4 第十四批:进出选中节点的那条,强调色 2 宽。
          highlight: selectedNodeId !== null && (e.source === selectedNodeId || e.target === selectedNodeId),
        },
      };
    });
  }, [nodes, edges, t, locale, inspectorTab, activeEdgeId, templateCiv, selectedNodeId]);

  /** Set or clear the condition on one PASS edge (the inspector's 出口 · 条件). */
  const setEdgeWhen = useCallback(
    (edgeId: string, when: ConditionClause[] | undefined) => {
      stopLayoutTravel();
      setEdges((eds) =>
        eds.map((e) => {
          if (e.id !== edgeId) return e;
          const { when: _w, branchId: _b, ...rest } = (e.data ?? {}) as Record<string, unknown>;
          void _w;
          void _b;
          return when === undefined
            ? { ...e, data: rest }
            : { ...e, data: { ...rest, when, branchId: (e.data as { branchId?: string } | undefined)?.branchId ?? e.id } };
        })
      );
    },
    [setEdges, stopLayoutTravel]
  );

  /**
   * ↑ / ↓ on a conditional exit: swap it with its neighbour among the node's
   * conditional PASS edges. The order IS persisted — `getTemplateNodes` emits
   * `branches` in edge order and `workflowEditorGraph` rebuilds edges in
   * `branches` order — and the engine tries branches in that order. The
   * default exit is `on_pass`, always tried last, so it has no place to move.
   */
  const moveExit = useCallback(
    (edgeId: string, step: -1 | 1) => {
      stopLayoutTravel();
      setEdges((eds) => {
        const edge = eds.find((e) => e.id === edgeId);
        if (!edge) return eds;
        const slots = eds.flatMap((e, i) =>
          e.source === edge.source && branchOf(e) === "pass" && whenOf(e) !== undefined ? [i] : []
        );
        const k = slots.findIndex((i) => eds[i].id === edgeId);
        const a = slots[k];
        const b = slots[k + step];
        if (a === undefined || b === undefined) return eds;
        const next = [...eds];
        [next[a], next[b]] = [next[b], next[a]];
        return next;
      });
    },
    [setEdges, stopLayoutTravel]
  );

  /**
   * 自动分流的一条出口改去处(第四十五批 W-3)。欧洲 / 亚洲是「出身地域 ∈ {R}」的分支,不详是无条件的 PASS 边
   * (`on_pass`);`target` 为空就删掉那条线。
   */
  const setAutoRouteTarget = useCallback(
    (source: string, region: OriginRegionMember, target: string) => {
      stopLayoutTravel();
      setEdges((eds) => {
        const at = eds.findIndex((e) => e.source === source && exitRegion(e) === region);
        if (!target) return at < 0 ? eds : eds.filter((_, i) => i !== at);
        if (at >= 0) return eds.map((e, i) => (i === at ? { ...e, target } : e));
        const branchId = region.toLowerCase();
        const edge: Edge =
          region === "UNKNOWN"
            ? ({ id: `e${source}-pass-${target}`, source, sourceHandle: "pass", target, ...edgeArrow() } as Edge)
            : ({
                id: `e${source}-branch-${branchId}-${target}`,
                source,
                sourceHandle: "pass",
                target,
                data: { when: [{ fact: "origin_region", op: "in", value: [region] }], branchId },
                ...edgeArrow(),
              } as Edge);
        return [...eds, edge];
      });
    },
    [setEdges, stopLayoutTravel]
  );

  /** 「＋ 加一条条件出口」: a new PASS edge to `target`, carrying one clause. */
  const addExit = useCallback(
    (source: string, target: string) => {
      stopLayoutTravel();
      setEdges((eds) => {
        const taken = new Set(eds.map((e) => (e.data as { branchId?: string } | undefined)?.branchId).filter(Boolean));
        let n = 1;
        while (taken.has(`b${n}`)) n += 1;
        const branchId = `b${n}`;
        return [
          ...eds,
          {
            id: `e${source}-branch-${branchId}-${target}`,
            source,
            sourceHandle: "pass",
            target,
            data: { when: [defaultClause()], branchId },
            ...edgeArrow(),
          } as Edge,
        ];
      });
    },
    [setEdges, stopLayoutTravel]
  );

  /** A palette item dropped on the canvas becomes a node where it landed. */
  const onCanvasDragOver = useCallback((event: DragEvent) => {
    if (!event.dataTransfer.types.includes(PALETTE_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);
  const onCanvasDrop = useCallback(
    (event: DragEvent) => {
      const type = event.dataTransfer.getData(PALETTE_DRAG_TYPE);
      if (!(PALETTE_TYPES as readonly string[]).includes(type)) return;
      event.preventDefault();
      const at = flowRef.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY });
      const id = addNode(type as PaletteType, at ? { x: Math.round(at.x), y: Math.round(at.y) } : undefined);
      if (type === "AUTO_ROUTE") handleNodeEdit(id);
    },
    [addNode, handleNodeEdit]
  );

  /** 驳回到's choices for the selected node: the nodes before it, by order. */
  const rejectOptions = useMemo(() => {
    const idx = selectedNodeId ? nodes.findIndex((n) => n.id === selectedNodeId) : -1;
    return nodes.slice(0, Math.max(idx, 0)).map((n, i) => ({
      value: n.id,
      label: `N${i + 1}「${nodeName(n, t)}」`,
    }));
  }, [selectedNodeId, nodes, t]);

  // Update node data
  const updateNodeData = useCallback(
    (nodeId: string, updates: NodeDataUpdates) => {
      stopLayoutTravel();
      setNodes((nds) =>
        nds.map((n) =>
          n.id === nodeId
            ? { ...n, data: { ...n.data, ...updates } }
            : n
        )
      );
    },
    [setNodes, stopLayoutTravel]
  );

  // Handle connection changes
  const onConnect = useCallback(
    (connection: Connection) => {
      // 自动分流只有一个通过端口:从它拖出的线依次接上还没连的出口,欧洲 → 亚洲 → 不详(第四十七批 W-1,
      // 卡片下的短桩也按这个次序从左到右)。三条都连了就照常加一条,由校验去报重复。
      const source = nodes.find((n) => n.id === connection.source);
      // 从短桩的端点拖出(第四十七批图例:「从端点拖到节点即连上」):接的就是那一条。
      const stub = connection.sourceHandle?.startsWith(EXIT_HANDLE_PREFIX)
        ? (connection.sourceHandle.slice(EXIT_HANDLE_PREFIX.length) as OriginRegionMember)
        : null;
      if (source && connection.target && stub) {
        setAutoRouteTarget(source.id, stub, connection.target);
        return;
      }
      if (source && connection.target && connection.sourceHandle !== "fail" && isAutoRoute(source, edges)) {
        const open = autoRouteExits(source.id, edges).find((x) => !x.edge);
        if (open) {
          setAutoRouteTarget(source.id, open.region, connection.target);
          return;
        }
      }
      stopLayoutTravel();
      setEdges((eds) =>
        addEdge(
          {
            ...connection,
            ...edgeArrow(),
          },
          eds
        )
      );
    },
    [setEdges, stopLayoutTravel, nodes, edges, setAutoRouteTarget]
  );

  // Handle node changes
  const onNodesChangeHandler = useCallback(
    (changes: NodeChange<Node>[]) => {
      onNodesChange(changes);
      if (changes.some((c) => (c.type === "position" && c.dragging) || c.type === "remove")) setDirty(true);
      // Track selection — from ALL the select changes in the batch. Clicking a
      // card while another is selected arrives as [old: false, new: true], and
      // this used to read only the first one, so it cleared the selection the
      // click had just made: the card wore the focus ring while 删除选中 stayed
      // disabled and the inspector stayed empty.
      const selects = changes.filter(
        (c): c is Extract<NodeChange<Node>, { type: "select" }> => c.type === "select"
      );
      if (selects.length === 0) return;
      const picked = selects.find((c) => c.selected && nodes.some((n) => n.id === c.id));
      if (picked) {
        setSelectedNodeId(picked.id);
        // A card picked on the canvas is a question about that node: 问题 gives way to 属性.
        setInspectorTab("props");
      }
      else setSelectedNodeId((current) => (selects.some((c) => c.id === current) ? null : current));
    },
    [onNodesChange, nodes]
  );

  // Save template
  const templatePayload = useCallback(
    (): WorkflowTemplateInput => ({
      name: templateName,
      name_en: templateNameEn.trim(),
      description: templateDescription,
      description_en: templateDescriptionEn.trim(),
      civilization: templateCiv,
      case_type: templateCaseType,
      priority: templatePriority,
      ...(templateHall == null ? {} : { tenant: templateHall }),
      nodes: getTemplateNodes(),
    }),
    [templateName, templateNameEn, templateDescription, templateDescriptionEn, templateCiv, templateCaseType, templatePriority, templateHall, getTemplateNodes]
  );
  const handleSave = useCallback(() => {
    if (hallMissing) showToast(t("workflow.editor.hall_required"), "error");
    else saveMutation.mutate(templatePayload());
  }, [hallMissing, showToast, t, templatePayload, saveMutation]);
  const handlePublish = useCallback(() => {
    if (hallMissing) showToast(t("workflow.editor.hall_required"), "error");
    else publishMutation.mutate({ data: templatePayload(), confirm: false });
  }, [hallMissing, showToast, t, templatePayload, publishMutation]);

  // 三档急缓的文案复用 `workflow.detail.*`——`app/workflow/[id]/page.tsx` 用同一
  // 组键把 `ApprovalWorkflow.priority` 的 0/1/2 显示成普通/紧急/特急，三份 bundle
  // (en / zh-Hans / egy) 都已有这四个键。这里说的是同一根尺子的同一个刻度，新造一
  // 组平行文案会让同一个 1 在模板页和流程页读起来不一样。

  const priorityOptions = [
    { value: 0, label: t("workflow.detail.normal") },
    { value: 1, label: t("workflow.detail.urgent") },
    { value: 2, label: t("workflow.detail.critical") },
  ];

  const busy = saveMutation.isPending || publishMutation.isPending;
  const saveBlocked = issues.some((i) => SAVE_BLOCKING.has(i.code));
  /** 「草稿 v4 · 已发布 v3」, design C · 03 — from the template as last loaded. */
  const draftVersion = existingTemplate?.draft_version ?? null;
  const publishedVersion = existingTemplate?.published_version ?? null;
  /* The published graph, to count what the draft changes against it. Same query (and cache entry) as the
     version menu's history; not fetched for a template never published. */
  const { data: publishedNodes } = useQuery({
    queryKey: workflowKeys.templates.versions(templateId ?? ""),
    queryFn: async () => (await workflowApi.templates.versions(templateId!)).data,
    enabled: Boolean(templateId) && publishedVersion != null,
    staleTime: Infinity,
    select: (versions) =>
      (Array.isArray(versions) ? versions : []).find((v) => v.number === publishedVersion)?.nodes ?? null,
  });
  const pendingChanges = useMemo(
    () => (publishedNodes ? countGraphChanges(getTemplateNodes(), publishedNodes) : 0),
    [publishedNodes, getTemplateNodes]
  );
  const draftLabel =
    pendingChanges > 0
      ? t("workflow.editor.version.pending_changes", {
          n: String(draftVersion ?? (publishedVersion ?? 0) + 1),
          count: String(pendingChanges),
        })
      : draftVersion != null
        ? t("workflow.editor.version.draft", { n: String(draftVersion) })
        : null;
  /* v3 A1: the published version as a badge (✓ ink), the working draft beside
     it in muted text (◇). A template never published says so in the badge. */
  const versionBadge = (
    <span className="inline-flex items-center gap-2 whitespace-nowrap" data-testid="version-badge">
      <Badge tone={publishedVersion != null ? "ink" : "neutral"} glyph={publishedVersion != null ? "✓" : "◇"}>
        {publishedVersion != null
          ? t("workflow.editor.version.published", { n: String(publishedVersion) })
          : t("workflow.editor.version.unpublished")}
      </Badge>
      {draftLabel != null && (
        <span className="text-xs text-[oklch(var(--color-ink-muted))]">
          <span aria-hidden="true">◇ </span>
          {draftLabel}
        </span>
      )}
    </span>
  );

  // A template we were asked to edit but could not read. Returning the error
  // instead of the editor is the point: an editor whose canvas is empty
  // BECAUSE THE READ FAILED looks exactly like an editor whose canvas is empty
  // because the template is new, and only one of those two may be saved. This
  // removes the save button from the screen entirely rather than disabling it,
  // so there is no enabled-looking control that would overwrite the real
  // template with the blank state on screen.
  //
  // Guarded on `templateId` so the new-template and preset paths — which have
  // no query to fail — are untouched.
  if (templateId && isTemplateError) {
    return (
      <div className="flex flex-col h-full items-center justify-center bg-[oklch(var(--color-surface-2))]">
        <QueryError onRetry={() => void refetchTemplate()} error={templateError} />
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="rounded-control px-4 py-2 border border-[oklch(var(--color-line))] text-sm text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))] transition-colors duration-state"
          >
            {t("common.cancel")}
          </button>
        )}
      </div>
    );
  }

  /**
   * Whether the server's copy of this node is what is on screen — the approver
   * preview resolves the SAVED working copy, so a node added or re-designated
   * since the last save has nothing server-side to preview yet.
   */
  /** Per field of one node, the full message of its first failing check (v4 第十四批 §3.4, shown under the field). */
  const fieldErrors = (nodeId: string): Partial<Record<FieldKey, string>> => {
    const out: Partial<Record<FieldKey, string>> = {};
    for (const issue of issues) {
      const field = issue.nodeId === nodeId ? ISSUE_FIELD[issue.code] : undefined;
      if (field && !out[field]) out[field] = issueText(issue, nodes, t, locale);
    }
    return out;
  };

  const savedAsShown = (node: Node): boolean => {
    const stored = (existingTemplate?.nodes ?? []).find((n) => n.id === node.id);
    if (!stored) return false;
    return (
      stored.node_name === node.data.label &&
      (stored.approver_type ?? "ROLE") === (node.data.approverType ?? "ROLE") &&
      (stored.approver_role ?? "") === (node.data.approverRole ?? "") &&
      (stored.kind ?? "APPROVAL") === (node.data.kind ?? "APPROVAL") &&
      JSON.stringify(stored.signers ?? []) === JSON.stringify(node.data.signers ?? [])
    );
  };

  const inspector = (
    <WorkflowInspector
      t={t}
      locale={locale}
      nodes={nodes}
      edges={edges}
      roles={roles}
      issues={issues}
      selectedId={selectedNodeId}
      onSelect={selectNode}
      nodeForm={
        wide
          ? (node) => (
              isAutoRoute(node, edges) ? (
                <AutoRouteSection
                  t={t}
                  locale={locale}
                  node={node}
                  nodes={nodes}
                  edges={edges}
                  onTarget={setAutoRouteTarget}
                  onName={(label) => updateNodeData(node.id, { label })}
                  nameFieldId={nodeNameFieldId(formId)}
                />
              ) : (
                <NodeEditForm
                  node={node}
                  formId={formId}
                  onChange={updateNodeData}
                  rejectOptions={rejectOptions}
                  t={t}
                  errors={fieldErrors(node.id)}
                />
              )
            )
          : undefined
      }
      validationId={validationId}
      tab={wide ? inspectorTab : narrowTab === "issues" ? "issues" : "props"}
      onTab={wide ? setInspectorTab : setNarrowTab}
      nodeExtras={(node) => isAutoRoute(node, edges) ? null : (
        <ApproverPreviewSection
          t={t}
          templateId={templateId ?? createdIdRef.current ?? undefined}
          nodeId={node.id}
          civilization={templateCiv}
          saved={savedAsShown(node)}
        />
      )}
      exits={(node) => isAutoRoute(node, edges) ? (
        <AutoRouteSection t={t} locale={locale} node={node} nodes={nodes} edges={edges} onTarget={wide ? setAutoRouteTarget : undefined} />
      ) : (
        <ExitConditionsSection
          t={t}
          civilization={templateCiv}
          node={node}
          nodes={nodes}
          edges={edges}
          onChange={wide ? setEdgeWhen : undefined}
          onMove={wide ? moveExit : undefined}
          onAdd={wide ? addExit : undefined}
          activeEdgeId={activeEdgeId}
          onActivate={setActiveEdgeId}
        />
      )}
      onLocate={wide ? locateNode : selectNode}
      preview={
        wide ? (
          <WorkflowLinearPreview
            t={t}
            nodes={nodes}
            roles={roles}
            issueNodes={issueNodes}
            selectedId={selectedNodeId}
            onSelect={selectNode}
          />
        ) : undefined
      }
      hideTabs={!wide}
    />
  );

  const priorityLabel = priorityOptions.find((o) => o.value === templatePriority)?.label;

  // The read-only view (v4 第十四批 §5, below 1024): no canvas, no palette, no inputs and — deliberately — no
  // save. One column: the notice, the template's name and meta, then three 44-high tabs — 线性预览 / 问题 N /
  // 属性. The preview stacks the canvas's own card; a card opens 属性 (read-only) for its node.
  if (!wide) {
    const narrowTabs = [
      { key: "preview", label: t("workflow.editor.preview") },
      { key: "issues", label: `${t("workflow.editor.tab.issues")} ${issues.length}` },
      { key: "props", label: t("workflow.editor.inspector") },
    ] as const;
    const titleId = `${formId}-narrow-title`;
    return (
      <div className="flex flex-col gap-3">
        <div role="note" className="rounded-panel px-3 py-3 border border-[oklch(var(--color-line-strong))] bg-[oklch(var(--color-surface-1))] text-sm text-[oklch(var(--color-ink))]">
          <span aria-hidden="true">◐ </span>
          {t("workflow.editor.narrow_title")}
          <span className="mt-1 block text-xs text-[oklch(var(--color-ink-muted))]">{t("workflow.editor.narrow_body")}</span>
        </div>
        {/* The header's three actions are not here (no save below 1024); a 「只读」 tag stands in their place. */}
        <div className="flex items-start justify-between gap-3">
          <h2 id={titleId} className="min-w-0 font-title text-lg text-[oklch(var(--color-ink))] break-words">
            {((locale === "en" || locale === "egy") && templateNameEn) || templateName || t("workflow.editor.template_name_placeholder")}
          </h2>
          <Badge tone="neutral" glyph="◐" data-testid="read-only-tag">
            {t("workflow.editor.read_only")}
          </Badge>
        </div>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[oklch(var(--color-ink-muted))]">
          <span>{t(`workflow.civilizations.${templateCiv}`)}</span>
          <span aria-hidden="true">·</span>
          <span>{t(`workflow.case_types.${templateCaseType}`)}</span>
          <span aria-hidden="true">·</span>
          <span>
            {t("workflow.detail.priority")} <span className="font-mono" title={priorityLabel}>{templatePriority}</span>
          </span>
          <span aria-hidden="true">·</span>
          <span className={issues.length > 0 ? "text-[oklch(var(--color-danger))]" : undefined}>
            <span aria-hidden="true">{issues.length > 0 ? "! " : "✓ "}</span>
            {issues.length > 0 ? t("workflow.editor.issues", { n: String(issues.length) }) : t("workflow.editor.issues_none")}
          </span>
        </p>
        {versionBadge}
        {/* Three switches with exactly one on — `aria-pressed`, not `role="tab"`: no tabpanel, no arrow keys
            (the repo's reading, see selectionIsNotColourOnly.test.tsx). */}
        <div role="group" aria-labelledby={titleId} className="flex border-b border-[oklch(var(--color-line))]">
          {narrowTabs.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              aria-pressed={narrowTab === key}
              onClick={() => setNarrowTab(key)}
              className={`${TAB_BASE} ${narrowTab === key ? `${TAB_ON} border-[oklch(var(--color-accent))]!` : TAB_OFF} flex-1 h-11 px-2`}
            >
              {label}
            </button>
          ))}
        </div>
        {narrowTab === "preview" ? (
          <WorkflowReadOnlyList
            t={t}
            locale={locale}
            nodes={nodes}
            edges={edges}
            roles={roles}
            issueNodes={issueNodes}
            issues={issues}
            selectedId={selectedNodeId}
            onSelect={(id) => {
              selectNode(id);
              setNarrowTab("props");
            }}
          />
        ) : (
          <div className="overflow-hidden rounded-panel border border-[oklch(var(--color-line))]">{inspector}</div>
        )}
      </div>
    );
  }

  /* 「! 校验 · N」: the `!` and the number are always there, not colour alone. Split around the placeholder so
     the number can be set in mono without a second string per locale. */
  const [issuesBefore, issuesAfter = ""] = t("workflow.editor.issues", { n: "\u0001" }).split("\u0001");
  const openIssues = () => {
    flushSync(() => setInspectorTab("issues"));
    if (issues[0]?.nodeId) selectNode(issues[0].nodeId);
    document.getElementById(validationId)?.focus();
  };
  const publishBlocked = issues.length > 0 || nodes.length === 0;

  return (
    /* The editing area (v4 第十四批 §1): an opaque card over the page header's glow and watermark, so the canvas
       is always on a clean ground. `.v4-card` gives it the card shadow in light and keeps the 1px line in dark. */
    <div className="v4-card flex flex-col h-full min-h-0 overflow-hidden rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))]">
      {/* Template bar — v4 第十四批: 48 high, controls 36 (44 on touch). Name, then the metadata that changes
       * only while the template is edited: civilization 150, case type 120, priority 3 × 36, a rule, version
       * 120; at the right the node / edge count in mono and 「! 校验 · N」/ 存草稿 / 发布.
       * 加节点 / 自动布局 / 删除所选 are NOT here (用户 10-02): they float on the canvas, top right.
       *
       * ─────────────────────────────────────────────────────────────────
       * 这一行的收缩策略修过一次,方向反了,于是缺陷换了个受害者。
       * ─────────────────────────────────────────────────────────────────
       *
       * `overflow-x-auto` 生效的条件是内容**超出**容器,也就是子项**不收缩**。
       * 给子项加 `min-w-0` 之后这一行永远塞得下,滚动条永远不出现,而代价是
       * 输入区被压到不可用 —— 2026-09-05 在 mobile-chrome(393px)的失败截图里,
       * 「中国地府」是从「删除选中」底下透出来的。所以这里**没有** `min-w-0`:
       * 每个控件保持可用的尺寸,行真的超出时真的滚。 */}
      <div onChangeCapture={() => setDirty(true)} className="flex items-center gap-2 h-12 pointer-coarse:h-14 shrink-0 px-3 border-b border-[oklch(var(--color-line))] overflow-x-auto">
        <input
          type="text"
          value={templateName}
          onChange={(e) => setTemplateName(e.target.value)}
          placeholder={t("workflow.editor.template_name_placeholder")}
          aria-label={t("workflow.editor.template_name_placeholder")}
          className={`w-[160px] ${TOOL_INPUT}`}
        />
        <input
          type="text"
          value={templateNameEn}
          onChange={(e) => setTemplateNameEn(e.target.value)}
          placeholder={t("common.name_en")}
          aria-label={t("common.name_en")}
          className={`w-[140px] ${TOOL_INPUT}`}
        />
        <label className={`${TOOL_SELECT} w-[150px]`}>
          <span aria-hidden="true" className="text-2xs normal-case tracking-normal text-[oklch(var(--color-ink-muted))]">
            {t("workflow.editor.civilization_select_label")}
          </span>
          <select
            value={templateCiv}
            onChange={(e) => {
              const civ = e.target.value as typeof templateCiv;
              setTemplateCiv(civ);
              setTemplateHall(undefined); // a hall belongs to one civilization
              // A case type the new civilization does not have falls back to ROUTINE, which every one has.
              if (!CASE_TYPES_BY_CIVILIZATION[civ].includes(templateCaseType)) setTemplateCaseType("ROUTINE");
            }}
            aria-label={t("workflow.editor.civilization_select_label") === "workflow.editor.civilization_select_label" ? "Civilization" : t("workflow.editor.civilization_select_label")}
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-[oklch(var(--color-ink))] outline-none"
          >
            {/* Rendered from CIVILIZATION_OPTIONS so the dropdown cannot fall
                behind the union the state is typed with — three hand-written
                <option>s beside a four-member type is a value the editor can
                hold and the user can never pick back. */}
            {CIVILIZATION_OPTIONS.map((civ) => (
              <option key={civ} value={civ}>
                {t(`workflow.civilizations.${civ}`)}
              </option>
            ))}
          </select>
        </label>
        {hallChoices.length > 1 && (
          <label className={`${TOOL_SELECT} w-[150px]`}>
            <select
              value={templateHall ?? ""}
              onChange={(e) => setTemplateHall(e.target.value ? Number(e.target.value) : undefined)}
              aria-label={t("workflow.editor.hall_select_label")}
              title={t("workflow.editor.hall_select_label")}
              className="h-full min-w-0 flex-1 bg-transparent text-sm text-[oklch(var(--color-ink))] outline-none"
            >
              <option value="">{t("workflow.editor.hall_select_label")}</option>
              {hallChoices.map((h) => (
                <option key={h.id} value={h.id}>
                  {tenantLabel(t, h, locale)}
                </option>
              ))}
            </select>
          </label>
        )}
        {/* 120 wide holds the value only; the prefix is the select's accessible name and its title. */}
        <label className={`${TOOL_SELECT} w-[120px]`}>
          <select
            value={templateCaseType}
            onChange={(e) => setTemplateCaseType(e.target.value)}
            aria-label={t("workflow.editor.case_type_select_label") === "workflow.editor.case_type_select_label" ? "Case Type" : t("workflow.editor.case_type_select_label")}
            title={t("workflow.editor.case_type_select_label")}
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-[oklch(var(--color-ink))] outline-none"
          >
            {/* One literal <option> per line, in exactly this shape:
                `backend/tests/test_workflow_preset_case_types.py` reads them as
                text to prove every preset's case type is selectable. A `.map`
                over a const array leaves that test nothing to read (it went
                red after the v3 A1 change did exactly that). Each is shown only when the selected civilization
                has that case type (`CASE_TYPES_BY_CIVILIZATION`, 2026-10-29). */}
            {caseTypes.includes("ROUTINE") && <option value="ROUTINE">{t("workflow.case_types.ROUTINE")}</option>}
            {caseTypes.includes("APPEAL") && <option value="APPEAL">{t("workflow.case_types.APPEAL")}</option>}
            {caseTypes.includes("CROSS_REALM") && <option value="CROSS_REALM">{t("workflow.case_types.CROSS_REALM")}</option>}
            {caseTypes.includes("SPECIAL") && <option value="SPECIAL">{t("workflow.case_types.SPECIAL")}</option>}
            {caseTypes.includes("CANONIZATION") && <option value="CANONIZATION">{t("workflow.case_types.CANONIZATION")}</option>}
            {caseTypes.includes("PURGATORY_REVIEW") && <option value="PURGATORY_REVIEW">{t("workflow.case_types.PURGATORY_REVIEW")}</option>}
            {caseTypes.includes("HERESY_TRIAL") && <option value="HERESY_TRIAL">{t("workflow.case_types.HERESY_TRIAL")}</option>}
            {caseTypes.includes("HEART_WEIGHING") && <option value="HEART_WEIGHING">{t("workflow.case_types.HEART_WEIGHING")}</option>}
            {caseTypes.includes("DIVINE_TRIAL") && <option value="DIVINE_TRIAL">{t("workflow.case_types.DIVINE_TRIAL")}</option>}
          </select>
        </label>
        {/* Priority as a 0 / 1 / 2 segment, 3 × 36. A radio group, so arrow keys move it and the screen reader
            hears 「普通 / 紧急 / 特急」 — the digit is what is drawn, the word is the accessible name. The chosen
            segment is in the civilization accent (v4 第十四批 §4). */}
        <div
          role="radiogroup"
          id={templatePriorityId}
          aria-label={t("workflow.detail.priority")}
          className="flex shrink-0 rounded-control border border-[oklch(var(--color-line-strong))] overflow-hidden"
        >
          {priorityOptions.map((opt) => {
            const on = opt.value === templatePriority;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={on}
                aria-label={opt.label}
                title={opt.label}
                tabIndex={on ? 0 : -1}
                onClick={() => {
                  setDirty(true);
                  setTemplatePriority(opt.value);
                }}
                onKeyDown={(e) => {
                  const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
                  if (!step) return;
                  e.preventDefault();
                  const next = (templatePriority + step + priorityOptions.length) % priorityOptions.length;
                  setDirty(true);
                  setTemplatePriority(next);
                  (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
                }}
                className={`w-9 h-9 pointer-coarse:w-11 pointer-coarse:h-11 font-mono text-sm border-l first:border-l-0 border-[oklch(var(--color-line-strong))] ${
                  on
                    ? "bg-[oklch(var(--color-accent))] text-[oklch(var(--color-accent-contrast))]"
                    : "text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]"
                }`}
              >
                {opt.value}
              </button>
            );
          })}
        </div>
        <span aria-hidden="true" className="mx-1 h-6 w-px shrink-0 bg-[oklch(var(--color-line))]" />
        {/* 版本 (取舍 2): the 版本 tab became this dropdown — the published / draft badge, and 版本历史 at the
            bottom of the menu. For a published template the history is fetched on open, for the pending-changes count. */}
        <Popover.Root>
          <Popover.Trigger
            title={t("workflow.editor.version.history")}
            className={`${TOOL_SELECT} min-w-[120px] justify-between text-sm text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]`}
          >
            {versionBadge}
            <span aria-hidden="true" className="text-[oklch(var(--color-ink-muted))]">▾</span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner sideOffset={6} align="start" className="z-drawer">
              <Popover.Popup className="flex w-72 flex-col gap-3 rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] p-3 shadow-overlay focus:outline-hidden">
                <p className="text-sm text-[oklch(var(--color-ink))]">
                  {publishedVersion != null
                    ? t("workflow.editor.version.published", { n: String(publishedVersion) })
                    : t("workflow.editor.version.unpublished")}
                  {draftLabel != null && (
                    <span className="text-[oklch(var(--color-ink-muted))]"> · {draftLabel}</span>
                  )}
                </p>
                <div className="border-t border-[oklch(var(--color-line))] pt-3">
                  <VersionHistorySection
                    t={t}
                    templateId={templateId}
                    empty={
                      <p className="text-xs text-[oklch(var(--color-ink-muted))]">
                        {t("workflow.editor.version.history")} · <MissingValue kind="unrecorded" />
                      </p>
                    }
                  />
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
        <span className="flex-1" />
        <span className="shrink-0 whitespace-nowrap font-mono text-xs text-[oklch(var(--color-ink-muted))]">
          {t("workflow.editor.preview_count", { nodes: String(nodes.length), edges: String(edges.length) })}
        </span>
        {/* 「! 校验 · N」, always on screen. N > 0: danger 12% ground, 45% edge, danger text — it is the reason
            the publish beside it is disabled. N = 0: a ghost button,「✓ 校验通过」 in the success colour.
            Pressing it opens the inspector's 问题 tab, selects the first offending node and moves focus to
            the list. */}
        <Button
          type="button"
          size="md"
          variant={issues.length > 0 ? "secondary" : "ghost"}
          onClick={openIssues}
          className={`shrink-0 gap-1 ${
            issues.length > 0
              ? "bg-[oklch(var(--color-danger)/0.12)] border-[oklch(var(--color-danger)/0.45)] text-[oklch(var(--color-danger))] hover:bg-[oklch(var(--color-danger)/0.18)]"
              : "text-[oklch(var(--color-success))]"
          }`}
        >
          {issues.length > 0 ? (
            <>
              <span aria-hidden="true" className="font-semibold">!</span>
              <span>
                {issuesBefore}
                <span className="font-mono">{issues.length}</span>
                {issuesAfter}
              </span>
            </>
          ) : (
            <>
              <span aria-hidden="true">✓</span>
              <span>{t("workflow.editor.issues_none")}</span>
            </>
          )}
        </Button>
        {/* `isTemplateLoading` in the disabled condition: between mount and
            the GET resolving, the form holds its own empty defaults, and
            saving there would PUT those over the template still in flight.
            The error case never reaches this button — it returns above.
            存草稿 is blocked only by what a draft cannot hold (SAVE_BLOCKING);
            发布 by every issue, and by an empty canvas — the backend refuses
            both with the same codes. */}
        <Button
          type="button"
          size="md"
          variant="secondary"
          onClick={handleSave}
          disabled={busy || (!!templateId && isTemplateLoading) || saveBlocked}
          aria-describedby={saveBlocked && inspectorTab === "issues" ? validationId : undefined}
          className="shrink-0"
        >
          {saveMutation.isPending ? t("workflow.editor.saving") : t("workflow.editor.save_template")}
        </Button>
        {/* A disabled button gets no hover, so the reason rides on a wrapper (「2 处问题挡住发布」). */}
        <span className="shrink-0" title={issues.length > 0 ? t("workflow.editor.issues_blocking", { n: String(issues.length) }) : undefined}>
          <Button
            type="button"
            size="md"
            variant="primary"
            onClick={handlePublish}
            disabled={busy || (!!templateId && isTemplateLoading) || publishBlocked}
            aria-describedby={issues.length > 0 && inspectorTab === "issues" ? validationId : undefined}
          >
            {publishMutation.isPending
              ? t("workflow.editor.publishing")
              : `${t("workflow.editor.publish")} v${(publishedVersion ?? 0) + 1}`}
          </Button>
        </span>
      </div>

      {/* Flow canvas */}
      {/**
       * Edges dim while the cards travel, and this is the artifact recorded
       * over `autoLayout` being paid for rather than lived with. xyflow draws
       * edges as SVG paths recomputed from its store, which holds the FINAL
       * coordinates from the first frame — so during the 450ms the connectors
       * sit at their destination geometry while the cards are still on their
       * way, reading as arrows too short to reach the card below. A path is
       * not positioned by a transform, so Flip cannot carry them; dimming is
       * the honest alternative to showing a wrong relationship confidently.
       *
       * `opacity`, not `visibility`/`display`: the edges stay in the
       * accessibility tree and in the layout, and the transition is symmetric
       * with the travel it accompanies. `opacity-25` rather than 0 so the
       * topology stays faintly legible — that is the thing an operator
       * re-arranging a branching graph is looking at. 25 and not 15 because
       * the repo's opacity scale is 0/25/40/50/70/75/90 and 15 had exactly one
       * user: this line, before it was corrected.
       *
       * A descendant variant rather than a rule in `globals.css`: the selector
       * is xyflow's internal class and this is the only file that may know it.
       */}
      {/* v4 第十四批: palette 200 (a 56 icon column at 1024–1279) · canvas · inspector 360 (用户 10-02). */}
      <div className="flex-1 min-h-0 grid grid-cols-[56px_minmax(0,1fr)_360px] xl:grid-cols-[200px_minmax(0,1fr)_360px]">
      <WorkflowPalette
        t={t}
        onAdd={(type) => {
          const id = addNode(type);
          // W-1:新建的自动分流选中,名称框聚焦(默认名可直接改)。
          if (type === "AUTO_ROUTE") handleNodeEdit(id);
        }}
      >
        {/* The keyboard half of the hint, and the only place `E` is visible.
            It reuses `workflow.editor.edit_node` — once the modal title —
            rather than introducing a fourth string in three bundles, one of
            which (egy) is transliterated and would have to be authored, not
            translated.

            UNDER THE PALETTE, NOT FLOATING ON THE CANVAS. It was an xyflow
            <Panel> over the pane's top-left corner, where `fitView` also
            puts the first card: at 1280 px the panel sat on top of it and
            took its clicks (`e2e/workflow.spec.ts`, "Workflow editor
            selection", timed out on exactly that). */}
        <span>{t("workflow.editor.hint")}</span>
        {" · "}
        <kbd className="font-mono text-xs px-1 bg-[oklch(var(--color-surface-3))]">E</kbd>{" "}
        {t("workflow.editor.edit_node")}
        {/* 第四十七批:画布上有没连的出口短桩时,说明端点怎么用。 */}
        {hasUnconnectedExit && (
          <span className="block mt-2" data-testid="legend-unconnected-exit">
            {t("workflow.editor.legend.unconnected_exit")}
          </span>
        )}
      </WorkflowPalette>
      <div
        ref={canvasRef}
        onDragOver={onCanvasDragOver}
        onDrop={onCanvasDrop}
        className={`relative min-h-0 min-w-0 [&_.react-flow__edge]:transition-opacity [&_.react-flow__edge]:duration-state ${
          relayouting ? "[&_.react-flow__edge]:opacity-25" : ""
        }`}
      >
        <ReactFlow
          nodes={a11yNodes}
          edges={displayEdges}
          onNodesChange={onNodesChangeHandler}
          onEdgesChange={onEdgesStateChange}
          onConnect={onConnect}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodeDoubleClick={(_, node) => handleNodeEdit(node.id)}
          onInit={(instance) => {
            flowRef.current = instance;
            setZoom(instance.getViewport().zoom);
          }}
          onMove={(_, viewport) => setZoom(viewport.zoom)}
          /* ── 边不是 tab 站 ────────────────────────────────────────────
           *
           * xyflow 的 `edgesFocusable` 默认 true,于是每一条边都是一个 tab 停靠点。
           * 十节点预设因此要按 **19 次** Tab 才能穿过(10 个节点 + 9 条边),而边上
           * 没有任何可访问名称 —— `savedTemplateToFlow` / `presetTemplateToFlow`
           * 都不设 `ariaLabel`,读屏在那 9 站上念的是空的 "group"。
           *
           * 关掉而不是给边补名字,理由是**它们没有自己的动作**:节点有 `E`(编辑)
           * 和删除,边只能被拖出来和被连带删掉。一个停下来却什么都不能做的 tab 站,
           * 是把「可达」和「有用」当成同一件事。图的拓扑本来就由节点的
           * `aria-label` 承载(见 `nodeAriaLabel`)。
           *
           * 节点保持可聚焦 —— 那是 `E` 这条键盘路径立足的地方。 */
          edgesFocusable={false}
          /* ── Backspace 不再直接删节点 ─────────────────────────────────
           *
           * `deleteKeyCode` 的 xyflow 默认值是 `'Backspace'`:选中一个节点按退格
           * 就删掉它,**没有确认、没有撤销**,而且这个键在界面上任何地方都没有写。
           * hint 面板写的是「双击节点编辑 · 拖拽连线 · E 编辑」,工具栏里的
           * 「删除选中节点」才是可发现的那条路。
           *
           * `null` 让它成为**唯一**的路。这不减少任何能力:那个按钮本来就挂在
           * `selectedNodeId` 上,也就是退格键要求的同一个前提。
           *
           * 这也和这个仓库对破坏性操作的既有立场一致 —— `recycle-bin` 的永久
           * 硬删除刚从一个手搓弹层换成 `ConfirmDialog`,理由是「删除既少见又后果
           * 重大,不该和日常操作分享同一份权重」。一个没写在任何地方的单键删除,
           * 比那个还轻。 */
          deleteKeyCode={null}
          /* Fits ONCE, on init — that is all this prop has ever done, and
             before branches existed it was all that was needed. `autoLayout`
             owns every fit after this one. */
          fitView
          /* The floating bar (top right) and the zoom bar (bottom right) sit on
             the pane; the fit keeps 64 px clear above and below so neither
             covers a card — a panel over a card takes its clicks (see the
             palette hint note above). */
          fitViewOptions={FIT_OPTIONS}
          /* 0.25, not xyflow's default 0.5: at 0.5 the ten-court preset cannot
             be fitted (the fit clamps and centres it, top and bottom cards cut
             off) — and with the floating bar now on the pane, the cut-off top
             card sat under the bar. 0.25 lets the fit really fit. */
          minZoom={0.25}
          /* ── colorMode="dark" IS NOT A THEME CHOICE ─────────────────────
           *
           * xyflow puts its colorMode on the root as a CLASS, default `light`,
           * and `app/globals.css` scopes the paper palette to `.light` — any
           * `.light`, not only <html>. So the default re-scoped every token
           * inside the canvas to the light theme: in the dark app the cards
           * were paper-coloured and the block-colour edges were ink on a dark
           * pane, next to invisible. `dark` matches no token block, so the
           * canvas inherits whichever theme <html> carries. xyflow's own
           * `.dark` defaults are overridden below where they would show. */
          colorMode="dark"
          style={{ "--xy-background-color": "oklch(var(--color-canvas))" } as CSSProperties}
          className="bg-[oklch(var(--color-canvas))]"
          defaultEdgeOptions={{
            ...edgeArrow(),
          }}
        >
          {/* 20 px dot grid in the line colour (v4 第十四批 `--line2`). */}
          <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="oklch(var(--color-line))" />
        </ReactFlow>

        {/* Floating card, top right (用户 10-02: these three left the toolbar): 36-high buttons in a radius-6
            card on the raised shadow; 删除所选 in the warning colour, greyed while nothing is selected.
            Plain DOM over the pane, not an xyflow <Panel>, so the jest stubs that replace <ReactFlow> still
            render it. */}
        <div className="absolute top-3 right-3 z-10 flex items-center gap-1 p-1 rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] shadow-raised">
          <Button type="button" size="md" variant="ghost" onClick={() => addNode()}>
            ＋ {t("workflow.editor.add_node")}
          </Button>
          <Button type="button" size="md" variant="ghost" onClick={autoLayout} disabled={nodes.length === 0}>
            {t("workflow.editor.auto_layout")}
          </Button>
          {/* Status, not a spinner. `layoutNodes` is synchronous and finished
              before this appears; the 450ms is travel. `role="status"` so the
              change is announced once rather than polled, and it renders
              nothing at all when still. The bar is absolutely positioned, so
              the word arriving cannot resize the canvas mid-travel — the
              defect that once moved every card 4px (workflow-auto-layout-motion
              caught it when this sat in the toolbar row). */}
          <span role="status" aria-live="polite" className="whitespace-nowrap text-xs text-[oklch(var(--color-ink-muted))] empty:hidden">
            {relayouting ? t("workflow.editor.relayouting") : ""}
          </span>
          {/* 结果播报,视觉隐藏:可见的那个只说「正在重排」,这一个只说结果,
              两条分支(动画 / 减少动效)都设它。 */}
          <span role="status" aria-live="polite" className="sr-only">
            {layoutDone}
          </span>
          <Button type="button" size="md" variant="warning" onClick={deleteSelectedNode} disabled={!selectedNodeId}>
            {t("workflow.editor.delete_selected")}
          </Button>
        </div>

        {/* Zoom, bottom right (v4 第十四批): one 36-high bar — − / 100% (56 wide, back to 100%) / ＋ / ⤢,
            each cell 36 × 36, 44 on touch. */}
        <div className="absolute bottom-3 right-3 z-10 flex h-9 pointer-coarse:h-11 overflow-hidden rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] shadow-raised font-mono text-xs text-[oklch(var(--color-ink))]">
          <button type="button" aria-label={t("workflow.editor.zoom.out")} onClick={() => void flowRef.current?.zoomOut()} className={ZOOM_BUTTON}>
            −
          </button>
          <button type="button" aria-label={t("workflow.editor.zoom.reset")} onClick={() => void flowRef.current?.zoomTo(1)} className={`${ZOOM_BUTTON} w-14 pointer-coarse:w-14`}>
            {Math.round(zoom * 100)}%
          </button>
          <button type="button" aria-label={t("workflow.editor.zoom.in")} onClick={() => void flowRef.current?.zoomIn()} className={ZOOM_BUTTON}>
            ＋
          </button>
          <button type="button" aria-label={t("workflow.editor.zoom.fit")} onClick={() => void flowRef.current?.fitView(FIT_OPTIONS)} className={ZOOM_BUTTON}>
            ⤢
          </button>
        </div>
      </div>
      {inspector}
      </div>
      <ConfirmDialog
        isOpen={replaces !== null}
        title={t("workflow.editor.replace_title")}
        message={(replaces ?? [])
          .map((r) =>
            t(r.id === null ? "workflow.editor.replace_built_in" : "workflow.editor.replace_template", {
              name: locale === "zh-Hans" ? r.name : r.name_en || r.name,
            })
          )
          .join(" ")}
        confirmText={t("workflow.editor.replace_confirm")}
        variant="warning"
        confirmLoading={publishMutation.isPending}
        onConfirm={() => publishMutation.mutate({ data: templatePayload(), confirm: true })}
        onCancel={() => setReplaces(null)}
      />
    </div>
  );
}
