/**
 * @jest-environment node
 *
 * 审判申诉(第五十二批 W-1 ~ W-4)网页侧的纯规则:「距截止」、被拒的读法、时间线三种事件的后半行。
 */
import { claimRefusalMessage } from "@/src/components/judgment/JudgmentClaimDialogs";
import type { SoulEvent } from "@soulledger/core/api/events";
import { appealsLeftAfterWithdraw, finalStationName } from "@soulledger/core/domain/appeals";
import { appealRefusalMessage, appealRefusalOf } from "@/src/components/judgment/appealDisplay";
import { describeSystemEvent, makeSystemEventLabels } from "@/src/components/souls/soulLifecycleRows";
import { tZh } from "./support/zhBundle";

const refused = (data: Record<string, unknown>, status = 409) => ({ response: { status, data } });

describe("refusals", () => {
  it("names each code the dialog and the claim can meet, and falls back for the rest", () => {
    expect(appealRefusalMessage(refused({ code: "plan_busy" }), tZh)).toBe(tZh("appeals.error.plan_busy"));
    expect(appealRefusalMessage(refused({ code: "original_judge" }, 403), tZh)).toBe("你作出了原判，不能复核");
    expect(appealRefusalMessage(refused({ code: "something_new" }), tZh)).toBe(tZh("judgment.claim.refused.generic"));
    expect(appealRefusalMessage(new Error("offline"), tZh)).toBe(tZh("judgment.claim.refused.generic"));
  });

  it("carries the foreign stops' orders when the server asks for the choice", () => {
    expect(appealRefusalOf(refused({ code: "foreign_stops_choice_required", foreign_orders: [3, 4] }, 400))).toEqual({
      code: "foreign_stops_choice_required",
      foreignOrders: [3, 4],
    });
  });

  it("says a refusal in the hall's own words where the bundle has them", () => {
    expect(appealRefusalMessage(refused({ code: "plan_busy" }), tZh, "CHINESE")).toBe(tZh("appeals.error.plan_busy_by_civ.cn"));
  });
});

describe("the timeline's appeal lines", () => {
  const labels = makeSystemEventLabels(tZh);
  const event = (event_type: string, payload: Record<string, unknown>) =>
    ({ id: "e", soul: "s", event_type, actor: "system", create_time: "2026-10-20T00:00:00Z", payload }) as unknown as SoulEvent;

  it("says the round after the event, and the result (and new verdict) on a decision", () => {
    expect(describeSystemEvent(event("JUDGMENT_APPEAL_FILED", { round: 1, status: "PENDING" }), labels)).toBe("提出申诉 · 第 1 次申诉");
    expect(describeSystemEvent(event("JUDGMENT_APPEAL_DECIDED", { round: 2, status: "UPHELD" }), labels)).toBe(
      "申诉已复核 · 第 2 次申诉 · 维持原判"
    );
    expect(
      describeSystemEvent(event("JUDGMENT_APPEAL_DECIDED", { round: 1, status: "AMENDED", new_verdict: "PASSED" }), labels)
    ).toBe("申诉已复核 · 第 1 次申诉 · 已改判 · 新判 通过");
  });

  it("falls back to the bare event name when the payload has no round", () => {
    expect(describeSystemEvent(event("JUDGMENT_APPEAL_WITHDRAWN", {}), labels)).toBe("撤回申诉");
  });
});

describe("claim refusals", () => {
  it("says how many cases one may hold when the limit is reached", () => {
    expect(claimRefusalMessage(refused({ code: "claim_limit", limit: 5 }), tZh)).toBe(tZh("judgment.claim.refused.claim_limit", { limit: "5" }));
  });
});

describe("shared appeal rules", () => {
  it("counts what is left after a withdrawal: 2 − rounds filed, never below zero", () => {
    expect(appealsLeftAfterWithdraw(1)).toBe(1);
    expect(appealsLeftAfterWithdraw(2)).toBe(0);
    expect(appealsLeftAfterWithdraw(3)).toBe(0);
    // 还没人认领的这一轮撤回不计。
    expect(appealsLeftAfterWithdraw(1, false)).toBe(2);
    expect(appealsLeftAfterWithdraw(2, false)).toBe(1);
  });

  it("drops only a trailing 「 · 终审」 from the final station's name, so 终审 is not said twice", () => {
    expect(finalStationName("酆都大帝 · 终审")).toBe("酆都大帝");
    expect(finalStationName("Christ · 终审")).toBe("Christ");
    expect(tZh("appeals.ladder_final", { name: finalStationName("酆都大帝 · 终审") })).toBe("终审 · 酆都大帝");
    expect(finalStationName("梵蒂冈")).toBe("梵蒂冈");
    expect(finalStationName("终审 · 梵蒂冈")).toBe("终审 · 梵蒂冈");
    expect(finalStationName("酆都大帝 · 终审 · 复核")).toBe("酆都大帝 · 终审 · 复核");
    expect(finalStationName("酆都大帝终审")).toBe("酆都大帝终审");
  });
});
