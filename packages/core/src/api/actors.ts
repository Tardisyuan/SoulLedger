import { api, fetchAllPages } from "./client";
import type { components } from "./generated/schema";

type Schemas = components["schemas"];

/**
 * A row of `GET /actors/` (ActorListSerializer): id, name, civilization, role, realm_code, display_name,
 * display_title (both localized by the backend), is_active, assessor_index. Nothing else — `/actors` once read
 * `title`, `name_zh` and `description` off list rows and got undefined for all 130 of them.
 *
 * `assessor_index`: the seat on the Forty-Two Assessors of Ma'at (Book of the Dead ch. 125), or null for an actor
 * who holds none. The list projects this one key out of `powers_json`; the value is the order the papyrus seats
 * them in, which is NOT their alphabetical order.
 */
export type Actor = Required<Schemas["ActorList"]>;

/** `GET /actors/{id}/` (ActorSerializer): the names, titles, description, `powers_json` and `icon_url`. No
 *  `display_*` and no `assessor_index`. `powers_json` is a JSONField (`unknown` in the schema). */
export type ActorDetail = Omit<Required<Schemas["Actor"]>, "powers_json"> & { powers_json: Record<string, unknown> };

export const actorsApi = {
  list: async (params?: Record<string, string>) => {
    const data = await fetchAllPages<Actor>("/actors/", params);
    return { data: { results: data, count: data.length } };
  },
  get: (id: string) => api.get<ActorDetail>(`/actors/${id}/`),
};
