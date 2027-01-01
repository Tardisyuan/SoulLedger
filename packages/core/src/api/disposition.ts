import { api, responseCode, responseStatus } from "./client";
import type { components } from "./generated/schema";
import type { PaginatedResponse } from "./users";
import type { ArchiveFields } from "./archive";

type Schemas = components["schemas"];

/** 页面三段:待执行 / 执行中 / 期满。由后端的 `is_executed` 与 `expired_at` 推出。 */
export type DispositionSection = Schemas["DispositionSectionEnum"];
/** `section_counts`:当前过滤条件下每一段的总行数(忽略 `section` 本身)。 */
export type DispositionSectionCounts = Schemas["PaginatedDispositionList"]["section_counts"];

/** 列表页:项目的分页信封,多一个 `section_counts`。 */
export interface DispositionPage extends PaginatedResponse<Disposition> {
  section_counts: DispositionSectionCounts;
}

export interface DispositionListParams {
  /** 其余过滤项(`soul`、`is_executed`、`page`、`show_archived` ……)照旧是字符串。 */
  [key: string]: string | undefined;
  /** 只要某一段。 */
  section?: DispositionSection;
  /** `"false"`:藏起这一世之后已经转世的灵魂(「期满」段用);计数同样按它算。 */
  soul_reborn?: "true" | "false";
  /** `term_end`:期满近 → 远,永久 / 没有期满日的排最后(服务端 SQL 排,跨页)。前缀 `-` 反向。 */
  ordering?: "term_end" | "-term_end" | "created_at" | "-created_at" | "executed_at" | "-executed_at";
}

export interface Disposition extends ArchiveFields {
  id: string;
  soul: string;
  judgment: string;
  destination_realm: string | null;
  // Read-only display names the serializer joins in alongside the raw FK ids
  // (soul.name / destination_realm.realm_code / destination_realm.name_en).
  // Optional because they're null whenever the related row is missing.
  soul_name?: string;
  realm_code?: string;
  realm_name?: string;
  is_eternal: boolean;
  is_executed: boolean;
  executed_at: string | null;
  memory_reset: string;
  sentence_years?: number | null;
  /**
   * When the term began being counted (DispositionSerializer's HistoricalDateField
   * over term_start_year/month/day — BCE-capable, so a signed year). Null = not
   * recorded; it is deliberately NOT derived from `executed_at` (see the model).
   */
  term_start?: { year: number; month: number | null; day: number | null } | null;
  notes: string;
  created_at: string;
  // 以下由 disposition/0015 那一轮加入。服务端总会发;标为可选,是因为既有的
  // 测试夹具与页面按旧形状构造 Disposition,字段是逐步被读起来的。
  /** 期满检查写下的时间;null = 未期满。 */
  expired_at?: string | null;
  /** 刑期走完的那一天(与每日期满检查同一个算法);永久刑或缺刑期 / 起算日时为 null。 */
  term_end?: Schemas["Disposition"]["term_end"];
  section?: DispositionSection;
  /** 产生这份处置的判决;没有本地审判时为 null。 */
  verdict?: Schemas["Disposition"]["verdict"];
  /** 那份判决的文明:裁决叫什么看它(欧洲的 PURGATORY 叫炼狱)。 */
  judgment_civilization?: Schemas["Disposition"]["judgment_civilization"];
  /** 灵魂**现在**的状态。 */
  soul_state?: Schemas["CurrentStateEnum"];
  /** 这份处置所属的那一世之后,灵魂是否已经转世。 */
  soul_reborn?: boolean;
  /** 第十殿按结案时功过给的六道建议(docs/07 §四);地府以外为 null。官员可改。 */
  suggested_rebirth_form?: Schemas["Disposition"]["suggested_rebirth_form"];
  /** 为什么现在还不能执行(原审的审批流程没走完 / 被驳回 / 天平摇摆),与执行的 409 同一个码;能执行为 null。 */
  flow_waiting?: Schemas["Disposition"]["flow_waiting"];
  /** 「期满释放」可点:已执行、不是永久、没记期满,期满日已到(与每日期满检查同一条判定,2026-10-29)。 */
  can_release?: boolean;
  /** 这扇门没写刑期时的默认年数(2026-10-29);永久或没有默认为 null。等于 `sentence_years` 时页面标「默认 · 可改」。 */
  default_term_years?: number | null;
  /** 刑期超过默认十倍时写的理由;没有超过的为空。 */
  term_reason?: string;
  /** 期满之后轮到什么(2026-12-30):只有 REBIRTH 才「安排轮回」;没期满、或没有可等的为 null。 */
  after_term?: Schemas["Disposition"]["after_term"];
}

export const dispositionApi = {
  // DispositionViewSet is a plain ModelViewSet, so `list` goes through the
  // project-wide PageNumberPagination — the envelope, not a bare array.
  list: (params?: DispositionListParams) => api.get<DispositionPage>("/disposition/", { params }),
  /** 当前筛选下的 CSV(`DispositionViewSet.export`):与 `list` 同一组筛选参数;页码不要传。 */
  exportCsv: (params?: DispositionListParams) =>
    api.get<Blob>("/disposition/export/", { params, responseType: "blob" }),
  delete: (id: string) => api.delete<void>(`/disposition/${id}/`),
  /** 归档(`disposition.execute`):只收有结案判决、已服完的处置(409 `disposition_not_served`);理由必填。 */
  archive: (id: string, reason: string) => api.post<Disposition>(`/disposition/${id}/archive/`, { reason }),
  unarchive: (id: string) => api.post<Disposition>(`/disposition/${id}/unarchive/`),
  execute: (id: string, data?: object) => api.post<Disposition>(`/disposition/${id}/execute/`, data),
  /** 期满释放(`disposition.execute`,2026-10-29):记期满,受刑中的那一站结束、灵魂往下走。
   *  409 `term_not_ended` / `not_serving` / `soul_lost`(失踪期间刑期停着,召回后再放)。 */
  release: (id: string) => api.post<Disposition>(`/disposition/${id}/release/`),
};

/** 期满释放被拒的 code;别的错误为 null。 */
export function releaseRefusalOf(error: unknown): "term_not_ended" | "not_serving" | "soul_lost" | null {
  const c = responseCode(error);
  return responseStatus(error) === 409 && (c === "term_not_ended" || c === "not_serving" || c === "soul_lost") ? c : null;
}
