/**
 * Pure row-building helpers for SoulLifecycleTimeline (Stage 3 "soul
 * lifecycle" design doc). Kept dependency-free from React so the row
 * construction/sorting/grouping logic can be unit-tested directly.
 *
 * Domain transition markers (birth/death/judgment/disposition/reincarnation)
 * are built from the already-fetched structured records (Judgment,
 * Disposition, Reincarnation, Soul dates) rather than reconstructed from raw
 * SoulEvent payloads — those objects carry richer, more reliable fields
 * (verdict enum, realm_name, timestamps) than a freeform event payload does.
 * Raw SoulEvent rows are used only for the toggle-gated "system events" feed.
 */
import { resolveEnumDisplay, signedNumber, type Translate } from "@/src/lib/domainDisplay";
import { verdictNamespace } from "@/src/lib/domainNames";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { DIYU_STATIONS } from "@soulledger/core/domain/diyuStations";
import type { Soul } from "@soulledger/core/api/souls";
import type { SoulEvent } from "@soulledger/core/api/events";
import type { Judgment } from "@soulledger/core/api/judgment";
import type { Disposition } from "@soulledger/core/api/disposition";
import type { Reincarnation } from "@soulledger/core/api/reincarnation";
import type { LedgerRecord } from "@soulledger/core/api/ledger";
import type { HistoricalDate } from "@/lib/utils";

export type SpineTab = "all" | "karma" | "judgment";

export type RowCategory = "karma" | "judgment" | "disposition" | "reincarnation" | "system" | "structural";

interface BaseRow {
  id: string;
  sortKey: number;
  category: RowCategory;
}

export interface KarmaRow extends BaseRow {
  kind: "karma";
  category: "karma";
  date: HistoricalDate | null;
  /** null = the weight is withheld from this reader (VIEWER, P-02) — never 0. */
  effectiveSigned: number | null;
  originalSigned: number | null;
  decayFactor: number;
  yearsElapsed: number;
  title: string;
  category_code: string;
  type: "MERIT" | "DEMERIT";
  isMilestone: boolean;
  /** 超度回向的确认(`DedicationTag`);普通功过是空串。 */
  confirmation?: string;
}

export interface MarkerRow extends BaseRow {
  kind: "marker";
  category: "judgment" | "disposition" | "reincarnation" | "structural";
  date: HistoricalDate | null;
  glyph: string;
  title: string;
  metadata?: string;
  tone: "neutral" | "merit" | "demerit" | "info" | "accent";
  idChip?: string;
}

export interface SystemGroupRow extends BaseRow {
  kind: "system";
  category: "system";
  date: HistoricalDate | null;
  title: string;
  /** The raw `event_type` member, for the row's `title` attribute only — the
   * same arrangement `src/lib/domainDisplay.ts` documents for every other enum
   * here: translated copy on screen, raw value recoverable for triage. Never
   * render this as text. */
  rawEventType: string;
  count: number;
  actor: string;
  items: SoulEvent[];
  /** 标题下面一行小字(第五十七批 E-3:升天堂经地上乐园)。没有就不画。 */
  note?: string;
}

export interface FutureRow extends BaseRow {
  kind: "future";
  category: "structural";
  title: string;
  hint: string;
}

export interface ActionRow extends BaseRow {
  kind: "action";
  category: "structural";
  title: string;
  hint: string;
}

export interface CycleBandRow extends BaseRow {
  kind: "cycle-band";
  category: "structural";
  cycleNumber: number;
  name: string;
  form: string | null;
  isCurrent: boolean;
  date: HistoricalDate | null;
}

export type SpineRow = KarmaRow | MarkerRow | SystemGroupRow | FutureRow | ActionRow | CycleBandRow;

// ── Sort-key helpers — one consistent numeric space for chronological rows ──

/** Real ISO datetime string -> sortable ms. Non-parseable/absent -> 0. */
export function toSortMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/** HistoricalDate (which allows BCE years) -> approximate sortable ms. Only
 * used for ordering, not calendar-accurate math. */
export function historicalToMs(d: HistoricalDate | null | undefined): number | null {
  if (!d) return null;
  const dt = new Date(0);
  dt.setUTCFullYear(d.year, (d.month ?? 1) - 1, d.day ?? 1);
  return dt.getTime();
}

/** Sentinel space above any real timestamp, for "now"/"future" rows that must
 * always float to the top of a newest-first spine regardless of wall clock. */
const FUTURE_BASE = Number.MAX_SAFE_INTEGER;

/** The year alone: a life's events are dated by year on the spine. The row
 * carries the date, not words for it — the timeline formats it in the page's
 * locale (「前278年」, not "278 BCE" on a Chinese page). */
function yearLabel(date: HistoricalDate): HistoricalDate {
  return { year: date.year, month: null, day: null };
}

/** The calendar day of a server timestamp. Takes the ISO extended year too
 * (`-000276-03-03T…`): the demo shifts its recording into antiquity, and
 * `slice(0, 10)` printed that as "-000276-03". */
function isoDateLabel(iso: string | null | undefined): HistoricalDate | null {
  const m = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  return m ? { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) } : null;
}

// ── Karma rows ────────────────────────────────────────────────────────────

export function buildKarmaRows(records: LedgerRecord[]): KarmaRow[] {
  return records.map((r) => {
    const sign = r.type === "MERIT" ? 1 : -1;
    const sortKey = r.event_date ? (historicalToMs(r.event_date) ?? toSortMs(r.recorded_at)) : toSortMs(r.recorded_at);
    return {
      id: `karma-${r.id}`,
      kind: "karma",
      category: "karma",
      sortKey,
      date: r.event_date ? yearLabel(r.event_date) : isoDateLabel(r.recorded_at),
      // `sign * null` is 0: a withheld weight would print as「+0」.
      effectiveSigned: r.effective_weight === null ? null : sign * r.effective_weight,
      originalSigned: r.original_weight === null ? null : sign * r.original_weight,
      decayFactor: r.decay_factor,
      yearsElapsed: r.years_elapsed,
      title: r.description,
      category_code: r.category,
      type: r.type === "MERIT" ? "MERIT" : "DEMERIT",
      isMilestone: r.is_milestone,
      confirmation: r.confirmation,
    };
  });
}

// ── Domain transition markers — from structured objects, not raw events ────

export function buildBirthMarker(soul: Soul, title: string): MarkerRow | null {
  if (!soul.birth_date) return null;
  return {
    id: "marker-birth",
    kind: "marker",
    category: "structural",
    sortKey: historicalToMs(soul.birth_date) ?? 0,
    date: yearLabel(soul.birth_date),
    glyph: "○",
    title,
    tone: "neutral",
  };
}

export function buildDeathMarker(soul: Soul, title: string): MarkerRow | null {
  if (!soul.death_date) return null;
  return {
    id: "marker-death",
    kind: "marker",
    category: "structural",
    sortKey: (historicalToMs(soul.death_date) ?? 0) + 1, // nudge above birth on same-day edge cases
    date: yearLabel(soul.death_date),
    glyph: "†",
    title,
    tone: "neutral",
  };
}

export function buildJudgmentMarkers(
  judgments: Judgment[],
  labels: { entered: (court: string) => string; verdict: (verdict: string) => string }
): MarkerRow[] {
  const rows: MarkerRow[] = [];
  for (const j of judgments) {
    rows.push({
      id: `judgment-entered-${j.id}`,
      kind: "marker",
      category: "judgment",
      sortKey: toSortMs(j.created_at),
      date: isoDateLabel(j.created_at),
      glyph: "⚖",
      title: labels.entered(j.court),
      tone: "info",
    });
    if (j.is_final && j.verdict) {
      const tone = j.verdict === "PASSED" ? "merit" : j.verdict === "FAILED" ? "demerit" : "info";
      rows.push({
        id: `judgment-verdict-${j.id}`,
        kind: "marker",
        category: "judgment",
        sortKey: toSortMs(j.concluded_at ?? j.created_at),
        date: isoDateLabel(j.concluded_at ?? j.created_at),
        glyph: "⚖",
        title: labels.verdict(j.verdict),
        tone,
      });
    }
  }
  return rows;
}

export function buildDispositionMarkers(
  dispositions: Disposition[],
  labels: { executed: (realm: string) => string; eternal: string; memoryReset: (mechanism: string) => string }
): MarkerRow[] {
  return dispositions
    .filter((d) => d.is_executed)
    .map((d) => {
      const realm = d.realm_name || d.realm_code || "";
      const resets = d.memory_reset && d.memory_reset !== "NONE";
      const metaParts = d.is_eternal ? [labels.eternal] : resets ? [labels.memoryReset(d.memory_reset)] : [];
      return {
        id: `disposition-${d.id}`,
        kind: "marker" as const,
        category: "disposition" as const,
        sortKey: toSortMs(d.executed_at ?? d.created_at),
        date: isoDateLabel(d.executed_at ?? d.created_at),
        glyph: "→",
        title: labels.executed(realm),
        metadata: metaParts.join(" · "),
        tone: "accent" as const,
        idChip: d.destination_realm ?? undefined,
      };
    });
}

export function buildReincarnationMarkers(
  reincarnations: Reincarnation[],
  labels: { reborn: (name: string) => string; cycle: (n: string, realm: string) => string }
): MarkerRow[] {
  return reincarnations.map((r) => ({
    id: `reincarnation-${r.id}`,
    kind: "marker",
    category: "reincarnation",
    sortKey: toSortMs(r.reincarnated_at),
    date: isoDateLabel(r.reincarnated_at),
    glyph: "☯",
    title: labels.reborn(r.new_identity),
    metadata: labels.cycle(String(r.cycle_count), r.target_realm),
    tone: "accent",
  }));
}

// ── System event rows — grouped, decoded, toggle-gated ─────────────────────

/** 一个灵魂的时间线上:同一事件、同一操作人、同一时刻的相邻行合成 ×N。 */
const sameSystemRun = (a: SoulEvent, b: SoulEvent) =>
  a.event_type === b.event_type && a.actor === b.actor && a.create_time === b.create_time;

/**
 * 「灵魂事件」页(/events)的合并规则(第三十七批 W-13):同一灵魂、同一事件、相邻两行。
 * 全殿页上相邻的行多半是不同的灵魂,跨灵魂合并会把人藏掉;同一灵魂的功过连算几次才折成 ×N。
 */
export const sameSoulAndEvent = (a: SoulEvent, b: SoulEvent) => a.soul === b.soul && a.event_type === b.event_type;

/** Newest first; `items[0]` is the newest of a run, which is the one whose detail is shown. */
export function groupSystemEvents(
  events: SoulEvent[],
  same: (a: SoulEvent, b: SoulEvent) => boolean = sameSystemRun
): { key: string; eventType: string; actor: string; date: string; items: SoulEvent[] }[] {
  const sorted = [...events].sort((a, b) => toSortMs(b.create_time) - toSortMs(a.create_time));
  const groups: { key: string; eventType: string; actor: string; date: string; items: SoulEvent[] }[] = [];
  for (const e of sorted) {
    const last = groups[groups.length - 1];
    if (last && same(last.items[last.items.length - 1], e)) {
      last.items.push(e);
    } else {
      groups.push({ key: e.id, eventType: e.event_type, actor: e.actor, date: e.create_time, items: [e] });
    }
  }
  return groups;
}

/**
 * The two enum→text lookups a system-event row needs, injected the same way
 * every other builder in this file takes its copy.
 *
 * This replaced a private `Record<string, string>` of twenty hard-coded Chinese
 * labels sitting in a module that is otherwise deliberately copy-free. The map
 * only covered `event_type`; the STATE_CHANGED branch interpolated `old_state`
 * and `new_state` straight from the payload, so a Chinese-labelled row read
 * "状态变更 JUDGING → DISPOSED" — a translated prefix in front of two raw enum
 * members, in every locale, which is BRIEF §4.6's complaint exactly.
 *
 * Both functions must return translated copy or a translated placeholder, never
 * the member they were handed. `makeSystemEventLabels` is the only supported
 * construction; a hand-rolled identity function here reintroduces the defect and
 * makes a test measuring it look green.
 */
export interface SystemEventLabels {
  /** `souls.events.<TYPE>`. */
  eventType: (raw: string) => string;
  /** `souls.states.<STATE>`; null when the payload carried no state at all. */
  state: (raw: string | null) => string;
  /**
   * 申诉三件事的后半行(第五十二批 W-4):轮次、结论、新判。可选:手写的 labels(测试)没有它时只写事件名。
   * 行内不写复核人。
   */
  appeal?: {
    round: (round: number) => string;
    status: (raw: string | null) => string;
    newVerdict: (raw: string | null) => string;
  };
  /** 城隍收案带 `transferred_from_name` 时的半句「由某某改交」(第五十三批 T-1)。可选,同 `appeal`。 */
  transferredFrom?: (cityGod: string) => string;
  /** 地府十三站换站的去处「望乡台」、勾魂牒的鬼差「黑白无常」(2026-10-28)。可选,同 `appeal`。 */
  station?: (raw: string | null) => string;
  /** 往回挪的一行「退回 · 黄泉路」与理由那一行「理由：……」(第六十三批 一)。可选,同 `appeal`。 */
  stationBack?: (station: string) => string;
  stationReason?: (reason: string) => string;
  escort?: (raw: string | null) => string;
  /** 「经地上乐园 · 饮忘川、忆善河」(第五十七批 E-3)。可选,同 `appeal`。 */
  earthlyParadise?: string;
  /** 异端审判裁了什么(2026-12-31);`applied` 为 false = 判决已先落印,登记没改。可选,同 `appeal`。 */
  heresyRuling?: (denied: boolean, applied: boolean, repented?: boolean) => string;
}

/**
 * Build the labels from a real `t`, routing both namespaces through
 * `resolveEnumDisplay` — translated copy first, translated "unrecognized" for a
 * member the bundles do not cover, and the raw member never.
 */
/** `civilization`:这一个灵魂的文明(灵魂时间线有;事件总表跨灵魂,没有 —— 那里的 PURGATORY 写通用的「存疑」)。 */
export function makeSystemEventLabels(t: Translate, civilization?: string | null): SystemEventLabels {
  const via = (namespace: string) => (raw: string | null) => {
    const resolved = resolveEnumDisplay(t, namespace, raw);
    // `label` is null only for the "missing" branch (null/empty input), which
    // for a state means the payload recorded no such side to the transition.
    return resolved.label ?? t("common.value.unrecorded");
  };
  const verdict = (raw: string | null) => via(verdictNamespace(t, civilization, raw))(raw);
  return {
    // 地府的受刑事件名保留「受刑计划…」,别的文明与跨灵魂的总表是「去处计划…」(第十二批 1.2)。
    eventType: (raw) => {
      const key = raw ? civKey(t, `souls.events.${raw}`, civilization) : null;
      return key && key !== `souls.events.${raw}` ? t(key) : via("souls.events")(raw);
    },
    state: via("souls.states"),
    appeal: {
      round: (round) => t("appeals.round", { round: String(round) }),
      status: via("appeals.status"),
      newVerdict: (raw) => `${t("appeals.new_verdict")} ${verdict(raw)}`,
    },
    transferredFrom: (cityGod) => t("cityGodCases.transferred_from", { city_god: cityGod }),
    station: via("souls.diyu_station"),
    stationBack: (station) => t("souls.diyu_station.timeline_back", { station }),
    stationReason: (reason) => t("souls.diyu_station.timeline_reason", { reason }),
    escort: via("souls.capture.escort"),
    earthlyParadise: t("souls.timeline.earthly_paradise"),
    heresyRuling: (denied, applied, repented) =>
      [t(denied ? "souls.timeline.heresy_upheld" : "souls.timeline.heresy_cleared"),
        denied && repented ? t("souls.timeline.heresy_repented") : "", applied ? "" : t("souls.timeline.heresy_not_applied")]
        .filter(Boolean).join(" · "),
  };
}

/** 调拨的每一步都记成 `STATE_CHANGED` + `action`,没有新旧状态;按状态画就成了「尚未记录 → 尚未记录」。 */
const DISPATCH_STEP: Record<string, string> = {
  DISPATCH_PROPOSED: "DISPATCH_CREATED",
  DISPATCH_APPROVED: "DISPATCH_APPROVED",
  DISPATCH_REJECTED: "DISPATCH_REJECTED",
  DISPATCH_EXECUTED: "DISPATCH_EXECUTED",
};

export function dispatchStep(p: Record<string, unknown>, labels: SystemEventLabels): string | null {
  if (p.old_state || p.new_state || typeof p.action !== "string" || !p.action.startsWith("DISPATCH_")) return null;
  const reason = typeof p.reason === "string" && p.reason.trim() ? ` · ${p.reason.trim()}` : "";
  return `${labels.eventType(DISPATCH_STEP[p.action] ?? "DISPATCH_STATUS_CHANGED")}${reason}`;
}

/** Defect fix: render the event's actual payload, not the bare event_type
 * token — a bare "STATE_CHANGED" row told the user nothing a raw audit
 * table wouldn't already show worse.
 *
 * Everything this returns is either translated copy or punctuation, with one
 * documented exception: `payload.reason` is free text the backend wrote into
 * the audit record (e.g. "Judgment concluded: PASSED"). It is data about what
 * happened rather than this UI's copy, it is not drawn from any enumerable set,
 * and it is shown verbatim for the same reason a deed's description is. That is
 * a separate, backend-side i18n question from the one this function closed. */
export function describeSystemEvent(e: SoulEvent, labels: SystemEventLabels): string {
  const p = e.payload as Record<string, unknown>;
  const event = labels.eventType(e.event_type);
  switch (e.event_type) {
    case "STATE_CHANGED": {
      const dispatch = dispatchStep(p, labels);
      if (dispatch) return dispatch;
      const oldState = labels.state(typeof p.old_state === "string" ? p.old_state : null);
      const newState = labels.state(typeof p.new_state === "string" ? p.new_state : null);
      const reason = typeof p.reason === "string" && p.reason ? ` · ${p.reason}` : "";
      return `${event} ${oldState} → ${newState}${reason}`;
    }
    case "KARMA_RECALCULATED": {
      const delta = typeof p.delta === "number" ? p.delta : null;
      return delta === null ? event : `${event} · Δ${signedNumber(delta)}`;
    }
    case "JUDGMENT_APPEAL_FILED":
    case "JUDGMENT_APPEAL_WITHDRAWN":
    case "JUDGMENT_APPEAL_DECIDED": {
      // 「提出申诉 · 第 1 次申诉」;结论那行再写结果,改判再写新判(事件里没有原判,不猜)。
      const a = labels.appeal;
      if (!a || typeof p.round !== "number") return event;
      const parts = [event, a.round(p.round)];
      if (e.event_type === "JUDGMENT_APPEAL_DECIDED") {
        parts.push(a.status(typeof p.status === "string" ? p.status : null));
        if (p.status === "AMENDED" && typeof p.new_verdict === "string") parts.push(a.newVerdict(p.new_verdict));
      }
      return parts.join(" · ");
    }
    case "CITY_GOD_RECEIVED":
    case "CITY_GOD_SENT_ON":
    case "CITY_GOD_RETURNED": {
      // 「城隍收案 · 杭州府城隍」;改交来的再写「· 由酆都城隍改交」。行内只写城隍名,经办人与批语不在事件里。
      if (typeof p.city_god_name !== "string" || !p.city_god_name) return event;
      const parts = [event, p.city_god_name];
      if (typeof p.transferred_from_name === "string" && p.transferred_from_name && labels.transferredFrom) {
        parts.push(labels.transferredFrom(p.transferred_from_name));
      }
      return parts.join(" · ");
    }
    case "DIYU_STATION_CHANGED": {
      // 「十三站换站 · 望乡台」:只写去处;从哪来在上一行。往回挪是「↺ 退回 · 黄泉路」(第六十三批 一):
      // 方向由 payload 的 from / to 站序比出来。理由不在这一行,在下一行(`systemEventNote`)。
      if (!labels.station || typeof p.to !== "string" || !p.to) return event;
      const to = labels.station(p.to);
      return labels.stationBack && isBackwardStationMove(p.from, p.to) ? `↺ ${labels.stationBack(to)}` : `${event} · ${to}`;
    }
    case "CAPTURE_WARRANT_ISSUED":
    case "SOUL_CAPTURED":
    case "CAPTURE_HANDED_OVER":
    case "CAPTURE_WARRANT_CANCELLED": {
      // 「发勾魂牒 · 黑白无常 · 杭州府城隍」;经办官员与撤销理由不在事件里。
      const parts = [event];
      if (labels.escort && typeof p.escort === "string") parts.push(labels.escort(p.escort));
      if (typeof p.city_god_name === "string" && p.city_god_name) parts.push(p.city_god_name);
      return parts.join(" · ");
    }
    default:
      return event;
  }
}

/**
 * 第五十批 T-1 / 用户 2026-10-25:任一端是失踪(LOST)的状态变更是官员操作,默认的「全部」里就看得到,
 * 不必勾「含系统事件」。标题「状态变更 · ▣ 已处置 → ◌ 失踪」,metadata 是原因与经办。
 * 系统发起的其它状态变更照旧只在系统事件里。
 */
function isLostMove(e: SoulEvent): boolean {
  const p = e.payload as Record<string, unknown>;
  return e.event_type === "STATE_CHANGED" && (p.old_state === "LOST" || p.new_state === "LOST");
}

export function buildLostMoveMarkers(
  events: SoulEvent[],
  labels: SystemEventLabels & { glyph: (raw: string | null) => string; by: (name: string) => string }
): MarkerRow[] {
  return events
    .filter(isLostMove)
    .map((e) => {
      const p = e.payload as Record<string, unknown>;
      const side = (v: unknown) => {
        const raw = typeof v === "string" ? v : null;
        return `${labels.glyph(raw)} ${labels.state(raw)}`;
      };
      const meta = [typeof p.reason === "string" ? p.reason : "", e.actor ? labels.by(e.actor) : ""].filter(Boolean);
      return {
        id: `lost-move-${e.id}`,
        kind: "marker" as const,
        category: "disposition" as const,
        sortKey: toSortMs(e.create_time),
        date: isoDateLabel(e.create_time),
        glyph: "◌",
        title: `${labels.eventType(e.event_type)} · ${side(p.old_state)} → ${side(p.new_state)}`,
        metadata: meta.length ? meta.join(" · ") : undefined,
        tone: "neutral" as const,
      };
    });
}

/**
 * 标题下的一行小字。如:自炼狱升天堂经过了山顶的地上乐园(`payload.through` 有值,
 * `disposition/expiry.py`;没经过时为空串)—— 不另起事件,写在这一行下面(Design 第五十七批 E-3)。
 */
export function systemEventNote(e: SoulEvent, labels: SystemEventLabels): string | undefined {
  const p = e.payload as Record<string, unknown>;
  if (e.event_type === "PURGATORY_ASCENDED" && typeof p.through === "string" && p.through) return labels.earthlyParadise;
  if (e.event_type === "HERESY_TRIAL_DECIDED" && typeof p.denied_immortality === "boolean") {
    return labels.heresyRuling?.(p.denied_immortality, p.applied !== false, p.denial_repented === true);
  }
  // 挪站时官员写的理由(往前、往回都有可能写),全文、不加引号:这是官员写的记录(第六十三批 一)。
  if (e.event_type === "DIYU_STATION_CHANGED" && typeof p.reason === "string" && p.reason.trim() && labels.stationReason) {
    return labels.stationReason(p.reason.trim());
  }
  return undefined;
}

/** 十三站里 `to` 排在 `from` 之前:往回挪。`from` 为空(死亡时到第一站)或不认识的值不算。 */
export function isBackwardStationMove(from: unknown, to: unknown): boolean {
  const stations: readonly string[] = DIYU_STATIONS;
  const a = typeof from === "string" ? stations.indexOf(from) : -1;
  const b = typeof to === "string" ? stations.indexOf(to) : -1;
  return a >= 0 && b >= 0 && b < a;
}

export function buildSystemRows(events: SoulEvent[], labels: SystemEventLabels): SystemGroupRow[] {
  // 失踪的进出已经是一条官员行(buildLostMoveMarkers),系统事件里不再重复一次。
  return groupSystemEvents(events.filter((e) => !isLostMove(e))).map((g) => ({
    id: `system-${g.key}`,
    kind: "system",
    category: "system",
    sortKey: toSortMs(g.date),
    date: isoDateLabel(g.date),
    title: describeSystemEvent(g.items[0], labels),
    note: systemEventNote(g.items[0], labels),
    rawEventType: g.eventType,
    count: g.items.length,
    actor: g.actor,
    items: g.items,
  }));
}

// ── Future / not-yet-reached stages ─────────────────────────────────────────

const PIPELINE_ORDER = ["ALIVE", "JUDGING", "DISPOSED", "REINCARNATING"] as const;
type PipelineState = (typeof PIPELINE_ORDER)[number];
export type FutureStageKey = "JUDGING" | "DISPOSED" | "REINCARNATING" | "NEXT_LIFE";

/** SETTLED/LOST have nothing pending. LOST has no outward transition; SETTLED's
 * only one (back to DISPOSED, when a cross-realm judgment reopens a finished
 * sentence plan — Soul.can_transition_to) is not a stage anyone waits for. */
export function computeFutureStages(currentState: string): FutureStageKey[] {
  if (currentState === "SETTLED" || currentState === "LOST") return [];
  const idx = PIPELINE_ORDER.indexOf(currentState as PipelineState);
  if (idx === -1) return [];
  const pending = PIPELINE_ORDER.slice(idx + 1) as FutureStageKey[];
  return [...pending, "NEXT_LIFE"];
}

export function buildFutureRows(
  stages: FutureStageKey[],
  labels: Record<FutureStageKey, { title: string; hint: string }>
): FutureRow[] {
  return stages.map((stage, i) => ({
    id: `future-${stage}`,
    kind: "future",
    category: "structural",
    sortKey: FUTURE_BASE - 10 - i,
    title: labels[stage].title,
    hint: labels[stage].hint,
  }));
}

export function buildActionRow(title: string, hint: string): ActionRow {
  return { id: "action-judging", kind: "action", category: "structural", sortKey: FUTURE_BASE, title, hint };
}

// ── Cycle bands (multi-life souls) ──────────────────────────────────────────

export function buildCycleBandRows(
  soul: Soul,
  reincarnations: Reincarnation[]
): CycleBandRow[] {
  if (reincarnations.length === 0) return [];
  const sorted = [...reincarnations].sort((a, b) => toSortMs(a.reincarnated_at) - toSortMs(b.reincarnated_at));
  const rows: CycleBandRow[] = [];

  // Life 1 — the original identity, starting at the soul's recorded birth.
  rows.push({
    id: "cycle-1",
    kind: "cycle-band",
    category: "structural",
    sortKey: (historicalToMs(soul.birth_date) ?? 0) - 1, // sit just under the birth marker itself
    cycleNumber: 1,
    name: soul.birth_name || soul.name,
    form: null,
    isCurrent: false,
    date: soul.birth_date ? yearLabel(soul.birth_date) : null,
  });

  // Life 2..N — each begins at its reincarnation record's transition.
  sorted.forEach((r, i) => {
    const cycleNumber = i + 2;
    rows.push({
      id: `cycle-${cycleNumber}`,
      kind: "cycle-band",
      category: "structural",
      sortKey: toSortMs(r.reincarnated_at) - 1,
      cycleNumber,
      name: r.new_identity,
      form: r.rebirth_form,
      isCurrent: i === sorted.length - 1,
      date: isoDateLabel(r.reincarnated_at),
    });
  });

  return rows;
}

// ── Filtering ────────────────────────────────────────────────────────────

export function filterRows(rows: SpineRow[], tab: SpineTab, includeSystemEvents: boolean): SpineRow[] {
  return rows.filter((row) => {
    if (row.category === "structural") return true;
    if (row.category === "system") return includeSystemEvents;
    if (tab === "all") return true;
    if (tab === "karma") return row.category === "karma";
    if (tab === "judgment") return row.category === "judgment";
    return true;
  });
}

export function sortRows(rows: SpineRow[]): SpineRow[] {
  return [...rows].sort((a, b) => b.sortKey - a.sortKey);
}

export { PIPELINE_ORDER };
