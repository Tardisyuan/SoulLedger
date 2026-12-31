/**
 * The rebirth form actually reaches the API (app/souls/[id]/page.tsx).
 *
 * `handleReincarnate` posted a literal `rebirth_form: "HUMAN"`, and there was
 * no control anywhere in the UI to say otherwise — so every reincarnation this
 * product performed was written into 人道 while the backend enum carried all
 * six paths. Rendering a picker is only half the fix; these pin that what the
 * operator picks is what gets posted.
 *
 * F-REB-01(2026-11-12):转世只在候转世(REINCARNATING)时办,不带处置。此前表单和按钮挂在 DISPOSED 上、
 * 每份未执行的处置一个按钮 —— 后端对有未执行处置的灵魂一律 409 `disposition_not_executed`,
 * 到了 REINCARNATING 又没有按钮,Web 上办不了转世。
 */
import { screen, waitFor, fireEvent } from "@testing-library/react";
import SoulDetailPage from "@/app/souls/[id]/page";
import { makeTranslateWithFallback } from "@/src/contexts/I18nContext";
import { renderWithProviders } from "./support/render";
import { mockShowToast } from "./support/mocks";

const SOUL_ID = "soul-1";
const DISPOSITION_ID = "disp-1";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useParams: () => ({ id: SOUL_ID }),
}));

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

// t() returns the key unchanged, matching this codebase's real missing-key
// fallback — so the page's `tf` helper renders its code-level fallbacks and
// the six options show up as their raw enum values. Stable references: the
// page's `tf` is a useCallback keyed on `t`. (It used to matter more — the
// page's `loadSoulData` was keyed on `t` as well, and a fresh `t` per call
// looped the effect that called it. That effect is gone; the reason for a
// stable `t` is not.)
const mockT = (key: string) => key;
const mockFormatDate = (v: unknown) => String(v);
// `tf` is `t` plus a code-level fallback, and it is the REAL helper here
// (`requireActual`, whose spread also keeps every other export of the module
// alive) applied to the key-echoing `mockT` above — not a second copy of its
// logic. A double that re-derives the thing under it is how a broken fallback
// stays green. It moved off this page onto the i18n context; when it was a
// page-local `useCallback` these mocks did not have to supply it.
const mockI18n = {
  t: mockT,
  tf: makeTranslateWithFallback(mockT),
  formatDate: mockFormatDate,
};
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, useI18n: () => mockI18n }));

// `requireActual` first, then override only the two mutations. The factory used
// to return those two ALONE, which deleted every other export of the module —
// including `useSoul` and `useSoulLedger`, which this page now reads its soul
// and its ledger through. That is the same defect this file already records for
// `@soulledger/core/api/ledger` two mocks down: a module mock that drops what it
// is not stubbing does not fail where it is wrong, it fails wherever the missing
// export is next reached for. Only the mutations need stubbing here — the
// queries must be the real ones, or nothing in this file is testing the page's
// data path any more.
jest.mock("@soulledger/core/hooks/useSouls", () => ({
  ...jest.requireActual("@soulledger/core/hooks/useSouls"),
  useUpdateSoul: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeleteSoul: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

// 这里曾把 `RequirePermission` 桩成透传。那个桩不看 `permissions` 这个 prop,
// 于是本文件覆盖到的每一道权限门都可以被整个删掉而本套件全绿。改成桩它下面
// 那层 `useTenant`:真实的门跑起来,身份是一个「什么都有」的 ADMIN,所以本文件
// 原有的断言语义不变,而门本身不再被绕过。
// 门**扣住东西**这件事由 `permissionGatesActuallyWithhold.test.tsx` 用非 ADMIN
// 身份正反两面守;那份守卫已用变异证实会红。
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({
    user: { id: 1, username: "admin", role: "ADMIN", tenant: null, permissions: [] },
  }),
}));

jest.mock("@/src/components/charts/LifespanBarChart", () => ({
  LifespanBarChart: () => null,
}));

jest.mock("@/src/components/souls/SoulEditModal", () => ({
  SoulEditModal: () => null,
}));

// `requireActual` first — same reason as in SoulDetailPage.inheritance.test.tsx.
// Returning `{ ledgerApi }` alone deletes the module's other exports, and one of
// them (`READING_QUANTITIES`) is what SoulReadingPanel reads to say whether a
// number is a weight sum or a tally. Nothing was red here because this suite
// happens not to reach that panel; the mock was still lying about the module,
// and a mock that is wrong only where nobody looks yet is the shape this
// repository keeps getting caught by.
jest.mock("@soulledger/core/api/ledger", () => ({
  ...jest.requireActual("@soulledger/core/api/ledger"),
  ledgerApi: { inheritance: jest.fn().mockRejectedValue({ response: { status: 409 } }) },
}));

const mockReborn = jest.fn();
const mockProposePath = jest.fn();
const mockQuota = jest.fn();
const mockDispositionList = jest.fn();
jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  soulsApi: {
    get: (...args: unknown[]) => mockSoulsGet(...args),
    karma: jest.fn().mockResolvedValue({ data: null }),
    records: jest.fn().mockResolvedValue({ data: [] }),
  },
  judgmentApi: { list: jest.fn().mockResolvedValue({ data: { results: [] } }) },
  dispositionApi: { list: (...args: unknown[]) => mockDispositionList(...args) },
  reincarnationApi: {
    list: jest.fn().mockResolvedValue({ data: { results: [] } }),
    reborn: (...args: unknown[]) => mockReborn(...args),
    proposePath: (...args: unknown[]) => mockProposePath(...args),
    quota: (...args: unknown[]) => mockQuota(...args),
  },
  eventsApi: { list: jest.fn().mockResolvedValue({ data: { results: [] } }) },
}));

const mockSoulsGet = jest.fn();

const disposedSoul = {
  id: SOUL_ID,
  name: "Test Soul",
  civilization: "CHINESE",
  current_state: "REINCARNATING",
  birth_date: null,
  death_date: null,
  birth_name: null,
  origin_location: null,
  date_problems: [],
};

const pendingDisposition = {
  id: DISPOSITION_ID,
  is_executed: true,
  realm_name: "第五殿",
  realm_code: "DY_COURT_05_YANLUO",
};

function renderPage() {
  return renderWithProviders(<SoulDetailPage />, { i18n: false });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSoulsGet.mockResolvedValue({ data: disposedSoul });
  mockDispositionList.mockResolvedValue({ data: { results: [pendingDisposition] } });
  mockReborn.mockResolvedValue({ data: {} });
  mockProposePath.mockResolvedValue({ data: {} });
  mockQuota.mockResolvedValue({ data: [] });
});

describe("SoulDetailPage — rebirth form selection", () => {
  it("posts the picked path instead of the old hardcoded HUMAN", async () => {
    renderPage();

    await screen.findByRole("radio", { name: "HUNGRY_GHOST" });
    fireEvent.click(screen.getByRole("radio", { name: "HUNGRY_GHOST" }));
    fireEvent.click(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));

    await waitFor(() => expect(mockReborn).toHaveBeenCalledTimes(1));
    expect(mockReborn).toHaveBeenCalledWith(
      expect.objectContaining({
        soul_id: SOUL_ID,
        rebirth_form: "HUNGRY_GHOST",
      })
    );
    // 不带处置:候转世时本世处置都已执行,带一份就是让后端去查它(F-REB-01)。
    expect(mockReborn.mock.calls[0][0]).not.toHaveProperty("disposition_id");
    // 不带 new_identity:服务端缺省用原名。此前写死「Test Soul (rebirth)」,而它会写回 soul.name。
    expect(mockReborn.mock.calls[0][0]).not.toHaveProperty("new_identity");
  });

  it("a 400 rebirth_continent_not_applicable is said in the user's language, not echoed in English", async () => {
    mockReborn.mockRejectedValue({
      response: { status: 400, data: { code: "rebirth_continent_not_applicable", detail: "Only a soul of Diyu…" } },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("radio", { name: "HUNGRY_GHOST" }));
    fireEvent.click(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("reincarnation.error.rebirth_continent_not_applicable", "error")
    );
    expect(mockShowToast).not.toHaveBeenCalledWith(expect.stringContaining("Only a soul"), "error");
  });

  it("a Diyu soul with no suggestion has nothing preselected: the officer picks before the rebirth (user 2026-10-27)", async () => {
    renderPage();

    expect(await screen.findByTestId("rebirth-pick-form")).toHaveTextContent("souls.detail.rebirth_pick_form");
    for (const radio of screen.getAllByRole("radio")) expect(radio).not.toBeChecked();
    expect(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ })).toBeDisabled();

    fireEvent.click(screen.getByRole("radio", { name: "ANIMAL" }));
    expect(screen.queryByTestId("rebirth-pick-form")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));
    await waitFor(() => expect(mockReborn).toHaveBeenCalledTimes(1));
    expect(mockReborn.mock.calls[0][0]).toMatchObject({ rebirth_form: "ANIMAL" });
  });

  it("the suggestion on the soul is the default; another path needs a written reason (2027-01-01)", async () => {
    mockSoulsGet.mockResolvedValue({ data: { ...disposedSoul, suggested_rebirth_form: "ANIMAL" } });
    renderPage();

    await screen.findByTestId("rebirth-suggestion");
    expect(screen.getByRole("radio", { name: "ANIMAL" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));
    await waitFor(() => expect(mockReborn).toHaveBeenCalledTimes(1));
    expect(mockReborn.mock.calls[0][0]).toMatchObject({ rebirth_form: "ANIMAL" });

    fireEvent.click(screen.getByRole("radio", { name: "HUMAN" }));
    expect(screen.getByRole("radio", { name: "HUMAN" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "ANIMAL" })).not.toBeChecked();
    const button = screen.getByRole("button", { name: /souls\.detail\.reincarnate/ });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/reincarnation\.form_reason/), { target: { value: "十殿改判" } });
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));
    await waitFor(() => expect(mockReborn).toHaveBeenCalledTimes(2));
    expect(mockReborn.mock.calls[1][0]).toMatchObject({ rebirth_form: "HUMAN", rebirth_form_reason: "十殿改判" });
  });

  it("a Greek soul has no six paths: no picker, the button is live, no rebirth_form is sent (G-2, 2026-10-27)", async () => {
    mockSoulsGet.mockResolvedValue({ data: { ...disposedSoul, civilization: "GREEK", home_civilization: "GREEK" } });
    renderPage();

    const button = await screen.findByRole("button", { name: /souls\.detail\.reincarnate/ });
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByTestId("rebirth-pick-form")).toBeNull();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));
    await waitFor(() => expect(mockReborn).toHaveBeenCalledTimes(1));
    expect(mockReborn.mock.calls[0][0]).not.toHaveProperty("rebirth_form");
  });

  it("a soul awaiting rebirth with no disposition at all (acquitted) still gets the button (F-REB-01)", async () => {
    mockDispositionList.mockResolvedValue({ data: { results: [] } });
    renderPage();

    fireEvent.click(await screen.findByRole("radio", { name: "HUMAN" }));
    fireEvent.click(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));
    await waitFor(() => expect(mockReborn).toHaveBeenCalledTimes(1));
  });

  it("a DISPOSED soul with an unexecuted disposition offers no rebirth: the server refuses it 409 (F-REB-01)", async () => {
    mockSoulsGet.mockResolvedValue({ data: { ...disposedSoul, current_state: "DISPOSED" } });
    mockDispositionList.mockResolvedValue({ data: { results: [{ ...pendingDisposition, is_executed: false }] } });
    renderPage();

    await screen.findByText("souls.detail.actions");
    await waitFor(() => expect(mockDispositionList).toHaveBeenCalled());
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /souls\.detail\.reincarnate/ })).not.toBeInTheDocument();
  });
});

describe("SoulDetailPage — another path because the wished one is full is the soul's to agree (2027-01-01)", () => {
  const wishing = { ...disposedSoul, desired_rebirth_form: "HUMAN" };
  const full = [{ rebirth_form: "HUMAN", limit: 20, used: 20 }];

  it("asks the soul instead of rebirthing it, with the officer's reason", async () => {
    mockQuota.mockResolvedValue({ data: full });
    mockSoulsGet.mockResolvedValue({ data: wishing });
    renderPage();

    await screen.findByTestId("rebirth-quota-full");
    fireEvent.click(screen.getByRole("radio", { name: "ASURA" }));
    expect(await screen.findByTestId("rebirth-consent-needed")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/reincarnation\.form_reason/), { target: { value: "人道已满" } });
    fireEvent.click(screen.getByRole("button", { name: "reincarnation.propose.action" }));
    await waitFor(() => expect(mockProposePath).toHaveBeenCalledWith(SOUL_ID, "ASURA", "人道已满"));
    expect(mockReborn).not.toHaveBeenCalled();
  });

  it("while the soul has not answered, the same question is not asked twice", async () => {
    mockQuota.mockResolvedValue({ data: full });
    mockSoulsGet.mockResolvedValue({ data: { ...wishing, proposed_rebirth_form: "ASURA" } });
    renderPage();

    expect(await screen.findByTestId("rebirth-path-proposed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "ASURA" }));
    fireEvent.change(await screen.findByLabelText(/reincarnation\.form_reason/), { target: { value: "人道已满" } });
    expect(screen.queryByTestId("rebirth-consent-needed")).toBeNull();
    expect(screen.getByRole("button", { name: "reincarnation.propose.action" })).toBeDisabled();
  });

  it("a 409 rebirth_path_consent_required (only the server knows the queue) turns the button into the question", async () => {
    mockSoulsGet.mockResolvedValue({ data: wishing });
    mockReborn.mockRejectedValue({ response: { status: 409, data: { code: "rebirth_path_consent_required", desired_form: "HUMAN" } } });
    renderPage();

    fireEvent.click(await screen.findByRole("radio", { name: "ASURA" }));
    fireEvent.change(await screen.findByLabelText(/reincarnation\.form_reason/), { target: { value: "排在后面" } });
    fireEvent.click(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));
    expect(await screen.findByTestId("rebirth-consent-needed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "reincarnation.propose.action" })).toBeEnabled();
  });
});

describe("SoulDetailPage — monthly rebirth quota (第五十一批 Q-3)", () => {
  it("a full path stays selectable, but its rebirth button is greyed with the refusal said beneath", async () => {
    mockQuota.mockResolvedValue({ data: [{ rebirth_form: "HUMAN", limit: 20, used: 20 }] });
    renderPage();

    fireEvent.click(await screen.findByRole("radio", { name: "HUMAN" }));
    expect(await screen.findByTestId("rebirth-quota-full")).toHaveTextContent("rebirths.quota.full");
    expect(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ })).toBeDisabled();
    // 换一道没满的:句子消失,按钮回来。
    fireEvent.click(screen.getByRole("radio", { name: "ANIMAL" }));
    expect(screen.queryByTestId("rebirth-quota-full")).toBeNull();
    expect(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ })).toBeEnabled();
  });

  it("a soul that holds a place on its path is not stopped by a full month", async () => {
    mockQuota.mockResolvedValue({ data: [{ rebirth_form: "HUMAN", limit: 20, used: 20, held: 1 }] });
    mockSoulsGet.mockResolvedValue({
      data: { ...disposedSoul, desired_rebirth_form: "HUMAN", rebirth_seat_held_until: "2027-01-08T00:00:00Z" },
    });
    renderPage();
    expect(await screen.findByTestId("rebirth-seat-held")).toBeInTheDocument();
    expect(screen.queryByTestId("rebirth-quota-full")).toBeNull();
    expect(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ })).toBeEnabled();
  });

  it("a 409 rebirth_quota_full (taken meanwhile) leaves the sentence in the card, not a toast", async () => {
    mockReborn.mockRejectedValue({
      response: { status: 409, data: { code: "rebirth_quota_full", rebirth_form: "HUMAN", limit: 20, used: 20 } },
    });
    renderPage();

    fireEvent.click(await screen.findByRole("radio", { name: "HUMAN" }));
    expect(screen.queryByTestId("rebirth-quota-full")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "common.confirm" }));

    expect(await screen.findByTestId("rebirth-quota-full")).toHaveTextContent("rebirths.quota.full");
    expect(mockReborn).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ })).toBeDisabled();
  });

  it("a Greek soul's rebirth is counted under OTHER: a full month is said and the button is grey", async () => {
    mockSoulsGet.mockResolvedValue({ data: { ...disposedSoul, civilization: "GREEK", home_civilization: "GREEK" } });
    mockQuota.mockResolvedValue({ data: [{ rebirth_form: "OTHER", limit: 3, used: 3 }] });
    renderPage();
    expect(await screen.findByTestId("rebirth-quota-full")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /souls\.detail\.reincarnate/ })).toBeDisabled();
  });
});
