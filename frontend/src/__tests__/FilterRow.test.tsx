/** 手机上的筛选栏:只留搜索框与「筛选 · N」,其余条件在抽屉里(用户 2026-12-29)。宽窄由 CSS 分,这里测开合与计数。 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { FilterRow } from "@/src/components/ui/FilterChip";

jest.mock("@/src/contexts/I18nContext", () => ({
  useI18n: () => ({ t: (k: string, v?: Record<string, string>) => (v ? `${k}:${v.n}` : k), locale: "zh-Hans" }),
}));

const row = (active: number) => (
  <FilterRow active={active} search={<input aria-label="search" />}>
    <button type="button">status</button>
  </FilterRow>
);

it("draws the search once, counts what is on, and opens the other conditions in the drawer", () => {
  const { rerender } = render(row(0));
  expect(screen.getAllByLabelText("search")).toHaveLength(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "filter.bar.open" })).toBeInTheDocument();

  rerender(row(2));
  fireEvent.click(screen.getByRole("button", { name: "filter.bar.open_n:2" }));
  const sheet = screen.getByRole("dialog");
  expect(within(sheet).getByRole("button", { name: "status" })).toBeInTheDocument();
  expect(within(sheet).queryByLabelText("search")).toBeNull();
});
