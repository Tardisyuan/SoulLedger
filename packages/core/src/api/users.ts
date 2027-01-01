import axios from "axios";
import { api } from "./client";
import type { components } from "./generated/schema";

type Schemas = components["schemas"];

/**
 * UserManagementSerializer (backend/apps/authentication/serializers.py) — the read shape of list / retrieve and of
 * the actions that answer with the row (activate, deactivate, assign_roles, migrate-civilization, invite).
 * `Required`: the schema has no request/response split (no COMPONENT_SPLIT_REQUEST), so a writable field with a
 * default reads as optional, yet a ModelSerializer sends every field it lists. `extra_roles` is a JSONField, which
 * the schema can only call `unknown`; the model stores role names only.
 */
export type User = Required<Omit<Schemas["UserManagement"], "extra_roles">> & {
  readonly extra_roles: string[];
  readonly display_name?: string;
  /** 邀请发出 7 天还没接受,链接已失效;`invite_pending` 仍为 true。 */
  readonly invite_expired?: boolean;
  /** 登录过的人,密码被管理员重置了还没重设(不是待接受邀请)。 */
  readonly password_reset_pending?: boolean;
};
export type UserMfaRef = Schemas["UserMfaRef"];
/** 201 of POST /users/ (UserCreateSerializer): `tenant` / `organization` are ids here, not the read refs. */
export type CreatedUser = Required<Omit<Schemas["UserCreate"], "password">>;
/** 200 of PATCH /users/{id}/ (UserUpdateSerializer): the writable fields only, no `id`. */
export type UpdatedUser = Required<Schemas["UserUpdate"]>;

export type CreateUserInput = Omit<Schemas["UserCreate"], "id">;
/** `organization: null` clears it. Must be in the edited user's own tenant (400 otherwise). */
export type UpdateUserInput = Schemas["PatchedUserUpdate"] & HandoverTo;

/** 换角色时手上有办不下去的在途的事:带上接手人,移交与改角色同一个事务;不带是 409 `officer_has_open_work`。 */
export interface HandoverTo {
  handover_to?: number;
}

/** POST /users/{id}/assign_roles/ —— 至少给一项。`extra_roles` 整表替换(`[]` 清空);不含 ADMIN / SOUL。 */
export type AssignRolesInput = Omit<Schemas["AssignRoles"], keyof Schemas["SecondFactorProof"]> & HandoverTo;

/** 选中了而批量没动的一个人与原因。别殿的、不存在的只有编号,`username` 为空。 */
export interface SkippedOfficer {
  id: string;
  username: string;
  reason: "not_found" | "self" | "admin_account" | "target_outranks_caller" | "already_active" | "already_inactive";
}

/** 200 body of POST /users/batch_activate/ and /batch_deactivate/. `updated` 只数真改了的;没动的人在 `skipped`。 */
export type UserBatchUpdateResult = Schemas["UserBatchUpdateResult"] & { skipped?: SkippedOfficer[] };

/** 200 body of POST /users/batch_deactivate/ (2026-10-27): 手上没事的人停用(`updated`);还有在途的事的官员不停,列在 `held`。 */
export type UserBatchDeactivateResult = Schemas["UserBatchDeactivateResult"] & { skipped?: SkippedOfficer[] };

export interface UserFilters {
  page?: number;
  role?: string;
  is_active?: boolean;
  search?: string;
  /** Exact username (not a contains-search): `/users?username=<u>` locates one account. */
  username?: string;
  [key: string]: string | number | boolean | undefined;
}

export interface PaginatedResponse<T> {
  count: number;
  /** Only the logs that stop counting at 10 000 (events, audit): there are more than `count`. */
  count_capped?: boolean;
  next: string | null;
  previous: string | null;
  results: T[];
}

/** 200 body of POST /users/import_csv/. UserImportResultSerializer describes this and the preview at once, every
 *  field optional; without `dry_run` the view sends these three. `invited`: of `created`, the rows that got an
 *  invite email instead of an initial password. */
export type UserImportResult = Required<Pick<Schemas["UserImportResult"], "created" | "invited" | "errors">>;

/** One row of the import preview (`dry_run=1`); `errors[].code` are `users.import.row_codes.*`. Never carries the password.
 *  The schema has `rows` as free dicts (`ListField(DictField())`), so the row stays written out here. */
export interface UserImportRow {
  row: number;
  status: "ok" | "error";
  values: { username: string; display_name: string };
  /** `invite` = email and no password (the person sets their own); `password` = initial password in the file. */
  delivery: "invite" | "password";
  errors: { field: string; code: string }[];
}

/** 200 body of POST /users/import_csv/ with `dry_run=1`: nothing written. */
export type UserImportPreview = Required<Pick<Schemas["UserImportResult"], "total" | "ok_count" | "error_count">> & {
  rows: UserImportRow[];
};

/** 400 body: the file as a whole is unusable (`bad_encoding` / `empty_file` / `missing_columns` /
 * `file_too_large` / `too_many_rows`, the last two with `max_bytes` / `max_rows`). */
export interface UserImportFileError {
  code: string;
  columns?: string[];
  max_rows?: number;
  max_bytes?: number;
}

export function userImportFileErrorOf(error: unknown): UserImportFileError | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 400) return null;
  const data = error.response.data as Partial<UserImportFileError> | undefined;
  return data && typeof data.code === "string" && data.code !== "invalid" ? (data as UserImportFileError) : null;
}

/** POST /users/invite/ body. `tenant` = hall code, only for the global admin; blank username falls back to the email's local part. */
export type OfficerInviteInput = Schemas["OfficerInvite"];

/** 400 problem `{code, detail, field?}` of the invite and handover routes; branch on `code`, place on `field`. */
export interface OfficerRefusal {
  code: string;
  field?: string;
}

export function officerRefusalOf(error: unknown): OfficerRefusal | null {
  if (!axios.isAxiosError(error) || !error.response) return null;
  const data = error.response.data as (Partial<OfficerRefusal> & { problems?: string[] }) | undefined;
  // A validation problem (`invalid`) is the serializer's field errors, not one of these refusals.
  return data && typeof data.code === "string" && data.code !== "invalid" ? (data as OfficerRefusal) : null;
}

/** 200 of POST /judgment/handover/preview/. `appeals` excludes `appeals_returned_to_pool`; `city_gods` are names;
 *  `letters_kept`: 操作人不持 soul_inbox.reply 时不移交、留在交出人名下的书信(不计入 `letters`)。
 *  `sentence_requests`: 等交出人批的受刑请求,不移交。 */
export type HandoverPreview = Schemas["HandoverPreview"];

/** 200 of POST /judgment/handover/: what actually moved. */
export type HandoverResult = Schemas["HandoverResult"];

/** 409 `handover_blocked` carries the same `problems` as the preview. */
export function handoverProblemsOf(error: unknown): HandoverPreview["problems"] | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 409) return null;
  const data = error.response.data as { problems?: HandoverPreview["problems"] } | undefined;
  return Array.isArray(data?.problems) ? data.problems : null;
}

/** 409 `officer_has_open_work` of deactivate, delete and a role change: the handover-preview counts, keyed by user id. */
export function openWorkOf(error: unknown): Schemas["OfficerHasOpenWork"]["open_work"] | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 409) return null;
  const data = error.response.data as Partial<Schemas["OfficerHasOpenWork"]> | undefined;
  return data?.code === "officer_has_open_work" && data.open_work ? data.open_work : null;
}

/** A row of GET /judgment/handover/officers/: an active officer of one hall, three facts only. */
export type HandoverOfficer = Schemas["HandoverOfficer"];

export const handoverApi = {
  /** `judgment.assign`. Hall officers see their own hall; a global ADMIN names it with `tenant`. */
  officers: (tenant?: number | null) =>
    api.get<HandoverOfficer[]>("/judgment/handover/officers/", { params: tenant == null ? {} : { tenant } }),
  /** `to` 省略 = 只数件数(停用前的提醒)。 */
  preview: (from: number, to?: number) => api.post<HandoverPreview>("/judgment/handover/preview/", to == null ? { from } : { from, to }),
  commit: (from: number, to: number) => api.post<HandoverResult>("/judgment/handover/", { from, to }),
};

/**
 * The caller's own second factor, required when the target is another ADMIN (2026-10-29 decision 8): only the
 * hall-less ADMIN may reset / deactivate / delete / edit another administrator, and each such request carries
 * a current 6-digit code (`totp`) or one unused recovery code (`recovery`, spent). Without it the server answers
 * 403 `second_factor_required`; a wrong code is 400 (with `remaining_attempts`), five wrong lock it (429).
 */
export type SecondFactorProof = Required<Schemas["SecondFactorProof"]>;

/** 200 body of `reset_password`: a one-time link (24 h) to set a new password, for the administrator to hand over. */
export type PasswordResetLink = Schemas["PasswordResetResult"];

/** The four rows of the migrate dialog's blocked state (`GET /users/{id}/migrate-civilization/open-work/` and the
 *  `open_work` of its 409 `account_has_open_work`). Zero rows are not shown. `kinds`: the count per kind behind them. */
export type MigrateOpenWork = Schemas["MigrateOpenWork"];

/** POST /users/{id}/migrate-civilization/ body (SYSTEM_ADMIN). `tenant` = hall code; omitted for a civilization ADMIN. */
export type MigrateCivilizationInput = Omit<Schemas["MigrateCivilization"], keyof Schemas["SecondFactorProof"]>;

export const usersApi = {
  /** `user.manage`. 201 = new, 200 = re-sent to a still-pending address. 400 `{code, field}`. */
  invite: (data: OfficerInviteInput) => api.post<User>("/users/invite/", data),
  list: (params?: Record<string, string | number | undefined>) => api.get<PaginatedResponse<User>>("/users/", { params }),
  get: (id: string) => api.get<User>(`/users/${id}/`),
  create: (data: CreateUserInput) => api.post<CreatedUser>("/users/", data),
  update: (id: string, data: UpdateUserInput, proof?: SecondFactorProof) =>
    api.patch<UpdatedUser>(`/users/${id}/`, { ...data, ...proof }),
  /** Into the recycle bin; same closing as deactivate (signed out everywhere). 400 `cannot_delete_self`, 409 `officer_has_open_work`. */
  delete: (id: string, proof?: SecondFactorProof) => api.delete<void>(`/users/${id}/`, proof ? { data: proof } : undefined),
  activate: (id: string) => api.post<User>(`/users/${id}/activate/`),
  /** An officer still holding open work is a 409 `officer_has_open_work` (`openWorkOf`) unless `handoverTo` names an
   *  active officer of the same hall: then the handover and the deactivation are one transaction (400 `invalid_target`,
   *  409 `handover_blocked` with `problems`, as the handover route). */
  deactivate: (id: string, handoverTo?: number, proof?: SecondFactorProof) =>
    api.post<User>(`/users/${id}/deactivate/`, { ...(handoverTo == null ? {} : { handover_to: handoverTo }), ...proof }),
  assignRoles: (id: string, data: AssignRolesInput, proof?: SecondFactorProof) =>
    api.post<User>(`/users/${id}/assign_roles/`, { ...data, ...proof }),
  batchActivate: (userIds: string[]) => api.post<UserBatchUpdateResult>("/users/batch_activate/", { user_ids: userIds }),
  batchDeactivate: (userIds: string[]) => api.post<UserBatchDeactivateResult>("/users/batch_deactivate/", { user_ids: userIds }),
  export: () => api.get<Blob>("/users/export_csv/", { responseType: "blob" }),
  /** `user.manage`. The old password is void at once and every session ends; 200 `{link, expires_in}`: a one-time
   *  link (24 h) the administrator hands over, on which the officer sets a password. No password is ever returned. */
  resetPassword: (id: string | number, proof?: SecondFactorProof) =>
    api.post<PasswordResetLink>(`/users/${id}/reset_password/`, proof ?? {}),
  /** ADMIN. Clears the authenticator, recovery codes and 「不再询问」 devices, revokes every refresh token;
   *  the reason is required and audited. 409 `not_enabled` on a row that has it off. */
  resetMfa: (id: string | number, reason: string, proof?: SecondFactorProof) =>
    api.post<Schemas["DetailResponse"]>(`/users/${id}/reset-mfa/`, { reason, ...proof }),
  /** SYSTEM_ADMIN. Open work that blocks moving this account to another civilization. */
  migrateOpenWork: (id: string | number) =>
    api.get<MigrateOpenWork>(`/users/${id}/migrate-civilization/open-work/`),
  /** SYSTEM_ADMIN. Hall, organization and civilization in one change; every session of the account ends. 400 with
   *  the condition's `code` (`reason_required`, `hall_required` …), 409 `account_has_open_work` / `soul_account`. */
  migrateCivilization: (id: string | number, data: MigrateCivilizationInput, proof?: SecondFactorProof) =>
    api.post<User>(`/users/${id}/migrate-civilization/`, { ...data, ...proof }),
  /** The import's first step: same row checks as `import`, nothing written. */
  // `dry_run` rides in the query: core has no DOM types, so the FormData it is handed can only be passed through.
  importPreview: (data: FormData) =>
    api.post<UserImportPreview>("/users/import_csv/?dry_run=1", data, {
      headers: { "Content-Type": "multipart/form-data" },
    }),
  import: (data: FormData) => api.post<UserImportResult>("/users/import_csv/", data, {
    headers: { "Content-Type": "multipart/form-data" },
  }),
};
