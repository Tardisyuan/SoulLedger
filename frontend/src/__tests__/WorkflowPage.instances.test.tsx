/**
 * Tests for app/workflow/page.tsx — part two: the instance list, the editor
 * tab, and the loading state.
 *
 * The instance rows are the part with a live accessibility contract: they used
 * to be `<div onClick={router.push}>`, which a mouse satisfies and a keyboard
 * never reaches. The row test below asserts the anchor and its `href`, and
 * asserts the *absence* of a negative tabIndex — the one edit that would put
 * the fix back behind a tag that still looks correct.
 *
 * The template browser, permission gates, deletion, and detail modal live in
 * `WorkflowPage.test.tsx`. Every module double both files use is defined once
 * in `support/workflowPageHarness.tsx`, which is also where `renderPage` comes
 * from — this file deliberately does not import the page itself, so the mocks
 * cannot be bypassed by an import landing first.
 */
import { screen, fireEvent, within, waitFor } from "@testing-library/react";

jest.mock("@/src/lib/saveBlob", () => ({ saveBlob: jest.fn() }));

import {
  backendTemplate,
  installWorkflowPageHarness,
  mockedTemplates,
  mockedWorkflows,
  mockedWorkflowExport,
  mockSession,
  mockT,
  renderPage,
} from "./support/workflowPageHarness";
import { WORKFLOW_TEMPLATES } from "@soulledger/core/config/workflow-templates";

installWorkflowPageHarness();

// ── Instances tab ────────────────────────────────────────────────────

// jsdom 不跑媒体查询:FilterBar 的桌面一行与窄屏一行都在 DOM 里,开关各画一份。按容器查。
const wide = () => document.querySelector("[data-filter-bar-wide]") as HTMLElement;
const narrow = () => document.querySelector("[data-filter-bar-narrow]") as HTMLElement;

describe("WorkflowPage instances tab", () => {
  async function openInstances() {
    renderPage();
    fireEvent.click(await screen.findByText("workflow.instances"));
  }

  // Design 第二十八批 W5:没有筛选时「当前筛选」就是全部 —— 导出请求不带任何参数(尤其不带页码)。
  it("exports the instance list with no filters and no page", async () => {
    mockedWorkflows.mockResolvedValue({ data: { count: 3, results: [] } });
    await openInstances();
    const button = await screen.findByRole("button", { name: "common.export_scope(3)" });
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent("common.export_csv");
    expect(button).toHaveAttribute("title", "common.export_scope(3)");
    expect(screen.queryByText("common.export_too_many")).not.toBeInTheDocument();
    // 页头的动作区(经 `PageActions` 送上去),与别的列表页同一个位置。
    expect(button.closest("[data-page-shell-actions]")).not.toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(mockedWorkflowExport).toHaveBeenCalledTimes(1));
    expect(mockedWorkflowExport).toHaveBeenCalledWith({});
  });

  it("greys the export out above 10,000 rows, and not at exactly 10,000", async () => {
    mockedWorkflows.mockResolvedValue({ data: { count: 10_000, results: [] } });
    await openInstances();
    expect(await screen.findByRole("button", { name: "common.export_scope(10000)" })).toBeEnabled();
    expect(screen.queryByText("common.export_too_many")).not.toBeInTheDocument();
  });

  it("greys the export out above 10,000 rows", async () => {
    mockedWorkflows.mockResolvedValue({ data: { count: 10_001, results: [] } });
    await openInstances();
    const button = await screen.findByRole("button", { name: "common.export_scope(10001)" });
    expect(button).toBeDisabled();
    expect(screen.getByText("common.export_too_many")).toBeInTheDocument();
    expect(button).toHaveAccessibleDescription("common.export_too_many");
    fireEvent.click(button);
    expect(mockedWorkflowExport).not.toHaveBeenCalled();
  });

  // W-11a:「发起审批」在实例页签右上角,只给持 `workflow.create` 的人。点了打开同一张发起弹层。
  it("offers 发起审批 to a workflow.create holder and opens the dialog", async () => {
    mockSession.user = { role: "JUDGE", permissions: ["workflow.read", "workflow.create"] };
    await openInstances();
    const start = await screen.findByRole("button", { name: "workflow.start.action" });
    // 不在 FilterBar 里:FilterBar 在窄屏把 `trailing` 收进抽屉,主动作要一直看得见(用户 2026-11-14)。
    expect(start.closest("[data-filter-bar]")).toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(start);
    expect(await screen.findByRole("dialog")).toHaveTextContent("workflow.start.title");
  });

  it("does not offer 发起审批 without workflow.create", async () => {
    mockSession.user = { role: "JUDGE", permissions: ["workflow.read", "workflow.update", "workflow.delete"] };
    await openInstances();
    await screen.findByText("workflow.no_instances");
    expect(screen.queryByRole("button", { name: "workflow.start.action" })).not.toBeInTheDocument();
  });

  it("shows the approval number (WF-0582) on the row, and nothing in its place when the API sends none", async () => {
    mockedWorkflows.mockResolvedValue({
      data: {
        results: [
          { id: "w1", number: "WF-0582", workflow_name: "Trial A", case_type: "ROUTINE", soul: "s1", soul_name: "Meng", status: "IN_PROGRESS", is_appeal: false },
          { id: "w2", workflow_name: "Trial B", case_type: "ROUTINE", soul: "s2", soul_name: "Wang", status: "IN_PROGRESS", is_appeal: false },
        ],
      },
    });
    await openInstances();
    await screen.findByText("Meng");
    // 标题是灵魂名,流程名在下面那行。
    expect(screen.getByText(/Trial A/)).toBeInTheDocument();
    const numbers = document.querySelectorAll("[data-workflow-number]");
    expect([...numbers].map((n) => n.textContent)).toEqual(["WF-0582"]);
    expect(screen.queryByText("undefined", { exact: false })).not.toBeInTheDocument();
  });

  it("shows an empty state when there are no workflow instances", async () => {
    await openInstances();

    expect(await screen.findByText("workflow.no_instances")).toBeInTheDocument();
  });

  it("never shows the raw status, even when no bundle covers it", async () => {
    mockedWorkflows.mockResolvedValue({
      data: {
        results: [
          { id: "w1", workflow_name: "Trial A", case_type: "ROUTINE", soul: "Meng", status: "IN_PROGRESS", is_appeal: false },
        ],
      },
    });
    await openInstances();

    // BRIEF §4.6: an enum member the bundles don't cover falls back to the
    // convention's "unrecognized" copy, never to the SCREAMING_SNAKE token —
    // see resolveEnumDisplay in src/lib/domainDisplay.ts. (`t` is mocked to
    // echo its key here, so the visible copy is the key for that string.)
    expect(await screen.findByText("Trial A")).toBeInTheDocument();
    expect(screen.queryByText("IN_PROGRESS")).not.toBeInTheDocument();
    // The row's case_type is also uncovered, so two cells read "unrecognized";
    // select by title, which names exactly which enum this is.
    expect(screen.getByTitle("IN_PROGRESS").textContent).toBe("common.value.unrecognized");
  });

  it("uses the translated status when a translation exists", async () => {
    mockT.mockImplementation((key: string) => (key === "workflow.status.COMPLETED" ? "已完成" : key));
    mockedWorkflows.mockResolvedValue({
      data: { results: [{ id: "w1", workflow_name: "Trial A", soul: "Meng", status: "COMPLETED", is_appeal: false }] },
    });
    await openInstances();

    expect(await screen.findByText("已完成")).toBeInTheDocument();
    expect(screen.queryByText("COMPLETED")).not.toBeInTheDocument();
  });

  it("renders an empty status label rather than 'undefined' when status is missing", async () => {
    mockedWorkflows.mockResolvedValue({
      data: { results: [{ id: "w1", workflow_name: "Trial A", soul: "Meng", is_appeal: false }] },
    });
    await openInstances();

    await screen.findByText("Trial A");
    expect(screen.queryByText(/undefined/)).not.toBeInTheDocument();
  });

  it("badges only the instances that are appeals", async () => {
    mockedWorkflows.mockResolvedValue({
      data: {
        results: [
          { id: "w1", workflow_name: "Plain", soul: "A", status: "COMPLETED", is_appeal: false },
          { id: "w2", workflow_name: "Appealed", soul: "B", status: "COMPLETED", is_appeal: true },
        ],
      },
    });
    await openInstances();

    await screen.findByText("Plain");
    expect(screen.getAllByText("workflow.appeal_badge")).toHaveLength(1);
  });

  it("badges only the overdue instances, and the filter chip asks the server for overdue=true", async () => {
    mockedWorkflows.mockResolvedValue({
      data: {
        results: [
          { id: "w1", workflow_name: "OnTime", soul: "A", status: "IN_PROGRESS", is_appeal: false, is_overdue: false },
          { id: "w2", workflow_name: "TooLate", soul: "B", status: "IN_PROGRESS", is_appeal: false, is_overdue: true },
        ],
      },
    });
    await openInstances();
    await screen.findByText("OnTime");
    expect(screen.getAllByText("workflow.overdue_badge")).toHaveLength(1);
    expect(mockedWorkflows).toHaveBeenLastCalledWith({ page: "1" });

    const chip = within(wide()).getByRole("button", { name: "workflow.filter_overdue" });
    expect(chip).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(chip);
    await waitFor(() => expect(mockedWorkflows).toHaveBeenLastCalledWith({ page: "1", overdue: "true" }));
    expect(within(wide()).getByRole("button", { name: "workflow.filter_overdue" })).toHaveAttribute("aria-pressed", "true");
  });

  // 审计 1017 #2:此前只取第一页、只有「已超时」一枚签。筛选参数名必须是 `WorkflowFilter` 认的那几个。
  it("sends every filter the backend filterset knows, and exports with the same filters and no page", async () => {
    mockedWorkflows.mockResolvedValue({ data: { count: 1, results: [] } });
    await openInstances();
    await waitFor(() => expect(mockedWorkflows).toHaveBeenLastCalledWith({ page: "1" }));

    fireEvent.change(screen.getByTestId("workflow-search"), { target: { value: " 孟 " } });
    fireEvent.change(screen.getByRole("combobox", { name: "workflow.detail.status" }), { target: { value: "IN_PROGRESS" } });
    fireEvent.change(screen.getByRole("combobox", { name: "workflow.detail.case_type" }), { target: { value: "APPEAL" } });
    fireEvent.change(screen.getByRole("combobox", { name: "workflow.filter.civilization" }), { target: { value: "GREEK" } });
    fireEvent.change(screen.getByRole("combobox", { name: "workflow.detail.priority" }), { target: { value: "2" } });
    // 桌面的日期起止在「创建日期 ▾」签的弹层里(用户 2026-11-14:1280 一行放得下)。
    fireEvent.click(screen.getByTestId("workflow-dates"));
    fireEvent.change(await screen.findByTestId("workflow-from"), { target: { value: "2026-10-01" } });
    fireEvent.change(screen.getByTestId("workflow-to"), { target: { value: "2026-10-17" } });
    // 签上写出生效的区间。
    expect(screen.getByTestId("workflow-dates")).toHaveTextContent("10-01 – 10-17");
    expect(screen.getByTestId("workflow-dates")).toHaveAttribute("data-active", "true");

    const expected = {
      search: "孟",
      status: "IN_PROGRESS",
      case_type: "APPEAL",
      civilization: "GREEK",
      priority_min: "2",
      priority_max: "2",
      created_after: "2026-10-01",
      created_before: "2026-10-17 23:59:59",
    };
    await waitFor(() => expect(mockedWorkflows).toHaveBeenLastCalledWith({ page: "1", ...expected }));

    fireEvent.click(screen.getByRole("button", { name: /common.export_scope/ }));
    await waitFor(() => expect(mockedWorkflowExport).toHaveBeenCalledWith(expected));

    // 清除筛选回到无参数;「已超时」不归它管,也没被按下。无参数那一页 15 秒内刚取过,从缓存里画,不再发请求,
    // 所以看导出带的参数。
    fireEvent.click(screen.getByRole("button", { name: "workflow.filter.clear" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "workflow.filter.clear" })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /common.export_scope/ }));
    await waitFor(() => expect(mockedWorkflowExport).toHaveBeenLastCalledWith({}));
  });

  // 用户 2026-11-14:筛选走共享的 FilterBar。桌面一行不折行(此前 1280 两行、393 五行);
  // 393 是「筛选 · N」+「只看已超时」的快捷 chip,四个下拉与日期起止都在抽屉里,日期带 `-narrow` 的 testid。
  it("draws the filters as one unwrapped row on desktop, and on a phone puts them in the drawer behind 筛选 · N", async () => {
    await openInstances();
    await screen.findByText("workflow.no_instances");
    expect(wide().className).not.toMatch(/\bflex-wrap\b/);
    expect(wide().className).toMatch(/\bflex-nowrap\b/);
    expect(within(wide()).getByTestId("workflow-search")).toBeInTheDocument();
    expect(within(wide()).getAllByRole("combobox")).toHaveLength(4);
    // 日期起止不在行里:一枚「创建日期 · 全部 ▾」签,点开才有两个输入框。
    const dates = within(wide()).getByTestId("workflow-dates");
    expect(dates).toHaveTextContent("workflow.filter.created");
    expect(dates).toHaveTextContent("workflow.filter.all");
    expect(dates).not.toHaveAttribute("data-active");
    expect(screen.queryByTestId("workflow-from")).toBeNull();

    expect(within(narrow()).queryByRole("combobox")).toBeNull();
    expect(within(narrow()).queryByTestId("workflow-from")).toBeNull();
    expect(within(narrow()).getByRole("button", { name: "workflow.filter_overdue", pressed: false })).toBeInTheDocument();

    fireEvent.change(within(wide()).getByRole("combobox", { name: "workflow.detail.status" }), { target: { value: "PENDING" } });
    fireEvent.click(dates);
    fireEvent.change(await screen.findByTestId("workflow-from"), { target: { value: "2026-10-01" } });
    expect(dates).toHaveTextContent("10-01 –");
    fireEvent.click(within(narrow()).getByRole("button", { name: "workflow.filter_overdue" }));
    // 状态 + 起始日 + 已超时 = 3(搜索框就在旁边,不算)。
    const open = within(narrow()).getByRole("button", { name: "filter.bar.open_n(3)" });
    fireEvent.click(open);
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getAllByRole("combobox")).toHaveLength(4);
    expect(within(sheet).getByTestId("workflow-from-narrow")).toHaveValue("2026-10-01");
    fireEvent.change(within(sheet).getByTestId("workflow-to-narrow"), { target: { value: "2026-10-17" } });
    await waitFor(() =>
      expect(mockedWorkflows).toHaveBeenLastCalledWith({
        page: "1",
        overdue: "true",
        status: "PENDING",
        created_after: "2026-10-01",
        created_before: "2026-10-17 23:59:59",
      })
    );
  });

  it("pages past the first 20, and a filter change goes back to page 1", async () => {
    mockedWorkflows.mockResolvedValue({
      data: { count: 45, results: [{ id: "w1", workflow_name: "One", soul: "A", status: "COMPLETED", is_appeal: false }] },
    });
    await openInstances();
    await screen.findByText("One");
    fireEvent.click(screen.getByRole("button", { name: /common.next/ }));
    await waitFor(() => expect(mockedWorkflows).toHaveBeenLastCalledWith({ page: "2" }));

    fireEvent.change(screen.getByRole("combobox", { name: "workflow.detail.status" }), { target: { value: "PENDING" } });
    await waitFor(() => expect(mockedWorkflows).toHaveBeenLastCalledWith({ page: "1", status: "PENDING" }));
  });

  it("has no pagination when everything fits on one page", async () => {
    mockedWorkflows.mockResolvedValue({ data: { count: 20, results: [] } });
    await openInstances();
    await screen.findByText("workflow.no_instances");
    expect(screen.queryByRole("button", { name: /common.next/ })).not.toBeInTheDocument();
  });

  /**
   * The row used to be a <div onClick={router.push}>, and the old version of
   * this test asserted `mockPush` — which a mouse click satisfies and a
   * keyboard user never can. Asserting the anchor instead is the point: an
   * <a href> is the only shape here that Tab reaches and Enter activates, so
   * checking `href` on an <a> checks the accessibility fix, not just that
   * something navigates. `closest("a")` would also match a wrapper further up,
   * so the tab-order assertion below pins that the row itself is focusable.
   */
  it("renders each instance row as a focusable link to its detail page", async () => {
    mockedWorkflows.mockResolvedValue({
      data: { results: [{ id: "w9", workflow_name: "Trial A", soul: "Meng", status: "COMPLETED", is_appeal: false }] },
    });
    await openInstances();

    const row = (await screen.findByText("Trial A")).closest("a");
    expect(row).not.toBeNull();
    expect(row).toHaveAttribute("href", "/workflow/w9");
    // A negative tabIndex would put the anchor back out of tab order and
    // re-create the bug behind a tag that looks correct.
    expect(row).not.toHaveAttribute("tabindex", "-1");
  });
});

// ── Editor tab ───────────────────────────────────────────────────────

describe("WorkflowPage editor tab", () => {
  it("opens the editor with no template id when creating a new one", async () => {
    renderPage();

    fireEvent.click(await screen.findByText("workflow.new_template"));

    expect(screen.getByTestId("editor")).toHaveTextContent("new");
  });

  it("opens the editor bound to the template being edited", async () => {
    mockedTemplates.mockResolvedValue({ data: [backendTemplate] });
    renderPage();

    fireEvent.click(await screen.findByText("Custom Tribunal"));
    fireEvent.click(screen.getByText("common.edit"));

    expect(screen.getByTestId("editor")).toHaveTextContent("7");
  });

  it("stays in the editor after a save (it used to jump back to the list)", async () => {
    mockedTemplates.mockResolvedValue({ data: [backendTemplate] });
    renderPage();

    fireEvent.click(await screen.findByText("Custom Tribunal"));
    fireEvent.click(screen.getByText("common.edit"));
    fireEvent.click(screen.getByText("editor-saved"));

    expect(screen.getByTestId("editor")).toHaveTextContent("7");
  });

  it("hands the preset's own priority to the editor", async () => {
    // The presets written with `priority: 1` are all retired from the list, so one of the listed ones is given it
    // here. Dropping it on the way would make the editor open at 0 and POST 0.
    const priority = jest.replaceProperty(WORKFLOW_TEMPLATES.CHINESE_ROUTINE, "priority", 1);
    renderPage();

    await screen.findByText("workflow.predefined_templates");
    fireEvent.click(screen.getByText("common.edit"));

    expect(screen.getByTestId("editor-priority")).toHaveTextContent("1");
    priority.restore();
  });

  it("hands an ordinary preset's priority through as 0, not as undefined", async () => {
    // Absence: the case above would also pass if `priority` were hardcoded to
    // 1 on the way into the editor.
    renderPage();

    await screen.findByText("workflow.predefined_templates");
    fireEvent.click(screen.getByText("common.edit"));

    expect(screen.getByTestId("editor-priority")).toHaveTextContent("0");
  });

  /**
   * "New template" after "edit this preset" must open EMPTY.
   *
   * The new-template button cleared `editingTemplateId` and not
   * `editingTemplateData`, so the editor opened pre-filled with whichever
   * preset was last opened for editing — name, nodes, priority, all of it —
   * and saving it minted a copy of the preset under the impression it was a
   * fresh template (FL-07). The stub renders `initialTemplateData.priority`
   * as "none" when nothing is handed over, which is the absence this pins.
   */
  it("opens the editor empty for a new template even after a preset was opened for editing", async () => {
    renderPage();

    await screen.findByText("workflow.predefined_templates");
    fireEvent.click(screen.getByText("common.edit"));
    expect(screen.getByTestId("editor-priority")).toHaveTextContent("0");

    fireEvent.click(screen.getByText("workflow.existing"));
    fireEvent.click(screen.getByText("workflow.new_template"));

    expect(screen.getByTestId("editor")).toHaveTextContent("new");
    expect(screen.getByTestId("editor-priority")).toHaveTextContent("none");
    expect(screen.getByTestId("editor-priority")).not.toHaveTextContent("0");
  });

  it("returns to the template list when the editor tab is left", async () => {
    renderPage();

    fireEvent.click(await screen.findByText("workflow.new_template"));
    expect(screen.getByTestId("editor")).toBeInTheDocument();

    fireEvent.click(screen.getByText("workflow.existing"));

    expect(screen.queryByTestId("editor")).not.toBeInTheDocument();
    expect(screen.getByText("workflow.predefined_templates")).toBeInTheDocument();
  });
});

// ── Loading states ───────────────────────────────────────────────────

describe("WorkflowPage loading", () => {
  it("shows a skeleton list while the backend templates load", () => {
    mockedTemplates.mockReturnValue(new Promise(() => {}));

    const { container } = renderPage();

    expect(within(container).queryByText("workflow.custom_templates")).not.toBeInTheDocument();
    expect(container.querySelectorAll("[data-slot=skeleton]").length).toBeGreaterThan(0); // v2:骨架静态,按标记找
  });
});
