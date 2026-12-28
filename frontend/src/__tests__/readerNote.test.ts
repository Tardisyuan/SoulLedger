import { readerNote } from "@/src/lib/readerNote";

/** 语料的出处与编者注:开发者写给自己的路径、字段名不给读者看,考据的话留着。 */
describe("readerNote", () => {
  it("drops the path sentence and keeps the edition", () => {
    const out = readerNote("Dante, Inferno IV-XXXIV. Primary text quoted from the Longfellow 1867 translation, public domain. docs/lore-verification/verify-christian-structure.md §2, §3.1.");
    expect(out).toBe("Dante, Inferno IV-XXXIV. Primary text quoted from the Longfellow 1867 translation, public domain.");
  });

  it("keeps the scholarly half of a Chinese sentence", () => {
    expect(readerNote("飲酒不在佛教十惡中（見 docs/lore-verification/x.md §4 錯誤 #1）。需道藏影印本才能定讞。")).toBe("飲酒不在佛教十惡中。需道藏影印本才能定讞。");
  });

  it("is empty when the note opens on code, and leaves a clean note alone", () => {
    expect(readerNote("Not an input to `_route_greek`. That method reads the verdict.")).toBe("");
    const clean = "Longfellow at Inf. XI.79 has it so. He is followed by most.";
    expect(readerNote(clean)).toBe(clean);
  });
});
