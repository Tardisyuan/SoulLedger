/**
 * One create, one toast, and a cache that actually knows it happened.
 *
 * TWO DEFECTS, ONE OWNERSHIP QUESTION. `SoulCreateModal` called
 * `soulsApi.create` directly instead of `useCreateSoul`, so **no query was
 * invalidated on create**. The souls list appeared to update only because
 * `onCreated` calls `refetch()` on the calling page's exact query; every other
 * cached souls list — each filter, sort and page — stayed stale for its full
 * 30s staleTime. `app/souls/page.tsx` even declared `useCreateSoul()` and
 * never called it.
 *
 * The mirror image on the edit path: `useUpdateSoul` toasts on success and on
 * error, and `SoulEditModal` passed per-mutate callbacks that toasted the same
 * outcome again, so every soul edit raised two identical banners.
 *
 * Both come from the same unsettled question — does the hook own user feedback
 * and cache invalidation, or does the caller? The answer this codebase takes
 * is THE HOOK, and these are the assertions that hold it.
 *
 * The cache assertion is behavioural, not a spy on `invalidateQueries`: a real
 * QueryClient is seeded at `soulKeys.list()` and asked afterwards whether the
 * entry came back invalidated. A spy would pass on an invalidation aimed at a
 * key nothing uses — the exact failure that hid six dead realtime handlers
 * (see eventInvalidationReachesCache.test.ts).
 */
import { screen, fireEvent, waitFor } from "@testing-library/react";

import { SoulCreateModal } from "@/src/components/souls/SoulCreateModal";
import { SoulEditModal } from "@/src/components/souls/SoulEditModal";
import { soulKeys } from "@soulledger/core/query_keys";
import { soulsApi } from "@soulledger/core/api";
import { renderWithProviders, createTestQueryClient } from "./support/render";

const mockShowToast = jest.fn();

jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  soulsApi: {
    create: jest.fn().mockResolvedValue({ data: { id: "s-new" } }),
    update: jest.fn().mockResolvedValue({ data: { id: "s-1" } }),
  },
}));

jest.mock("@/src/contexts/ToastContext", () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));

// The hooks under test now raise their toasts through `@soulledger/core/platform`'s
// `notify` port instead of `useToast()`. The assertions below are unchanged and
// still read `mockShowToast`; this block is what keeps pointing them at it.
//
// A `requireActual` spread rather than a bare object, and that matters: this
// module also exports the token readers and `onSessionSuspend`, and
// `jest.setup.js` has already installed the real web adapter through it.
// Replacing the whole module would take the adapter with it and break things
// that have nothing to do with toasts.
//
// Rest args, not `(message, kind, durationMs)`: forwarding a third `undefined`
// would make every `toHaveBeenCalledWith(msg, kind)` assertion below fail on an
// argument the hook never passed.
jest.mock("@soulledger/core/platform", () => ({
  ...jest.requireActual("@soulledger/core/platform"),
  notify: (...args: unknown[]) => mockShowToast(...args),
}));

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ locale: "en", hydrated: true }));

const mockedCreate = soulsApi.create as jest.Mock;
const mockedUpdate = soulsApi.update as jest.Mock;

function renderModal() {
  const queryClient = createTestQueryClient();
  // The entry a second, differently-filtered souls list would hold. `refetch()`
  // on the calling page cannot reach it; only an invalidation can.
  queryClient.setQueryData(soulKeys.list({ page: 2, civilization: "GREEK" }), {
    results: [],
    count: 0,
  });
  const onCreated = jest.fn();
  const onClose = jest.fn();
  renderWithProviders(<SoulCreateModal isOpen onClose={onClose} onCreated={onCreated} />, { client: queryClient, i18n: false });
  return { queryClient, onCreated, onClose };
}

function submitWithName(name: string) {
  const nameInput = screen.getByLabelText(/souls\.form\.name/i);
  fireEvent.change(nameInput, { target: { value: name } });
  fireEvent.submit(nameInput.closest("form")!);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedCreate.mockResolvedValue({ data: { id: "s-new" } });
  mockedUpdate.mockResolvedValue({ data: { id: "s-1" } });
});

describe("creating a soul", () => {
  it("invalidates a souls list the calling page never refetches", async () => {
    const { queryClient } = renderModal();
    const otherList = soulKeys.list({ page: 2, civilization: "GREEK" });
    expect(queryClient.getQueryState(otherList)?.isInvalidated).toBe(false);

    submitWithName("孟婆");

    await waitFor(() =>
      expect(queryClient.getQueryState(otherList)?.isInvalidated).toBe(true)
    );
  });

  it("a deactivated hall is said in our words, not the server's English", async () => {
    mockedCreate.mockRejectedValueOnce({
      response: { status: 400, data: { errors: [{ field: "tenant", code: "hall_inactive", detail: "This hall is deactivated" }] } },
    });
    renderModal();
    submitWithName("孟婆");
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("souls.form.hall_inactive", "error"));
    expect(mockShowToast).toHaveBeenCalledTimes(1);
  });

  it("raises exactly one toast", async () => {
    renderModal();

    submitWithName("孟婆");

    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
    expect(mockShowToast.mock.calls[0][1]).toBe("success");
  });

  it("raises exactly one toast on failure, and does not close", async () => {
    mockedCreate.mockRejectedValue(new Error("500"));
    const { onCreated, onClose } = renderModal();

    submitWithName("孟婆");

    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
    expect(mockShowToast.mock.calls[0][1]).toBe("error");
    // Leaving the modal open IS the recovery — the operator's typing survives.
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a namesake born the same day is shown, and only a second, explicit press creates another", async () => {
    const twin = { id: "s-old", name: "孟婆", soul_code: null, current_state: "JUDGING", origin_location: "湖州" };
    mockedCreate.mockRejectedValueOnce({ response: { status: 409, data: { code: "duplicate_soul", existing: [twin] } } });
    const { onCreated } = renderModal();
    expect(screen.queryByTestId("soul-duplicates")).toBeNull();

    submitWithName("孟婆");
    const box = await screen.findByTestId("soul-duplicates");
    expect(box.querySelector("a")).toHaveAttribute("href", "/souls/s-old");
    expect(mockedCreate.mock.calls[0][0]).not.toHaveProperty("allow_duplicate");
    expect(onCreated).not.toHaveBeenCalled();
    expect(mockShowToast).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "souls.form.create_anyway" }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(2));
    expect(mockedCreate.mock.calls[1][0]).toMatchObject({ name: "孟婆", allow_duplicate: true });
  });

  it("changing the name withdraws the confirmation: the new name is checked afresh", async () => {
    mockedCreate.mockRejectedValueOnce({ response: { status: 409, data: { code: "duplicate_soul", existing: [] } } });
    renderModal();
    submitWithName("孟婆");
    expect(await screen.findByText("souls.form.duplicate_hidden")).toBeInTheDocument();
    submitWithName("孟姜");
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(2));
    expect(mockedCreate.mock.calls[1][0]).not.toHaveProperty("allow_duplicate");
  });

  it("sends a blank origin as an empty string, which the model accepts and null is not", async () => {
    mockedCreate.mockResolvedValue({ data: { id: "s-1" } });
    renderModal();
    submitWithName("孟婆");
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0][0].origin_location).toBe("");
  });

  it("draws a 400's field error on the field, with no toast beside it", async () => {
    mockedCreate.mockRejectedValue({ response: { status: 400, data: { code: "invalid", errors: [{ field: "origin_location", code: "invalid", detail: "太长了" }] } } });
    renderModal();
    submitWithName("孟婆");
    expect(await screen.findByText("太长了")).toBeInTheDocument();
    expect(mockShowToast).not.toHaveBeenCalled();
  });
});

describe("editing a soul", () => {
  /**
   * `useUpdateSoul` is deliberately NOT mocked here.
   *
   * `SoulEditModal.test.tsx` stubs it as `() => ({ mutate: mockMutate })`, and
   * a stub's `mutate` never runs the hook's own `onSuccess` — so the second
   * toast, which is the whole defect, is invisible from that file no matter
   * what the component does. Counting banners requires the real hook and the
   * real component in one render.
   */
  const soul = {
    id: "s-1",
    name: "孟婆",
    civilization: "CHINESE",
    current_state: "ALIVE",
    birth_date: null,
    origin_location: null,
  } as unknown as Parameters<typeof SoulEditModal>[0]["soul"];

  it("raises exactly one toast for one edit", async () => {
    const queryClient = createTestQueryClient();
    const onUpdated = jest.fn();
    renderWithProviders(<SoulEditModal isOpen onClose={jest.fn()} soul={soul} onUpdated={onUpdated} />, { client: queryClient, i18n: false });

    const nameInput = screen.getByLabelText(/souls\.form\.name/i);
    fireEvent.change(nameInput, { target: { value: "孟婆汤" } });
    fireEvent.submit(nameInput.closest("form")!);

    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
    // Two identical success banners for one edit is what this pins.
    expect(mockShowToast).toHaveBeenCalledTimes(1);
  });
});
