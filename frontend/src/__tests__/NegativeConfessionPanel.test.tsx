/**
 * 四十二条否定告白(埃及称心,2026-10-28):逐条记「如实 / 不实 / 未记」,结案后只读,不称心的案子不画。
 * Real QueryClient, real hooks; only the HTTP layer is stubbed.
 */
import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { judgmentApi } from "@soulledger/core/api";
import { NegativeConfessionPanel } from "@/src/components/judgment/NegativeConfessionPanel";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  judgmentApi: { negativeConfessions: jest.fn(), recordNegativeConfession: jest.fn() },
}));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, params: "json", locale: "zh-Hans", hydrated: true }));

const list = judgmentApi.negativeConfessions as jest.Mock;
const record = judgmentApi.recordNegativeConfession as jest.Mock;

const row = (ordinal: number, truthful: boolean | null = null) => ({
  ordinal, statute_id: `st-${ordinal}`, code: `EG-NC-${String(ordinal).padStart(2, "0")}`,
  assessor: `Assessor ${ordinal}`, text: `I have not done wrong ${ordinal}`, truthful, note: "", recorded_at: null,
});
const listing = (over: object = {}) => ({
  applies: true, concluded: false, items: [row(1), row(2, false)],
  tally: { truthful: 0, untruthful: 1, unheard: 41, total: 42 }, ...over,
});

function renderIt(canRecord = true) {
  return renderWithProviders(<NegativeConfessionPanel judgmentId="j-1" canRecord={canRecord} />, { i18n: false });
}

beforeEach(() => jest.resetAllMocks());

test("draws one row per denial with its state and the tally", async () => {
  list.mockResolvedValue(listing());
  renderIt();
  await waitFor(() => expect(screen.getAllByTestId("confession-row")).toHaveLength(2));
  const [first, second] = screen.getAllByTestId("confession-row");
  expect(first).toHaveAttribute("data-truthful", "null");
  expect(second).toHaveAttribute("data-truthful", "false");
  expect(screen.getByText(/judgment\.confessions\.tally/)).toHaveTextContent('"untruthful":"1"');
});

test("recording one sends its ordinal and the choice", async () => {
  list.mockResolvedValue(listing());
  record.mockResolvedValue(listing({ items: [row(1, true), row(2, false)] }));
  renderIt();
  await waitFor(() => expect(screen.getAllByTestId("confession-row")).toHaveLength(2));
  const radios = screen.getAllByRole("radio", { name: "judgment.confessions.truthful" });
  fireEvent.click(radios[0]);
  await waitFor(() => expect(record).toHaveBeenCalledWith("j-1", 1, { truthful: true, note: "" }));
  await waitFor(() => expect(screen.getAllByTestId("confession-row")[0]).toHaveAttribute("data-truthful", "true"));
});

test("a concluded case, or an officer who cannot record, reads only: plain text, no segments", async () => {
  list.mockResolvedValue(listing({ concluded: true }));
  renderIt();
  await waitFor(() => expect(screen.getAllByTestId("confession-row")).toHaveLength(2));
  expect(screen.queryAllByRole("radio")).toHaveLength(0);
  expect(screen.getAllByTestId("confession-result").map((el) => el.textContent)).toEqual([
    "judgment.confessions.unheard",
    "judgment.confessions.untruthful",
  ]);
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("the note opens only on an untruthful row (第五十七批 X-1)", async () => {
  list.mockResolvedValue(listing());
  renderIt();
  await waitFor(() => expect(screen.getAllByTestId("confession-row")).toHaveLength(2));
  const [first, second] = screen.getAllByTestId("confession-row");
  expect(within(first).queryByRole("textbox")).toBeNull();
  expect(within(second).getByRole("textbox", { name: "judgment.confessions.note" })).toBeInTheDocument();
});

test("two columns by ordinal, § 1–21 and § 22–42", async () => {
  list.mockResolvedValue(listing({ items: [row(1), row(21), row(22), row(42)] }));
  renderIt();
  await waitFor(() => expect(screen.getAllByTestId("confession-row")).toHaveLength(4));
  const [left, right] = screen.getAllByTestId("confession-column");
  expect(within(left).getAllByTestId("confession-row").map((r) => r.textContent?.match(/§ \d+/)?.[0])).toEqual(["§ 1", "§ 21"]);
  expect(within(right).getAllByTestId("confession-row").map((r) => r.textContent?.match(/§ \d+/)?.[0])).toEqual(["§ 22", "§ 42"]);
});

test("「只看未记」 leaves only the unrecorded rows", async () => {
  list.mockResolvedValue(listing());
  renderIt();
  await waitFor(() => expect(screen.getAllByTestId("confession-row")).toHaveLength(2));
  fireEvent.click(screen.getByRole("button", { name: "judgment.confessions.only_unrecorded" }));
  expect(screen.getAllByTestId("confession-row")).toHaveLength(1);
  expect(screen.getByTestId("confession-row")).toHaveAttribute("data-truthful", "null");
});

test("no articles seeded: one line, no filter", async () => {
  list.mockResolvedValue(listing({ items: [] }));
  renderIt();
  await waitFor(() => expect(screen.getByText("judgment.confessions.not_seeded")).toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "judgment.confessions.only_unrecorded" })).toBeNull();
});

test("a case that is not weighed draws nothing", async () => {
  list.mockResolvedValue({ applies: false, concluded: false, items: [], tally: null });
  renderIt();
  await waitFor(() => expect(list).toHaveBeenCalled());
  expect(screen.queryByTestId("negative-confessions")).toBeNull();
});

test("while one row saves, only that row is frozen; the others stay recordable", async () => {
  list.mockResolvedValue(listing());
  record.mockReturnValue(new Promise(() => {})); // 一直在存
  renderIt();
  await waitFor(() => expect(screen.getAllByTestId("confession-row")).toHaveLength(2));
  fireEvent.click(screen.getAllByRole("radio", { name: "judgment.confessions.truthful" })[0]);
  await waitFor(() => expect(record).toHaveBeenCalled());
  const [first, second] = screen.getAllByTestId("confession-row");
  await waitFor(() =>
    within(first).getAllByRole("radio").forEach((r) => expect(r).toBeDisabled())
  );
  within(second).getAllByRole("radio").forEach((r) => expect(r).toBeEnabled());
});

test("the tally sentence stays readable by a screen reader at any width (sr-only below md, never display:none)", async () => {
  list.mockResolvedValue(listing());
  renderIt();
  const sentence = await screen.findByText(/judgment\.confessions\.tally/);
  expect(sentence).toHaveClass("max-md:sr-only");
  expect(sentence).not.toHaveClass("max-md:hidden");
});

test("an unclaimed case says to claim it first, and gives no segments", async () => {
  list.mockResolvedValue(listing());
  renderWithProviders(<NegativeConfessionPanel judgmentId="j-1" canRecord={false} claimFirst />, { i18n: false });
  expect(await screen.findByTestId("confession-claim-first")).toHaveTextContent("judgment.confessions.errors.not_claimed");
  expect(screen.queryAllByRole("radio")).toHaveLength(0);
});
