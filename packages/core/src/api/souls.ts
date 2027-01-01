import axios from "axios";
import { api, responseCode, responseData, responseStatus } from "./client";
import type { PaginatedResponse } from "./users";
import type { LedgerSummary, StatuteSnapshot } from "./ledger";
import type { HistoricalDate } from "../domain/dates";
import type { CivilizationOption } from "@soulledger/core/config/civilizations";
import type { components } from "./generated/schema";
import type { ArchiveFields } from "./archive";

type Schemas = components["schemas"];

/** `Soul.OriginRegion` (backend/apps/souls/models.py); "" is 不详. */
export type SoulOriginRegion = "EUROPE" | "ASIA" | "";

/** `Soul.DuatPassage`(埃及未得审判的情形,docs/01 §4.2);"" = 葬仪如常。 */
export type SoulDuatPassage = "EARLY_DEATH" | "NAMELESS" | "IMPROPER_BURIAL" | "";

/** 地府十三站(docs/06 §一);"" = 不在路上。次序与「第几站」在 `domain/diyuStations.ts`。 */
export { DIYU_STATIONS, diyuStationOrdinal } from "../domain/diyuStations";
export type SoulDiyuStation = Schemas["DiyuStationEnum"] | "";

/** 四大部洲(`Continent`,docs/07 §人道);"" = 不详。只在地府。 */
export const CONTINENTS = ["DONGSHENG", "NANZHAN", "XINIU", "BEIJULU"] as const satisfies readonly Schemas["ContinentEnum"][];
export type SoulContinent = "DONGSHENG" | "NANZHAN" | "XINIU" | "BEIJULU" | "";

/** `Soul.Baptism`(只欧洲;未受洗 / 生于基督之前且没有更重的罪 → Limbo,review E-2)。 */
export type SoulBaptism = "UNRECORDED" | "BAPTISED" | "UNBAPTISED" | "BEFORE_CHRIST";

/** `Soul.FerryPassage`(只希腊,docs/01_希腊冥府整体架构.md §2.3);"" = 已葬且有渡资。有值时滞留阿刻戎岸边,原审不能认领。 */
export type SoulFerryPassage = "UNBURIED" | "NO_FARE" | "";

/** `SoulRecord.SinGravity`(只欧洲的过,docs/03 §二);"" = 未分。结案时与裁决核对。 */
export type SoulSinGravity = "MORTAL" | "MORTAL_ABSOLVED" | "VENIAL" | "";

export interface SoulInput {
  name: string;
  // Derived, not re-listed. This union was written out by hand when
  // `Civilization` had three members, and it stayed at three after GREEK
  // (tenant `GR_HADES`) became the fourth — which `tsc` cannot notice, because
  // a hand-written union is a claim about the wire and the compiler only ever
  // checks the code against the claim. `CIVILIZATION_OPTIONS` is the frontend's
  // one list (see src/config/civilizations.ts); a copy that agrees today is not
  // the same thing as no copy.
  civilization: CivilizationOption;
  birth_date: string | null;
  /** 编辑弹层只在改过时才发这两个(`YYYY-MM-DD`,null = 清掉)。 */
  death_date?: string | null;
  fated_death_date?: string | null;
  origin_location: string;
  /** Gorgias 524a: which Greek judge tries the soul. "" = 不详. */
  origin_region?: SoulOriginRegion;
  /** 只埃及:未得审判的情形。 */
  duat_passage?: SoulDuatPassage;
  /** 只欧洲:受洗(Limbo)与否认灵魂不灭(第六圈);null = 未记录。 */
  baptism?: SoulBaptism;
  denied_immortality?: boolean | null;
  /** 只欧洲:否认灵魂不灭的临终悔改;null = 未记录。悔改了才能判炼狱。 */
  denial_repented?: boolean | null;
  /** 只欧洲:中立者(Inf. III,判有罪且没有引用更深的圈时入地狱前庭);null = 未记录。 */
  neutral_in_life?: boolean | null;
  /** 只希腊:未葬 / 无渡资。 */
  ferry_passage?: SoulFerryPassage;
  /** 所属机构(数据范围);不给按服务端默认(建人机构 > 殿根)。 */
  owner_org?: number;
  /** 只地府:这一世生在四大部洲的哪一洲;"" = 不详。 */
  birth_continent?: SoulContinent;
  current_state?: "ALIVE" | "JUDGING" | "DISPOSED" | "REINCARNATING" | "LOST" | "SETTLED";
}

/**
 * One entry of a DateProblem list (apps/souls/dates.py `DateProblem`),
 * shared shape for both the soul-level and record-level flavours below.
 * `severity` values are the lowercase strings ERROR/WARNING resolve to in
 * apps/souls/dates.py, not the uppercase convention used elsewhere in this
 * codebase (e.g. Soul.current_state) — verified against dates.py directly.
 */
interface DateProblemBase {
  severity: "error" | "warning";
  code: string;
  message: string;
}

/**
 * Soul-level date problem — the soul's own birth/death against each other
 * (`death_before_birth`, `implausible_lifespan`), from
 * `check_soul_dates`/`_soul_level_date_problems`
 * (backend/apps/souls/serializers.py). Both codes are ERROR-severity and
 * the write that would create one is refused before it lands (see
 * `_reject_errors`), so there is nothing here to acknowledge — unlike
 * `SoulRecordDateProblem` below, this shape carries no ack fields.
 */
export type SoulDateProblem = DateProblemBase;

/**
 * One record's date problem against its soul (`event_before_birth`,
 * `event_after_death`), from `SoulRecordSerializer.get_date_problems`
 * (backend/apps/souls/serializers.py). Only `event_after_death` is ever
 * acknowledgeable — see SoulViewSet.acknowledge_record_date_warning.
 */
export interface SoulRecordDateProblem extends DateProblemBase {
  acknowledged: boolean;
  acknowledged_by: string | null;
  acknowledged_at: string | null;
}

/**
 * Fields shared by SoulSerializer and SoulListSerializer
 * (backend/apps/souls/serializers.py:133 and :207).
 *
 * merit_score/demerit_score/karmic_balance are optional because both
 * serializers delete those three keys outright for role VIEWER
 * (`to_representation`, serializers.py:198-203 and :231-236).
 */
interface SoulBase {
  id: string;
  name: string;
  // Same derived list as SoulInput above, plus one value the read side can
  // carry and the write side must not: "UNKNOWN" is not a real civilization —
  // it is what the backend returns for a tenant code it doesn't recognise
  // (misconfiguration), not a choice anyone makes. That is why this is
  // `CivilizationOption | "UNKNOWN"` rather than the same type as SoulInput,
  // and why "UNKNOWN" does not belong in CIVILIZATION_OPTIONS — putting it
  // there would offer a misconfiguration in every dropdown.
  civilization: CivilizationOption | "UNKNOWN";
  current_state: "ALIVE" | "JUDGING" | "DISPOSED" | "REINCARNATING" | "LOST" | "SETTLED";
  /** HistoricalDateField: {year, month, day} | null */
  birth_date: HistoricalDate | null;
  /** HistoricalDateField: {year, month, day} | null */
  death_date: HistoricalDate | null;
  merit_score?: number;
  demerit_score?: number;
  karmic_balance?: number;
  tenant_code?: string;
  create_time?: string;
  /** Soul's own dates against each other — see SoulDateProblem. */
  date_problems: SoulDateProblem[];
}

/**
 * Element of GET /souls/ — SoulListSerializer, a strict subset of Soul.
 * `has_date_warning` and `has_record_error` are list-only
 * (backend/apps/souls/serializers.py SoulListSerializer): whether any of
 * this soul's records carries an unacknowledged `event_after_death`
 * warning, or an `event_before_birth` error, collapsed to a bool because a
 * list row has no room for the per-record breakdown the detail page shows.
 */
export type SoulListItem = SoulBase & {
  has_date_warning: boolean;
  has_record_error: boolean;
  /** True only on rows a `show_archived` list brought back; the default list excludes archived souls. */
  is_archived?: boolean;
  /** 本世饮孟婆汤的时刻;没饮是 null(列表的孟婆汤列,只对轮回中的地府灵魂有意义)。 */
  soup_taken_at?: string | null;
};

/** 200 body of GET /souls/{id}/ — SoulSerializer. */
export interface Soul extends SoulBase, ArchiveFields {
  /** 所属机构(数据范围):id 与名字;持 `soul.update` 可改(`PATCH owner_org`,目标在自己的范围内)。 */
  owner_org?: number | null;
  owner_org_name?: string | null;
  owner_org_name_en?: string | null;
  /** 本世已批准的转生申请里灵魂选的道;办转世时默认选它,改道要写原因(2026-10-29)。没有为 null。 */
  desired_rebirth_form?: string | null;
  /** 没有申请时的默认:系统按功过建议的道,改了也要写原因(2027-01-01)。null = 没有建议,由官员定。 */
  suggested_rebirth_form?: string | null;
  /** 已提请、等灵魂在 App 里答复的改道;没有为 null。 */
  proposed_rebirth_form?: string | null;
  /** The last day of the rebirth place this soul holds for `desired_rebirth_form`; null = none held. */
  rebirth_seat_held_until?: string | null;
  /** The date of death can no longer be corrected: a case has opened on it. */
  death_date_locked?: boolean;
  /** 本世饮孟婆汤的时刻(只在中国/地府);没饮是 null。转世完成时清空。 */
  soup_taken_at?: string | null;
  /** 灵魂编号(登录名);还没开过号是 null。不论调用者有没有账号权限都给。 */
  soul_code?: string | null;
  birth_name?: string;
  origin_location: string;
  origin_region?: SoulOriginRegion;
  description: string;
  tenant?: number;
  update_time?: string;
  /** Nested by SoulSerializer (`records = SoulRecordSerializer(many=True)`). */
  records?: SoulRecordEntry[];
  /** 0 until the first rebirth, N after the N-th (SoulSerializer.life_index). */
  life_index?: number;
  /** What the previous life handed to this one — the base every recalculation
   * starts from (Soul.inherited_merit/inherited_demerit). Absent for VIEWER,
   * like the scores. */
  inherited_merit?: number;
  inherited_demerit?: number;
  /** 原属租户(2026-09-17:调拨是暂居)。`tenant` / `civilization` 是此刻管辖;转生资格按原属。 */
  home_tenant?: { code: string; display_name: string };
  home_civilization?: string;
  /** True while the soul is dispatched away from its home tenant. */
  is_residing?: boolean;
  /**
   * 阳寿(2026-10-24,只地府):生死簿上注定的死期,官员登记。死亡早于它 = 枉死,审判候到这一天
   * (`Judgment.untimely` / `held_until`)。null = 没登记。
   */
  fated_death_date?: HistoricalDate | null;
  /** 埃及(review P2-9):未得审判的情形,官员登记;"" = 葬仪如常(木乃伊 70 天后入殿)。 */
  duat_passage?: SoulDuatPassage;
  /** 欧洲(review E-2):受洗决定 Limbo;否认灵魂不灭决定第六圈。别的文明恒为 UNRECORDED / null。 */
  baptism?: SoulBaptism;
  denied_immortality?: boolean | null;
  /** 只欧洲:否认灵魂不灭的临终悔改;null = 未记录。悔改了才能判炼狱。 */
  denial_repented?: boolean | null;
  /** 只欧洲:中立者(Inf. III,判有罪且没有引用更深的圈时入地狱前庭);null = 未记录。 */
  neutral_in_life?: boolean | null;
  /** 只欧洲:封圣审查通过的时刻;null = 没有封圣。只读。 */
  canonized_at?: string | null;
  /** 只希腊:未葬 / 无渡资。 */
  ferry_passage?: SoulFerryPassage;
  /** 未葬且死后满一百年(Aen. 6.325-330,`apps/souls/acheron.py`):不再滞留岸边。只读。 */
  ferry_century_passed?: boolean;
  /** 地府十三站:此刻在哪一站;"" = 不在路上。只读,挪站走 `soulsApi.moveStation`。 */
  diyu_station?: SoulDiyuStation;
  /** 地府四大部洲:这一世生在哪一洲;"" = 不详。 */
  birth_continent?: SoulContinent;
}

/**
 * One row of SoulRecordSerializer (backend/apps/souls/serializers.py:80) —
 * the element type of GET /souls/{id}/records/ and of Soul.records.
 *
 * This is NOT the same shape as LedgerRecord: the ledger summary renames
 * record_type→type and weight→original_weight and adds the decay figures.
 */
export interface SoulRecordEntry {
  id: string;
  record_type: string;
  category: string;
  civilization: string;
  description: string;
  weight: number;
  /** HistoricalDateField: {year, month, day} | null */
  event_date: HistoricalDate | null;
  is_milestone: boolean;
  evidence_json?: Record<string, unknown>;
  recorded_at: string;
  /** Life index this deed belongs to; 0 is the first life (SoulRecord.cycle). */
  cycle: number;
  /** This record's event date against its soul's — see SoulRecordDateProblem. */
  date_problems: SoulRecordDateProblem[];
  /** Article this deed is filed under (Statute id); the snapshot is what it said when cited. */
  statute?: string | null;
  statute_snapshot?: StatuteSnapshot | null;
  /** souls.life_stages / souls.evidence_sources members; "" = unrecorded. */
  life_stage?: string;
  evidence_source?: string;
  evidence_note?: string;
  /** 只欧洲的过:大罪 / 小罪;"" = 未分。 */
  sin_gravity?: SoulSinGravity;
  /** 超度回向的确认与补记理由,见 `RecordConfirmation`(`./ledger`)。 */
  confirmation?: string;
  confirmation_note?: string;
  confirmation_asked_by?: number | null;
  late_reason?: string;
}

// Backward-compatible alias. NOTE: this is an alias for the *soul*, not for a
// ledger row — a soul record is SoulRecordEntry above.
export type SoulRecord = Soul;

/**
 * Body of POST /souls/batch-recycle/ — 1 to 100 distinct soul ids and the reason (required: every soul that goes to
 * the bin says why).
 */
export type SoulBatchRecycleRequest = Schemas["SoulBatchRecycle"];
/** 200 body: every id recycled, in request order, each with its own cascade id. */
export type SoulBatchRecycleResult = Schemas["SoulBatchRecycleResult"];
/**
 * 404 / 409 body. The batch is all-or-nothing: on either status NOTHING was
 * recycled, and `ids` names every offending id. 400 (malformed, empty, over
 * 100, duplicate ids) is DRF's ordinary field-error body, not this shape.
 */
export type SoulBatchRecycleError = Schemas["SoulBatchRecycleError"];

/**
 * The `code`s a refused batch carries — `not_found` (404: another tenant's,
 * already deleted, archived or nonexistent; indistinguishable, as on the single
 * delete) and `not_deletable` (409: a concluded judgment; `archivable` says
 * archive is the way). Checked both ways against the generated enum below.
 */
export const SOUL_BATCH_RECYCLE_ERROR_CODES = [
  "not_found",
  "not_deletable",
] as const satisfies readonly Schemas["SoulBatchRecycleErrorCodeEnum"][];

export type SoulBatchRecycleErrorCode = (typeof SOUL_BATCH_RECYCLE_ERROR_CODES)[number];

// The reverse direction `satisfies` cannot give: a code the backend adds and
// this list lacks is a compile error here, not a silently unhandled branch.
const _everyBatchRecycleCodeIsListed: Record<Schemas["SoulBatchRecycleErrorCodeEnum"], SoulBatchRecycleErrorCode> = {
  not_found: "not_found",
  not_deletable: "not_deletable",
};
void _everyBatchRecycleCodeIsListed;

/**
 * The refusal body of a failed `batchRecycle`, or `null` when the failure is
 * anything else (400 field errors, 403, network). Reads `code` rather than the
 * status so a 404 from a proxy is not mistaken for a named-ids refusal.
 */
export function soulBatchRecycleErrorOf(error: unknown): SoulBatchRecycleError | null {
  if (!axios.isAxiosError(error)) return null;
  const data = error.response?.data as Partial<SoulBatchRecycleError> | undefined;
  if (!data || !Array.isArray(data.ids)) return null;
  return (SOUL_BATCH_RECYCLE_ERROR_CODES as readonly unknown[]).includes(data.code)
    ? (data as SoulBatchRecycleError)
    : null;
}

/**
 * One stop of `GET /souls/{id}/path/` (SoulPathEntrySerializer). `left_at`
 * null is where the soul is now — at most one per soul
 * (`soulpath_one_open_entry_per_soul`). `realm_id` null: the realm row was
 * deleted after the stop was written.
 */
export interface SoulPathEntry {
  id: string;
  sequence: number;
  realm_id: string | null;
  realm_code: string | null;
  entered_at: string;
  left_at: string | null;
}

// ── CSV import (backend/apps/souls/importer.py) ────────────────────────────

/** 200 of POST /souls/import/preview/, and the 422 body of …/import/commit/ (nothing written). */
export type SoulImportPreview = Schemas["SoulImportPreview"];
export type SoulImportRow = Schemas["SoulImportRow"];
export type SoulImportCommitResult = Schemas["SoulImportCommit"];
/** 400 body: the file as a whole is unusable (`code`, plus `columns` / `max_rows` / `max_bytes` where they apply). */
/**
 * What the screens read off a refused file: its `code` and the code's own fields. Looser than the problem body in the
 * schema on purpose — the screens also hold a local `{ code: "unknown" }` when the refusal is not one of these.
 */
export type SoulImportFileError = Omit<Partial<Schemas["SoulImportFileError"]>, "code"> & { code: string };

/**
 * Most data rows one import or 出身地域补录 file may carry: `MAX_ROWS` in backend/apps/souls/importer.py
 * (both endpoints read it). The dialogs say it before any file is sent, so they cannot take it from a
 * response; backend/tests/test_soul_csv_import.py holds the two equal.
 */
export const SOUL_FILE_MAX_ROWS = 1000;

/** Columns of the import file, in template order. `name` and `civilization` are required. */
export const SOUL_IMPORT_COLUMNS = [
  "name",
  "civilization",
  "birth_date",
  "death_date",
  "origin_location",
  "birth_name",
  "description",
  "origin_region",
] as const;

/** Row-level `code`s (importer.py): the web has a message for each. */
export const SOUL_IMPORT_ROW_CODES = [
  "required",
  "too_long",
  "too_many_cells",
  "invalid_civilization",
  "civilization_mismatch",
  "invalid_origin_region",
  "invalid_characters",
  "invalid_date",
  "birth_in_future",
  "death_in_future",
  "death_before_birth",
  "implausible_lifespan",
  "duplicate_in_file",
  "duplicate_existing",
] as const;

/** File-level `code`s (400). `no_tenant` and DRF's own `file` error are folded into "unknown" by the web. */
export const SOUL_IMPORT_FILE_CODES = [
  "file_too_large",
  "bad_encoding",
  "bad_encoding_gbk",
  "empty_file",
  "no_rows",
  "duplicate_columns",
  "unknown_columns",
  "missing_columns",
  "too_many_rows",
  "malformed_csv",
  "no_tenant",
] as const;

// ── origin_region backfill (backend/apps/souls/region_update.py) ──────────────

/** 200 of POST /souls/region-update/preview/. Rows not `ok` / `unchanged` are the ones commit skips. */
export type SoulRegionUpdatePreview = Schemas["SoulRegionUpdatePreview"];
export type SoulRegionUpdateRow = Schemas["SoulRegionUpdateRow"];
/** 200 of …/region-update/commit/: counts, and `rows` = the skipped rows only. */
export type SoulRegionUpdateCommitResult = Schemas["SoulRegionUpdateCommit"];

/** The 400 file-level refusal in an axios error, or `null` for any other failure. */
export function soulImportFileErrorOf(error: unknown): SoulImportFileError | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 400) return null;
  const data = error.response.data as Partial<SoulImportFileError> | undefined;
  return data && typeof data.code === "string" && data.code !== "invalid" ? (data as SoulImportFileError) : null;
}

/** The 422 body of a refused commit (rows with errors), or `null`. */
export function soulImportRowsRefusalOf(error: unknown): SoulImportPreview | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 422) return null;
  const data = error.response.data as Partial<SoulImportPreview> | undefined;
  return data && Array.isArray(data.rows) ? (data as SoulImportPreview) : null;
}

/** A soul of the same name and birth date, as the 409 `duplicate_soul` of `POST /souls/` lists it. */
export type DuplicateSoul = Pick<Soul, "id" | "name" | "soul_code" | "current_state" | "origin_location">;

/** The hall already has a soul of this name and birth date: those the caller may see (possibly none). Sending
 *  `allow_duplicate: true` creates it anyway. null for any other error. */
export function duplicateSoulsOf(error: unknown): DuplicateSoul[] | null {
  if (responseStatus(error) !== 409 || responseCode(error) !== "duplicate_soul") return null;
  return responseData<{ existing?: DuplicateSoul[] }>(error)?.existing ?? [];
}

export const soulsApi = {
  list: (params?: {
    page?: number;
    search?: string;
    civilization?: string;
    state?: string;
    karma_min?: number;
    karma_max?: number;
    ordering?: string;
    // String, not boolean — this travels through useSouls's
    // Record<string, string | number | undefined> params bag the same way
    // every other filter here does. "true" — souls.filters.SoulFilter's
    // has_date_problem is a django-filter BooleanFilter, which parses the
    // string the same as it would a real query-string value.
    has_date_problem?: string;
    /** UUID of one CSV import batch (SoulImportCommitResult.batch_id). */
    import_batch?: string;
    /** "1": include archived souls (default excludes them; the detail page is where they are unarchived). */
    show_archived?: string;
  }) => api.get<PaginatedResponse<SoulListItem>>("/souls/", { params }),
  get: (id: string) => api.get<Soul>(`/souls/${id}/`),
  create: (data: object) => api.post<Soul>("/souls/", data),
  update: (id: string, data: Partial<SoulInput>) => api.patch<Soul>(`/souls/${id}/`, data),
  /** 移入回收站;理由选填,写进审计日志与回收站那一行。 */
  /** 移入回收站;理由必填(400 `reason_required`)。 */
  delete: (id: string, reason: string) => api.delete<void>(`/souls/${id}/`, { data: { reason } }),
  /** 归档(`soul.delete`):只收有结案判决的灵魂;理由必填,记入审计日志。 */
  archive: (id: string, reason: string) => api.post<Soul>(`/souls/${id}/archive/`, { reason }),
  unarchive: (id: string) => api.post<Soul>(`/souls/${id}/unarchive/`),
  // All or nothing — see SoulBatchRecycleError. Same codename as `delete`.
  batchRecycle: (data: SoulBatchRecycleRequest) =>
    api.post<SoulBatchRecycleResult>("/souls/batch-recycle/", data),
  // The batch bar's 「导出」: a CSV of the selected souls, scoped like the list (`soul.read`).
  export: (ids: string[]) =>
    api.get<Blob>("/souls/export/", { params: { ids: ids.join(",") }, responseType: "blob" }),
  /** 列表页「导出 CSV」:与 `list` 同一组筛选 / 搜索 / 排序 / 租户划界,不分页(同一个 `export` 动作,不带 `ids`);页码参数不要传。 */
  exportCsv: (params?: Record<string, string | number | undefined>) =>
    api.get<Blob>("/souls/export/", { params, responseType: "blob" }),
  // Bulk CSV import, two steps. `soul.create`. Preview writes nothing; commit is all or nothing
  // and re-validates the file itself (422 + preview body when any row has an error).
  importPreview: (data: FormData) =>
    api.post<SoulImportPreview>("/souls/import/preview/", data, {
      headers: { "Content-Type": "multipart/form-data" },
    }),
  importCommit: (data: FormData) =>
    api.post<SoulImportCommitResult>("/souls/import/commit/", data, {
      headers: { "Content-Type": "multipart/form-data" },
    }),
  // origin_region backfill, two steps. `soul.update`. Preview writes nothing; commit re-validates and
  // writes the changed rows, skipping rows in error (not all or nothing over rows, but one transaction).
  regionUpdatePreview: (data: FormData) =>
    api.post<SoulRegionUpdatePreview>("/souls/region-update/preview/", data, {
      headers: { "Content-Type": "multipart/form-data" },
    }),
  regionUpdateCommit: (data: FormData) =>
    api.post<SoulRegionUpdateCommitResult>("/souls/region-update/commit/", data, {
      headers: { "Content-Type": "multipart/form-data" },
    }),
  die: (id: string, data?: object) => api.post<Soul>(`/souls/${id}/die/`, data),
  transition: (id: string, data: object) => api.post<Soul>(`/souls/${id}/transition/`, data),
  /** 挪到十三站的某一站(只地府、不在世、未终局;409 `not_diyu` / `alive` / `soul_settled` / `still_on_trial`)。
      往回挪必须带 `reason`(≤500,否则 400 `reason_required`);往前挪不带这个字段。 */
  moveStation: (id: string, station: Schemas["DiyuStationEnum"], reason?: string) =>
    api.post<Soul>(`/souls/${id}/station/`, reason ? { station, reason } : { station }),
  /** ADMIN 更正:SETTLED → DISPOSED,必须带原因;不是状态流转,后端单独记 SETTLEMENT_CORRECTED 事件。
      400 的 `error` 是后端的那句话(没有原因 / 不是 SETTLED)。 */
  correctSettlement: (id: string, reason: string) =>
    api.post<Soul>(`/souls/${id}/correct_settlement/`, { reason }),
  karma: (id: string) => api.get<LedgerSummary>(`/souls/${id}/karma/`),
  addRecord: (id: string, data: object) => api.post<SoulRecordEntry>(`/souls/${id}/add_record/`, data),
  /** PATCH /souls/{id}/records/{recordId}/ —— 改一条已入簿的功过(部分更新;soul.update)。 */
  updateRecord: (id: string, recordId: string, data: object) =>
    api.patch<SoulRecordEntry>(`/souls/${id}/records/${recordId}/`, data),
  /** POST /souls/{id}/records/{recordId}/confirm/ —— 超度回向的确认:录的人之外的官员点头才计分。 */
  decideDedication: (id: string, recordId: string, decision: "CONFIRM" | "REFUSE", reason = "") =>
    api.post<SoulRecordEntry>(`/souls/${id}/records/${recordId}/confirm/`, { decision, reason }),
  // Bare array — the action returns `Response(serializer.data)` directly
  // (backend/apps/souls/views.py:164), not a pagination envelope.
  records: (id: string) => api.get<SoulRecordEntry[]>(`/souls/${id}/records/`),
  // 行程:oldest stop first, bare array (`pagination_class=None`).
  path: (id: string) => api.get<SoulPathEntry[]>(`/souls/${id}/path/`),
  // Both require soul.update (backend/apps/souls/views.py extra_permissions)
  // and act on the authenticated user only — no body to send.
  acknowledgeDateWarning: (soulId: string, recordId: string) =>
    api.post<SoulRecordEntry>(`/souls/${soulId}/records/${recordId}/acknowledge-date-warning/`),
  unacknowledgeDateWarning: (soulId: string, recordId: string) =>
    api.post<SoulRecordEntry>(`/souls/${soulId}/records/${recordId}/unacknowledge-date-warning/`),
};
