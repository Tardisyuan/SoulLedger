import { api, fetchAllPages } from "./client";
import type { components } from "./generated/schema";

type Schemas = components["schemas"];

/**
 * The topology columns (TOPOLOGY_FIELDS), on the list row and the detail alike. All nullable: a column a
 * civilization does not use is null — 「不适用或没有出处」, not 0. 地府「一线」: `order` + `kind`; 《神曲》「漏斗」:
 * `level` / `sublevel` / `region`; 杜阿特: `order` + `fork` (PASS / FAIL; `hour` / `gate` are null in every seed
 * row, see backend/apps/actors/mythology/realms.py REALM_TOPOLOGY); 冥府「三岔」: `fork` LEFT / RIGHT.
 * `capacity` null = 未记录(不是「无限」)。 The choice fields are blank-able, so "" can arrive as well as null. The
 * unions are spelled here so `domainDisplayContract.test.tsx` sees these fields as enums.
 */
type Topology = {
  kind: "HALL" | "GATE" | "LAYER" | "PATH" | "" | null;
  region: "INFERNO" | "PURGATORIO" | "PARADISO" | "" | null;
  fork: "LEFT" | "MIDDLE" | "RIGHT" | "PASS" | "FAIL" | "" | null;
};

/**
 * A row of `GET /realms/` (RealmListSerializer). There is no name on it — not `name`, `name_zh` nor `name_local`;
 * name a realm with `realmLabel` (by code) or `name_en`. `is_retired` (`RETIRED_REALM_CODES`): listed on the admin
 * page, not offered in pickers. `is_judgment_required`: 入界前是否须经正式审判。
 */
export type Realm = Omit<Required<Schemas["RealmList"]>, keyof Topology> & Topology;

/** `GET /realms/{id}/` (RealmSerializer): the names and `description`, no `is_retired` / `is_judgment_required`. */
export type RealmDetail = Omit<Required<Schemas["Realm"]>, keyof Topology> & Topology;

/**
 * One row of `GET /realms/occupancy/` — 在押. A realm absent from the list holds 0 and had no flow today.
 * `arrived_today` / `left_today`: path entries entered / left since 0:00 in the hall's timezone (人次).
 * `avg_stay_days`: mean days the souls held now have stayed so far; null when nobody is held.
 */
export type RealmOccupancy = Schemas["RealmOccupancy"];

export const realmsApi = {
  list: async (params?: Record<string, string>) => {
    const data = await fetchAllPages<Realm>("/realms/", params);
    return { data: { results: data, count: data.length } };
  },
  get: (code: string) => api.get<RealmDetail>(`/realms/${code}/`),
  // Bare array: the action sets `pagination_class=None`.
  occupancy: () => api.get<RealmOccupancy[]>("/realms/occupancy/"),
  /**
   * The one write on a realm: `capacity` (non-negative int or null), needs
   * `realms.manage`. Any other field is a 400 server-side. Lowering it below
   * `held` is allowed — nobody moves, and new placements still go there, marked full.
   */
  setCapacity: (id: string, capacity: number | null) =>
    api.patch<RealmCapacityResult>(`/realms/${id}/`, { capacity }),
};

/** `PATCH /realms/{id}/` response: the realm (detail shape), plus what the new capacity means now — `held`, the
 *  souls in it now, and `is_full` (`held >= capacity`: the destination picker marks it full). */
export type RealmCapacityResult = Omit<Required<Schemas["RealmCapacityResult"]>, keyof Topology> & Topology;
