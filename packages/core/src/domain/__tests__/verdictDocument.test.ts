import { describe, expect, it } from "vitest";

import en from "../../../messages/en.json";
import zh from "../../../messages/zh-Hans.json";
import { hanDigits, hanNumber, localParts, verdictDocument, type VerdictDocumentInput } from "../verdictDocument";

/** 真语言包的 `t`:缺键时返回键本身,于是「键写错了」在断言里看得见。 */
const tOf = (bundle: Record<string, unknown>) => (key: string, vars: Record<string, string> = {}) => {
  const v = key.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), bundle);
  return typeof v === "string" ? v.replace(/\{\{(\w+)\}\}/g, (_, n) => vars[n] ?? `{{${n}}}`) : key;
};
const tz = tOf(zh as Record<string, unknown>);
const ten = tOf(en as Record<string, unknown>);

const base: VerdictDocumentInput = {
  civilization: "CHINESE",
  verdict: "PASSED",
  soulName: "李青竹",
  concludedAtLocal: "2026-11-06T14:40:00+08:00",
  han: true,
  court: "第一殿",
  judgeName: "秦广王",
  merit: 30,
  demerit: 30,
  bornYear: 1931,
  diedYear: 2026,
};

describe("汉字数字", () => {
  it("年份逐位,计数按读法", () => {
    expect(hanDigits(1931)).toBe("一九三一");
    expect(hanDigits(2026)).toBe("二〇二六");
    expect([0, 6, 10, 11, 30, 42, 105, 1010, 23456].map(hanNumber)).toEqual([
      "零", "六", "十", "十一", "三十", "四十二", "一百零五", "一千零一十", "二万三千四百五十六",
    ]);
  });
});

describe("落印时刻按串里的本地时间,不按运行环境的时区", () => {
  it("取串里的年月日与钟点", () => {
    expect(localParts("2026-11-06T23:40:00-05:00")).toEqual({ year: 2026, month: 11, day: 6, hour: 23 });
    expect(localParts(null)).toBeNull();
  });
});

describe("地府(定稿第五、六批)", () => {
  it("功过两平:竖排、汉字数字,与定稿样张逐字相同", () => {
    const doc = verdictDocument(base, tz)!;
    expect(doc.vertical).toBe(true);
    expect(doc.title).toBe("第一殿判词");
    expect(doc.body).toBe("查 李青竹，一九三一年生，二〇二六年卒。功 三十，过 三十。");
    expect(doc.ruling).toBe("功过两平，送交第十殿发放，仍投人世。");
    expect(doc.date).toBe("二〇二六年十一月六日 · 未时");
    expect(doc.signs).toEqual(["第一殿 秦广王"]);
    expect(doc.seal).toBe("第一殿之印");
  });

  it("功多于过写道别;不过按罪目换殿号;五逆直送第九殿", () => {
    expect(verdictDocument({ ...base, merit: 42, demerit: 18, rebirthForm: "HUMAN" }, tz)!.ruling).toBe("功多于过，送交第十殿发放，投生人道。");
    // 过多于功仍判通过(第十二批 CN U-3):写成宽恕,不写成「功多于过」,也不写成「两平」。
    const pardoned = verdictDocument({ ...base, merit: 18, demerit: 42, rebirthForm: "HUMAN" }, tz)!.ruling;
    expect(pardoned).toBe("过虽多于功，念其可恕，送交第十殿发放，投生人道。");
    expect(pardoned).not.toContain("功多于过");
    expect(verdictDocument({ ...base, verdict: "FAILED", offence: "TRADE_FRAUD" }, tz)!.ruling).toBe("所犯交易欺诈，属第四殿所掌，解送第四殿。");
    expect(verdictDocument({ ...base, verdict: "FAILED", offence: "FIVE_HEINOUS" }, tz)!.ruling).toBe("犯五逆，不经各殿，解送第九殿阿鼻大地狱。");
  });

  it("存疑不是终判:发回待审所,不出文书(措辞审查 CN-1)", () => {
    expect(verdictDocument({ ...base, verdict: "PURGATORY", realmCode: "DY_00_PURGATORY" }, tz)).toBeNull();
  });

  it("英文界面横排、阿拉伯数字", () => {
    const doc = verdictDocument({ ...base, han: false, judgeName: "King Qinguang" }, ten)!;
    expect(doc.vertical).toBe(false);
    expect(doc.body).toContain("born 1931");
    expect(doc.date).toBe(`6 November 2026 · ${ten("hours.cn.wei")}`);
    // 不写 6/11/2026:美式读法是六月十一日。
    expect(doc.date).not.toMatch(/\d+\/\d+\/\d+/);
  });
});

describe("欧洲", () => {
  const eu = { ...base, civilization: "EUROPEAN", soulName: "Giulia Ferri", han: true };
  it("地狱第 n 圈读处置界域;七宗罪对应炼狱七台,下地狱的文书引用了也不列", () => {
    const hell = verdictDocument({ ...eu, verdict: "FAILED", realmCode: "EU_HELL_4TH", citedDeadlySins: ["greed"] }, tz)!;
    expect(hell.ruling).toBe("有未悔的大罪，下地狱第 4 圈。");
    expect(hell.sins).toBeUndefined();
    expect(hell.date).toBe("2026年11月6日 · 六时"); // 14:40 在六时(12–15 点),与顶栏同一张表
  });

  it("入炼狱时引用了七宗罪才写「哪一宗」", () => {
    const purg = { ...eu, verdict: "PURGATORY", realmCode: "EU_PURGATORY_T5_AVARICE" };
    expect(verdictDocument({ ...purg, citedDeadlySins: ["greed"] }, tz)!.sins).toBe("贪婪");
    expect(verdictDocument(purg, tz)!.sins).toBeUndefined();
  });

  it("炼狱第几层只认处置的界域:没落到具体一层就不写层数,也不从引用的罪去猜", () => {
    for (const realmCode of ["EU_PURGATORY", "EU_ANTEPURGATORY", null]) {
      const doc = verdictDocument({ ...eu, verdict: "PURGATORY", realmCode, citedDeadlySins: ["greed", "envy"] }, tz)!;
      expect(doc.ruling).toBe("无未悔的大罪，入炼狱，由下而上涤罪。");
      expect(doc.ruling).not.toMatch(/层|未记录|\d/);
    }
    // 引用的罪与处置不在同一层时,写处置的那一层。
    expect(verdictDocument({ ...eu, verdict: "PURGATORY", realmCode: "EU_PURGATORY_T5_AVARICE", citedDeadlySins: ["envy"] }, tz)!.ruling).toContain("第 5 层");
  });

  it("未受洗而判通过,文书写林勃,不写天国", () => {
    const doc = verdictDocument({ ...base, civilization: "EUROPEAN", verdict: "PASSED", realmCode: "EU_HELL_1ST" }, tz)!;
    expect(doc.ruling).toBe(tz("verdict_doc.eu.verdict.limbo"));
  });

  it("第一圈林勃不是刑罚,也不是大罪(措辞审查 EU-1)", () => {
    const limbo = verdictDocument({ ...eu, verdict: "FAILED", realmCode: "EU_HELL_1ST", citedDeadlySins: ["pride"] }, tz)!;
    expect(limbo.ruling).toBe("未受洗，又没有更重的罪，入第一圈林勃。此处不施刑罚。");
    expect(limbo.ruling).not.toContain("大罪");
    expect(limbo.sins).toBeUndefined();
  });

  it("前庭、否认灵魂不灭落第 6 圈、炼狱第 n 层、天国不写罪", () => {
    expect(verdictDocument({ ...eu, verdict: "FAILED", realmCode: "EU_ANTINFERNO" }, tz)!.ruling).toBe("登记为中立者，留在地狱前庭。");
    // 否认灵魂不灭不是大罪,不借「有未悔的大罪」那一句(措辞审查 EU-2);炼狱用「层」(docs/03,EU-16)。
    const heresy = verdictDocument({ ...eu, verdict: "FAILED", failReasons: ["DENIED_IMMORTALITY"] }, tz)!;
    expect(heresy.ruling).toBe("否认灵魂不灭，入地狱第六圈。");
    expect(heresy.ruling).not.toContain("大罪");
    expect(verdictDocument({ ...eu, verdict: "PURGATORY", realmCode: "EU_PURGATORY_T5_AVARICE" }, tz)!.ruling).toBe("无未悔的大罪，入炼狱第 5 层，由下而上涤罪。");
    expect(verdictDocument({ ...eu, citedDeadlySins: ["pride"] }, tz)!.sins).toBeUndefined();
  });
});

describe("埃及", () => {
  it("跟天平;时辰是夜第几时", () => {
    const doc = verdictDocument({ ...base, civilization: "EGYPTIAN", soulName: "Nebamun", concludedAtLocal: "2026-11-06T23:40:00+02:00" }, tz)!;
    expect(doc.ruling).toBe("其中未见恶。不得交与阿米特。荷鲁斯引其至奥西里斯座前，往芦苇原。");
    expect(doc.date).toBe("2026年11月6日 · 夜 · 第 6 时");
  });

  const eg = { ...base, civilization: "EGYPTIAN", soulName: "Nebamun" };
  it("早夭:不受审,文书不写称心与托特", () => {
    const doc = verdictDocument({ ...eg, verdict: "PASSED", earlyDeath: true }, tz)!;
    expect(doc.body).toBe("Nebamun早夭，不受审，没有称心。");
    expect(doc.ruling).toBe("直入芦苇原。");
    expect(doc.signs).toEqual([]);
    expect(JSON.stringify(doc)).not.toMatch(/天平|托特/);
  });

  it("不过写明不能申诉;心轻而告白不实的不说「心重于羽」;天平摇摆没有文书", () => {
    expect(verdictDocument({ ...eg, verdict: "FAILED", weighingResult: "HEAVIER" }, tz)!.ruling).toMatch(/^心重于羽。.*不能申诉。$/);
    const untruthful = verdictDocument({ ...eg, verdict: "FAILED", weighingResult: "LIGHTER" }, tz)!.ruling;
    expect(untruthful).toMatch(/^心不重于羽.*不能申诉。$/);
    expect(verdictDocument({ ...eg, verdict: "PURGATORY" }, tz)).toBeNull();
  });

  it("没有殿的管理员落的印,落款多一行「代办」", () => {
    expect(verdictDocument({ ...eg, verdict: "PASSED", onBehalfBy: "张三" }, tz)!.signs).toEqual(["托特 记录并宣读", "张三 代办"]);
  });
});

describe("希腊:按所选文书", () => {
  const gr = { ...base, civilization: "GREEK", soulName: "Elpenor", judgeName: "艾亚哥斯" };
  it("高尔吉亚:米诺斯实际终裁了才写「米诺斯 终裁」;不可医", () => {
    const doc = verdictDocument(
      { ...gr, verdict: "FAILED", greekAccount: "GORGIAS", greekCurability: "INCURABLE", judgeId: "aeacus", finalReviewBy: "minos" },
      tz,
    )!;
    expect(doc.account).toBe("gr");
    expect(doc.name).toBe("Elpenor");
    expect(doc.ruling).toBe("加上标记：不可医。送往塔尔塔罗斯。");
    expect(doc.signs).toEqual(["艾亚哥斯", "米诺斯 终裁"]);
    expect(doc.date).toBe("2026年11月6日 · 昼");
  });

  it("高尔吉亚:艾亚哥斯判通过就结案,没有米诺斯(GR-5)", () => {
    const doc = verdictDocument({ ...gr, verdict: "PASSED", greekAccount: "GORGIAS", judgeId: "aeacus", finalReviewBy: null }, tz)!;
    expect(doc.signs).toEqual(["艾亚哥斯"]);
    expect(doc.signs.join("")).not.toContain("米诺斯");
  });

  it("高尔吉亚:判官本人就是终裁的米诺斯时只写一行", () => {
    const doc = verdictDocument(
      { ...gr, judgeName: "米诺斯", verdict: "PASSED", greekAccount: "GORGIAS", judgeId: "minos", finalReviewBy: "minos" },
      tz,
    )!;
    expect(doc.signs).toEqual(["米诺斯 终裁"]);
  });

  it("理想国:不具名的审判者,不义与不可医两种判语", () => {
    const unjust = verdictDocument({ ...gr, verdict: "FAILED", greekAccount: "REPUBLIC", greekCurability: "CURABLE" }, tz)!;
    expect(unjust.account).toBe("gr_er");
    expect(unjust.title).toBe("四口之间 · 判决");
    expect(unjust.signs).toEqual(["四口之间的审判者"]);
    expect(unjust.ruling).toContain("判决佩在身后");
    expect(verdictDocument({ ...gr, verdict: "FAILED", greekAccount: "REPUBLIC", greekCurability: "INCURABLE" }, tz)!.ruling).toBe("出口不纳，抛入塔尔塔罗斯。");
  });
});

describe("希腊的「普通」(PURGATORY,去阿斯福得草原)两套文书同一句(第三十四批;GR-1 时不出文书)", () => {
  const gr = { ...base, civilization: "GREEK", soulName: "Elpenor", judgeName: "艾亚哥斯", realmCode: "GR_ASPHODEL_MEADOW" };
  it.each(["GORGIAS", "REPUBLIC", null])("文书选 %s:送往草原,不写「塔尔塔罗斯」", (greekAccount) => {
    const doc = verdictDocument({ ...gr, verdict: "PURGATORY", greekAccount }, tz)!;
    expect(doc.ruling).toBe("判为普通：送往阿斯福得草原。停留期满后，饮勒忒之水，再入轮回。");
    expect(JSON.stringify(doc)).not.toContain("塔尔塔罗斯");
    expect(verdictDocument({ ...gr, verdict: "PURGATORY", greekAccount }, ten)!.ruling).toContain("Asphodel Meadow");
  });
  it("通过与不过照旧出", () => {
    expect(verdictDocument({ ...gr, verdict: "PASSED", greekAccount: "GORGIAS" }, tz)!.ruling).toBe(tz("verdict_doc.gr.verdict.isles"));
    expect(verdictDocument({ ...gr, verdict: "FAILED", greekAccount: "GORGIAS", greekCurability: "CURABLE" }, tz)!.ruling).toContain("塔尔塔罗斯");
  });
});

it("待定、重审、未结案没有文书", () => {
  expect(verdictDocument({ ...base, verdict: "RETRY" }, tz)).toBeNull();
  expect(verdictDocument({ ...base, verdict: null }, tz)).toBeNull();
});
