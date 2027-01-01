/**
 * 功过台账 —— the two things about this table that are not self-evident.
 *
 * 1. THE BOOK MUST SETTLE FORWARDS IN TIME. `LedgerService.get_ledger_summary`
 *    sends `order_by("-recorded_at")` — newest entry first
 *    (backend/apps/ledger/services.py:406). 逐條銷算 runs the other way, so the
 *    component sorts before carrying the balance down.
 *
 *    WHY THE FOOTER CANNOT GUARD THIS, which is the whole reason the running
 *    column is asserted row by row below. Addition commutes: settle the same
 *    entries in any order and the final total is identical. The fixture is
 *    built so that a component which skipped the sort would produce +30 / +18 /
 *    +23 against the correct +5 / -7 / +23 — every intermediate figure wrong,
 *    the last one right, and a footer-only test perfectly green. The failure
 *    mode of a mis-ordered ledger is not a wrong total, it is a column of
 *    numbers that answers "what is the net of everything after this line"
 *    while the heading says 销算余.
 *
 * 2. AN EMPTY SIDE STAYS EMPTY. One deed falls under 功 or under 過, never
 *    both. A `0` in the other cell asserts that nothing was earned; a `—`
 *    asserts something was earned and went unrecorded. The ledger makes
 *    neither claim, so the cell holds nothing — and "nothing" is asserted as
 *    the empty string rather than merely as "not the number", because
 *    `queryByText(0)` passing tells you nothing about what else is in there.
 *
 * 3. THE HEADINGS ARE REAL COPY, NOT KEYS. `t()` returns the key itself when a
 *    bundle has no entry (I18nContext.tsx:140), so a missing `ledger.book.*`
 *    reaches the screen as the literal string `ledger.book.col_merit` while
 *    every structural assertion above stays green — the column is still there,
 *    still ruled, still holding the right number. The real `I18nProvider` is
 *    used rather than a `t: key => key` stub for the reason
 *    `SoulReadingPanel.test.tsx` gives at length: a stub that echoes keys makes
 *    every copy assertion pass against a bundle with no copy in it.
 */
import { render } from "@testing-library/react";

import type { LedgerRecord } from "@soulledger/core/api/ledger";
import { I18nProvider } from "@/src/contexts/I18nContext";
import { SoulLedgerBook } from "@/src/components/souls/SoulLedgerBook";
import { BALANCE_READING, INHERITANCE, LEDGER_RECORD_BLANKS } from "./support/ledgerQuantityFixtures";
import { renderCard } from "./support/ledgerQuantityRender";

jest.mock("@/src/components/charts/LifespanBarChart", () => ({
  ...jest.requireActual("@/src/components/charts/LifespanBarChart"),
  LifespanBarChart: () => null,
}));

function record(
  over: Partial<LedgerRecord> & Pick<LedgerRecord, "id" | "type" | "original_weight" | "recorded_at">
): LedgerRecord {
  return {
    category: "GENERAL",
    description: `deed ${over.id}`,
    effective_weight: over.original_weight,
    years_elapsed: 0,
    decay_factor: 1,
    civilization: "CHINESE",
    event_date: null,
    is_milestone: false,
    statute_clause: "",
    occurrence_count: null,
    ...LEDGER_RECORD_BLANKS,
    ...over,
  };
}

/**
 * As the backend sends them: newest first. The weights are deliberately
 * lopsided so that settling in the wrong direction cannot coincidentally
 * produce the right intermediate figures.
 */
const RECORDS: LedgerRecord[] = [
  record({ id: "r1", type: "MERIT", original_weight: 30, recorded_at: "2020-03-01T00:00:00Z" }),
  record({ id: "r2", type: "DEMERIT", original_weight: 12, recorded_at: "2020-02-01T00:00:00Z" }),
  record({ id: "r3", type: "MERIT", original_weight: 5, recorded_at: "2020-01-01T00:00:00Z" }),
];

function renderBook(records: LedgerRecord[] = RECORDS) {
  return render(
    <I18nProvider>
      <SoulLedgerBook records={records} />
    </I18nProvider>
  );
}

/** The seven cells of each body row, as text. */
function bodyRows(container: HTMLElement): string[][] {
  return Array.from(container.querySelectorAll("tbody tr")).map((tr) =>
    Array.from(tr.querySelectorAll("td")).map((td) => (td.textContent ?? "").trim())
  );
}

describe("the book settles forwards in time", () => {
  it("carries the running balance down entries ordered oldest-first", () => {
    const { container } = renderBook();
    const running = Array.from(
      container.querySelectorAll('tbody [data-quantity-field="running_balance"]')
    ).map((el) => (el.textContent ?? "").trim());

    // +5 → -7 → +23. Settled newest-first it would read +30 / +18 / +23.
    expect(running).toEqual(["+5", "−7", "+23"]);
  });

  it("numbers and dates the entries in that same order", () => {
    const { container } = renderBook();
    const rows = bodyRows(container);

    expect(rows.map((cells) => cells[0])).toEqual(["1", "2", "3"]);
    // 条 1 is the earliest deed, r3, not the first element of the payload.
    expect(rows[0][2]).toBe("deed r3");
    expect(rows[2][2]).toBe("deed r1");
  });

  it("is not fooled by a payload that arrives already ascending", () => {
    // The sort is absolute, not a reversal, so an array in the other order
    // settles to the same book.
    const { container } = renderBook([...RECORDS].reverse());

    expect(
      Array.from(container.querySelectorAll('tbody [data-quantity-field="running_balance"]')).map(
        (el) => (el.textContent ?? "").trim()
      )
    ).toEqual(["+5", "−7", "+23"]);
  });
});

describe("功 and 过 each hold a column, and the empty one stays empty", () => {
  it("puts a merit entry under 功 and leaves 过 blank", () => {
    const { container } = renderBook();
    // Row 1 is r3, a MERIT of 5.
    const [, , , , merit, demerit] = bodyRows(container)[0];

    expect(merit).toBe("+5");
    expect(demerit).toBe("");
  });

  it("puts a demerit entry under 过 and leaves 功 blank", () => {
    const { container } = renderBook();
    // Row 2 is r2, a DEMERIT of 12.
    const [, , , , merit, demerit] = bodyRows(container)[1];

    expect(merit).toBe("");
    expect(demerit).toBe("−12");
  });

  it("never writes a zero or a dash into the empty side", () => {
    // Stated over the whole body rather than per row: the point is that no
    // filler reaches any empty cell, and a per-row check would go on passing
    // if a fourth row started printing one.
    const { container } = renderBook();

    for (const cells of bodyRows(container)) {
      const [, , , , merit, demerit] = cells;
      expect([merit, demerit]).toContain("");
      for (const cell of [merit, demerit]) {
        expect(cell).not.toBe("0");
        expect(cell).not.toBe("—");
      }
    }
  });
});

describe("合计 appears once, at the foot", () => {
  it("totals each column and nets them", () => {
    const { container } = renderBook();
    const foot = container.querySelector("tfoot")!;
    const cells = Array.from(foot.querySelectorAll("td")).map((td) => (td.textContent ?? "").trim());

    // 功 35 = 30 + 5, 过 12, 销算余 +23. (cells[3] is the 条款 column: nothing to total.)
    expect(cells[3]).toBe("");
    expect(cells[4]).toBe("+35");
    expect(cells[5]).toBe("−12");
    expect(cells[6]).toBe("+23");
  });

  it("gives no row a subtotal of its own", () => {
    // 销算余 already IS the running subtotal; a second per-row total would be
    // two numbers competing to be the same thing.
    const { container } = renderBook();

    expect(container.querySelectorAll("tfoot tr")).toHaveLength(1);
    expect(container.querySelectorAll('[data-quantity-field="net_total"]')).toHaveLength(1);
  });
});

describe("the column heads carry the book's own words", () => {
  it("names the seven columns in the provider's default locale", () => {
    // zh-Hans is the provider default, so these are the strings that render.
    // Written out rather than read back out of the bundle: a test that looks up
    // `ledger.book.col_merit` and compares it to what `ledger.book.col_merit`
    // rendered agrees with itself no matter what the bundle says, including
    // when the bundle says nothing and both sides are the key.
    const { container } = renderBook();
    const heads = Array.from(container.querySelectorAll("thead th")).map((th) =>
      (th.textContent ?? "").trim()
    );

    expect(heads[0]).toBe("条");
    expect(heads[1]).toBe("日");
    expect(heads[2]).toBe("事目");
    expect(heads[3]).toBe("条款");
    // The three weight columns append the scale word to their heading.
    expect(heads[4]).toBe("功权重");
    expect(heads[5]).toBe("过权重");
    expect(heads[6]).toBe("销算余权重");
  });

  it("renders no raw message key anywhere in the book", () => {
    // The failure this is really about is a key that was never landed: it is
    // legible, it is in the right cell, and it is the string `ledger.book.…`.
    const { container } = renderBook();

    expect(container.textContent ?? "").not.toContain("ledger.book");
  });
});

describe("事目's second line: clause, occurrences, milestone (Design v3 功过记录)", () => {
  it("writes them under the entry, in the book's own words, and invents nothing for a bare entry", () => {
    const { container } = renderBook([
      record({
        id: "cited", type: "MERIT", original_weight: 5, recorded_at: "2020-01-01T00:00:00Z",
        statute_clause: "救濟門#7:賑濟窮民百錢", occurrence_count: 12, is_milestone: true,
      }),
      record({ id: "bare", type: "DEMERIT", original_weight: 3, recorded_at: "2020-02-01T00:00:00Z" }),
      record({ id: "star", type: "MERIT", original_weight: 1, recorded_at: "2020-03-01T00:00:00Z", is_milestone: true }),
    ]);
    const rows = bodyRows(container);
    const items = rows.map((cells) => cells[2]);
    // Written out, not read from the bundle — see section 3 at the top.
    // jsdom applies no CSS, so the folded clause (shown only below 768) is in the text here.
    expect(items[0]).toBe("deed cited救濟門#7 · 发生 12 次 · ◆ 重要节点");
    expect(items[1]).toBe("deed bare");
    // A milestone with no count is not "1 次".
    expect(items[2]).toBe("deed star◆ 重要节点");
    // 条款 has its own column (Design v3, 用户 2026-10-02); an entry with no clause says so.
    expect(rows.map((cells) => cells[3])).toEqual(["救濟門#7", "—", "—"]);
    expect(container.querySelector('[data-record-clause="column"]')).toHaveAttribute("title", "救濟門#7:賑濟窮民百錢");
    // Both the column and the fold link to the article in the corpus (`?code=`, encoded — `#` would be a fragment).
    for (const where of ["column", "folded"]) {
      const link = container.querySelector(`[data-record-clause="${where}"]`)!;
      expect(link.tagName).toBe("A");
      expect(link).toHaveAttribute("href", "/corpus?code=%E6%95%91%E6%BF%9F%E9%96%80%237");
    }
    expect(container.querySelectorAll("tbody [data-missing='unrecorded']")).toHaveLength(2);
  });

  it("shows the clause once per width: the column from 768 up, the fold below it", () => {
    const { container } = renderBook([
      record({
        id: "bare-clause", type: "MERIT", original_weight: 5, recorded_at: "2020-01-01T00:00:00Z",
        statute_clause: "救濟門#7:賑濟窮民百錢",
      }),
      record({
        id: "with-facts", type: "MERIT", original_weight: 5, recorded_at: "2020-02-01T00:00:00Z",
        statute_clause: "救濟門#8:施棺", occurrence_count: 3,
      }),
    ]);
    const head = container.querySelectorAll("thead th")[3];
    const cell = container.querySelectorAll("tbody tr td")[3];
    const col = container.querySelectorAll("colgroup col")[3];
    const foot = container.querySelectorAll("tfoot td")[3];
    for (const el of [head, cell, col, foot]) expect(el).toHaveClass("max-md:hidden");

    // The fold is the other half of the same breakpoint. Its own wrapper hides from 768 up
    // (with the 「 · 」 after it), while the facts beside it stay on every width...
    const [bareLine, factsLine] = Array.from(container.querySelectorAll("tbody tr")).map(
      (tr) => tr.querySelectorAll("td")[2].querySelector(":scope > span")!
    );
    const foldedWithFacts = factsLine.querySelector('[data-record-clause="folded"]')!;
    expect(foldedWithFacts.parentElement).toHaveClass("md:hidden");
    expect(foldedWithFacts.parentElement!.textContent).toBe("救濟門#8 · ");
    expect(factsLine).not.toHaveClass("md:hidden");
    // ...and with no facts beside it the whole second line goes away from 768 up — not an
    // empty line under the entry.
    expect(bareLine).toHaveClass("md:hidden");
  });

  it("V5: an article snapshot fills the clause column, and stage / source read translated with the raw member in title", () => {
    const snapshot = {
      statute_id: "st-1", code: "CN-GGG-F-JJ-07", revision: 2, effective_from: "2026-01-01",
      title: { zh: "賑濟窮民", en: "Relieving the poor", egy: "Redi Djeret" }, text: { zh: "", en: "", egy: "" },
      source: "太微仙君功過格", hash: "abc", at: "2026-06-02T00:00:00Z",
    };
    const { container } = renderBook([
      record({
        id: "cited-article", type: "MERIT", original_weight: 5, recorded_at: "2020-01-01T00:00:00Z",
        statute_snapshot: snapshot, life_stage: "YOUTH", evidence_source: "WITNESS", evidence_note: "鄰人王氏",
      }),
      record({ id: "bare", type: "DEMERIT", original_weight: 3, recorded_at: "2020-02-01T00:00:00Z" }),
    ]);
    const rows = bodyRows(container);
    // The clause column no longer says 「—」 for a record whose article is linked without a clause string.
    expect(rows.map((cells) => cells[3])).toEqual(["CN-GGG-F-JJ-07", "—"]);
    expect(container.querySelectorAll("tbody [data-missing='unrecorded']")).toHaveLength(1);
    const link = container.querySelector('[data-record-clause="column"]')!;
    expect(link).toHaveAttribute("href", "/corpus?code=CN-GGG-F-JJ-07");
    expect(link).toHaveAttribute("title", "賑濟窮民");
    // Translated labels on the second line; the raw members only in `title`.
    const facts = container.querySelector("[data-record-facts]")!;
    expect(facts.textContent).toBe("少年 · 证人");
    expect(facts.textContent).not.toMatch(/YOUTH|WITNESS/);
    expect(facts.querySelector('[title="YOUTH"]')).not.toBeNull();
    expect(facts.querySelector('[title="WITNESS"]')).not.toBeNull();
    expect(facts.querySelector("[data-evidence-source]")).toHaveAttribute("title", "鄰人王氏");
    // The bare row invents none of it.
    expect(rows[1][2]).toBe("deed bare");
  });

  it("never lets 「◆」 end a line apart from 「重要节点」", () => {
    const { container } = renderBook([
      record({
        id: "star", type: "MERIT", original_weight: 1, recorded_at: "2020-03-01T00:00:00Z",
        occurrence_count: 2, is_milestone: true,
      }),
    ]);
    const units = Array.from(container.querySelectorAll("[data-record-facts] .whitespace-nowrap")).map(
      (el) => el.textContent
    );
    expect(units).toEqual(["发生 2 次", "◆ 重要节点"]);
  });
});

describe("the scale is named once per column, not once per figure", () => {
  it("marks the three weight columns in the head and no cell in the body", () => {
    // `Figure` prints the marker beside every figure, which is right for a
    // panel of three numbers and would print 权重 thirty times here.
    const { container } = renderBook();

    expect(container.querySelectorAll("thead [data-quantity-scale]")).toHaveLength(3);
    expect(container.querySelectorAll("tbody [data-quantity-scale]")).toHaveLength(0);
  });
});

/**
 * Design E 组:功过账簿撤成 ink。冷玫红只表「失败」,拿它标罪业就和失败状态撞了;
 * 功、过靠列头与 +/− 区分,和总账(/ledger)一致。断言的是**颜色缺席**:任何一个
 * 元素的 class 都不许引用成败色或已删掉的 karma 令牌 —— 只断「数字是 ink」的话,
 * 一个绿色的列头站在旁边也照样绿。
 */
const POLARITY_COLOUR = /--color-(success|danger|karma-merit|karma-demerit|status-success|status-error)\b/;
function colouredElements(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>("*"))
    .filter((el) => POLARITY_COLOUR.test(el.getAttribute("class") ?? ""))
    .map((el) => `${el.tagName}: ${el.textContent?.slice(0, 20)}`);
}

describe("功 and 过 carry no colour — the heads and the signs tell them apart", () => {
  it("draws the book in ink: heads, entries, running balance and totals", () => {
    const { container } = renderBook();
    expect(colouredElements(container)).toEqual([]);
    // The signs are what is left to tell them apart, so they must be there.
    expect(bodyRows(container)[0][4]).toMatch(/^\+/);
    expect(bodyRows(container)[1][5]).toMatch(/^−/);
  });

  it("draws the karma card's merit and demerit figures in ink too", () => {
    const { container } = renderCard(BALANCE_READING, INHERITANCE);
    // Empty-scan guard: the figures this is about were rendered.
    expect(container.querySelector('[data-quantity-field="raw_merit"]')).not.toBeNull();
    expect(container.querySelector('[data-quantity-field="raw_demerit"]')).not.toBeNull();
    expect(colouredElements(container)).toEqual([]);
  });
});

describe("weights withheld from VIEWER (P-02)", () => {
  it("every amount, running balance and total is the withheld mark — no bare sign, no 0", () => {
    const { container } = renderBook(RECORDS.map((r) => ({ ...r, original_weight: null, effective_weight: null })));
    const amounts = Array.from(container.querySelectorAll("[data-quantity-field]"));
    // empty-scan guard: 3 rows × (one side + running) + 3 totals
    expect(amounts).toHaveLength(9);
    for (const el of amounts) {
      expect(el.querySelector('[data-missing="unrecorded"]')).not.toBeNull();
      expect(el.textContent).not.toMatch(/^[+-]?0?$/);
      expect(el.textContent).not.toMatch(/[+-]\s*$/);
    }
  });
});

describe("欧洲大罪 / 小罪 (第五十七批 E-1)", () => {
  it("未悔大罪 2px 方框、已告解 1px 方框、小罪只写灰字;没分级不画", () => {
    const eu = { type: "DEMERIT" as const, civilization: "EUROPEAN" };
    const { container } = renderBook([
      record({ ...eu, id: "m", original_weight: 40, recorded_at: "2020-03-01T00:00:00Z", sin_gravity: "MORTAL" }),
      record({ ...eu, id: "a", original_weight: 12, recorded_at: "2020-02-01T00:00:00Z", sin_gravity: "MORTAL_ABSOLVED" }),
      record({ ...eu, id: "v", original_weight: 2, recorded_at: "2020-01-01T00:00:00Z", sin_gravity: "VENIAL" }),
      record({ ...eu, id: "n", original_weight: 1, recorded_at: "2019-01-01T00:00:00Z" }),
    ]);
    const mark = (g: string) => container.querySelector(`[data-sin-gravity="${g}"]`) as HTMLElement;
    expect(mark("MORTAL").className).toContain("border-2");
    expect(mark("MORTAL_ABSOLVED").className).toMatch(/(^|\s)border(\s|$)/);
    expect(mark("MORTAL_ABSOLVED").className).not.toContain("border-2");
    expect(mark("VENIAL").className).not.toMatch(/(^|\s)border/);
    expect(mark("MORTAL")).toHaveTextContent("大罪 · 未悔");
    expect(container.querySelectorAll("[data-sin-gravity]")).toHaveLength(3);
    // 不用颜色:三级都在 ink 系里。
    expect(colouredElements(container)).toEqual([]);
  });
});

describe("待确认 / 未获确认的回向不计分(1-U1)", () => {
  it.each(["PENDING", "REFUSED"])("%s: the row shows its weight, the running balance and the totals skip it; CONFIRMED counts", (confirmation) => {
    const dedication = (state: string) =>
      record({ id: "d", type: "MERIT", category: "DEDICATION", original_weight: 40, recorded_at: "2020-02-15T00:00:00Z", confirmation: state });
    const uncounted = renderBook([...RECORDS, dedication(confirmation)]);
    const totals = () => Array.from(document.querySelectorAll("tfoot [data-quantity-field]")).map((e) => e.textContent);
    expect(totals()).toEqual(["+35", "−12", "+23"]);
    // 5 − 12 = −7; the dedication carries −7 on; then +30.
    expect(bodyRows(uncounted.container).map((r) => r[6])).toEqual(["+5", "−7", "−7", "+23"]);
    expect(bodyRows(uncounted.container)[2][4]).toBe("+40");
    uncounted.unmount();
    renderBook([...RECORDS, dedication("CONFIRMED")]);
    expect(totals()).toEqual(["+75", "−12", "+63"]);
  });

  it.each([["EUROPEAN", "代祷"], ["CHINESE", "超度回向"]])("%s names the category %s", (civilization, word) => {
    const { container } = render(
      <I18nProvider>
        <SoulLedgerBook civilization={civilization} records={[record({ id: "d", type: "MERIT", category: "DEDICATION", original_weight: 40, recorded_at: "2020-02-15T00:00:00Z", confirmation: "CONFIRMED" })]} />
      </I18nProvider>
    );
    const other = word === "代祷" ? "超度回向" : "代祷";
    expect(container).toHaveTextContent(word);
    expect(container).not.toHaveTextContent(other);
  });

  it("a late entry shows its reason; the others say nothing", () => {
    const { container } = renderBook([{ ...RECORDS[0], late_reason: "亲属事后来报" }, RECORDS[1]]);
    expect(container.querySelectorAll("[data-late-reason]")).toHaveLength(1);
    expect(container.querySelector("[data-late-reason]")).toHaveTextContent("落印后补记 · 亲属事后来报");
  });
});
