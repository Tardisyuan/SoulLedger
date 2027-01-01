"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { useI18n } from "@/src/contexts/I18nContext";
import { useTheme } from "@/src/contexts/ThemeContext";
import { useWideViewport } from "@/src/hooks/useWideViewport";
import { cn } from "@/lib/utils";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { Meter } from "@/src/components/ui/Meter";
import {
  applyBranches,
  applyView,
  bboxOf,
  clampView,
  freeLabels,
  labelFills,
  labelLines,
  loadSvg,
  mapSkinOf,
  mapStates,
  mapUrl,
  markYouAreHere,
  nodesOf,
  passagesOf,
  paintStates,
  parseMapSvg,
  readPalette,
  stationNameKeys,
  viewBoxOf,
  worldStates,
  zoomAt,
  type MapState,
  type MapStates,
  type MapView,
  type MapVisit,
} from "@/src/lib/underworldMap";
import {
  HERO_NODES,
  addGrid,
  addHeroes,
  addScanRing,
  anchorLabelsInside,
  staggerCrowdedNames,
  applyCamera,
  cameraCentre,
  heatByNode,
  heroUrl,
  loadOf,
  markLoads,
  minLabelFont,
  moveGroupLabelsOffHeroes,
  narrowCamera,
  nodeLoads,
  paintLight,
  panCamera,
  routeExtent,
  stationPoint,
  type StationLoad,
} from "@/src/lib/underworldMapLayers";
import { Locate, Maximize2, Pause } from "lucide-react";

/**
 * 冥界地图(规范 v4 第七批 S07,Design 第八批的四张 SVG):挂在 /realms(世界图,全部点亮)与灵魂详情
 * 「走到了哪一步」(这个灵魂的行程)。纯 DOM 的部分在 `src/lib/underworldMap.ts`。
 *
 * - 全景 / 拖动平移 / 双击放大 / − 100% ＋(`workflow.editor.zoom.*`,同工作流画布的四个钮)。缩放只缩路线,字号不变。
 * - 键盘:缩放钮那一组(role="toolbar")里方向键平移、+ / − 缩放、0 全景;站名清单(读屏的文字替代)每一站是一个按钮,
 *   按下把图移到那一站并标出来。清单平时视觉隐藏,Tab 进去时显出来。
 * - 支线(十八层地狱、莲花台)默认收起,`map.branches_hidden` 点开;灵魂就在支线上时只画那一条(`map.branch_only`)。
 * - 一生回放(`map.replay.*`):按到达先后一站一站点亮,卡片写「{日期} · 到达{站}」;点卡片或「停止回放」回到现在。
 * - 深浅主题各一份图(`useTheme`)。图载不到(jsdom 没有 fetch、网络错)就整块不画 —— 行程条与树表照样在。
 * - 光与动、图上的数(2026-11-08,`src/lib/underworldMapLayers.ts`):走过的线加柔光与流光,当前处是扫描环,图下网格与刻度;
 *   世界图给了 `loads` 就每站写「在押/容量」,热度定柔光强弱与流光快慢。减少动态效果时流光不画、扫描弧停住(globals.css)。
 * - 主角节点(Design 第十六批 §1,`public/v4/maps/nodes/`):每个文明 3–4 站换成一张小建筑线描,状态随节点的 data-state;
 *   点列站不替换,挂在点列左边。分组名压到主角节点时挪到它与读数胶囊的右边。
 * - 窄屏(容器窄于 640px、且字在屏上会小于 11px;桌面一律全景):默认镜头 1.25 倍、当前站在横向六成处(没有灵魂就是起点),拖动移镜头;
 *   「全景」看整张,「近处」回来。缩放钮 44 见方,竖排在右上 —— 在图框里、画面之外自成一列(2026-11-08):
 *   此前叠在画面上,全景时盖住最右一站与它的读数,393 宽时那一列比全景的图还高、压到下面「支线」一行。
 *   现在画面只占那一列左边的宽,全景、镜头、拖到头都不会有东西藏在钮下面;图框至少和那一列一样高。
 * - 点 / 悬停一站出一张小卡(236 宽;窄屏贴在视窗底部,层级是抽屉那一档 —— 演示导览的面板是 Toast 一档、也贴在底部,
 *   刚点出来的卡要在它上面;卡的底边让出导览面板的高度 `--demo-tour-h`(`demo/DemoTour.tsx` 写在 :root 上,演示之外没有,
 *   于是是 0),两者都不挡对方的按钮):站名、(灵魂的行程)状态与到达日期、(世界图)在押 / 容量与进度条,
 *   和第十六批稿子里那行「今日进 · 出 · 平均停留」(`GET /realms/occupancy/` 的 `arrived_today` / `left_today` /
 *   `avg_stay_days`,2026-11-08 加;平均停留是此刻在押者已待的天数)。缺的数写「未记录」。键盘:站名清单的按钮同样打开它,Esc 关。
 *
 * 站名:中文用图里 Design 写的字(就是定稿措辞);其他语言按 id 取语言包(地府站码 → `souls.diyu_station.*`,
 * 界域码 → `realms.names.*`,小写节点 → `map.*`),取不到才退回图里的中文。
 */


/** 图里不属于任何一站的说明字(按 Design 的中文认)。 */
const FREE_KEYS: Record<string, string> = {
  "赴冥 · 十三站之一至十": "map.diyu.road_down",
  "酆都城之内 · 十殿": "map.diyu.inside_fengdu",
  奈河: "map.diyu.nai_river",
  官员挪站: "map.diyu.moved_by_officer",
  "向上 · 涤罪": "map.europe.upward",
  "向下 · 按罪下沉": "map.europe.downward",
  岸边百年: "map.greece.wait_on_bank",
  直达天国: "map.europe.straight_to_heaven",
  通过: "judgment.verdicts.passed",
  不通过: "crossJudgments.end_fail",
};
/** 说明行不随进度的那几站。 */
// 三判官坐在岔路口的草地上,不是另一站(第三十四批,《高尔吉亚》524a):草地标签下一行小字。
const STATIC_DETAIL: Record<string, string> = { EG_ANNIHILATION: "map.egypt.second_death_note", GR_PLATO_MEADOW: "map.greece.three_judges" };

const STATE_KEY: Record<MapState, string> = {
  walked: "realms.topology.state_travelled",
  current: "realms.topology.state_current",
  ahead: "realms.topology.state_pending",
};

const ZOOM_STEP = 1.25;
const PAN_STEP = 40;
const REPLAY_MS = 1200;
const BUTTON =
  "inline-flex size-11 items-center justify-center border-t first:border-t-0 border-[oklch(var(--color-line-strong))] font-mono text-md hover:bg-[oklch(var(--color-surface-2))]";

/** 小卡上进 / 出的一个数;接口没给是「未记录」,不写 0。 */
function FlowFigure({ value }: { value: number | null }) {
  return value === null ? <MissingValue kind="unrecorded" /> : <span className="font-mono text-[oklch(var(--color-ink))]">{value}</span>;
}

export interface MapArrival {
  /** 图上的节点或子格 id。 */
  id: string;
  /** 到达时间(ISO);没有记录是 null —— 回放照样停在这一站,卡片只写站名。 */
  at: string | null;
}

export function UnderworldMap({
  civilization,
  visits,
  arrivals = [],
  label,
  currentDetail,
  loads,
  className,
  compact = false,
}: {
  /**
   * 缩略图(概览):只有图 —— 没有缩放钮、小卡、悬停、拖动、支线一行和站名清单,永远是全景。
   * 整块是一张 role="img" 的图,点哪里由调用方包一层链接决定。
   */
  compact?: boolean;
  /** 世界图:界域码 → 在押 / 容量(/realms 取到的 occupancy)。不给就不写读数,流光一律中等。调用方要 memo。 */
  loads?: ReadonlyMap<string, StationLoad>;
  civilization: string;
  /** 外框(边距、分隔线):图载不到时整块连同外框都不画。 */
  className?: string;
  /** 这个灵魂的行程;不给就是世界图(全部点亮、没有「你在这里」)。 */
  visits?: readonly MapVisit[];
  /** 一生回放的站序(按到达先后);空就不出回放钮。 */
  arrivals?: readonly MapArrival[];
  /** 读屏给整张图的名字(文明名)。 */
  label: string;
  /** 当前那一站的说明行(希腊千年格的「第 n 年」);不给就用当前子格的名字。回放时不用。 */
  currentDetail?: string | null;
}) {
  const { t, locale, formatDate } = useI18n();
  const { theme } = useTheme();
  const skin = mapSkinOf(civilization);
  const url = skin ? mapUrl(skin, theme) : null;
  const [template, setTemplate] = useState<SVGSVGElement | null>(null);
  const [view, setView] = useState<MapView>({ k: 1, x: 0, y: 0 });
  const [branchesHidden, setBranchesHidden] = useState(true);
  // 流光与扫描弧无限循环,给一个停的入口(WCAG 2.2.2;审计 2026-11-26 B8)。
  const [motionPaused, setMotionPaused] = useState(false);
  const [replayAt, setReplayAt] = useState<number | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const live = useRef<SVGSVGElement | null>(null);
  const drag = useRef<{ x: number; y: number; view: MapView; camX: number | null; node: string | null } | null>(null);
  const [width, setWidth] = useState(0);
  /** Tailwind 的 md(768):以上缩放钮竖排在画面右边,以下横排在画面上方 —— `aria-orientation` 跟着说。 */
  const toolsVertical = useWideViewport(768);
  const [wholeMap, setWholeMap] = useState(false);
  /** 镜头被拖过 / 移到某站后的左边位置;null = 跟着当前站。 */
  const [camX, setCamX] = useState<number | null>(null);
  const [heroes, setHeroes] = useState<ReadonlyMap<string, Element>>(new Map());
  const [card, setCard] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);

  useEffect(() => {
    if (!url || typeof fetch !== "function") return;
    let alive = true;
    loadSvg(url).then(
      (text) => alive && setTemplate(parseMapSvg(text)),
      () => alive && setTemplate(null),
    );
    return () => {
      alive = false;
    };
  }, [url]);

  // 主角节点:这个文明的三四份,载不到的那份就不换(节点照原图画)。
  useEffect(() => {
    if (!skin || typeof fetch !== "function") return;
    let alive = true;
    const entries = Object.entries(HERO_NODES[skin]);
    Promise.all(entries.map(([, name]) => loadSvg(heroUrl(name)).then(parseMapSvg, () => null))).then((parsed) => {
      if (!alive) return;
      const out = new Map<string, Element>();
      parsed.forEach((svg, i) => svg && out.set(entries[i][0], svg));
      setHeroes(out);
    });
    return () => {
      alive = false;
    };
  }, [skin]);

  const known = useCallback((key: string) => {
    const v = t(key);
    return v === key ? null : v;
  }, [t]);
  // String():不少测试把 useI18n 整个 mock 掉、不给 locale;图在那里画不出来,但这一行照样会跑。
  const zh = String(locale).startsWith("zh");
  /** 一站的名字:中文取图里的字,别的语言取语言包。 */
  const nameOf = useCallback(
    (id: string): string | null => {
      const baked = template ? labelLines(template, id).name?.textContent?.trim() || null : null;
      const fromPack = stationNameKeys(id).map(known).find(Boolean) ?? null;
      return zh ? baked ?? fromPack : fromPack ?? baked;
    },
    [template, known, zh],
  );

  const shownVisits = useMemo<readonly MapVisit[] | undefined>(() => {
    if (replayAt === null || !visits) return visits;
    return arrivals.slice(0, replayAt + 1).map((a, i) => ({ id: a.id, current: i === replayAt }));
  }, [visits, arrivals, replayAt]);

  const states = useMemo<MapStates | null>(() => {
    if (!template) return null;
    return shownVisits ? mapStates(template, shownVisits) : worldStates(template);
  }, [template, shownVisits]);

  const [branchInfo, setBranchInfo] = useState({ hiddenCount: 0, onlyCurrent: false });
  const cur = states?.current ?? null;
  const here = cur ? (cur.cell && nameOf(cur.cell)) || nameOf(cur.node) : null;
  /** 读屏念整张图:文明名,有灵魂时加「你现在在这里 · 站名」。写在 SVG 的 role="img" 上。 */
  const summary = visits && here ? `${label} · ${t("map.soul.here")} · ${here}` : label;

  const box = template ? viewBoxOf(template) : { width: 1120, height: 400 };
  const stationLoads = useMemo(() => (template && loads && !visits ? nodeLoads(template, loads) : null), [template, loads, visits]);
  const heat = useMemo(() => (stationLoads ? heatByNode(stationLoads) : null), [stationLoads]);
  // 窄屏镜头:默认对着当前站(世界图对着第一站);拖动改 camX;「全景」关掉镜头。容器够宽时 narrowCamera 是 null。
  const firstNode = template ? nodesOf(template)[0]?.id ?? null : null;
  const home = template ? stationPoint(template, cur ? cur.cell ?? cur.node : firstNode ?? "") : null;
  const fontUnits = template ? minLabelFont(template) : 12;
  // 镜头的高:画出来的路线与字的竖向范围(埃及的路只在中间一条,整图高的镜头是一大片空网格)。
  const extent = useMemo(() => (template ? routeExtent(template) : null), [template]);
  const homeCamera = template ? narrowCamera(box, home, width, fontUnits, extent) : null;
  const localCamera = homeCamera && camX !== null ? panCamera(homeCamera, camX - homeCamera.x, box) : homeCamera;
  const camera = wholeMap || compact ? null : localCamera;
  const cameraKey = camera ? `${camera.x} ${camera.y} ${camera.w} ${camera.h}` : "";

  // 量宽要在第一次绘制之前(layout effect):用 useEffect 时第一帧按宽 0 画,窄屏先闪一下缩小的全景才换成近处。
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [template]);

  // 每次状态变了:从模板克隆一份,画状态、支线、字,再插进来。拖动只改 transform,不重画。
  useEffect(() => {
    const el = host.current;
    if (!el || !template || !states) return;
    const svg = template.cloneNode(true) as SVGSVGElement;
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", summary);
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.setAttribute("data-mode", visits ? "soul" : "world");
    el.replaceChildren(svg);
    live.current = svg;
    const palette = readPalette(template);
    if (palette) paintStates(svg, states, palette);
    paintLight(svg, heat);
    const heroBoxes = addHeroes(svg, heroes);
    addScanRing(svg);
    addGrid(svg);
    const fills = labelFills(template);
    for (const node of [...nodesOf(svg), ...passagesOf(svg)]) {
      const { name, details } = labelLines(svg, node.id);
      const shown = nameOf(node.id);
      if (name && shown) name.textContent = shown;
      if (name && fills) name.setAttribute("fill", fills[states.nodes.get(node.id) ?? "ahead"]);
      // 说明行在样例里是样例的进度(「第五殿 · 阎罗」「第三百年」):换成当前子格的名字,没有就空着。
      const cell = cur && cur.node === node.id ? cur.cell : null;
      const ownDetail = cur && cur.node === node.id && replayAt === null ? currentDetail : null;
      const detail = ownDetail || (cell && nameOf(cell)) || (STATIC_DETAIL[node.id] ? known(STATIC_DETAIL[node.id]) : null);
      details.forEach((line, i) => (line.textContent = i === 0 && detail ? detail : ""));
    }
    if (!zh) {
      for (const line of freeLabels(svg)) {
        const key = FREE_KEYS[line.textContent?.trim() ?? ""];
        const shown = key ? known(key) : null;
        if (shown) line.textContent = shown;
      }
    }
    const badgeBoxes = stationLoads ? markLoads(svg, stationLoads) : new Map();
    moveGroupLabelsOffHeroes(svg, heroBoxes, badgeBoxes);
    // 出了图边的字往里收,近处与全景都一样(`anchorLabelsInside`):桌面全景的图框就是 viewBox,
    // 英文「Earth God's Temple」「Embalming · seventy days」「Field of Reeds (Aaru)」原样画会被图边切掉一截。
    anchorLabelsInside(svg, box.width);
    staggerCrowdedNames(svg);
    markYouAreHere(svg, states, visits ? t("map.soul.here") : null);
    setBranchInfo(applyBranches(svg, branchesHidden, states.current?.node ?? null));
    if (focused) svg.querySelector(`[id="${focused}"]`)?.setAttribute("data-focused", "");
    applyView(svg, view);
    applyCamera(svg, camera, box);
    // view / camera 不在依赖里:平移由下面两个 effect 单独处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template, states, cur, branchesHidden, nameOf, known, zh, visits, t, focused, summary, currentDetail, replayAt, heat, stationLoads, heroes]);

  useEffect(() => {
    if (live.current) applyView(live.current, view);
  }, [view]);

  useEffect(() => {
    if (live.current) applyCamera(live.current, camera, box);
    // cameraKey 是 camera 的值;camera 本身每次渲染都是新对象。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraKey, box.width, box.height]);

  // 小卡开着时 Esc 关掉(焦点在哪都一样:站名清单、卡上的关闭钮、缩放钮)。
  useEffect(() => {
    if (!card) return;
    const onKey = (e: globalThis.KeyboardEvent) => e.key === "Escape" && setCard(null);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [card]);

  // 回放:一站一站往前走,走到头停在现在。
  useEffect(() => {
    if (replayAt === null) return;
    const timer = setTimeout(() => setReplayAt((i) => (i === null || i + 1 >= arrivals.length ? null : i + 1)), REPLAY_MS);
    return () => clearTimeout(timer);
  }, [replayAt, arrivals.length]);

  // 缩放的中心:有镜头时是镜头中心,否则是整图中心。
  const middle = camera ? cameraCentre(camera) : { x: box.width / 2, y: box.height / 2 };
  const zoomBy = (factor: number) => setView((v) => zoomAt(v, v.k * factor, middle.x, middle.y, box));
  const fit = () => {
    setView({ k: 1, x: 0, y: 0 });
    setWholeMap(true);
    setCamX(null);
  };
  const closeUp = () => {
    setWholeMap(false);
    setCamX(null);
  };
  const unitsPerPx = () => (camera ? camera.w : box.width) / Math.max(1, host.current?.clientWidth ?? box.width);
  /** 镜头的左边移到 x(夹在图内,拖过头再拖回来不会卡住)。 */
  const moveCamera = (from: number, dx: number) => {
    if (camera) setCamX(panCamera({ ...camera, x: from }, dx, box).x);
  };
  const nodeAt = (target: EventTarget | null) => (target instanceof Element ? target.closest("g.node[id]")?.id ?? null : null);
  const openCard = (id: string) => {
    setCard(id);
    setFocused(id);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, view, camX: camera ? camera.x : null, node: nodeAt(e.target) };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.currentTarget.setAttribute("data-dragging", "");
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) {
      const id = nodeAt(e.target);
      if (id !== hover) setHover(id);
      return;
    }
    const u = unitsPerPx();
    const dx = (e.clientX - start.x) * u;
    const dy = (e.clientY - start.y) * u;
    if (start.camX !== null) moveCamera(start.camX, -dx);
    else setView(clampView({ ...start.view, x: start.view.x + dx, y: start.view.y + dy }, box));
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = null;
    e.currentTarget.removeAttribute("data-dragging");
  };
  /** 按下又抬起、几乎没动 = 点了一站:打开它的卡。 */
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start?.node && Math.abs(e.clientX - start.x) + Math.abs(e.clientY - start.y) < 6) openCard(start.node);
    endDrag(e);
  };
  const onDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const u = unitsPerPx();
    const x0 = camera?.x ?? 0;
    const y0 = camera?.y ?? 0;
    setView((v) => zoomAt(v, v.k * 1.5, x0 + (e.clientX - rect.left) * u, y0 + (e.clientY - rect.top) * u, box));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const pan = (dx: number, dy: number) =>
      camera && dx
        ? moveCamera(camera.x, -dx)
        : setView((v) => clampView({ ...v, x: v.x + dx, y: v.y + dy }, box));
    const keys: Record<string, () => void> = {
      ArrowLeft: () => pan(PAN_STEP, 0),
      ArrowRight: () => pan(-PAN_STEP, 0),
      ArrowUp: () => pan(0, PAN_STEP),
      ArrowDown: () => pan(0, -PAN_STEP),
      "+": () => zoomBy(ZOOM_STEP),
      "=": () => zoomBy(ZOOM_STEP),
      "-": () => zoomBy(1 / ZOOM_STEP),
      "0": fit,
    };
    const run = keys[e.key];
    if (!run) return;
    e.preventDefault();
    run();
  };
  /**
   * 站名清单里按下一站:打开它的卡,把那一站移到图中间并标出来 —— 有镜头时移镜头,
   * 否则放大到至少 2 倍。
   */
  const focusStation = (id: string) => {
    openCard(id);
    if (camera) {
      const p = template ? stationPoint(template, id) : null;
      const aim = p ? narrowCamera(box, { x: view.x + p.x * view.k, y: view.y + p.y * view.k }, width, fontUnits, extent) : null;
      if (aim) setCamX(aim.x);
      return;
    }
    const node = live.current?.querySelector(`[id="${id}"]`);
    const b = node ? bboxOf(node) : null;
    if (!b) return;
    const k = Math.max(view.k, 2);
    setView(clampView({ k, x: box.width / 2 - (b.x + b.width / 2) * k, y: box.height / 2 - (b.y + b.height / 2) * k }, box));
  };

  if (!skin || !template || !states) return null;

  if (compact) {
    return (
      <figure data-testid="underworld-map" data-map={skin} data-compact="" className={cn("v4-map m-0 min-w-0", className)}>
        <div ref={host} className="v4-map-viewport pointer-events-none flex min-w-0 flex-col justify-center" />
      </figure>
    );
  }

  // 清单只写站名;站码(节点 id)只当 React key 和聚焦的目标,不进文字。没有名字的站不列。
  const stations: { key: string; name: string; state: MapState }[] = [];
  const offRoad = (id: string, state: MapState) => state === "ahead" && !!states.reachable && !states.reachable.has(id);
  const stateText = (id: string, state: MapState) => t(offRoad(id, state) ? "realms.topology.state_off_road" : STATE_KEY[state]);
  for (const node of nodesOf(template)) {
    if (node.classList.contains("branch") && branchesHidden && cur?.node !== node.id) continue;
    const name = nameOf(node.id);
    const state: MapState = states.nodes.get(node.id) || "ahead";
    if (name) stations.push({ key: node.id, name, state });
  }
  const behind = stations.filter((s) => s.state === "walked").length;
  const ahead = stations.filter((s) => s.state === "ahead" && !offRoad(s.key, s.state)).length;
  const step = replayAt !== null ? arrivals[replayAt] : null;
  // 回放卡只写站名(没有名字就空着),不写站码。
  const stepStation = step ? nameOf(step.id) || "" : "";

  // 一站的小卡(点住的优先,其次悬停)。只写接口给了的:站名;灵魂的行程加状态与最近一次到达;世界图加在押 / 容量。
  const cardId = card ?? hover;
  const cardName = cardId ? nameOf(cardId) : null;
  const cardLoad = cardId ? stationLoads?.get(cardId) : undefined;
  const cardLevel = cardLoad ? loadOf(cardLoad.held, cardLoad.capacity) : null;
  const cardArrived = cardId
    ? [...arrivals].reverse().find((a) => a.at && template.querySelector(`[id="${a.id}"]`)?.closest("g.node[id]")?.id === cardId)?.at ?? null
    : null;
  const cardState = cardId && visits ? states.nodes.get(cardId) ?? "ahead" : null;

  return (
    <figure
      data-testid="underworld-map"
      data-map={skin}
      data-camera={camera ? "close" : "whole"}
      data-paused={motionPaused || undefined}
      className={cn("v4-map m-0 min-w-0 space-y-2", className)}
    >
      <div className="flex flex-wrap items-center gap-2">
        {visits && here && (
          <p data-testid="underworld-map-here" className="m-0 text-sm text-[oklch(var(--color-ink))]">
            {t("map.soul.here")} · <span className="font-semibold">{here}</span>
            <span className="ml-2 text-xs text-[oklch(var(--color-ink-muted))]">
              {t("map.soul.behind", { n: String(behind) })} · {t("map.soul.ahead", { n: String(ahead) })}
            </span>
          </p>
        )}
        {visits && arrivals.length > 0 && (
          <button
            type="button"
            data-testid="underworld-map-replay"
            onClick={() => setReplayAt(replayAt === null ? 0 : null)}
            className="inline-flex h-9 pointer-coarse:h-11 items-center rounded-control border border-[oklch(var(--color-line-strong))] px-3 text-sm text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]"
          >
            <span aria-hidden="true" className="mr-1">{replayAt === null ? "▸" : "■"}</span>
            {t(replayAt === null ? "map.replay.start" : "map.replay.stop")}
          </button>
        )}
        <span className="flex-1" />
        <span className="max-md:hidden text-xs text-[oklch(var(--color-ink-muted))]">{t("map.drag_hint")}</span>
      </div>

      {/* 图框:画面(host)与缩放钮各占一列,钮不压在画面上;框高取两者较高的,全景的矮图在框里竖直居中。
          窄于 md 时钮横排在画面上方(2026-11-14):竖排那一列吃掉 393 宽画面的六分之一,近处的站名(埃及「杜阿特入口」)就切在钮边上。 */}
      <div className="relative flex max-md:flex-col overflow-hidden rounded-panel border border-[oklch(var(--color-line))]">
        <div
          ref={host}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={endDrag}
          onPointerLeave={() => setHover(null)}
          onDoubleClick={onDoubleClick}
          className="v4-map-viewport flex min-w-0 flex-1 flex-col justify-center"
        />
        {/* 缩放钮(第十六批 §1.4):44 见方,竖排在图框右上,画面右边自成一列(不叠在画面上);窄屏横排在画面上方右侧。键盘:焦点在这一组钮上时,方向键平移、+ / − 缩放、0 全景
            (图框本身不可聚焦 —— 它只是一张图)。 */}
        <div
          role="toolbar"
          aria-orientation={toolsVertical ? "vertical" : "horizontal"}
          aria-label={t("map.drag_hint")}
          onKeyDown={onKeyDown}
          className="m-2 max-md:mb-0 flex shrink-0 flex-col max-md:flex-row self-start max-md:self-end max-md:order-first border border-[oklch(var(--color-line-strong))] bg-[oklch(var(--color-surface-1))] text-[oklch(var(--color-ink))]"
        >
          <button type="button" aria-label={t("workflow.editor.zoom.in")} onClick={() => zoomBy(ZOOM_STEP)} className={BUTTON}>＋</button>
          <button type="button" aria-label={t("workflow.editor.zoom.out")} onClick={() => zoomBy(1 / ZOOM_STEP)} className={BUTTON}>−</button>
          <button type="button" aria-label={t("map.fit")} title={t("map.fit")} onClick={fit} aria-pressed={localCamera ? !camera : undefined} className={BUTTON}>
            <Maximize2 aria-hidden="true" className="size-4" />
          </button>
          {localCamera && (
            <button
              type="button"
              data-testid="underworld-map-close-up"
              aria-label={t("map.close_up")}
              title={t("map.close_up")}
              onClick={closeUp}
              aria-pressed={!!camera}
              className={BUTTON}
            >
              <Locate aria-hidden="true" className="size-4" />
            </button>
          )}
          <button
            type="button"
            data-testid="underworld-map-pause"
            aria-label={t("map.pause_motion")}
            title={t("map.pause_motion")}
            onClick={() => setMotionPaused((p) => !p)}
            aria-pressed={motionPaused}
            className={BUTTON}
          >
            <Pause aria-hidden="true" className="size-4" />
          </button>
        </div>
        {cardId && cardName && (
          <div
            data-testid="underworld-map-station-card"
            data-station={cardId}
            className="z-filters w-[236px] border max-md:fixed max-md:z-drawer max-md:inset-x-4 max-md:bottom-[calc(var(--demo-tour-h,0px)+1rem)] max-md:w-auto md:absolute md:bottom-3 md:right-16 border-[oklch(var(--color-line-strong))] bg-[oklch(var(--color-surface-1))] px-3 py-2 shadow-overlay"
          >
            <div className="flex items-start gap-2">
              <p aria-live="polite" className="m-0 flex-1 font-title text-md text-[oklch(var(--color-ink))]">{cardName}</p>
              {card && (
                <button
                  type="button"
                  aria-label={t("common.close")}
                  onClick={() => setCard(null)}
                  className="-mr-1 inline-flex size-8 items-center justify-center text-[oklch(var(--color-ink-muted))] hover:text-[oklch(var(--color-ink))]"
                >
                  <span aria-hidden="true">×</span>
                </button>
              )}
            </div>
            <div className="mt-1 space-y-1 text-xs text-[oklch(var(--color-ink-muted))]">
              {cardState && cardId && <p className="m-0">{stateText(cardId, cardState)}</p>}
              {cardArrived && <p className="m-0">{t("map.card.arrived", { date: formatDate(cardArrived) })}</p>}
              {cardLoad && (
                <>
                  <p className="m-0 flex items-baseline gap-2">
                    <span data-load={cardLevel ?? undefined} className="font-mono text-[oklch(var(--color-ink-muted))]">
                      <span className="text-xl text-[oklch(var(--color-ink))]">{cardLoad.held}</span>
                      {cardLoad.uncapped ? null : <> / {cardLoad.capacity ?? <MissingValue kind="unrecorded" />}</>}
                    </span>
                    <span className="ml-auto">{t("realms.table.col_held")}</span>
                  </p>
                  {cardLoad.capacity ? (
                    <span aria-hidden="true" className="relative block h-1 bg-[oklch(var(--color-line))]">
                      <span
                        className="absolute inset-y-0 left-0 bg-[oklch(var(--map-metal))]"
                        style={{ width: `${Math.min(100, (cardLoad.held / cardLoad.capacity) * 100)}%` }}
                      />
                    </span>
                  ) : null}
                  {cardLoad.flow && (
                    <p data-testid="underworld-map-station-flow" className="m-0">
                      {t("map.card.today_in")} <FlowFigure value={cardLoad.flow.arrived} /> · {t("map.card.today_out")}{" "}
                      <FlowFigure value={cardLoad.flow.left} /> · {t("map.card.avg_stay")}{" "}
                      {cardLoad.flow.avgDays === null ? (
                        <MissingValue kind="unrecorded" />
                      ) : (
                        <span className="font-mono text-[oklch(var(--color-ink))]">{t("overview.days", { n: String(cardLoad.flow.avgDays) })}</span>
                      )}
                    </p>
                  )}
                  {cardLevel === "full" && <p className="m-0">■ {t("realms.table.full")}</p>}
                  {cardLevel === "near" && <p className="m-0">◐ {t("realms.table.near")}</p>}
                </>
              )}
              {cardLoad?.capacity === null && (
                <p className="m-0">{t(cardLoad.uncapped ? "realms.table.no_capacity" : "realms.table.capacity_unrecorded")}</p>
              )}
            </div>
          </div>
        )}
        {step && (
          <button
            type="button"
            data-testid="underworld-map-replay-card"
            onClick={() => setReplayAt(null)}
            className="absolute bottom-3 left-3 right-3 max-w-xs rounded-panel border border-[oklch(var(--color-line-strong))] bg-[oklch(var(--color-surface-1))] px-4 py-3 text-left shadow-overlay"
          >
            <span aria-live="polite" className="block font-title text-md text-[oklch(var(--color-ink))]">
              {step.at ? t("soulmap.replay_line", { date: formatDate(step.at), station: stepStation }) : stepStation}
            </span>
            <span className="mt-2 flex items-center gap-3 text-xs text-[oklch(var(--color-ink-muted))]">
              <span className="font-mono">{t("soulmap.replay_progress", { n: String(replayAt! + 1), total: String(arrivals.length) })}</span>
              {/* 回放条是播放控件:进度墨 70%(Meter,第四十七批 10)。图上「已走过」那段行程线仍是文明色(行程脊)。 */}
              <Meter className="h-1 w-16" ratio={(replayAt! + 1) / arrivals.length} />
              <span>{t("map.replay.skip")}</span>
            </span>
          </button>
        )}
      </div>

      {(branchInfo.hiddenCount > 0 || branchInfo.onlyCurrent) && (
        <p className="m-0 flex flex-wrap gap-3 text-xs text-[oklch(var(--color-ink-muted))]">
          {branchInfo.onlyCurrent && <span data-testid="underworld-map-branch-only">{t("map.branch_only")}</span>}
          {branchInfo.hiddenCount > 0 && (
            <button type="button" data-testid="underworld-map-branches" onClick={() => setBranchesHidden(false)} className="tap underline decoration-dotted underline-offset-4">
              {t("map.branches_hidden", { n: String(branchInfo.hiddenCount) })}
            </button>
          )}
        </p>
      )}

      {/* 文字替代:读屏念出每一站与它的状态;按钮把图移到那一站。平时视觉隐藏,键盘进来时显出来。 */}
      <figcaption className="sr-only focus-within:not-sr-only">
        <ol aria-label={label} className="m-0 flex list-none flex-wrap gap-1 p-0">
          {stations.map((s) => (
            <li key={s.key}>
              <button
                type="button"
                aria-current={s.state === "current" ? "step" : undefined}
                onClick={() => focusStation(s.key)}
                className={cn(
                  "inline-flex h-8 items-center rounded-control border border-[oklch(var(--color-line))] px-2 text-xs",
                  s.state === "current" ? "font-semibold text-[oklch(var(--color-ink))]" : "text-[oklch(var(--color-ink-muted))]",
                )}
              >
                {s.name} · {stateText(s.key, s.state)}
              </button>
            </li>
          ))}
        </ol>
      </figcaption>
    </figure>
  );
}
