/** Resting on a row fetches that record once; crossing the table fetches nothing. */
import { act, fireEvent, screen } from "@testing-library/react";
import { judgmentApi, soulsApi } from "@soulledger/core/api";
import { PREFETCH_DELAY_MS, useRowPrefetch } from "@/src/hooks/usePrefetchRecord";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  soulsApi: { get: jest.fn().mockResolvedValue({ data: {} }) },
  judgmentApi: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function Table() {
  return (
    <div {...useRowPrefetch()}>
      <table>
        <tbody>
          <tr><td>one</td><td><a href={`/souls/${uuid(1)}`}>s1</a></td></tr>
          <tr><td>two</td><td><a href={`/judgment/${uuid(2)}?from=%2Fjudgment`}>j2</a></td></tr>
          <tr><td>three</td><td><a href="/judgment/appeals">appeals</a></td></tr>
        </tbody>
      </table>
    </div>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  renderWithProviders(<Table />, { i18n: false });
});
afterEach(() => jest.useRealTimers());

const wait = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));

it("asks only for the row the pointer stops on", async () => {
  fireEvent.pointerOver(screen.getByText("one"));
  await wait(PREFETCH_DELAY_MS - 1);
  fireEvent.pointerOver(screen.getByText("two"));
  await wait(PREFETCH_DELAY_MS);
  expect(soulsApi.get).not.toHaveBeenCalled();
  expect((judgmentApi.get as jest.Mock).mock.calls).toEqual([[uuid(2)]]);
  // Fresh for 30 s: coming back does not ask again.
  fireEvent.pointerOver(screen.getByText("three"));
  fireEvent.pointerOver(screen.getByText("two"));
  await wait(PREFETCH_DELAY_MS);
  expect(judgmentApi.get).toHaveBeenCalledTimes(1);
});

it("focus counts too, and a link that is not a record does not", async () => {
  fireEvent.focus(screen.getByText("s1"));
  await wait(PREFETCH_DELAY_MS);
  expect((soulsApi.get as jest.Mock).mock.calls).toEqual([[uuid(1)]]);
  fireEvent.focus(screen.getByText("appeals"));
  await wait(PREFETCH_DELAY_MS);
  expect(judgmentApi.get).not.toHaveBeenCalled();
});
