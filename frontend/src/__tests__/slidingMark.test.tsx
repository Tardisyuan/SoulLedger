/** The current mark slides (`src/lib/slidingMark.ts`). jsdom has no layout or animations: both are given here. */
import { act, render, screen } from "@testing-library/react";

import { aimEntrance, markArrived, pageArrived, watchMarks } from "@/src/lib/slidingMark";

const animate = jest.fn();
let reduced = false;
let stop: () => void;

beforeEach(() => {
  reduced = false;
  animate.mockReset();
  Element.prototype.animate = function (this: Element, ...args: unknown[]) {
    animate(this, ...args);
  } as unknown as Element["animate"];
  window.matchMedia = ((q: string) => ({ matches: reduced && q.includes("reduce") })) as unknown as typeof window.matchMedia;
  // Every item is 80 wide, side by side.
  // eslint-disable-next-line no-unused-vars -- the type of `this`
  jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const at = Array.from(document.querySelectorAll(".tab-mark")).indexOf(this);
    return { left: at * 80, top: 0, width: 80, height: 40 } as DOMRect;
  });
  stop = watchMarks(document.body);
});
afterEach(() => {
  stop();
  delete (Element.prototype as { animate?: unknown }).animate;
  delete document.documentElement.dataset.enter;
  jest.restoreAllMocks();
});

const Strip = ({ on }: { on: string }) => (
  <div>
    <div data-page-shell-tabs="">
      <div data-marks="">
        {["a", "b", "c"].map((k) => (
          <button key={k} className="tab-mark" aria-pressed={on === k}>
            {k}
          </button>
        ))}
      </div>
    </div>
    <div data-page-shell-body="" data-testid="body" />
  </div>
);

const Links = ({ on, shell }: { on: string; shell?: boolean }) => (
  <div>
    <div {...(shell ? { "data-page-shell-tabs": "" } : {})}>
      <nav data-marks="">
        {["/x", "/y", "/z"].map((href) => (
          <a key={href} href={href} className="tab-mark" aria-current={on === href ? "page" : undefined}>
            {href}
          </a>
        ))}
      </nav>
    </div>
    <div data-page-shell-body="" data-testid="body" />
  </div>
);

it("slides the mark from the old item, and the body follows from the same side", async () => {
  const { rerender } = render(<Strip on="a" />);
  await act(async () => rerender(<Strip on="c" />));
  const [mark, body] = animate.mock.calls;
  expect(mark[0]).toBe(screen.getByText("c"));
  expect(mark[1][0].transform).toBe("translate(-160px, 0px) scale(1, 1)");
  expect(mark[2]).toMatchObject({ duration: 240, pseudoElement: "::after" });
  expect(body[0]).toBe(screen.getByTestId("body"));
  expect(body[1][0]).toEqual({ opacity: 0, transform: "translateX(16px)" });
  expect(animate).toHaveBeenCalledTimes(2);

  await act(async () => rerender(<Strip on="b" />));
  expect(animate.mock.calls[3][1][0].transform).toBe("translateX(-16px)");
});

it("does nothing for someone who asked for less motion", async () => {
  reduced = true;
  const { rerender } = render(<Strip on="a" />);
  await act(async () => rerender(<Strip on="c" />));
  expect(animate).not.toHaveBeenCalled();
});

it("aims the next page's entrance at the side its tab is on", () => {
  const { unmount } = render(<Links on="/y" />);
  aimEntrance("/z");
  expect(document.documentElement.dataset.enter).toBe("next");
  aimEntrance("/x?tab=1");
  expect(document.documentElement.dataset.enter).toBe("prev");
  aimEntrance("/elsewhere");
  expect(document.documentElement.dataset.enter).toBeUndefined();
  unmount();
  render(<Links on="/y" shell />);
  aimEntrance("/z");
  expect(document.documentElement.dataset.enter).toBe("held");
});

it("a strip the new page brought slides from the page just left", () => {
  render(<Links on="/z" shell />);
  markArrived("/x");
  expect(animate.mock.calls[0][0]).toBe(screen.getByText("/z"));
  expect(animate.mock.calls[1][0]).toBe(screen.getByTestId("body"));
});

it("a page reached along the door's tabs: title and body come in from that side, the head band does not", () => {
  const { container } = render(
    <div data-page-enter-clip="">
      <div data-page-shell="">
        <header>
          <h1>title</h1>
        </header>
        <div data-page-shell-body="" data-testid="body" />
      </div>
    </div>,
  );
  pageArrived();
  expect(animate).not.toHaveBeenCalled();
  document.documentElement.dataset.enter = "prev";
  pageArrived();
  expect(animate.mock.calls.map(([el]) => el)).toEqual([container.querySelector("h1"), screen.getByTestId("body")]);
  expect(animate.mock.calls[0][1][0].transform).toBe("translateX(-16px)");
});

it("a table whose rows were replaced fades in; one new row does not", async () => {
  const Table = ({ ids }: { ids: number[] }) => (
    <main>
      <table>
        <tbody>{ids.map((i) => <tr key={i} />)}</tbody>
      </table>
    </main>
  );
  const { rerender } = render(<Table ids={[1, 2, 3, 4]} />);
  await act(async () => rerender(<Table ids={[0, 1, 2, 3, 4]} />));
  expect(animate).not.toHaveBeenCalled();
  await act(async () => rerender(<Table ids={[5, 6, 7, 8]} />));
  expect(animate).toHaveBeenCalledTimes(1);
});
