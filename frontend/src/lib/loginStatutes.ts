import type { StatuteRef } from "@soulledger/core/config/civilizationSigil";

/**
 * 今日律条(登录页左半)。A FIXED LIST, and why.
 *
 * The design asks for a statute drawn fresh on each visit. The login page has
 * no session, and `StatuteViewSet` (backend/apps/judgment/views.py) is behind
 * `TenantPermission` + `CodenamePermission` — no statute is readable without
 * auth, and opening one up for a decorative quote is not a trade worth making.
 * So these are copied from the seeded corpus instead, verbatim, and
 * `loginStatutes.test.ts` holds every `text` and `textEn` against the Python source it came
 * from: a quote that stops matching the corpus goes red rather than becoming
 * an invented statute on the first screen anyone sees.
 *
 * Only corpora whose text is a thing actually said: 《太微仙君功過格》 (1171,
 * the document's own wording) and Plato's Gorgias. Egyptian rows are derived
 * from the assessors' English "denies" clauses and carry no Chinese text; the
 * Inferno / 炼狱 rows are the seeder's descriptions, not quotations.
 */
export interface LoginStatute {
  code: string;
  civilization: "CHINESE" | "GREEK";
  /** The rulebook — the 文献 half of the canonical 〔文献 · 条号〕 citation. */
  corpus: "GONGGUOGE" | "GORGIAS";
  ref: StatuteRef;
  text: string;
  /** The corpus's own English, where it has one. */
  textEn?: string;
}

export const LOGIN_STATUTES: readonly LoginStatute[] = [
  {
    code: "CN-GGG-F-YS-01",
    civilization: "CHINESE",
    corpus: "GONGGUOGE",
    ref: { division: "用事門", gateOrdinal: 1 },
    text: "興諸善事，利益一人為一功。",
  },
  {
    code: "CN-GGG-F-YS-10",
    civilization: "CHINESE",
    corpus: "GONGGUOGE",
    ref: { division: "用事門", gateOrdinal: 10 },
    text: "勸諫人令不為非、不廉、不孝、不貞、不良、不善、不慈、不仁、不義，一人迴心為十功。",
  },
  {
    code: "CN-GGG-G-BR-10",
    civilization: "CHINESE",
    corpus: "GONGGUOGE",
    ref: { division: "不仁門", gateOrdinal: 10 },
    text: "若救得而不救者為十過，無門可救，不生慈念者為一過。",
  },
  {
    code: "CN-GGG-G-BR-11",
    civilization: "CHINESE",
    corpus: "GONGGUOGE",
    ref: { division: "不仁門", gateOrdinal: 11 },
    text: "見人有憂，不行解釋而故暢快者為五過。",
  },
  {
    code: "GR-GRG-01",
    civilization: "GREEK",
    corpus: "GORGIAS",
    ref: { stephanus: "523a-b" },
    text: "一生行于正义与虔敬者，死后往至福群岛，在那里全然幸福，恶不能及；行不义与不敬者，往复仇与惩罚之所，名曰塔尔塔罗斯。",
    textEn: "He who has lived all his life in justice and holiness shall go, when he is dead, to the Islands of the Blessed, and dwell there in perfect happiness out of the reach of evil; but that he who has lived unjustly and impiously shall go to the house of vengeance and punishment, which is called Tartarus.",
  },
  {
    code: "GR-GRG-04",
    civilization: "GREEK",
    corpus: "GORGIAS",
    ref: { stephanus: "523d-e" },
    text: "我要夺去人现在拥有的、对死期的预知——普罗米修斯已奉我命去取走这项能力。",
    textEn: "I will deprive men of the foreknowledge of death, which they possess at present: this power which they have Prometheus has already received my orders to take from them.",
  },
  {
    code: "GR-GRG-05",
    civilization: "GREEK",
    corpus: "GORGIAS",
    ref: { stephanus: "523e-524a" },
    text: "他们受审前要被完全剥光，因为他们将在死后受审；审判者也要赤裸，也就是说要已死——他要以赤裸的灵魂洞穿其他赤裸的灵魂。",
    textEn: "they shall be entirely stripped before they are judged, for they shall be judged when they are dead; and the judge too shall be naked, that is to say, dead — he with his naked soul shall pierce into the other naked souls.",
  },
];

/**
 * 这种语言下轮换哪几条,各写哪种文字(用户 2027-01-01):中文界面全部、写中文;英文与埃及文界面只轮换有英文正文的。
 * 《太微仙君功過格》没有英文正文。
 */
export function loginStatutes(locale: string): readonly LoginStatute[] {
  if (locale !== "en" && locale !== "egy") return LOGIN_STATUTES;
  return LOGIN_STATUTES.flatMap((s) => (s.textEn ? [{ ...s, text: s.textEn }] : []));
}
