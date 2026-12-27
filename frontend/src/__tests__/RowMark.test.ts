import { isMinePending } from "@/src/components/judgment/RowMark";

describe("行首色标只表示「待我处理」(B12)", () => {
  it("未结案且认领人是我 → 有", () => {
    expect(isMinePending({ concluded_at: null, claimed_by: 5 }, 5)).toBe(true);
  });

  it.each([
    ["已结案", { concluded_at: "2026-09-30T00:00:00Z", claimed_by: 5 }, 5],
    ["别人认领", { concluded_at: null, claimed_by: 6 }, 5],
    ["无人认领", { concluded_at: null, claimed_by: null }, 5],
    ["没登录", { concluded_at: null, claimed_by: 5 }, undefined],
  ] as const)("%s → 没有", (_label, judgment, user) => {
    expect(isMinePending(judgment, user)).toBe(false);
  });
});
