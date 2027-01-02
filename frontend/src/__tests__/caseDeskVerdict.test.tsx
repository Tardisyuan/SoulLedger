/**
 * 案卷台就地判(用户 2026-11-14,fe-ia §3.5):右栏的判栏。按界面测 —— 1–4 只选中、⌘⏎ 落印、这一行滑出、选中到下一件、
 * 5 秒到点才发 `conclude/`、U 收回;没人认领的也能直接判(2026-12-28);要理由的裁决送去卷宗整页;393 宽不接键;选中后预取下一件;
 * 偏好「落印前先确认」打开时走回读层、当场发、没有撤回条。
 * 第四十六批第一节:判栏是最右一栏(栏头「判栏」),页头只有幽灵的「打开卷宗 ↗」、认领只在判栏;行滑出 400ms(第六十批 P5,此前 440;减少动态 120ms),
 * 选中不等它滑完、落印当场到下一件,紧接着的第二印照收(第六十六批);卷宗淡入只在鼠标点选时播(第六十六批);
 * 撤回条在判栏里、⌘Z 撤回;要写理由的判决在选项上说、选中后落印键换成「去卷宗整页写理由 →」;回读层焦点在「返回」、⌘⏎ 落印。
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Judgment } from "@soulledger/core/api/judgment";
import { judgmentApi } from "@soulledger/core/api/judgment";
import { dossiersApi } from "@soulledger/core/api/dossiers";
import { UNDO_MS } from "@soulledger/core/hooks/useJudgmentQueue";
import { CaseDesk, PREFETCH_DELAY_MS, SEAL_LEAVE_MS, SEAL_LEAVE_REDUCED_MS } from "@/src/components/desk/CaseDesk";
import { SEAL_READBACK_STORAGE_KEY, SealReadbackToggle, sealReadbackEnabled } from "@/src/components/judgment/SealReadback";
import { renderWithProviders } from "./support/render";
import { tZh } from "./support/zhBundle";

const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockQuery = "";
let mockCodes = ["judgment.read", "judgment.execute"];
const mockShowToast = jest.fn();

// next/dynamic never resolves its loader under jest; hand back the real rail synchronously.
jest.mock("next/dynamic", () => () => require("@/src/components/desk/VerdictRail").default);
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: jest.fn() }),
  usePathname: () => "/desk",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: { id: 7, role: "JUDGE", permissions: mockCodes } }),
}));
jest.mock("@/src/contexts/ToastContext", () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));
jest.mock("@soulledger/core/api/judgment", () => ({
  ...jest.requireActual("@soulledger/core/api/judgment"),
  judgmentApi: {
    claim: jest.fn().mockResolvedValue({ data: {} }),
    release: jest.fn().mockResolvedValue({ data: {} }),
    undefer: jest.fn().mockResolvedValue({ data: {} }),
    conclude: jest.fn().mockResolvedValue({ data: {} }),
    defer: jest.fn().mockResolvedValue({ data: {} }),
    reassign: jest.fn().mockResolvedValue({ data: {} }),
    next: jest.fn(),
    assignableOfficers: jest.fn().mockResolvedValue({ data: [{ id: 9, username: "zk", display_name: "钟馗", role: "JUDGE", in_hand: 2 }] }),
  },
}));
jest.mock("@soulledger/core/api/dossiers", () => ({
  ...jest.requireActual("@soulledger/core/api/dossiers"),
  dossiersApi: { desk: jest.fn(), get: jest.fn(), list: jest.fn() },
}));

const mockDesk = dossiersApi.desk as jest.Mock;
const mockDossier = dossiersApi.get as jest.Mock;
const mockConclude = judgmentApi.conclude as jest.Mock;

function row(id: string, over: Partial<Judgment> = {}): Judgment {
  return {
    id,
    case_number: `CN-2026-${id}`,
    soul: `s-${id}`,
    soul_name: `魂${id}`,
    civilization: "CHINESE",
    judge: null,
    judge_name: null,
    court: "第一殿",
    evidence_json: {},
    confession: "",
    verdict: null,
    notes: "判词",
    is_final: false,
    created_at: "2026-11-01T00:00:00Z",
    concluded_at: null,
    ...over,
  } as Judgment;
}

const COUNTS = { mine: 2, deferred: 0, unclaimed: 1, others: 0, total: 3, overdue: 0, returned: 0, sources: { queue: 3, city_god: 0, cross: 0 }, elsewhere: {} };
const MINE = ["1", "2"];

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockQuery = "";
  mockCodes = ["judgment.read", "judgment.execute"];
  localStorage.removeItem(SEAL_READBACK_STORAGE_KEY);
  const groups: Record<string, Judgment[]> = {
    mine: [row("1", { soul_name: "赵志强", claimed_by: 7 } as Partial<Judgment>), row("2", { soul_name: "哪吒", claimed_by: 7 } as Partial<Judgment>)],
    deferred: [],
    unclaimed: [row("3", { soul_name: "沉香" })],
    others: [],
  };
  mockDesk.mockResolvedValue({
    data: { groups: ["mine", "unclaimed", "others", "deferred"].map((group) => ({ group, total: groups[group].length, rows: groups[group] })), counts: COUNTS, month_done_pct: 22 },
  });
  mockDossier.mockImplementation((id: string) =>
    Promise.resolve({
      data: {
        id, version: 1, phase: MINE.includes(id) ? "HEARING" : "UNCLAIMED", citations: [], soul_redacted: false,
        judgment: row(id, { kind: "ORIGINAL", notes: "判词" } as Partial<Judgment>),
        soul: { id: `s-${id}`, name: `魂${id}`, current_state: "JUDGING", diyu_station: "", is_residing: false, records: [] },
        whereabouts: { hall: "CN_DIYU", residing: false, realm_code: null, since: null, spine: { civ: "cn", at: "hall", n: 1 } },
        actions: MINE.includes(id)
          ? { claim: false, release: true, conclude: true, refusals: { claim: "already_yours" } }
          : { claim: true, release: false, conclude: true, refusals: { release: "not_claimed" } },
      },
    }),
  );
});
afterEach(() => {
  jest.useRealTimers();
  localStorage.removeItem(SEAL_READBACK_STORAGE_KEY);
});

/** Every dossier from here on, with these fields changed. */
const dossierOf = (over: { kind?: string; notes?: string; actions?: object }) => {
  const base = mockDossier.getMockImplementation()!;
  mockDossier.mockImplementation(async (id: string) => {
    const { data } = await base(id);
    return { data: { ...data, ...(over.actions ? { actions: over.actions } : {}), judgment: { ...data.judgment, ...(over.kind ? { kind: over.kind } : {}), ...(over.notes !== undefined ? { notes: over.notes } : {}) } } };
  });
};
const press = async (init: { key: string; metaKey?: boolean; ctrlKey?: boolean }) => {
  await act(async () => {
    fireEvent.keyDown(window, init);
  });
};
const run = async (ms: number) => {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
};
const current = () => document.querySelector('[data-desk-row][aria-current="true"]')?.getAttribute("data-testid");
const judging = async () => {
  renderWithProviders(<CaseDesk />);
  await waitFor(() => expect(screen.getByTestId("desk-rail")).toHaveAttribute("data-state", "judge"));
};

it("an open heresy trial (2026-12-31): my case shows no verdict keys and says what it waits for", async () => {
  dossierOf({ actions: { claim: false, release: true, conclude: false, refusals: { claim: "already_yours", conclude: "heresy_trial_open" } } });
  renderWithProviders(<CaseDesk />);
  await waitFor(() => expect(screen.getByTestId("desk-rail-why")).toHaveTextContent("异端审判还没裁定，裁定之后才能落印。"));
  expect(screen.getByTestId("desk-rail")).toHaveAttribute("data-state", "read");
  expect(document.querySelector("[data-verdict]")).toBeNull();
});

describe("案卷台就地判", () => {
  it("1 only selects; ⌘⏎ seals: the row leaves, the next is selected, and conclude/ goes out only after 5 s", async () => {
    await judging();
    expect(current()).toBe("desk-row-1");
    await press({ key: "1" });
    expect(document.querySelector('[data-testid="desk-rail"] [data-verdict="PASSED"]')).toHaveAttribute("aria-pressed", "true");
    expect(mockConclude).not.toHaveBeenCalled();

    await press({ key: "Enter", metaKey: true });
    // Staged, not sent; the strip names who and what. The selection is already on the next case (batch 66).
    expect(mockConclude).not.toHaveBeenCalled();
    expect(screen.getByTestId("desk-undo")).toHaveTextContent("赵志强");
    expect(screen.getByTestId("desk-row-1")).toHaveAttribute("data-leaving");
    expect(current()).toBe("desk-row-2");

    await run(SEAL_LEAVE_MS);
    expect(screen.queryByTestId("desk-row-1")).not.toBeInTheDocument();
    expect(current()).toBe("desk-row-2");
    expect(screen.getByTestId("desk-seal-announce")).toHaveTextContent("赵志强");
    expect(screen.getByTestId("desk-seal-announce")).toHaveTextContent("哪吒");

    await run(UNDO_MS - SEAL_LEAVE_MS - 1);
    expect(mockConclude).not.toHaveBeenCalled();
    await run(1);
    expect(mockConclude).toHaveBeenCalledTimes(1);
    // The triage queue's payload: verdict and notes, no create_workflow (unsaid = the server's default flow).
    expect(mockConclude).toHaveBeenCalledWith("1", { verdict: "PASSED", notes: "判词" });
    expect(screen.queryByTestId("desk-undo")).not.toBeInTheDocument();
  });

  it("no verdict words: the seal is grey and says why, ⌘⏎ goes to the box and seals nothing (2026-12-31)", async () => {
    dossierOf({ notes: "" });
    await judging();
    await press({ key: "1" });
    expect(screen.getByTestId("desk-rail-seal")).toBeDisabled();
    expect(screen.getByTestId("desk-rail")).toHaveTextContent("先写判词，再落印。");
    await press({ key: "Enter", metaKey: true });
    expect(screen.queryByTestId("desk-undo")).not.toBeInTheDocument();
    const box = document.getElementById("desk-verdict-notes")!;
    expect(box).toHaveFocus();
    fireEvent.change(box, { target: { value: "写了" } });
    expect(screen.getByTestId("desk-rail-seal")).toBeEnabled();
    expect(screen.getByTestId("desk-rail")).not.toHaveTextContent("先写判词，再落印。");
  });

  it("the row leaves in 400 ms (strike 80, slide 160, collapse 160; batch 60 P5), but the selection moves at once (batch 66)", async () => {
    expect(SEAL_LEAVE_MS).toBe(400);
    await judging();
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    expect(current()).toBe("desk-row-2");
    await run(SEAL_LEAVE_MS - 1);
    expect(screen.getByTestId("desk-row-1")).toHaveAttribute("data-leaving");
    // The leaving row is not the current one at any point of its slide.
    expect(screen.getByTestId("desk-row-1")).not.toHaveAttribute("aria-current");
    await run(1);
    expect(screen.queryByTestId("desk-row-1")).not.toBeInTheDocument();
    expect(current()).toBe("desk-row-2");
  });

  it("sealing a case mid-stack selects the one after it at once, not the top of the stack", async () => {
    await judging();
    await press({ key: "j" });
    await waitFor(() => expect(screen.getByTestId("desk-case")).toHaveTextContent("哪吒"));
    await waitFor(() => expect(screen.getByTestId("desk-rail")).toHaveAttribute("data-state", "judge"));
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    expect(screen.getByTestId("desk-row-2")).toHaveAttribute("data-leaving");
    expect(current()).toBe("desk-row-3");
  });

  it("a second seal right after the first is taken, not swallowed by the first row's slide (batch 66)", async () => {
    await judging();
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    // Still inside the first row's 400 ms: the rail is the next case's, with nothing chosen yet.
    await waitFor(() => expect(document.querySelector('[data-testid="desk-rail"] [data-verdict="PASSED"]')).toHaveAttribute("aria-pressed", "false"));
    await press({ key: "3" });
    await press({ key: "Enter", metaKey: true });
    expect(screen.getByTestId("desk-undo")).toHaveTextContent("哪吒");
    // Staging the second sends the first (one window at a time); both rows slide out together.
    expect(mockConclude).toHaveBeenCalledTimes(1);
    expect(mockConclude).toHaveBeenCalledWith("1", { verdict: "PASSED", notes: "判词" });
    expect(screen.getByTestId("desk-row-1")).toHaveAttribute("data-leaving");
    expect(screen.getByTestId("desk-row-2")).toHaveAttribute("data-leaving");
    expect(current()).toBe("desk-row-3");
    await run(UNDO_MS);
    expect(mockConclude).toHaveBeenCalledWith("2", { verdict: "PURGATORY", notes: "判词" });
  });

  // J / K versus a click: caseDesk.test.tsx「picking a case with the mouse animates the dossier」.
  describe("the dossier's 240 ms fade-up plays for a mouse pick only (batch 66)", () => {
    const realAnimate = HTMLElement.prototype.animate;
    let fades: { playState: string; finish: jest.Mock }[];
    beforeEach(() => {
      fades = [];
      HTMLElement.prototype.animate = jest.fn(() => {
        const a: { playState: string; finish: jest.Mock } = {
          playState: "running",
          finish: jest.fn(() => {
            a.playState = "finished";
          }),
        };
        fades.push(a);
        return a as unknown as Animation;
      });
    });
    afterEach(() => {
      HTMLElement.prototype.animate = realAnimate;
    });

    it("a switch while the last fade is still playing finishes that one and starts no other", async () => {
      await judging();
      fireEvent.click(screen.getByTestId("desk-row-2"));
      expect(fades).toHaveLength(1);
      fireEvent.click(screen.getByTestId("desk-row-3"));
      expect(current()).toBe("desk-row-3");
      expect(fades).toHaveLength(1);
      expect(fades[0].finish).toHaveBeenCalled();
      // Once it has finished, the next click plays again.
      fireEvent.click(screen.getByTestId("desk-row-1"));
      expect(fades).toHaveLength(2);
    });

    it("the move to the next case after a seal does not play it", async () => {
      await judging();
      await press({ key: "1" });
      await press({ key: "Enter", metaKey: true });
      expect(current()).toBe("desk-row-2");
      expect(fades).toHaveLength(0);
    });
  });

  it("the rail is its own column with a 判栏 head, and the undo strip sits inside it", async () => {
    await judging();
    const side = screen.getByTestId("desk-side");
    expect(side).toContainElement(screen.getByTestId("desk-rail"));
    expect(within(side).getByRole("heading", { name: /判栏/ })).toHaveTextContent(/1–4 · (⌘|Ctrl )⏎/); // per platform: platformKeys.test.ts
    // Not inside the dossier column any more.
    expect(screen.getByTestId("desk-case")).not.toContainElement(screen.getByTestId("desk-rail"));
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    expect(side).toContainElement(screen.getByTestId("desk-undo"));
    expect(screen.getByTestId("desk-case")).not.toContainElement(screen.getByTestId("desk-undo"));
    expect(screen.getByTestId("desk-undo-button")).toHaveTextContent(/(⌘|Ctrl )Z/);
  });

  it("the page head keeps one ghost 打开卷宗 ↗; 认领 lives in the rail (the head's copy is drawn only at 393)", async () => {
    renderWithProviders(<CaseDesk />);
    await screen.findByTestId("desk-row-3");
    fireEvent.click(screen.getByTestId("desk-row-3"));
    await waitFor(() => expect(screen.getByTestId("desk-rail")).toHaveAttribute("data-state", "judge"));
    expect(screen.getByTestId("desk-open")).toHaveTextContent("↗");
    expect(screen.getByTestId("desk-claim")).toHaveClass("phoneOnly");
    expect(screen.getByTestId("desk-rail-claim")).not.toHaveClass("phoneOnly");
  });

  it("⌘Z inside the window takes it back, like U", async () => {
    await judging();
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    await press({ key: "z", metaKey: true });
    await run(UNDO_MS * 2);
    expect(mockConclude).not.toHaveBeenCalled();
    expect(current()).toBe("desk-row-1");
    expect(screen.queryByTestId("desk-undo")).not.toBeInTheDocument();
  });

  it("U inside the window takes it back: nothing is sent, the row returns selected with its verdict", async () => {
    await judging();
    await press({ key: "3" });
    await press({ key: "Enter", ctrlKey: true });
    expect(current()).toBe("desk-row-2");
    await press({ key: "u" });
    await run(UNDO_MS * 2);
    expect(mockConclude).not.toHaveBeenCalled();
    expect(current()).toBe("desk-row-1");
    await waitFor(() => expect(screen.getByTestId("desk-rail")).toHaveAttribute("data-state", "judge"));
    expect(document.querySelector('[data-testid="desk-rail"] [data-verdict="PURGATORY"]')).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("desk-undo")).not.toBeInTheDocument();
  });

  it("a failed conclude puts the case back on the desk and says whose it was", async () => {
    mockConclude.mockRejectedValueOnce({ response: { status: 500, data: {} } });
    await judging();
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    await run(UNDO_MS);
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(expect.stringContaining("赵志强"), "error"));
    expect(screen.getByTestId("desk-row-1")).toBeInTheDocument();
  });

  it("an unclaimed case can be ruled on as it is; 认领 C sits above as the secondary button", async () => {
    renderWithProviders(<CaseDesk />);
    fireEvent.click(await screen.findByTestId("desk-row-3"));
    await waitFor(() => expect(screen.getByTestId("desk-rail")).toHaveAttribute("data-state", "judge"));
    fireEvent.click(screen.getByTestId("desk-rail-claim"));
    await waitFor(() => expect(judgmentApi.claim).toHaveBeenCalledWith("3"));
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    await run(UNDO_MS);
    expect(mockConclude).toHaveBeenCalledWith("3", { verdict: "PASSED", notes: "判词" });
  });

  it("an unclaimed case the server would not let be concluded: only 认领 C, and the verdict keys do nothing", async () => {
    dossierOf({ actions: { claim: true, release: false, conclude: false, refusals: {} } });
    renderWithProviders(<CaseDesk />);
    fireEvent.click(await screen.findByTestId("desk-row-3"));
    await waitFor(() => expect(screen.getByTestId("desk-rail")).toHaveAttribute("data-state", "claim"));
    expect(document.querySelector('[data-testid="desk-rail"] [data-verdict]')).toBeNull();
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    await run(UNDO_MS);
    expect(mockConclude).not.toHaveBeenCalled();
  });

  it("a verdict that needs a reason (原审「不过」) goes to the dossier page instead of sending a refused request", async () => {
    await judging();
    // Said on the option before it is chosen, and only on that one.
    expect(screen.getByTestId("desk-rail-reason-FAILED")).toHaveTextContent("要写理由");
    expect(screen.queryByTestId("desk-rail-reason-PASSED")).not.toBeInTheDocument();
    expect(screen.getByTestId("desk-rail-seal")).toBeInTheDocument();
    await press({ key: "2" });
    // Chosen: the seal key turns into the outlined 去卷宗整页写理由 →, with the reason above it.
    expect(screen.queryByTestId("desk-rail-seal")).not.toBeInTheDocument();
    expect(screen.getByTestId("desk-rail-to-dossier")).toHaveTextContent("去卷宗整页写理由");
    expect(screen.getByTestId("desk-rail-needs-reason")).toHaveTextContent("「不过」要选理由");
    expect(mockPush).not.toHaveBeenCalled();
    await press({ key: "Enter", metaKey: true });
    await run(UNDO_MS);
    expect(mockPush).toHaveBeenCalledWith("/judgment/1");
    expect(mockConclude).not.toHaveBeenCalled();
    expect(screen.queryByTestId("desk-undo")).not.toBeInTheDocument();
  });

  it("prefetches the next dossier about 150 ms after a row is selected, not before", async () => {
    renderWithProviders(<CaseDesk />);
    await waitFor(() => expect(mockDossier).toHaveBeenCalledWith("1"));
    expect(mockDossier).not.toHaveBeenCalledWith("2");
    await run(PREFETCH_DELAY_MS);
    await waitFor(() => expect(mockDossier).toHaveBeenCalledWith("2"));
  });

  describe("at 393 the rail does not take keys (the phone opens the dossier page as before)", () => {
    const realMatchMedia = window.matchMedia;
    afterEach(() => {
      window.matchMedia = realMatchMedia;
    });
    it("1 and ⌘⏎ do nothing", async () => {
      window.matchMedia = ((q: string) => ({ matches: q === "(max-width: 768px)", media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
      await judging();
      await press({ key: "1" });
      await press({ key: "Enter", metaKey: true });
      await run(UNDO_MS);
      expect(document.querySelector('[data-testid="desk-rail"] [data-verdict="PASSED"]')).toHaveAttribute("aria-pressed", "false");
      expect(mockConclude).not.toHaveBeenCalled();
    });
  });

  describe("reduced motion", () => {
    const realMatchMedia = window.matchMedia;
    afterEach(() => {
      window.matchMedia = realMatchMedia;
    });
    it("the row fades out in 120 ms and leaves at once after that", async () => {
      window.matchMedia = ((q: string) => ({ matches: q === "(prefers-reduced-motion: reduce)", media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
      await judging();
      await press({ key: "1" });
      await press({ key: "Enter", metaKey: true });
      await run(SEAL_LEAVE_REDUCED_MS - 1);
      expect(screen.getByTestId("desk-row-1")).toHaveAttribute("data-leaving");
      expect(current()).toBe("desk-row-2");
      await run(1);
      expect(screen.queryByTestId("desk-row-1")).not.toBeInTheDocument();
      expect(current()).toBe("desk-row-2");
    });
  });

  describe("偏好「落印前先确认」", () => {
    beforeEach(() => localStorage.setItem(SEAL_READBACK_STORAGE_KEY, "on"));

    it("⌘⏎ opens a read-back of name, case number and verdict; focus is on 返回; no timer; the opening ⌘⏎ does not seal", async () => {
      await judging();
      await press({ key: "1" });
      await press({ key: "Enter", metaKey: true });
      const back = await screen.findByTestId("seal-readback");
      expect(screen.getByTestId("seal-readback-name")).toHaveTextContent("赵志强");
      expect(screen.getByTestId("seal-readback-case")).toHaveTextContent("CN-2026-1");
      expect(screen.getByTestId("seal-readback-verdict")).toHaveTextContent("通过");
      expect(back).toBeInTheDocument();
      expect(screen.getByTestId("seal-readback-cancel")).toHaveTextContent("返回");
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("seal-readback-cancel")));
      await run(UNDO_MS * 2);
      expect(mockConclude).not.toHaveBeenCalled();
      expect(screen.getByTestId("seal-readback")).toBeInTheDocument();
      expect(screen.getByTestId("desk-row-1")).not.toHaveAttribute("data-leaving");
    });

    it("inside the layer ⌘⏎ seals at once (the one key that does), with no undo strip", async () => {
      await judging();
      await press({ key: "1" });
      await press({ key: "Enter", metaKey: true });
      await screen.findByTestId("seal-readback");
      expect(mockConclude).not.toHaveBeenCalled();
      await press({ key: "Enter", metaKey: true });
      await waitFor(() => expect(mockConclude).toHaveBeenCalledWith("1", { verdict: "PASSED", notes: "判词" }));
      expect(mockConclude).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("desk-undo")).not.toBeInTheDocument();
    });

    it("Esc returns: nothing sent, the case stays", async () => {
      await judging();
      await press({ key: "1" });
      await press({ key: "Enter", metaKey: true });
      await screen.findByTestId("seal-readback");
      await act(async () => {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      });
      await waitFor(() => expect(screen.queryByTestId("seal-readback")).not.toBeInTheDocument());
      await run(UNDO_MS * 2);
      expect(mockConclude).not.toHaveBeenCalled();
      expect(current()).toBe("desk-row-1");
    });

    it("落印 in the layer sends at once, with no undo strip", async () => {
      await judging();
      await press({ key: "1" });
      await press({ key: "Enter", metaKey: true });
      fireEvent.click(await screen.findByTestId("seal-readback-confirm"));
      await waitFor(() => expect(mockConclude).toHaveBeenCalledWith("1", { verdict: "PASSED", notes: "判词" }));
      expect(screen.queryByTestId("desk-undo")).not.toBeInTheDocument();
      expect(current()).toBe("desk-row-2");
    });

    it("取消 sends nothing and leaves the case where it was", async () => {
      await judging();
      await press({ key: "1" });
      await press({ key: "Enter", metaKey: true });
      fireEvent.click(await screen.findByTestId("seal-readback-cancel"));
      await run(UNDO_MS * 2);
      expect(mockConclude).not.toHaveBeenCalled();
      expect(current()).toBe("desk-row-1");
    });
  });
});

it("「落印前先确认」 is off by default and the toggle on 我的 page switches it", () => {
  expect(sealReadbackEnabled()).toBe(false);
  renderWithProviders(<SealReadbackToggle />);
  fireEvent.click(screen.getByTestId("seal-readback-toggle"));
  expect(sealReadbackEnabled()).toBe(true);
  fireEvent.click(screen.getByTestId("seal-readback-toggle"));
  expect(sealReadbackEnabled()).toBe(false);
});

// 2026-12-28:分诊(`/judgment/queue`)并进案卷台,它有而台上没有的几样跟过来。
describe("分诊并进来的几样", () => {
  it("S holds the case with a written reason, then moves to the next one", async () => {
    await judging();
    await press({ key: "s" });
    expect(judgmentApi.defer).not.toHaveBeenCalled(); // the key only opens the layer
    const layer = screen.getByRole("dialog");
    await press({ key: "1" }); // the desk's single keys are the layer's while it is open
    expect(document.querySelector('[data-verdict="PASSED"]')).toHaveAttribute("aria-pressed", "false");
    fireEvent.change(within(layer).getByRole("textbox"), { target: { value: "等城隍补录" } });
    const buttons = within(layer).getAllByRole("button");
    await act(async () => fireEvent.click(buttons[buttons.length - 1]));
    await waitFor(() => expect(judgmentApi.defer).toHaveBeenCalledWith("1", "等城隍补录"));
    await waitFor(() => expect(current()).toBe("desk-row-2"));
  });

  const hold = async () => {
    await press({ key: "s" });
    const layer = screen.getByRole("dialog");
    fireEvent.change(within(layer).getByRole("textbox"), { target: { value: "等城隍补录" } });
    const buttons = within(layer).getAllByRole("button");
    await act(async () => fireEvent.click(buttons[buttons.length - 1]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  };

  it("R puts back what was held here this sitting; one that is refused stays on the list", async () => {
    await judging();
    await press({ key: "r" }); // nothing held: nothing sent
    expect(judgmentApi.undefer).not.toHaveBeenCalled();
    expect(screen.queryByTestId("desk-sitting")).toBeNull();
    await hold();
    expect(screen.getByTestId("desk-sitting")).toHaveTextContent("本次延后 1 件");
    (judgmentApi.undefer as jest.Mock).mockRejectedValueOnce({ response: { data: { code: "claimed_by_other" } } });
    await press({ key: "r" });
    await waitFor(() => expect(judgmentApi.undefer).toHaveBeenCalledWith("1"));
    await waitFor(() => expect(mockShowToast).toHaveBeenLastCalledWith(expect.any(String), "error"));
    expect(screen.getByTestId("desk-sitting")).toHaveTextContent("本次延后 1 件");
    await act(async () => fireEvent.click(screen.getByTestId("desk-restore")));
    await waitFor(() => expect(screen.queryByTestId("desk-sitting")).toBeNull());
    expect(judgmentApi.undefer).toHaveBeenCalledTimes(2);
  });

  it("counts what was ruled this sitting; an undone seal is taken off again", async () => {
    await judging();
    expect(screen.queryByTestId("desk-decided")).toBeNull();
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    expect(screen.getByTestId("desk-decided")).toHaveTextContent("本次裁决 1 件");
    await press({ key: "u" });
    expect(screen.queryByTestId("desk-decided")).toBeNull();
  });

  it("W: an original case always gets its workflow, so there is a sentence and no box", async () => {
    await judging();
    expect(screen.getByTestId("desk-rail-workflow-forced")).toBeInTheDocument();
    expect(screen.queryByTestId("desk-rail-workflow")).toBeNull();
  });

  it("W on a reopened case toggles it, and the verdict carries it", async () => {
    dossierOf({ kind: "REOPEN" });
    await judging();
    expect(screen.getByTestId("desk-rail-workflow")).not.toBeChecked();
    await press({ key: "w" });
    expect(screen.getByTestId("desk-rail-workflow")).toBeChecked();
    await press({ key: "1" });
    await press({ key: "Enter", metaKey: true });
    await run(UNDO_MS);
    expect(mockConclude).toHaveBeenCalledWith("1", { verdict: "PASSED", notes: "判词", create_workflow: true });
  });

  it("read-only: S is just the next case — no layer, no request; J the same", async () => {
    mockCodes = ["judgment.read"];
    renderWithProviders(<CaseDesk />);
    await waitFor(() => expect(current()).toBe("desk-row-1"));
    await press({ key: "s" });
    expect(current()).toBe("desk-row-2");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(judgmentApi.defer).not.toHaveBeenCalled();
  });

  it("改派 is offered only to a holder of judgment.assign", async () => {
    await judging();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByTestId("desk-hold")).toBeInTheDocument();
    expect(screen.queryByTestId("desk-reassign")).toBeNull();
  });

  it("改派 sends the chosen officer and leaves the case", async () => {
    mockCodes = ["judgment.read", "judgment.execute", "judgment.assign"];
    await judging();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByTestId("desk-reassign"));
    const layer = await screen.findByRole("dialog");
    fireEvent.click(await within(layer).findByRole("radio", { name: /钟馗/ }));
    await act(async () => fireEvent.click(within(layer).getByRole("button", { name: "改派" })));
    await waitFor(() => expect(judgmentApi.reassign).toHaveBeenCalledWith("1", 9));
    await waitFor(() => expect(current()).toBe("desk-row-2"));
  });

  it("the realms, past lives and ledger are fetched only when opened, and never another case's", async () => {
    (judgmentApi.next as jest.Mock).mockResolvedValue({ data: { judgment: { id: "somebody-else" }, ledger: {}, realm_options: [], prior_cycles: [] } });
    await judging();
    expect(judgmentApi.next).not.toHaveBeenCalled();
    const more = screen.getByTestId("desk-evidence") as HTMLDetailsElement;
    more.open = true;
    fireEvent(more, new Event("toggle"));
    await waitFor(() => expect(judgmentApi.next).toHaveBeenCalledWith({ at: "1", includeDeferred: true }));
    await waitFor(() => expect(more).toHaveTextContent(tZh("officer_app.case.load_failed")));
    expect(within(more).queryByText("可去往的界域", { selector: "h3" })).toBeNull();
  });

  it("?case= for a case that is not on the desk opens its dossier instead of showing another one", async () => {
    mockQuery = "case=99";
    renderWithProviders(<CaseDesk />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith("/judgment/99"));
  });

  it("?case= for a case on the desk stays here", async () => {
    mockQuery = "case=2";
    renderWithProviders(<CaseDesk />);
    await waitFor(() => expect(current()).toBe("desk-row-2"));
    expect(mockReplace).not.toHaveBeenCalledWith(expect.stringContaining("/judgment/"));
  });
});
