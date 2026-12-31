/**
 * @jest-environment node
 *
 * 殿名按界面语言(2026-10-19 用户决定):库里中英混写的同一个殿对到一个键 `workflow.court.<slug>`,
 * 中文界面写中文、英文界面写英文、埃及文界面写埃及文(第四十七批起);认不出的原样显示。
 */
import en from "@soulledger/core/messages/en.json";
import zhHans from "@soulledger/core/messages/zh-Hans.json";
import egy from "@soulledger/core/messages/egy.json";
import { COURT_EN, courtLabel, courtSlug, signingCourt } from "@soulledger/core/domain/courts";
import { WORKFLOW_TEMPLATES } from "@soulledger/core/config/workflow-templates";
import { pickHall } from "@soulledger/core/domain/workflowSegments";
import egyPendingKeys from "./support/egyPendingKeys.json";

type Bundle = Record<string, unknown>;
const lookup = (bundle: Bundle, key: string): string | undefined => {
  const v = key.split(".").reduce<unknown>((node, part) => (node && typeof node === "object" ? (node as Bundle)[part] : undefined), bundle);
  return typeof v === "string" ? v : undefined;
};
/** The apps' `t`: the active bundle, then zh-Hans, then the key; `{{x}}` filled. */
const tFor = (bundle: Bundle) => (key: string, vars?: Record<string, string>) =>
  (lookup(bundle, key) ?? lookup(zhHans as Bundle, key) ?? key).replace(/\{\{(\w+)\}\}/g, (w, k: string) => vars?.[k] ?? w);
const tZh = tFor(zhHans as Bundle);
const tEn = tFor(en as Bundle);
const tEgy = tFor(egy as Bundle);

describe("courtLabel", () => {
  it("zh shows 天国 for the stored 天堂 (wording review EU-15) / 第十殿, en Heaven / Tenth Court", () => {
    expect(courtLabel(tZh, "天堂", "zh-Hans")).toBe("天国");
    expect(courtLabel(tZh, "第十殿", "zh-Hans")).toBe("第十殿");
    expect(courtLabel(tEn, "天堂", "en")).toBe("Heaven");
    expect(courtLabel(tEn, "第十殿", "en")).toBe("Tenth Court");
  });

  it("the Chinese and the English spelling of one court are one key", () => {
    for (const [a, b] of [["Heaven", "天堂"], ["Heaven Gate", "天堂之门"], ["Hall of Two Truths", "两真之殿"], ["Duat", "杜阿特"], ["Purgatory Court", "炼狱"]]) {
      expect(courtSlug(a)).not.toBeNull();
      expect(courtSlug(a)).toBe(courtSlug(b));
    }
    // Absence: a zh screen never shows the stored English, an en screen never the stored Chinese.
    expect(courtLabel(tZh, "Heaven", "zh-Hans")).not.toContain("Heaven");
    expect(courtLabel(tZh, "Hall of Two Truths", "zh-Hans")).toBe("两真之殿");
    expect(courtLabel(tEn, "两真之殿", "en")).toBe("Hall of Two Truths");
    expect(courtLabel(tEn, "第一殿", "en")).not.toMatch(/[一-鿿]/);
  });

  it("an unknown court is shown as stored; nothing gives nothing", () => {
    expect(courtLabel(tEn, "本殿自定", "en")).toBe("本殿自定");
    expect(courtLabel(tZh, "Somewhere", "zh-Hans")).toBe("Somewhere");
    expect(courtLabel(tZh, "", "zh-Hans")).toBe("");
    expect(courtLabel(tZh, null, "zh-Hans")).toBe("");
  });

  it("egy shows Design's words (batch 47), never the Chinese the bundle fallback would give", () => {
    expect(courtLabel(tEgy, "天堂", "egy")).toBe("Pet");
    expect(courtLabel(tEgy, "第十殿", "egy")).toBe("Wesekhet 10");
    // 十殿 and 第十殿 must not read alike in one station list.
    expect(courtLabel(tEgy, "十殿", "egy")).toBe("Wesekhet 1 Er 10");
  });

  it("every preset court is known, and every slug has zh, en and egy words", () => {
    const courts = Object.values(WORKFLOW_TEMPLATES).flatMap((tpl) => tpl.nodes.map((n) => n.court));
    expect(courts.length).toBeGreaterThan(30);
    expect(courts.filter((c) => c && courtSlug(c) === null)).toEqual([]);
    for (const [slug, english] of Object.entries(COURT_EN)) {
      expect(lookup(zhHans as Bundle, `workflow.court.${slug}`)).toBeTruthy();
      expect(lookup(en as Bundle, `workflow.court.${slug}`)).toBe(english);
      expect(lookup(egy as Bundle, `workflow.court.${slug}`)).toBeTruthy();
      expect(egyPendingKeys).not.toContain(`workflow.court.${slug}`);
    }
    expect(Object.keys((zhHans as { workflow: { court: object } }).workflow.court).sort()).toEqual(Object.keys(COURT_EN).sort());
  });

  it("the built-in templates' English spellings are known too", () => {
    // backend/apps/workflow/templates.py `WORKFLOW_TEMPLATES` (2026-10-19).
    for (const c of ["Diocese", "Archdiocese", "Vatican", "Confessional", "Purgatory Court", "Heaven Gate", "Heaven", "Hall of Two Truths", "Duat"]) {
      expect(courtSlug(c)).not.toBeNull();
    }
  });

  it("courts written by code outside the templates are known: 转生申请, 重开审判, and the no-template fallback's civilization code", () => {
    // backend/apps/soul_accounts/rebirth.py, sentence_plan/requests.py, workflow/services.py `_generic_template` (2026-10-19).
    expect(courtLabel(tZh, "转生申请", "zh-Hans")).toBe("转生申请");
    expect(courtLabel(tEn, "转生申请", "en")).toBe("Rebirth application");
    expect(courtLabel(tEn, "转生申请", "en")).not.toMatch(/[一-鿿]/);
    expect(courtLabel(tEgy, "转生申请", "egy")).toBe("Dbh Wehem Mesut");
    expect(courtLabel(tEn, "重开审判", "en")).toBe("Reopened judgment");
    expect(courtLabel(tZh, "CHINESE", "zh-Hans")).toBe("中国");
    expect(courtLabel(tEn, "EGYPTIAN", "en")).toBe("Egyptian");
    expect(courtLabel(tZh, "EGYPTIAN", "zh-Hans")).not.toContain("EGYPTIAN");
  });

  it("the 待我选站 hall puts the court in the UI language", () => {
    const row = { realm: "CN_DIYU", hall: "Chinese Afterlife", court: "第十殿" };
    expect(pickHall(tZh, row, "zh-Hans")).toBe("酆都第十殿");
    expect(pickHall(tEn, row, "en")).toContain("Tenth Court");
    expect(pickHall(tEn, row, "en")).not.toContain("第十殿");
  });
});

describe("signingCourt", () => {
  it("库里写了的用它;没写时地府以外是那一处法庭,地府看裁决与罪目", () => {
    expect(signingCourt({ court: "第三殿", civilization: "CHINESE" }, "PASSED")).toBe("第三殿");
    expect(signingCourt({ court: "", civilization: "GREEK" })).toBe("岔路口草地");
    expect(signingCourt({ court: "", civilization: "CHINESE" }, "PASSED")).toBe("第十殿");
    expect(signingCourt({ court: "", civilization: "CHINESE", offence: "MURDER" }, "FAILED")).toBe("第九殿");
    expect(signingCourt({ court: "", civilization: "CHINESE" }, "FAILED")).toBe("");
    expect(signingCourt({ court: "", civilization: "CHINESE", offence: "MURDER" })).toBe("");
  });
});
