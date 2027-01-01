/**
 * soulRoute: where a soul is on v4's road, read only from what /me/ and the sentence plan already say.
 * Absence as well as presence: a soul whose data says nothing definite gets no route at all.
 */
import type { MeProfile, MeSentencePlan } from "@soulledger/core/api/soul";

import { translate } from "@soulledger/mobile-ui/src/i18n";
import { liveContent, soulRoute } from "@soulledger/core/domain/soulRoute";
import { PROFILE } from "./stubApi";

const tr = (key: string, params?: Record<string, string>) => translate("zh-Hans", key, params);
const me = (over: Partial<MeProfile> = {}) => ({ ...PROFILE, ...over }) as unknown as MeProfile;
const NOW = Date.parse("2026-11-06T12:00:00Z");
const plan = (realm_code: string, over: Record<string, unknown> = {}) =>
  ({
    state: "serving",
    rebirth_open: false,
    stations: [
      { id: "s1", n: 1, status: "done", is_home: true, civilization: "X", realm: { realm_code: "EU_ACHERON", name_local: "", name_zh: "", name_en: "" }, sentence_years: 1, is_eternal: false, started_on: null, ends_on: null },
      { id: "s2", n: 2, status: "active", is_home: true, civilization: "X", realm: { realm_code, name_local: "", name_zh: "", name_en: "" }, sentence_years: 1000, is_eternal: false, started_on: "1726-11-06", ends_on: null, ...over },
    ],
  }) as unknown as MeSentencePlan;

describe("soulRoute", () => {
  it("地府 judging at 酆都城: here is 十殿 · the hall, with v4's sentence; the lock screen counts station 10 of the 11", () => {
    const r = soulRoute({ me: me({ current_state: "JUDGING", diyu_station: "FENGDU_CITY" } as never), civ: "cn", hall: "第五殿", now: NOW }, tr)!;
    expect(r.steps[r.at]).toMatchObject({ id: "TEN_COURTS", label: "十殿", sub: "第五殿" });
    expect(r.place).toBe("十殿 · 第五殿");
    expect(r.line).toBe("你正在第五殿受审。判官在看你这一生的功与过。");
    expect(r.steps.map((s) => s.id)).not.toContain("EIGHTEEN_HELLS");
    const live = liveContent(r, "李青竹", tr);
    expect([live.headline, live.count, live.compact, live.first, live.last]).toEqual(["李青竹 · 第 10 站 · 十殿", "10 / 11", "10/11", "土地庙", "六道轮回"]);
  });

  it("地府 judged, station still 酆都城: never 「候十殿审判」 — the court it serves at, or 孟婆 next", () => {
    const at = (current_state: string, p?: MeSentencePlan) =>
      soulRoute({ me: me({ current_state, diyu_station: "FENGDU_CITY" } as never), civ: "cn", plan: p, hall: "第五殿", now: NOW }, tr)!;
    const serving = at("DISPOSED", plan("DY_COURT_02_CHUJIANG"));
    expect(serving.steps[serving.at]).toMatchObject({ id: "TEN_COURTS", sub: "第二殿楚江王" });
    expect([serving.place, serving.line]).toEqual(["十殿 · 第二殿楚江王", "你在第二殿楚江王。"]);
    const rebirth = at("REINCARNATING");
    expect([rebirth.place, rebirth.line]).toEqual(["第十殿 · 六桥 · 孟婆", undefined]);
    const notYet = at("DISPOSED");
    expect([notYet.place, notYet.line]).toEqual(["十殿", undefined]);
  });

  it("地府 moved onto a branch: the branch is drawn as the current step, marked as an officer's move", () => {
    const r = soulRoute({ me: me({ diyu_station: "EIGHTEEN_HELLS" } as never), civ: "cn", hall: "", now: NOW }, tr)!;
    expect(r.steps[r.at]).toMatchObject({ id: "EIGHTEEN_HELLS", sub: "官员挪站" });
    expect(r.steps[r.at + 1].id).toBe("HUANHUN_CLIFF");
  });

  it("埃及: weighing while judging; 湮灭 ends the road and is marked so", () => {
    for (const [step, at] of [["EMBALMING", 0], ["NAMELESS", 0], ["IMPROPER_BURIAL", 1]] as const) {
      const before = soulRoute({ me: me({ current_state: "JUDGING", before_the_hall: step }), civ: "eg", hall: "", now: NOW }, tr)!;
      expect(before.at).toBe(at);
      expect(before.line).toBe(tr(`soul_app.waiting.step.${step}`));
      expect(before.line).not.toContain("天平");
    }
    const judging = soulRoute({ me: me({ current_state: "JUDGING" }), civ: "eg", hall: "", now: NOW }, tr)!;
    expect([judging.place, judging.line, judging.path]).toEqual(["两真之殿 · 称心", "你的心正在天平上，和玛特之羽相比。", undefined]);
    // The expanded island puts the place on top; the line under it names the soul without saying the place again.
    const island = liveContent(judging, "QA·称心者", tr);
    expect([island.place, island.island]).toEqual(["两真之殿 · 称心", "QA·称心者"]);
    const gone = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "eg", plan: plan("EG_ANNIHILATION"), hall: "", now: NOW }, tr)!;
    expect(gone.steps[gone.at]).toMatchObject({ id: "EG_ANNIHILATION", end: true });
    // Design 第五十二批 E1: the ended road's tag is its state, not the verdict; the bar is full.
    const goneLive = liveContent(gone, "Nebamun", tr);
    expect([goneLive.ended, goneLive.tag, goneLive.progress, goneLive.count]).toEqual([true, "已湮灭", 1, "第 4 / 4 步"]);
    expect(goneLive.tag).not.toBe("不过");
    // The seven approaches are passed through, not a stop (Design batch 34): no step on either road.
    expect(judging.steps.map((s) => s.id)).toEqual(["EMBALMING", "EG_DUAT_ENTRY", "WEIGHING", "EG_TWENTYONE_SEBKHET", "EG_AARU"]);
    expect(gone.steps.map((s) => s.id)).not.toContain("EG_SEVEN_ARRWT");
  });

  it("欧洲: a hell station puts the soul in 地狱九圈 with the circle beneath, on the downward road", () => {
    const r = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "eu", plan: plan("EU_HELL_9TH"), hall: "", now: NOW }, tr)!;
    expect(r.steps[r.at]).toMatchObject({ id: "CIRCLES", sub: "第九圈 - 背叛" });
    expect([r.line, r.path]).toEqual(["你在第九圈 - 背叛。", "下行"]);
    // The hell road: the vestibule, then the ferry, then the circles (user 2026-11-14).
    expect(r.steps.map((s) => s.id)).toEqual(["DEATH", "EU_ANTINFERNO", "EU_ACHERON", "CIRCLES"]);
  });

  it("欧洲: purgatory and heaven do not pass the ferry; a neutral stays in the vestibule and never reaches it", () => {
    for (const code of ["EU_PURGATORY_T3_WRATH", "EU_EARTHLY_PARADISE", "EU_HEAVEN"]) {
      const r = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "eu", plan: plan(code), hall: "", now: NOW }, tr)!;
      expect(r.steps.map((s) => s.id)).toEqual(["DEATH", "TERRACES", "EU_EARTHLY_PARADISE", "EU_HEAVEN"]);
      expect(r.path).toBe("上行");
    }
    const neutral = soulRoute({ me: me({ current_state: "DISPOSED", european_vestibule: { entered_at: "2026-11-01" } } as never), civ: "eu", hall: "", now: NOW }, tr)!;
    expect(neutral.steps.map((s) => s.id)).toEqual(["DEATH", "EU_ANTINFERNO"]);
    expect(neutral.steps[neutral.at].id).toBe("EU_ANTINFERNO");
  });

  it("希腊: the (non-eternal) Tartarus is the thousand years, counted by the ledger's elapsed_years", () => {
    const r = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "gr", plan: plan("GR_TARTARUS", { elapsed_years: 299 }), hall: "", now: NOW }, tr)!;
    expect(r.steps[r.at]).toMatchObject({ id: "CYCLE", sub: "第 299 年" });
    expect(r.line).toBe("你在千年的路上，已经走了 299 年。");
    // The station's start (1726, 300 years before NOW) is not the term start: no elapsed_years, no number.
    const unknown = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "gr", plan: plan("GR_TARTARUS", { elapsed_years: null }), hall: "", now: NOW }, tr)!;
    // No figure: the soul stands at Tartarus itself and the cycle ahead carries no year (as on the officer's map).
    expect(unknown.steps[unknown.at]).toMatchObject({ id: "GR_TARTARUS" });
    expect(unknown.steps.find((s) => s.id === "CYCLE")!.sub).toBeUndefined();
    expect(unknown.line).toBeUndefined();
    // Tartarus is named on the road, before the cycle (audit 2026-11-13 GR-2).
    expect(r.steps.map((s) => s.id)).toEqual(["DEATH", "GR_ACHERON", "GR_PLATO_MEADOW", "GR_TARTARUS", "CYCLE", "LETHE"]);
    expect(r.path).toBe("千年循环");
    const eternal = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "gr", plan: plan("GR_TARTARUS", { is_eternal: true, status: "eternal" }), hall: "", now: NOW }, tr)!;
    expect(eternal.steps[eternal.at]).toMatchObject({ id: "GR_TARTARUS", end: true });
    const eternalLive = liveContent(eternal, "Glaukos", tr);
    expect([eternalLive.ended, eternalLive.tag, eternalLive.progress]).toEqual([true, "永罚 · 不可医", 1]);
  });

  it("希腊: the Isles of the Blessed are the same thousand years, with the same count (audit 2026-11-13 GR-2)", () => {
    const r = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "gr", plan: plan("GR_ISLES_OF_THE_BLESSED", { elapsed_years: 299 }), hall: "", now: NOW }, tr)!;
    expect(r.steps.map((s) => s.id)).toEqual(["DEATH", "GR_ACHERON", "GR_PLATO_MEADOW", "GR_ISLES_OF_THE_BLESSED", "CYCLE", "LETHE"]);
    expect(r.steps[r.at]).toMatchObject({ id: "CYCLE", sub: "第 299 年" });
    expect([r.line, r.path]).toEqual(["你在千年的路上，已经走了 299 年。", "经至福岛"]);
    const unknown = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "gr", plan: plan("GR_ISLES_OF_THE_BLESSED", { elapsed_years: null }), hall: "", now: NOW }, tr)!;
    expect(unknown.steps[unknown.at]).toMatchObject({ id: "GR_ISLES_OF_THE_BLESSED", label: "至福岛" });
    expect(unknown.line).toBeUndefined();
  });

  it("希腊: an ordinary soul on the Asphodel Meadow is on the middle road, not the thousand years (2026-11-11)", () => {
    const r = soulRoute({ me: me({ current_state: "DISPOSED" }), civ: "gr", plan: plan("GR_ASPHODEL_MEADOW"), hall: "", now: NOW }, tr)!;
    expect(r.steps[r.at]).toMatchObject({ id: "GR_ASPHODEL_MEADOW", label: "阿斯福得草原" });
    expect(r.steps.map((s) => s.id)).toEqual(["DEATH", "GR_ACHERON", "GR_PLATO_MEADOW", "GR_ASPHODEL_MEADOW", "LETHE"]);
    expect(r.steps.map((s) => s.id)).not.toContain("CYCLE");
  });

  it("希腊: an unburied soul is JUDGING but still on the bank, not on the meadow (2026-11-21)", () => {
    const waiting = { ferry_passage: "UNBURIED", crossed: false, crosses_on: "2126-11-20" };
    const r = soulRoute({ me: me({ current_state: "JUDGING", greek_ferry: waiting } as never), civ: "gr", hall: "", now: NOW }, tr)!;
    expect(r.steps[r.at].id).toBe("GR_ACHERON");
    expect(r.place).not.toBe("岔路口的草地");
    const crossed = soulRoute({ me: me({ current_state: "JUDGING", greek_ferry: { ...waiting, crossed: true } } as never), civ: "gr", hall: "", now: NOW }, tr)!;
    expect(crossed.steps[crossed.at].id).toBe("GR_PLATO_MEADOW");
  });

  it("no definite place, no route: alive, an unknown station, a plan with nothing current", () => {
    expect(soulRoute({ me: me({ diyu_station: "" } as never), civ: "cn", hall: "", now: NOW }, tr)).toBeNull();
    expect(soulRoute({ me: me({ current_state: "ALIVE" }), civ: "eg", hall: "", now: NOW }, tr)).toBeNull();
    expect(soulRoute({ me: me({ current_state: "DISPOSED", european_vestibule: null }), civ: "eu", plan: { state: "none", rebirth_open: false, stations: [] } as never, hall: "", now: NOW }, tr)).toBeNull();
    expect(soulRoute({ me: me(), civ: "neutral", hall: "", now: NOW }, tr)).toBeNull();
  });
});
