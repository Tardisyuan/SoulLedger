import axios from "axios";
import { api, responseCode } from "./client";
import type { components } from "./generated/schema";

type Schemas = components["schemas"];

/**
 * `T` with the keys `K` also `null`: the fields `apps/souls/serializers.py::ledger_body_for` nulls for a reader
 * the scores are withheld from (VIEWER, P-02, or a FieldPermission rule). The view writes the null after the
 * serializer, so the schema does not know about it.
 */
type Withheld<T, K extends keyof T> = Omit<T, K> & { [P in K]: T[P] | null };

export type LedgerTrendRange = Schemas["RangeEnum"];

/** 一天的普查:三个 `{键: 数}` 映射(键集随数据变化)。 */
export type LedgerTrendPoint = Schemas["LedgerTrendPoint"];

/** `GET /ledger/stats/trends/` —— 日期升序;没有快照是空数组(趋势从第一份快照起有数,不回填)。 */
export type LedgerTrends = Schemas["LedgerTrends"];

/**
 * `GET /ledger/stats/overview/`. `as_of`: 这份聚合算出来的时刻。`average_balance*`: 一位小数,没有灵魂 / 没有上月快照时
 * null,`_delta` 任一边为 null 时 null。`karma_distribution` 是旧的七格;仪表盘的等宽直方图读 `balance_histogram`
 * (只数已处置的灵魂,`total` 是已处置人数)。`souls_by_realm[].held`: 此刻在押,「占容量」= held / capacity。
 * `realm_type` is this file's union (held equal to `RealmTypeEnum` by `enumsMatchTheSchema.test.ts`) so that
 * `domainDisplayContract.test.tsx` still sees it as an enum field.
 */
export type LedgerStatsOverview = Omit<Schemas["LedgerOverviewStats"], "souls_by_realm"> & {
  souls_by_realm: (Omit<Schemas["SoulsByRealm"], "realm_type"> & { realm_type: RealmType })[];
};

/** `Realm.realm_type` —— 仪表盘按它选图案(web `REALM_PATTERNS`)。 */
export type RealmType = "HELL" | "PURGATORY" | "BLISS" | "NEUTRAL" | "ANNIHILATION";

/**
 * The facts *poena* presupposes and which the ledger does not record, mirroring
 * `POENA_MISSING_INPUTS` in backend/apps/ledger/readings.py.
 *
 * This used to be an English sentence on the wire (`poena_unavailable`) that
 * nothing read, next to three hard-coded `<li>` elements in SoulReadingPanel
 * that said the same thing better. Two copies of one fact, and only one of them
 * would have moved: a fourth missing input on the backend left the panel
 * rendering three bullets with nothing red.
 *
 * `SoulReadingPanel` now renders one bullet per member of the payload's
 * `poena_missing` and derives each bullet's copy key mechanically —
 * `souls.detail.reading.poena_missing_${member.toLowerCase()}`. A member with
 * no key in a bundle therefore reaches the screen as a visible raw key rather
 * than as a quietly shorter list. `src/__tests__/SoulReadingPanel.test.tsx`
 * holds the copy total over this list;
 * `apps/ledger/test_readings.py::TestFrontendMemberListsAgree` holds this list
 * equal to the backend's, which is the half Jest cannot see.
 */
export const POENA_MISSING_INPUTS = ["ABSOLUTION", "SATISFACTION", "PENANCE"] as const;
export type PoenaMissingInput = (typeof POENA_MISSING_INPUTS)[number];

/**
 * Why a ledger got no reading at all, mirroring `UNAVAILABLE_REASON_CODES`.
 *
 * One member, and it is still keyed rather than flat. The copy keys are
 * `souls.detail.reading.unavailable_${code.toLowerCase()}_explanation` and
 * `..._cta`; they used to be the codeless `unavailable_explanation` /
 * `unavailable_cta`, which a second cause of UNAVAILABLE would have inherited
 * silently and been mis-described by — a real string, in the right language, in
 * the right place, saying the wrong thing. That is the `ledger.civ.UNKNOWN`
 * defect `civilizationCopyCoverage.test.ts` exists because of.
 */
export const UNAVAILABLE_REASON_CODES = ["TENANT_NOT_MAPPED"] as const;
export type UnavailableReasonCode = (typeof UNAVAILABLE_REASON_CODES)[number];

/**
 * The facts elapsed time presupposes and which the ledger does not record,
 * mirroring `SENTENCE_MISSING_INPUTS` in backend/apps/ledger/readings.py.
 *
 * Same device as POENA_MISSING_INPUTS above, and the panel renders them the
 * same way: one bullet per member the backend sent, copy key derived as
 * `souls.detail.reading.elapsed_missing_${member.toLowerCase()}`.
 *
 * Two members for two roads, not two per road. The SENTENCE reading reports a
 * left-hand and a right-hand road, and they share one clock: Republic X judges
 * the souls together, sends them out together, and gathers them in the meadow
 * when the same thousand years are up. So the ledger is missing one start date
 * and one elapsed figure, and a second parallel list would claim four absences
 * where there are two.
 *
 * Both members or neither. TIME_SERVED is not a second stored fact beside
 * TERM_START — it is what measuring from TERM_START produces — so a recorded
 * term start supplies both at once and the backend sends `[]`. The list is the
 * description of the absent case, and the absent case is all-or-nothing.
 */
export const SENTENCE_MISSING_INPUTS = ["TERM_START", "TIME_SERVED"] as const;
export type SentenceMissingInput = (typeof SENTENCE_MISSING_INPUTS)[number];

/**
 * Every `kind` the reading endpoint can return.
 *
 * Declared as an array and not only as the union below because the union is
 * unreadable from Python, and Python is the only side that can see the failure
 * this list exists for. `4207bd8` added a fourth civilization whose reading
 * carries `kind: "SENTENCE"`; the union here stayed at four members, the
 * `switch` in SoulReadingPanel stayed at four branches with no `default`, and
 * `tsc` was satisfied throughout — a switch is exhaustive over the union *this
 * file* declares, so a kind this file has never heard of is not a type error,
 * it is a component that returns `undefined` and renders as blank. Nothing was
 * red for the whole time a Greek soul's ledger panel was empty.
 *
 * `apps/ledger/test_readings.py::TestFrontendMemberListsAgree` reads this array
 * as text and compares it to the kinds the backend builders actually produce.
 * READING_KINDS_AGREE below is what keeps the array honest about the union, so
 * that the Python-side comparison is a comparison against what renders.
 */
export const READING_KINDS = [
  "BALANCE",
  "THRESHOLD",
  "GUILT_AND_PENALTY",
  "SENTENCE",
  "UNAVAILABLE",
] as const;
export type LedgerReadingKind = (typeof READING_KINDS)[number];

/**
 * What each cosmology reads off the ledger. Discriminated on `kind` —
 * apps/ledger/readings.py deliberately does not force one shape on all four.
 */
export type LedgerReading =
  // Score fields are `number | null`: null for a reader the backend withholds scores from (VIEWER,
  // `apps/souls/serializers.py::READING_SCORE_KEYS`, audit P-02). Counts and clocks are never nulled.
  | { kind: "BALANCE"; civilization: string; balance: number | null; merit: number | null; demerit: number | null }
  | { kind: "THRESHOLD"; civilization: string; heart_weight: number | null; counterweight: number; heavier_than_feather: boolean }
  | {
      kind: "GUILT_AND_PENALTY";
      civilization: string;
      culpa: number | null;
      culpa_record_count: number;
      poena: null;
      /** Non-empty for as long as `poena` is null — see POENA_MISSING_INPUTS. */
      poena_missing: PoenaMissingInput[];
    }
  | {
      /** GREEK — Plato's thousand-year circuit, repaid tenfold (Republic X, 615a-b). */
      kind: "SENTENCE";
      civilization: string;
      /** The left-hand road (614c): the number of recorded wrongs, counted as
       *  deeds. NOT the demerit sum: Republic X multiplies per wrong done, and
       *  `weight` is this system's own severity scale, which no source grades a
       *  term of years by. */
      wrongs: number;
      /** The right-hand road: the number of recorded good deeds, requited "in
       *  the same measure" (615b). A count, like `wrongs`, and standing beside
       *  it rather than against it — the two roads run in parallel over one
       *  circuit, so their difference is not a reading, it is the Chinese net
       *  balance under a Greek name. Never subtract, never sum, never total. */
      benefactions: number;
      /** 10. One rule for both roads — what is repaid per deed — and not a
       *  balance. Multiplying it by either count and printing the product would
       *  state a debt the source does not, which is the "rule rendered as a
       *  balance" collapse this file's other readings exist to stop. */
      repayment_multiple: number;
      /** 1000. The length of one circuit, i.e. the unit both roads' repayment is
       *  reckoned in — not the length of this soul's term. */
      circuit_years: number;
      /** Whole years of the term already run, or null when the ledger holds
       *  no start to measure from. One clock for both roads: Republic X judges
       *  the souls together and gathers them in the same meadow, so this is
       *  one figure and not one per road.
       *
       *  It was `null` — the type, not the value — for as long as nothing
       *  recorded when a term began. `Disposition.term_start` records it, and
       *  the backend measures from there to today; a disposition without one
       *  still reports null, which is every row written before that column
       *  existed. NOT a fraction of `circuit_years` and never clamped to it: a
       *  soul can have served longer than one circuit, and saying so is not the
       *  same as saying it came back. */
      elapsed_years: number | null;
      /** Non-empty for exactly as long as `elapsed_years` is null, and empty
       *  the moment it is a number — see SENTENCE_MISSING_INPUTS. The two are
       *  one fact told twice, so a payload carrying both is contradicting
       *  itself and the panel renders whichever the number decides. */
      elapsed_missing: SentenceMissingInput[];
    }
  | { kind: "UNAVAILABLE"; civilization: string; reason_code: UnavailableReasonCode };

/** `true` only when READING_KINDS and the union enumerate the same kinds. */
type KindsAgree<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

/**
 * Compile-time bridge between the two declarations above.
 *
 * Without it READING_KINDS is a list somebody has to remember to update, and
 * the Python test that reads it would certify agreement with a list that no
 * longer describes what the panel can render. With it, a union member added
 * without an array entry (or the reverse) makes this type `never` and the
 * assignment fails `tsc`. Exported so it is not an unused binding.
 */
export const READING_KINDS_AGREE: KindsAgree<LedgerReading["kind"], LedgerReadingKind> = true;

// What each of these payloads' numbers *are* — magnitude, count, duration or
// ratio — is declared in `./ledgerQuantities`, one table per wire type. It
// imports from here and nothing here imports from it.

/**
 * One entry of `LedgerSummary.records` (LedgerRecordSummarySerializer, built by hand in
 * LedgerService.get_ledger_summary — NOT SoulRecordSerializer: `type` / `original_weight` plus the decay figures).
 * `statute_clause`: '<Statute.code>:<条款原文>',空串 = 没记。`occurrence_count`: null = 没记(不是 0 次)。
 * `statute_snapshot` is a JSONField (`unknown` in the schema): the statute as it read the day it was cited, null = 没引。
 */
export type LedgerRecord = Withheld<Omit<Schemas["LedgerRecordSummary"], "statute_snapshot">, "original_weight" | "effective_weight"> & {
  statute_snapshot: StatuteSnapshot | null;
};

/** `SoulRecord.statute_snapshot`(apps/judgment/snapshot.record_snapshot):引用时冻结的律条。 */
export interface StatuteSnapshot {
  statute_id: string;
  code: string;
  revision: number;
  effective_from: string;
  title: Record<string, string>;
  text: Record<string, string>;
  source: string;
  hash: string;
  at: string;
}

/**
 * 200 body of GET /souls/{id}/karma/ and GET /ledger/balance/{soul_id}/. The three totals are withheld
 * (`LEDGER_SCORE_KEYS`). `reading` keeps the discriminated union written below: the schema's reading
 * components have plain strings where this file lists members, and no withheld nulls.
 */
export type LedgerSummary = Withheld<Omit<Schemas["LedgerSummary"], "records" | "reading">, "merit_score" | "demerit_score" | "karmic_balance"> & {
  records: LedgerRecord[];
  reading: LedgerReading;
};

/** 200 body of GET /ledger/inheritance/{soul_id}/. The two inherited figures are withheld; the rates are not scores
 *  and stay (merit 0.2 today, unripened demerit 1.0 — deliberately not symmetric). */
export type LedgerInheritance = Withheld<Schemas["LedgerInheritance"], "inherited_merit" | "inherited_demerit">;

/** 409 body — the soul's cosmology is terminal (Aaru / Ammit, Heaven / Hell), so there is no next life to inherit into. */
export type LedgerInheritanceNotApplicable = Schemas["RebirthNotApplicable"];

/** 200 body of POST /ledger/calculate/{soul_id}/. */
export type LedgerRecalculation = Schemas["LedgerRecalculateResult"];

/** One category's weight inside the month. Withheld for VIEWER under a search (the sums are then the named souls' scores). */
export type LedgerJournalCategory = Withheld<Schemas["LedgerJournalCategory"], "merit" | "demerit">;

/** One MERIT / DEMERIT record of the month. `day` is the UTC date the month was cut on — group by it, never by
 *  the browser's local date. `weight` is withheld for VIEWER. `record_type` is a plain CharField on the
 *  serializer (no enum in the schema); the view selects MERIT and DEMERIT rows only. */
export type LedgerJournalRow = Withheld<Omit<Schemas["LedgerJournalRow"], "record_type">, "weight"> & {
  record_type: "MERIT" | "DEMERIT";
};

/**
 * 200 body of GET /ledger/journal/ — 功过总账 (backend/apps/ledger/journal.py). The four pillars are raw record
 * weight, not the decayed `karmic_balance` (`opening + received - disbursed === closing`), and withheld for VIEWER
 * under a search. `totals_whole_hall`: 明细按数据范围收窄、合计仍是全殿时为 true。
 */
export type LedgerJournal = Withheld<
  Omit<Schemas["LedgerJournal"], "categories" | "results">,
  "opening" | "received" | "disbursed" | "closing"
> & { categories: LedgerJournalCategory[]; results: LedgerJournalRow[] };

/** 总账与其导出共用的筛选。`search`:灵魂姓名(包含)或整条灵魂 id。 */
export interface LedgerJournalParams {
  month: string;
  civilization?: string;
  category?: string;
  search?: string;
}

/**
 * The whole-month journal (`journalMonth`) refused because the month is over
 * `WHOLE_MONTH_MAX` rows: 400 problem `month_too_large` (`field: "all"`, apps/ledger/views.py).
 * Retrying cannot help — the filters have to narrow.
 */
export function isMonthTooLarge(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response?.status !== 400) return false;
  return responseCode(error) === "month_too_large";
}

export const ledgerApi = {
  // soulId is a UUID: both routes are `<uuid:soul_id>` in
  // backend/apps/ledger/urls.py. These took `number`, which cannot address
  // a soul at all.
  balance: (soulId: string) => api.get<LedgerSummary>(`/ledger/balance/${soulId}/`),
  recalculate: (soulId: string) => api.post<LedgerRecalculation>(`/ledger/calculate/${soulId}/`),
  // Note the ordering: inheritance/ comes before the soul id in the URLconf.
  inheritance: (soulId: string) => api.get<LedgerInheritance>(`/ledger/inheritance/${soulId}/`),
  journal: (params: LedgerJournalParams & { page?: number }) => api.get<LedgerJournal>("/ledger/journal/", { params }),
  /**
   * 本月全部行,一次请求(`all=1`,B10 不分页)。超过后端上限(`WHOLE_MONTH_MAX`)时是
   * 400 `month_too_large`,不截断 —— 调用方要把它当成「筛选再窄一点」,不是空账。
   */
  journalMonth: (params: LedgerJournalParams) =>
    api.get<LedgerJournal>("/ledger/journal/", { params: { ...params, all: 1 } }),
  /** 同一组筛选下本月的全部流水,CSV(`LedgerJournalExportView`)。 */
  exportJournal: (params: LedgerJournalParams) =>
    api.get<Blob>("/ledger/journal/export/", { params, responseType: "blob" }),
  statsOverview: () => api.get<LedgerStatsOverview>("/ledger/stats/overview/"),
  statsTrends: (range: LedgerTrendRange) =>
    api.get<LedgerTrends>("/ledger/stats/trends/", { params: { range } }),
  exportStats: (params?: Record<string, string>) => api.get<Blob>("/ledger/stats/export/", { params, responseType: "blob" }),
};
