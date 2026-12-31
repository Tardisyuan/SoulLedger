/** 页头的殿名(`useHall`):本殿自己的名字(用户 2027-01-01,推翻 2026-10-02 的「<冥界名> · 第十殿」)。 */
import { renderHook } from "@testing-library/react";
import { useHall } from "@/src/components/plaque/useHall";
import { tenantLabel } from "@/src/lib/domainNames";

type MockUser = { id: number; role: string; tenant?: { code?: string; display_name: string; hall_names?: Record<string, string> } };
let currentUser: MockUser = { id: 5, role: "JUDGE" };
let mockLocale = "zh-Hans";
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: currentUser }) }));
jest.mock("@/src/contexts/I18nContext", () => ({
  useI18n: () => ({ ...require("./support/mocks").i18nMock({ params: "colon", hydrated: true }).useI18n(), locale: mockLocale }),
}));

const at = (code: string, hall_names?: Record<string, string>) => {
  currentUser = { id: 5, role: "JUDGE", tenant: { code, display_name: "Some Afterlife", hall_names } };
};
const hall = (place?: string) => renderHook(() => useHall(place)).result.current;

afterEach(() => {
  currentUser = { id: 5, role: "JUDGE" };
  mockLocale = "zh-Hans";
});

describe("useHall", () => {
  it("写本殿自己的名字;只有地府接司名,其余文明没有「刑名司」", () => {
    at("CN_DIYU", { "zh-Hans": "第五殿", en: "The Fifth Court", egy: "Yanluo Wesekhet" });
    expect(hall()).toBe("第五殿");
    expect(hall("刑名司")).toBe("第五殿 · 刑名司");
    expect(hall("第五殿")).toBe("第五殿");
    at("EG_DUAT", { "zh-Hans": "两真之殿", en: "Hall of Two Truths", egy: "Wesekhet Maaty" });
    expect(hall("刑名司")).toBe("两真之殿");
    mockLocale = "en";
    expect(hall("Office of Trials")).toBe("Hall of Two Truths");
  });

  it("旧的缓存信封没有殿名:四个种子殿读语言包,别的殿写展示名", () => {
    at("GR_HADES");
    expect(hall("刑名司")).toBe("organization.halls.GREEK");
    at("XX_UNKNOWN");
    expect(hall("刑名司")).toBe("Some Afterlife");
  });

  it("未绑殿、也没进殿的全局管理员不在任何一殿:不写殿名,也不写司名", () => {
    expect(hall("规制司")).toBeUndefined();
  });
});

describe("tenantLabel", () => {
  const t = (key: string) => key;
  it("行里带着殿名就用它(殿改过名也跟着),egy 没有自己的词读英文", () => {
    const row = { code: "CN_DIYU", display_name: "Chinese Afterlife", hall_name: "改过名的殿", hall_name_en: "Renamed Court", hall_name_egy: "" };
    expect(tenantLabel(t, row, "zh-Hans")).toBe("改过名的殿");
    expect(tenantLabel(t, row, "en")).toBe("Renamed Court");
    expect(tenantLabel(t, row, "egy")).toBe("Renamed Court");
  });
  it("只有代码的行读语言包,认不出的写展示名,再没有写代码", () => {
    expect(tenantLabel(t, { code: "EU_HEAVEN_HELL", display_name: "European Afterlife" }, "zh-Hans")).toBe("organization.halls.EUROPEAN");
    expect(tenantLabel(t, { code: "XX", display_name: "新殿" }, "zh-Hans")).toBe("新殿");
    expect(tenantLabel(t, { code: "XX" })).toBe("XX");
  });
});
