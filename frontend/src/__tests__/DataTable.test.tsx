/**
 * Tests for DataTable component
 */
import { render, screen, fireEvent, within } from "@testing-library/react";
import { DataTable, ROW_LINK, type DataTableColumn } from "@/components/ui/data-table";

jest.mock("@/src/contexts/I18nContext", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) => {
      if (key === "pagination.info") return `Page ${params?.page} of ${params?.total} (${params?.count} items)`;
      if (key === "common.prev") return "Previous";
      if (key === "common.next") return "Next";
      if (key === "common.error") return "Something went wrong";
      if (key === "common.retry") return "Retry";
      if (key === "filter.clear_all") return "Clear all";
      if (key === "table.empty") return "No data yet";
      if (key === "table.no_results") return "No matches";
      return key;
    },
    locale: "en",
    hydrated: true,
  }),
}));

interface Row {
  id: string;
  name: string;
}

const rows: Row[] = [
  { id: "1", name: "Alpha" },
  { id: "2", name: "Beta" },
];

const columns: DataTableColumn[] = [
  { key: "name", header: "Name", sortable: true },
  { key: "actions", header: "Actions", srOnlyHeader: true, align: "right" },
];

function renderTable(props: Partial<React.ComponentProps<typeof DataTable<Row>>> = {}) {
  return render(
    <DataTable<Row>
      caption="Souls table"
      columns={columns}
      data={rows}
      keyExtractor={(item) => item.id}
      renderRow={(item) => (
        <>
          <td>{item.name}</td>
          <td>view</td>
        </>
      )}
      {...props}
    />
  );
}

describe("DataTable", () => {
  it("renders a caption, column headers and one row per item", () => {
    renderTable();
    expect(screen.getByText("Souls table")).toBeInTheDocument();
    expect(screen.getByText("Name")).toBeInTheDocument();
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();
  });

  it("marks header cells as column scope", () => {
    renderTable();
    const headers = screen.getAllByRole("columnheader");
    expect(headers).toHaveLength(2);
    headers.forEach((th) => expect(th).toHaveAttribute("scope", "col"));
  });

  it("cycles sort none -> asc -> desc -> none on header click", () => {
    const onSortChange = jest.fn();
    const { rerender } = renderTable({ sort: null, onSortChange });

    fireEvent.click(screen.getByRole("button", { name: /Name/ }));
    expect(onSortChange).toHaveBeenLastCalledWith({ key: "name", direction: "asc" });

    rerender(
      <DataTable<Row>
        caption="Souls table"
        columns={columns}
        data={rows}
        keyExtractor={(item) => item.id}
        renderRow={(item) => <td>{item.name}</td>}
        sort={{ key: "name", direction: "asc" }}
        onSortChange={onSortChange}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /Name/ }));
    expect(onSortChange).toHaveBeenLastCalledWith({ key: "name", direction: "desc" });

    rerender(
      <DataTable<Row>
        caption="Souls table"
        columns={columns}
        data={rows}
        keyExtractor={(item) => item.id}
        renderRow={(item) => <td>{item.name}</td>}
        sort={{ key: "name", direction: "desc" }}
        onSortChange={onSortChange}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /Name/ }));
    expect(onSortChange).toHaveBeenLastCalledWith(null);
  });

  it("exposes aria-sort on the sorted column only", () => {
    renderTable({ sort: { key: "name", direction: "asc" }, onSortChange: jest.fn() });
    const [nameHeader, actionsHeader] = screen.getAllByRole("columnheader");
    expect(nameHeader).toHaveAttribute("aria-sort", "ascending");
    expect(actionsHeader).not.toHaveAttribute("aria-sort");
  });

  it("does not render a sort button when onSortChange is omitted", () => {
    renderTable();
    expect(screen.queryByRole("button", { name: /Name/ })).not.toBeInTheDocument();
  });

  it("renders skeleton rows inside a tbody while loading", () => {
    const { container } = renderTable({ isLoading: true, data: undefined, skeletonRows: 3 });
    const table = container.querySelector("table");
    expect(table).toHaveAttribute("aria-busy", "true");
    // Every skeleton <tr> must have a <tbody> parent or the browser reparents it.
    const bodyRows = container.querySelectorAll("tbody > tr");
    expect(bodyRows.length).toBeGreaterThan(0);
    container.querySelectorAll("tr").forEach((tr) => {
      expect(["TBODY", "THEAD"]).toContain(tr.parentElement?.tagName);
    });
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
  });

  it("shows the error state with a retry action", () => {
    const onRetry = jest.fn();
    renderTable({ isError: true, onRetry });
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Retry"));
    expect(onRetry).toHaveBeenCalled();
  });

  it("a 403 shows the permission card, not 「出错」 and not a retry", () => {
    renderTable({ isError: true, error: { response: { status: 403 } }, onRetry: jest.fn() });
    expect(screen.getByTestId("permission-denied")).toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    expect(screen.queryByText("Retry")).not.toBeInTheDocument();
  });

  it("a 429 says it is a rate limit, and can be tried again", () => {
    renderTable({ isError: true, error: { response: { status: 429 } }, onRetry: jest.fn() });
    expect(screen.getByText(/error\.throttled/)).toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    expect(screen.getByText("Retry")).toBeInTheDocument();
  });

  it("a 500 still shows 「出错」", () => {
    renderTable({ isError: true, error: { response: { status: 500 } } });
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(screen.queryByTestId("permission-denied")).not.toBeInTheDocument();
  });

  it("shows the empty state with a primary action when nothing exists", () => {
    renderTable({
      data: [],
      emptyAction: <button type="button">Create soul</button>,
    });
    expect(screen.getByText("No data yet")).toBeInTheDocument();
    expect(screen.getByText("Create soul")).toBeInTheDocument();
  });

  it("distinguishes a filtered empty result and offers to clear filters", () => {
    const onClearFilters = jest.fn();
    renderTable({
      data: [],
      isFiltered: true,
      onClearFilters,
      emptyAction: <button type="button">Create soul</button>,
    });
    expect(screen.getByText("No matches")).toBeInTheDocument();
    expect(screen.queryByText("No data yet")).not.toBeInTheDocument();
    // The create action is wrong copy for a filtered dead end.
    expect(screen.queryByText("Create soul")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Clear all"));
    expect(onClearFilters).toHaveBeenCalled();
  });

  it("spans the empty state across every column", () => {
    const { container } = renderTable({ data: [] });
    const cell = container.querySelector("tbody td");
    expect(cell).toHaveAttribute("colspan", String(columns.length));
  });

  it("renders pagination when page props are supplied", () => {
    const onPageChange = jest.fn();
    renderTable({ page: 2, totalPages: 5, totalCount: 33, onPageChange });
    expect(screen.getByText(/Page 2 of 5 \(33 items\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Next/));
    expect(onPageChange).toHaveBeenCalledWith(3);
  });

  it("says when there are more rows than were counted", () => {
    renderTable({ page: 1, totalPages: 500, totalCount: 10000, totalCapped: true, onPageChange: jest.fn() });
    expect(screen.getByText(/\(10000\+ items\)/)).toBeInTheDocument();
  });

  it("hides pagination while loading and when page props are absent", () => {
    const { rerender, container } = renderTable();
    expect(screen.queryByText(/Page/)).not.toBeInTheDocument();

    rerender(
      <DataTable<Row>
        caption="Souls table"
        columns={columns}
        data={rows}
        isLoading
        page={1}
        totalPages={5}
        onPageChange={() => {}}
        keyExtractor={(item) => item.id}
        renderRow={(item) => <td>{item.name}</td>}
      />
    );
    expect(within(container).queryByText(/Page 1 of 5/)).not.toBeInTheDocument();
  });

  it("keeps headers visible in the empty state so columns stay readable", () => {
    renderTable({ data: [] });
    expect(screen.getAllByRole("columnheader")).toHaveLength(2);
  });
});

describe("row height (规范 v3)", () => {
  it("正文行最少 64(--table-row-h)、表头 44(--control-h-sm),单元格不再有 compact 的覆盖", () => {
    const { container } = render(
      <DataTable<Row>
        caption="Souls table"
        columns={columns}
        data={rows}
        keyExtractor={(item) => item.id}
        renderRow={(item) => <td className="px-4 py-3">{item.name}</td>}
      />
    );
    const bodyRow = container.querySelector("tbody tr") as HTMLElement;
    expect(bodyRow.className.split(/\s+/)).toContain("h-(--table-row-h)");
    expect(container.querySelector("thead tr")?.className.split(/\s+/)).toContain("h-(--control-h-sm)");
    expect(container.querySelector("thead th")?.className ?? "").toContain("py-2");
    expect(container.querySelector("table")?.className).not.toContain("[&_tbody_td]");
  });

  it("表头是 v3 `.ds-th`:吸顶 z-20、界面字 11 muted 大写、下沿 1px 行线(不再是 v2 的等宽 + 2px 墨线)", () => {
    const { container } = renderTable();
    const thead = container.querySelector("thead") as HTMLElement;
    const head = thead.className.split(/\s+/);
    expect(head).toEqual(expect.arrayContaining(["text-2xs", "uppercase", "text-[oklch(var(--color-ink-muted))]"]));
    expect(head).not.toContain("font-mono");
    expect(container.querySelector("thead tr")?.className).not.toMatch(/border-b-2|color-ink\)\]/);
    container.querySelectorAll("thead th").forEach((th) => {
      const cls = th.className.split(/\s+/);
      expect(cls).toEqual(expect.arrayContaining(["sticky", "top-0", "z-sticky", "shadow-[inset_0_-1px_0_oklch(var(--color-line))]"]));
    });
    // 吸顶的参照是表格自己的滚动框;isolate 把 z-20 关在框里,不压页面的筛选栏。
    const box = (container.querySelector("table") as HTMLElement).parentElement as HTMLElement;
    expect(box.className.split(/\s+/)).toEqual(expect.arrayContaining(["isolate", "overflow-x-auto", "md:max-h-(--content-min-h)"]));
  });
});

describe("linked rows (规范 v1: the whole row opens the record)", () => {
  it("makes each body row the box the row link stretches over", () => {
    const { container } = renderTable({ linkedRows: true });
    const trs = container.querySelectorAll("tbody tr");
    expect(trs).toHaveLength(2);
    trs.forEach((tr) => expect(tr.className.split(/\s+/)).toEqual(expect.arrayContaining(["relative", "cursor-pointer"])));
  });

  it("changes nothing for tables that do not opt in", () => {
    // Without `relative` on the row, a ROW_LINK's ::after would stretch over the
    // nearest positioned ancestor instead — the whole table, or the page.
    const { container } = renderTable();
    container.querySelectorAll("tbody tr").forEach((tr) => {
      expect(tr.className).not.toMatch(/\brelative\b/);
      expect(tr.className).not.toContain("cursor-pointer");
    });
  });

  it("stretches the link with an absolutely positioned ::after", () => {
    expect(ROW_LINK.split(" ")).toEqual(expect.arrayContaining(["after:absolute", "after:inset-0"]));
  });
});

describe("DataTable on a phone", () => {
  const three: DataTableColumn[] = [columns[0], { key: "code", header: 'Code "x"' }, columns[1]];
  const wrapper = () => screen.getByRole("table").closest("[data-title-cell]") as HTMLElement;

  it("labels every cell but the title and the actions", () => {
    renderTable({ columns: three });
    const style = screen.getByRole("table").style;
    expect(wrapper()).toHaveClass("phone-rows");
    expect(wrapper()).toHaveAttribute("data-actions", "true");
    expect(style.getPropertyValue("--label-1")).toBe("");
    expect(style.getPropertyValue("--label-2")).toBe('"Code \\"x\\""');
    expect(style.getPropertyValue("--label-3")).toBe("");
  });

  it("counts the checkbox cell, so labels stay on their own column", () => {
    renderTable({
      columns: three,
      selection: { selected: new Set(), onToggle: jest.fn(), onToggleAll: jest.fn(), rowLabel: (r) => r.name, allLabel: "all" },
    });
    expect(wrapper()).toHaveAttribute("data-title-cell", "2");
    expect(screen.getByRole("table").style.getPropertyValue("--label-3")).toBe('"Code \\"x\\""');
  });

  it("takes the title from the column that asks for it", () => {
    renderTable({ columns: [three[0], { ...three[1], phoneTitle: true }, three[2]] });
    expect(wrapper()).toHaveAttribute("data-title-cell", "2");
    expect(screen.getByRole("table").style.getPropertyValue("--label-2")).toBe("");
  });

  it('phone="table" keeps the table', () => {
    renderTable({ phone: "table" });
    expect(wrapper()).not.toHaveClass("phone-rows");
  });

  it('phone="tablet" keeps the blocks up to a portrait tablet', () => {
    renderTable({ phone: "tablet" });
    expect(wrapper()).toHaveClass("phone-rows", "tablet-rows");
  });
});
