/**
 * The demo's stand-in for `GET /dossiers/desk/` and `GET /dossiers/{id}/` (frontend/demo/flows.ts), which the desk now
 * reads instead of four group lists, queue-counts, hall-stats, the case, the soul and its path. Computed from the
 * recording, so it must say what those endpoints say — the desk and the queue page must not disagree in the demo.
 */
import { derived } from "@/demo/flows";
import { type DemoRole, type Recording, recording, resetOverlay, rowsNow } from "@/demo/store";
import { write } from "@/demo/writes";

type Row = Record<string, unknown>;
const ask = (rec: Recording, path: string, query: Record<string, string> = {}) => derived(rec, path, new URLSearchParams(query))!;

beforeEach(() => resetOverlay());

it("a soul on the bank of Acheron is held, not overdue (deadline.deadline_at)", async () => {
  const rec = await recording("admin", "zh");
  // The server's own answer, recorded under the rule (2026-12-29); what the demo derives must say the same.
  const held = rec.lists["/judgment/"]!.rows.filter((r) => r.ferry_barred && !r.is_final);
  expect(held.map((r) => [r.is_overdue, r.deadline_at])).toEqual([[false, null]]);
  const open = (ask(rec, "/judgment/", { civilization: "GREEK", group: "unclaimed" }).data as { results: Row[] }).results;
  expect(open.filter((r) => r.ferry_barred).map((r) => [r.is_overdue, r.deadline_at])).toEqual([[false, null]]);
  // How many are overdue moves with the recording; the one on the bank is not among them.
  const late = rec.lists["/judgment/"]!.rows.filter((r) => r.civilization === "GREEK" && r.is_overdue && !r.is_final && !r.deferred_at);
  expect(late.length).toBeGreaterThan(0);
  expect((ask(rec, "/judgment/queue-counts/", { civilization: "GREEK" }).data as Row).overdue).toBe(late.length);
});

describe.each<DemoRole>(["judge", "judge_eu"])("%s", (role) => {
  let rec: Recording;
  beforeAll(async () => {
    rec = await recording(role, "zh");
  });

  it("the desk's groups and counts are the queue's", () => {
    const desk = ask(rec, "/dossiers/desk/").data as { groups: { group: string; total: number; rows: Row[] }[]; counts: Row };
    expect(desk.counts).toEqual(ask(rec, "/judgment/queue-counts/").data);
    for (const g of desk.groups) {
      const list = ask(rec, "/judgment/", { group: g.group, ordering: "created_at" }).data as { count: number; results: Row[] };
      expect(g.total).toBe(list.count);
      expect(g.rows.map((r) => r.id)).toEqual(list.results.map((r) => r.id));
    }
    expect(desk.groups.flatMap((g) => g.rows).length).toBeGreaterThan(0);
  });

  it("a verdict moves the month's share, as the server counts it", () => {
    type Hall = { pending: number; concluded_this_month: number; month_done_pct: number };
    const stats = () => ask(rec, "/judgment/hall-stats/").data as Hall;
    const before = stats();
    const desk = ask(rec, "/dossiers/desk/").data as { groups: { rows: Row[] }[] };
    const queue = new Set(desk.groups.flatMap((g) => g.rows).map((r) => r.id));
    const open = rowsNow(rec, "/judgment/").find((j) => queue.has(j.id) && !j.is_final && j.verdict == null && !j.ferry_barred)!;
    expect(write(rec, "POST", `/judgment/${open.id}/conclude/`, new URLSearchParams(), { verdict: "FAILED", notes: "" }).status).toBe(200);
    const after = stats();
    expect([after.pending, after.concluded_this_month]).toEqual([before.pending - 1, before.concluded_this_month + 1]);
    expect(after.month_done_pct).toBe(Math.round((100 * after.concluded_this_month) / (after.concluded_this_month + after.pending)));
    expect((ask(rec, "/dossiers/desk/").data as Row).month_done_pct).toBe(after.month_done_pct);
  });

  it("a source narrows the groups and leaves the counts", () => {
    const all = ask(rec, "/dossiers/desk/").data as { counts: Row };
    const cross = ask(rec, "/dossiers/desk/", { source: "cross" }).data as { groups: { rows: Row[] }[]; counts: Row };
    expect(cross.counts).toEqual(all.counts);
    expect(cross.groups.flatMap((g) => g.rows).every((r) => r.source === "cross")).toBe(true);
  });

  it("a dossier carries its case, its soul and where the soul stands", () => {
    const desk = ask(rec, "/dossiers/desk/").data as { groups: { rows: Row[] }[] };
    const id = String(desk.groups.flatMap((g) => g.rows)[0].id);
    const d = ask(rec, `/dossiers/${id}/`);
    expect(d.status).toBe(200);
    const body = d.data as { judgment: Row; soul: Row | null; soul_redacted: boolean; whereabouts: { spine: Row | null } | null };
    expect(body.judgment.id).toBe(id);
    expect(body.soul_redacted).toBe(body.soul === null);
    if (body.soul) expect((body.soul.records as Row[]).length).toBeLessThanOrEqual(3);
    // An id the recording never had is a 404, as the server says.
    expect(ask(rec, "/dossiers/00000000-0000-4000-8000-000000000000/").status).toBe(404);
  });
});
