/**
 * The presentation decisions that are rules rather than styles — each one
 * a thing a screen could get silently wrong, so each is a pure function with a
 * test (`__tests__/rules.test.ts`).
 */
import type { MeRebirthApplication } from "@soulledger/core/api/soul";

import { daysLeft, termFraction } from "@soulledger/core/domain/term";
import { localDateString, pad2 } from "@soulledger/core/domain/dates";
import { civKeyOf, type CivKey } from "@soulledger/mobile-ui/src/theme";
import type { BadgeSpec } from "@soulledger/mobile-ui/src/layout";

// The layout thresholds and the badge shape live in layout.ts, a leaf `ui.tsx` (and so the officer
// app) can import without this file (cq-apps 2026-10-30 #2b). Screens keep importing them from here.
export {
  COMPACT_WIDTH,
  GROW_FONT_SCALE,
  LABEL_STACK_THRESHOLD,
  STACK_FONT_SCALE,
  TWO_LINE_FONT_SCALE,
  UNKNOWN_BADGE,
  badgeSpec,
  layoutFor,
  stacksLabel,
  type BadgeSpec,
  type Layout,
} from "@soulledger/mobile-ui/src/layout";

// One countdown for every screen (core/domain/term.ts); a mute still on screen passes `min` 1.
export { daysLeft };

// ── badges ──────────────────────────────────────────────────────────────

export const APPLICATION_BADGES: Record<string, BadgeSpec> = {
  UNDER_REVIEW: { glyph: "◇", border: "solid", pending: true, tone: "warn" },
  REJECTED: { glyph: "✕", border: "solid" },
  APPEALING: { glyph: "↺", border: "solid", pending: true, tone: "warn" },
  APPEAL_REJECTED: { glyph: "⊘", border: "dashed" },
  APPROVED: { glyph: "✓", border: "solid", tone: "pos" },
  // Design v4 第六十一批 四. 暂停审理: warn, the flow stopped for a person, not the soul's fault and not the end.
  EXCEPTION: { glyph: "‖", border: "solid", pending: true, tone: "warn" },
  // 复议中: a stretch of the review, dashed; neutral. ◇ is 审批中's, so ≡ (Design: never ↺ / ↻, they read as 申诉).
  RECONSIDERING: { glyph: "≡", border: "dashed", pending: true },
  // 已终止: not a refusal on the merits, so not neg. Design draws it faint; the 淡染 tags have four colours, so neutral.
  TERMINATED: { glyph: "⊘", border: "solid" },
};

/**
 * All six `Soul.current_state` members, per C15's drawing where it names them (○ 在世,
 * ◇ 待审 on s2, ↻ 轮回) and the same system for the rest. The unknown badge (`?`,
 * dotted) stays reserved for a value the app cannot name.
 */
export const SOUL_STATE_BADGES: Record<string, BadgeSpec> = {
  /** Still to be decided: the open diamond, on s2 — C15's 待审. */
  JUDGING: { glyph: "◇", border: "solid", pending: true, tone: "warn" },
  /** A disposition is on record: a filled box within the frame. */
  DISPOSED: { glyph: "▣", border: "solid" },
  /** Moving on: the cycle arrow. */
  REINCARNATING: { glyph: "↻", border: "solid" },
  /** Not yet dead, so nothing entered: an EMPTY circle. */
  ALIVE: { glyph: "○", border: "solid" },
  /**
   * The record has lost track of the soul: a dotted circle (◌, Design E 组 — the web's glyph too;
   * it was ⊘) on a DASHED border — an anomaly, said by its shape, not by a colour. Dashed, not
   * dotted: dotted is the unknown value.
   */
  LOST: { glyph: "◌", border: "dashed" },
  /** The account is closed: triple bar, the ledger ruled off beneath its last line. */
  SETTLED: { glyph: "≡", border: "solid" },
};

/**
 * v3: the 书信 / 朋友圈 tags carry a glyph beside the word (never instead of it; the word stays
 * the accessible label). Each entry is a `glyph:` string literal, so `statusGlyphFont.test.ts` checks the bundled
 * glyph font carries each one.
 */
export const TAG_GLYPH = {
  awaiting: { glyph: "◇" }, // 书信 待回复
  closed: { glyph: "✕" }, // 书信 已闭
  sealed: { glyph: "▣" }, // 书信 封存
  mutual: { glyph: "⇄" }, // 书信 互关
  pending: { glyph: "◐" }, // 朋友圈 审核中
} as const;

// ── initial password expiry ────────────────────────────────────────────

export const EXPIRY_WARNING_HOURS = 6;

export interface Expiry {
  /** Whole hours left, rounded down; 0 means under an hour. */
  hoursLeft: number;
  /** Under {@link EXPIRY_WARNING_HOURS}: the box turns to the warning colour AND says what happens next. */
  warning: boolean;
  expired: boolean;
}

export function expiryOf(expiresAt: string | null | undefined, now: number): Expiry | null {
  if (!expiresAt) return null;
  const at = new Date(expiresAt).getTime();
  if (Number.isNaN(at)) return null;
  const ms = at - now;
  return {
    hoursLeft: Math.max(0, Math.floor(ms / 3_600_000)),
    warning: ms < EXPIRY_WARNING_HOURS * 3_600_000,
    expired: ms <= 0,
  };
}

// ── lexicon ────────────────────────────────────────────────────────────

/**
 * Words a civilization says differently. Only the label changes — never the
 * field, the component or the value (Egypt's two sides are the same two
 * integers, `merit_score` / `demerit_score`, as everywhere else; handoff 2f-一
 * withdraws round 1's "1.02").
 *
 * A soul residing in another civilization keeps its HOME lexicon (user
 * decision 2026-09-17): the skin follows where it is, the words and the
 * rebirth rules follow where it belongs.
 */
export type LexiconWord =
  | "merit"
  | "demerit"
  | "merit_entry"
  | "demerit_entry"
  | "records"
  | "judgments"
  | "court"
  | "judging"
  | "past_read_only"
  | "no_past_lives";

const DEFAULT_WORDS: Record<LexiconWord, string> = {
  merit: "soul_app.life.merit",
  demerit: "soul_app.life.demerit",
  merit_entry: "soul_app.life.merit_entry",
  demerit_entry: "soul_app.life.demerit_entry",
  records: "soul_app.life.records",
  judgments: "soul_app.life.judgments",
  court: "soul_app.life.court",
  judging: "soul_app.soul_states.JUDGING",
  past_read_only: "soul_app.past_lives.read_only",
  no_past_lives: "soul_app.past_lives.empty",
};

/**
 * eu and eg are the two civilizations without rebirth
 * (`backend/apps/ledger/constants.py::REBIRTH_CAPABLE_CIVILIZATIONS`), which is
 * why both carry their own "no past lives" sentences. That is COPY only: whether
 * a soul may apply is always the server's `can_apply` / `reason`. (Their own
 * "no rebirth" page went with v4's 转生 tab, user decision 2026-11-06: those two
 * civilizations have no rebirth tab, so the page could not be reached.)
 */
const LEXICON: Partial<Record<CivKey, readonly LexiconWord[]>> = {
  eg: Object.keys(DEFAULT_WORDS) as LexiconWord[],
  // `court`: 「审理殿」 is Diyu's word (the ten courts); Europe is judged before Christ (docs/01), so it reads 「受审于」.
  // 功 / 过 read 「善功 / 罪」 in Europe (v4 batch 12 EU 5); judgments and the rest keep the shared word.
  eu: ["merit", "demerit", "merit_entry", "demerit_entry", "records", "court", "past_read_only", "no_past_lives"],
};

export function lexiconKey(civ: CivKey, word: LexiconWord): string {
  return LEXICON[civ]?.includes(word) ? `soul_app.lexicon.${civ}.${word}` : DEFAULT_WORDS[word];
}

// ── residence ──────────────────────────────────────────────────────────

export interface Residence {
  /** Where the soul is now: the skin. */
  current: CivKey;
  /** Where the soul belongs: the words and the rebirth rules. */
  home: CivKey;
  /** A home tenant is known and differs from the current tenant. */
  residing: boolean;
}

/**
 * `is_residing` is the server's word; `home_civilization` names the lexicon.
 * A home civilization the app does not know is not guessed at: the soul is
 * then shown as at home, in the current civilization's words.
 */
export function residenceOf(
  current: CivKey,
  me: { is_residing: boolean; home_civilization: string } | null | undefined
): Residence {
  const home = me?.is_residing ? civKeyOf(me.home_civilization) : "neutral";
  return home !== "neutral" ? { current, home, residing: true } : { current, home: current, residing: false };
}

// ── the life page (补足 B11) ───────────────────────────────────────────

/** A sentence plan the soul is still inside: serving, between two stations, held, or there for good. */
const UNDER_SENTENCE = new Set(["serving", "between", "waiting", "eternal"]);

/** The six folding sections, in B11's order. */
export const LIFE_SECTIONS = ["records", "judgments", "dispositions", "applications", "sentence", "past_lives"] as const;
export type LifeSectionKey = (typeof LIFE_SECTIONS)[number];

/**
 * B11: exactly one section opens by default — 「受刑」 while the soul is under sentence,
 * else 「功过记录」. Until the plan has loaded the soul is not known to be, so: records.
 */
export function defaultLifeSection(planState: string | null | undefined): LifeSectionKey {
  return planState && UNDER_SENTENCE.has(planState) ? "sentence" : "records";
}

/** A section the soul opened or closed by hand wins over the default; the rest follow it. */
export function lifeSectionsOpen(touched: Partial<Record<LifeSectionKey, boolean>>, planState: string | null | undefined) {
  const first = defaultLifeSection(planState);
  return Object.fromEntries(LIFE_SECTIONS.map((k) => [k, touched[k] ?? k === first])) as Record<LifeSectionKey, boolean>;
}

/**
 * B11's 行程缩略: where this life has got to, as steps of the one road every soul walks.
 * Read from `current_state` (and, once disposed, whether a sentence plan exists) — the
 * App has no route of stops (`/me/` does not serve the officers' `path`), so this is the
 * life's stage, not a map. LOST, SETTLED and an unknown state have no place on it: null,
 * and nothing is drawn rather than a guess.
 */
export const LIFE_PATH = ["ALIVE", "JUDGING", "DISPOSED", "SENTENCE", "REINCARNATING"] as const;
export type LifePathStep = (typeof LIFE_PATH)[number];

/**
 * The two civilizations without rebirth (the same two LEXICON gives their own past-lives sentences; docs/01_埃及冥界整体架构,
 * docs/01_欧洲天堂地狱整体架构): their road ends at the sentence, so no 「轮回中」 step is drawn (review 2026-11-01).
 */
const NO_REBIRTH: ReadonlySet<CivKey> = new Set<CivKey>(["eg", "eu"]);

/** Whether this (home) civilization rebirths at all: v4 draws no 转生 tab for 欧洲 and 埃及 (V4Batch07 05 App). */
export function hasRebirth(civ: CivKey): boolean {
  return !NO_REBIRTH.has(civ);
}

/** The steps this civilization's road has: all five, less 「轮回中」 where there is no rebirth. */
export function lifePath(civ: CivKey): readonly LifePathStep[] {
  return NO_REBIRTH.has(civ) ? LIFE_PATH.filter((s) => s !== "REINCARNATING") : LIFE_PATH;
}

/** `civ`: the soul's HOME civilization (its lexicon). A REINCARNATING soul of a civilization without rebirth has no place on the road. */
export function lifePathIndex(state: string | null | undefined, planState: string | null | undefined, civ?: CivKey): number | null {
  if (state === "REINCARNATING" && civ && NO_REBIRTH.has(civ)) return null;
  switch (state) {
    case "ALIVE":
      return 0;
    case "JUDGING":
      return 1;
    case "DISPOSED":
      return planState && planState !== "none" ? 3 : 2;
    case "REINCARNATING":
      return 4;
    default:
      return null;
  }
}

/** The balance as B11 prints it: signed, the minus a real minus (U+2212), zero bare. */
export function signedBalance(merit: number, demerit: number): string {
  const b = merit - demerit;
  return b > 0 ? `+${grouped(b)}` : b < 0 ? `\u2212${grouped(-b)}` : "0";
}

/** "1,842": a record's whole number grouped by thousands, as v3 sets the life tab's numbers. */
export function grouped(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * The share of the current station's term already served, 0–1, for B11's one status-coloured
 * bar. Null when there is nothing to measure: no start or end date, or a term for good.
 */
export function termServed(startedOn: string | null | undefined, endsOn: string | null | undefined, now: number): number | null {
  if (!startedOn || !endsOn) return null;
  return termFraction(Date.parse(startedOn), Date.parse(endsOn), now);
}

// ── dates ──────────────────────────────────────────────────────────────

/** `YYYY-MM-DD HH:mm`, device time — one copy in core, shared with the officer app. */
export { formatStamp } from "@soulledger/core/domain/dates";

// ── password reset (「忘记密码」) ──────────────────────────────────────

/** The code's life: `reset_password_request` caches it with `timeout=300`. */
export const RESET_CODE_TTL_SECONDS = 300;
/**
 * When a resend is offered. `PasswordResetThrottle` allows 3 requests per 5
 * minutes per IP (`"password_reset": "3/5minute"`), so 300 / 3 is the pace one
 * device can keep up without ever meeting that throttle. It is not a promise:
 * the backend also counts 3 per address and restarts that window on every send,
 * so a fourth send inside five minutes of the last is still a 429.
 */
export const RESEND_AFTER_SECONDS = 100;

/** Six digits, as `SetNewPasswordSerializer.validate_code` requires. */
export const RESET_CODE = /^\d{6}$/;

/**
 * Enough of an address to be worth sending: something@something.something, no
 * spaces. The server's `EmailField` is the real judge; this only keeps a typo
 * from spending one of the three sends.
 */
export function isPlausibleEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/** Seconds left as `m:ss` — the countdown's mono value. Never negative. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

// ── application flow ───────────────────────────────────────────────────

export type StepState = "done" | "now" | "todo";

export interface FlowStep {
  key: string;
  state: StepState;
  /** A `soul_app.timeline.*` key; `status` fills the decision's outcome. */
  name: { key: string; status?: string };
  /** A second line of copy (可申诉一次 / 待定). */
  note?: string;
  /** The current step: waiting since then (「已等 3 天」). */
  since?: string;
  /** The approver role — only the current step has one (`current_step`). */
  role?: string;
  /** Only `created_at` and `decided_at` exist; no other step ever gets a time. */
  at?: string;
  /** The rail after the current step is dashed: how many steps follow is unknown. */
  dashedAfter?: boolean;
}

const APPEALED = new Set(["APPEALING", "APPEAL_REJECTED"]);

/** The two open states that name the current point themselves (written out, so the copy harvest sees them). */
const HELD_NAME: Partial<Record<string, string>> = {
  EXCEPTION: "soul_app.status.EXCEPTION",
  RECONSIDERING: "soul_app.status.RECONSIDERING",
};

/**
 * The application detail's one sentence under the badge (Design v4 第六十一批 四): why it stopped and that the soul need
 * do nothing (暂停审理 / 复议中), or that the hall ended it -- with the cooldown's last day when the server says one runs.
 * Null for the other states, which say themselves.
 */
export function stateNote(a: Pick<MeRebirthApplication, "status" | "cooldown_until">): { key: string; params?: Record<string, string> } | null {
  if (a.status === "EXCEPTION") return { key: "soul_app.applications.state_note.EXCEPTION" };
  if (a.status === "RECONSIDERING") return { key: "soul_app.applications.state_note.RECONSIDERING" };
  if (a.status !== "TERMINATED") return null;
  if (!a.cooldown_until) return { key: "soul_app.applications.state_note.TERMINATED" };
  return { key: "soul_app.applications.state_note.TERMINATED_COOLDOWN", params: { date: localDateString(new Date(a.cooldown_until)) } };
}

/**
 * Whether this application has been appealed — i.e. whether a FIRST rejection
 * exists apart from the latest decision. APPROVED after an appeal counts too.
 */
export function wasAppealed(a: MeRebirthApplication): boolean {
  return APPEALED.has(a.status) || (a.appeal_statement ?? "") !== "" || !!a.first_decided_at;
}

/**
 * The flow of one application (handoff 2e/2f-五), from the only fields `/me/`
 * has: `created_at`, `decided_at`, `status`, `current_step`, `can_appeal`,
 * `appeal_statement`.
 *
 * Backend facts it leans on (`backend/apps/soul_accounts/rebirth.py`): an
 * appeal CLEARS `decided_at` and `rejection_reason` after copying them to
 * `first_decided_at` / `first_rejection_reason`; `decided_at` is set again when
 * the appeal is decided. Applications appealed before those two columns
 * existed have them empty: the first rejection then shows "unrecorded", never
 * another step's time. `cooldown_until` is only on the list endpoint, so the
 * design's "可再次提交" step is not drawn on the detail.
 */
export function buildFlow(a: MeRebirthApplication): FlowStep[] {
  const steps: FlowStep[] = [
    { key: "submitted", state: "done", name: { key: "soul_app.timeline.submitted" }, at: a.created_at },
  ];
  if (wasAppealed(a)) {
    steps.push({
      key: "first-decision",
      state: "done",
      name: { key: "soul_app.timeline.decided", status: "REJECTED" },
      ...(a.first_decided_at ? { at: a.first_decided_at } : { note: "soul_app.detail.not_recorded" }),
    });
    if (!a.current_step) steps.push({ key: "appealed", state: "done", name: { key: "soul_app.timeline.appealed" } });
  }
  // 第六十一批 四: a 复议 that is over leaves one line, 「复议 · {date}」, not a step of its own.
  if (a.reconsidered_at && a.status !== "RECONSIDERING") {
    steps.push({ key: "reconsidered", state: "done", name: { key: "soul_app.timeline.reconsidered" }, at: a.reconsidered_at });
  }
  if (a.decided_at) {
    steps.push({
      key: "decided",
      state: "done",
      name: { key: "soul_app.timeline.decided", status: a.status },
      at: a.decided_at,
    });
    // Approved is not reborn: this account ends with the rebirth, so its owner always still waits for one (M1).
    if (a.status === "APPROVED") {
      steps.push({ key: "rebirth", state: "now", name: { key: "soul_app.timeline.rebirth" }, note: "soul_app.timeline.rebirth_note" });
    }
    if (a.can_appeal) {
      steps.push({ key: "appeal", state: "todo", name: { key: "soul_app.timeline.appealed" }, note: "soul_app.timeline.appeal_once" });
    }
    return steps;
  }
  // 暂停审理 / 复议中 take the current point under their own name (第六十一批 四), even with no node to name.
  const held = HELD_NAME[a.status];
  if (a.current_step || held) {
    steps.push({
      key: "current",
      state: "now",
      name: { key: held ?? (a.current_step?.is_appeal ? "soul_app.timeline.appeal_review" : "soul_app.timeline.under_review") },
      ...(a.current_step ? { role: a.current_step.approver_role } : {}),
      // An appeal has no time of its own on `/me/`: counting from the first filing would say too much.
      ...(wasAppealed(a) ? {} : { since: a.created_at }),
      dashedAfter: true,
    });
    steps.push({ key: "decision", state: "todo", name: { key: "soul_app.timeline.decision" }, note: "soul_app.timeline.pending" });
  }
  return steps;
}
