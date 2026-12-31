/** 城隍初审:解送 / 退回只给持 city_god.execute 的人画(后端 city_god_views 两个动作都要它;RBAC A6;2026-10-29 从 judgment.execute 拆出)。 */
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import { cityGodCasesApi } from "@soulledger/core/api/judgment";

import { CityGodCase } from "../screens/cityGod";
import { OFFICER, renderOfficer } from "./harness";

let mockStatus = "PENDING";
jest.mock("@soulledger/core/api/judgment", () => ({
  ...jest.requireActual("@soulledger/core/api/judgment"),
  cityGodCasesApi: {
    resubmit: jest.fn(async () => ({ data: {} })),
    get: jest.fn(async () => ({
      data: {
        id: "cg-1", case_number: "CN-1", city_god_name: "城隍甲", soul_name: "李白", city_god_status: mockStatus, untimely: false,
        origin_location: "长安", soul_birth_year: 701, soul_death_year: 762, soul_fated_death_year: 762, registered_via: "MANUAL",
        created_at: "2026-10-09T01:00:00Z", can_act: true, returned_at: null, city_god_note: "",
      },
    })),
  },
}));

const view = (permissions: string[]) => renderOfficer(<CityGodCase id="cg-1" onSettled={() => {}} onDone={() => {}} />, { user: { ...OFFICER, permissions } });

it("without city_god.execute: the case, but no 解送 / 退回 — judgment.execute no longer opens them", async () => {
  view(["city_god.read", "judgment.execute"]);
  expect(await screen.findByTestId("city-god-case")).toBeTruthy();
  expect(screen.queryByTestId("city-god-send-on")).toBeNull();
  expect(screen.queryByTestId("city-god-return")).toBeNull();
});

it("with city_god.execute: both", async () => {
  view(["city_god.read", "city_god.execute"]);
  expect(await screen.findByTestId("city-god-send-on")).toBeTruthy();
  expect(screen.getByTestId("city-god-return")).toBeTruthy();
});

it("a returned case: 已补正 for city_god.manage only, and it sends the case back", async () => {
  mockStatus = "RETURNED";
  const { unmount } = view(["city_god.read", "city_god.execute"]);
  expect(await screen.findByTestId("city-god-case-returned")).toBeTruthy();
  expect(screen.queryByTestId("city-god-send-on")).toBeNull(); // not before it is corrected (409 correction_pending)
  expect(screen.queryByTestId("city-god-resubmit")).toBeNull();
  unmount();
  view(["city_god.read", "city_god.execute", "city_god.manage"]);
  fireEvent.press(await screen.findByTestId("city-god-resubmit"));
  await waitFor(() => expect(cityGodCasesApi.resubmit).toHaveBeenCalledWith("cg-1"));
});
