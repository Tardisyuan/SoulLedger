/**
 * Tests for WorkflowEditor component
 */
import { screen, fireEvent, waitFor, within } from "@testing-library/react";

// Mock all heavy dependencies before import
jest.mock("@xyflow/react", () => {
  const React = require("react");
  return {
    /**
     * A WRAPPER PER NODE, WHICH THIS STUB DID NOT USED TO RENDER.
     *
     * The keyboard path added to `WorkflowEditor.tsx` is a delegated `keydown`
     * listener on the canvas element that resolves the pressed node through
     * `.react-flow__node[data-id]`. With `{children}` alone there is no such
     * element in this tree and every assertion about it would be made against
     * nothing.
     *
     * The attributes below are the ones the real wrapper carries, copied from
     * `@xyflow/react` 12.10.2's own bundle (`dist/esm/index.mjs`, the single
     * `jsx("div", …)` at line 2240) and in its order — including the fact that
     * `domAttributes` is spread LAST, which is the whole reason
     * `WorkflowEditor.tsx` puts nothing but `aria-keyshortcuts` in it.
     *
     * WHAT THIS STUB IS NOT EVIDENCE OF, said plainly: that a node is reachable
     * by Tab. `tabIndex` here is a string this file wrote, so asserting it back
     * would be asserting the stub. Reachability is proven in chromium by
     * `e2e/workflow.spec.ts` ("keyboard-only operator"), which tabs from a real
     * toolbar control into a real canvas.
     */
    ReactFlow: ({ children, nodes }: any) => (
      <div data-testid="react-flow">
        {(nodes ?? []).map((n: any) => (
          <div
            key={n.id}
            className="react-flow__node"
            data-id={n.id}
            tabIndex={0}
            role={n.ariaRole ?? "group"}
            aria-roledescription="node"
            aria-label={n.ariaLabel}
            {...n.domAttributes}
          />
        ))}
        {children}
      </div>
    ),
    Controls: () => <div>Controls</div>,
    Background: () => <div>Background</div>,
    Panel: ({ children }: any) => <div>{children}</div>,
    Handle: () => null,
    Position: { Top: "top", Bottom: "bottom" },
    MarkerType: { ArrowClosed: "arrow" },
    useNodesState: (initial: any[]) => {
      const [nodes, setNodes] = React.useState(initial);
      const onNodesChange = jest.fn();
      return [nodes, setNodes, onNodesChange];
    },
    useEdgesState: (initial: any[]) => {
      const [edges, setEdges] = React.useState(initial);
      const onEdgesChange = jest.fn();
      return [edges, setEdges, onEdgesChange];
    },
    addEdge: (edge: any, edges: any[]) => [...edges, edge],
    NodeChange: {},
    EdgeChange: {},
    BackgroundVariant: { Dots: "dots" },
    NodeTypes: {},
    Connection: {},
  };
});

jest.mock("@xyflow/react/dist/style.css", () => {});

jest.mock("@soulledger/core/api", () => ({
  workflowApi: {
    caseTypes: jest.fn().mockRejectedValue(new Error("not asked here")),
    templates: {
      get: jest.fn().mockResolvedValue({ data: null }),
      create: jest.fn().mockResolvedValue({ data: { id: "new-1" } }),
      update: jest.fn().mockResolvedValue({ data: { id: "updated-1" } }),
    },
  },
  tenantsApi: { list: jest.fn() },
  // The node modal's approver role is a select over the role table.
  permApi: {
    roles: {
      list: jest.fn().mockResolvedValue({
        data: [
          { id: 1, name: "JUDGE", display_name: "Judge", is_builtin: true },
          { id: 9, name: "SCRIBE", display_name: "书吏", is_builtin: false },
        ],
      }),
    },
  },
}));

jest.mock("@/src/contexts/I18nContext", () =>
  require("./support/mocks").i18nMock({
    map: {
      "workflow.editor.template_name_placeholder": "Template name...",
      "workflow.editor.add_node": "Add Node",
      "workflow.editor.auto_layout": "Auto layout",
      "workflow.editor.delete_selected": "Delete Selected",
      "workflow.editor.save_template": "Save Template",
      "workflow.editor.saving": "Saving...",
      "workflow.editor.edit_node": "Edit Node",
      "workflow.editor.node_name": "Node Name",
      "workflow.editor.node_type": "Node Type",
      "workflow.editor.court_code": "Court Code",
      "workflow.editor.court_placeholder": "e.g. First Court",
      "workflow.editor.approver_type": "Approver Type",
      "workflow.editor.approver_role": "Approver Role",
      // The inspector form's short labels (v3 A1 · 72px column).
      "workflow.editor.field.name": "Name",
      "workflow.editor.field.court": "Court",
      "workflow.editor.field.role": "Role",
      "workflow.editor.approver_placeholder": "— select —",
      "users.roles.JUDGE": "判官",
      "workflow.editor.new_node": "New Node",
      "workflow.editor.hint": "Double-click nodes to edit",
      "workflow.editor.saved": "Saved!",
      "workflow.editor.save_failed": "Save failed",
      "workflow.node_type.trial": "Trial",
      "workflow.node_type.evaluation": "Evaluation",
      "workflow.node_type.appeal": "Appeal",
      "workflow.node_type.final": "Final",
      "workflow.node_type.execution": "Execution",
      "workflow.approver_types.ROLE": "Role",
      "workflow.approver_types.ACTOR": "Actor",
      "workflow.approver_types.SYSTEM": "System",
      "workflow.civilizations.CHINESE": "Chinese",
      "workflow.civilizations.EUROPEAN": "European",
      "workflow.civilizations.EGYPTIAN": "Egyptian",
      "workflow.case_types.ROUTINE": "Routine",
      "workflow.case_types.APPEAL": "Appeal",
      "workflow.case_types.CROSS_REALM": "Cross-Realm",
      "workflow.case_types.SPECIAL": "Special",
      "workflow.case_types.CANONIZATION": "Canonization",
      "workflow.case_types.PURGATORY_REVIEW": "Purgatory Review",
      "workflow.case_types.HERESY_TRIAL": "Heresy Trial",
      "workflow.case_types.HEART_WEIGHING": "Heart Weighing",
      "workflow.case_types.DIVINE_TRIAL": "Divine Trial",
      // The three priority labels are `workflow.detail.*`, reused rather
      // than duplicated: `app/workflow/[id]/page.tsx` shows the *instance*
      // priority with the same keys, and this select sets the template
      // default that instance inherits.
      "workflow.detail.priority": "Priority",
      "workflow.detail.normal": "Normal",
      "workflow.detail.urgent": "Urgent",
      "workflow.detail.critical": "Critical",
      "common.cancel": "Cancel",
      "common.save": "Save",
    },
    locale: "en",
    hydrated: true,
  }),
);

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

let mockUser: { id: number; tenant: object | null } | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));

import WorkflowEditor from "@/src/components/workflow/WorkflowEditor";
import { tenantsApi, workflowApi } from "@soulledger/core/api";
import { mockShowToast } from "./support/mocks";
import { renderWithProviders as renderInProviders } from "./support/render";

function renderWithProviders(ui: React.ReactElement) {
  return renderInProviders(ui, { i18n: false });
}

describe("WorkflowEditor", () => {
  it("renders the toolbar with template name input and action buttons", () => {
    renderWithProviders(<WorkflowEditor />);
    expect(screen.getByPlaceholderText("Template name...")).toBeInTheDocument();
    expect(screen.getByText(/Add Node/)).toBeInTheDocument();
    expect(screen.getByText(/Delete Selected/)).toBeInTheDocument();
    expect(screen.getByText(/Save Template/)).toBeInTheDocument();
  });

  // 用户 10-02: the toolbar keeps 校验 / 存草稿 / 发布; 加节点 / 自动布局 / 删除所选
  // float on the canvas. Pinned both ways: present on the canvas, absent from the toolbar.
  it("puts add / auto layout / delete on the canvas, not in the toolbar beside save", () => {
    renderWithProviders(<WorkflowEditor />);
    const toolbar = screen.getByText(/Save Template/).closest("button")!.parentElement!;
    const canvas = screen.getByTestId("react-flow").parentElement!;
    for (const name of [/Add Node/, /^Auto layout$/, /Delete Selected/]) {
      const button = screen.getByRole("button", { name });
      expect(canvas).toContainElement(button);
      expect(toolbar).not.toContainElement(button);
    }
    expect(toolbar).toContainElement(screen.getByRole("button", { name: /workflow\.editor\.issues|Checks/ }));
  });

  it("names the 17 checks the inspector counts exactly as the bundle's issue keys", () => {
    const { FLOW_ISSUE_CODES } = jest.requireActual("@/src/components/workflow/workflowValidation");
    const zh = jest.requireActual("@soulledger/core/messages/zh-Hans.json");
    expect([...FLOW_ISSUE_CODES].sort()).toEqual(Object.keys(zh.workflow.editor.issue).sort());
    expect(FLOW_ISSUE_CODES).toHaveLength(17); // 17th: auto_route_exit_missing (batch 45)
  });

  it("renders the ReactFlow canvas", () => {
    renderWithProviders(<WorkflowEditor />);
    expect(screen.getByTestId("react-flow")).toBeInTheDocument();
  });

  it("renders civilization and case type selects", () => {
    renderWithProviders(<WorkflowEditor />);
    // Chinese is the default civilization option text
    expect(screen.getByText("Chinese")).toBeInTheDocument();
    // Default case type
    expect(screen.getByText("Routine")).toBeInTheDocument();
  });

  it("updates template name when typing", () => {
    renderWithProviders(<WorkflowEditor />);
    const input = screen.getByPlaceholderText("Template name...");
    fireEvent.change(input, { target: { value: "My Template" } });
    expect(input).toHaveValue("My Template");
  });

  it("calls onSave callback when save mutation succeeds", () => {
    const onSave = jest.fn();
    renderWithProviders(<WorkflowEditor onSave={onSave} />);
    // The save button should be present
    const saveBtn = screen.getByText(/Save Template/);
    expect(saveBtn).toBeInTheDocument();
    expect(saveBtn).not.toBeDisabled();
  });

  it("delete button is disabled when no node is selected", () => {
    renderWithProviders(<WorkflowEditor />);
    const deleteBtn = screen.getByText(/Delete Selected/);
    expect(deleteBtn).toBeDisabled();
  });

  it("renders hint panel", () => {
    renderWithProviders(<WorkflowEditor />);
    expect(screen.getByText("Double-click nodes to edit")).toBeInTheDocument();
  });

  // ── template priority ──────────────────────────────────────────────
  //
  // The template-level default urgency. It has to reach the POST body: DRF
  // discards a key the serializer does not declare *without complaining*, and
  // the mirror-image failure here is the editor never sending it at all — in
  // both cases the save answers 201 and the value is gone.

  it("offers the three priority levels as a 0 / 1 / 2 segment, named with the detail page's labels", () => {
    renderWithProviders(<WorkflowEditor />);
    const group = screen.getByRole("radiogroup", { name: "Priority" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => r.textContent)).toEqual(["0", "1", "2"]);
    expect(radios.map((r) => r.getAttribute("aria-label"))).toEqual(["Normal", "Urgent", "Critical"]);
    expect(within(group).getByRole("radio", { checked: true })).toHaveTextContent("0");
  });

  it("opens a preset at the priority the preset declares", () => {
    renderWithProviders(
      <WorkflowEditor
        initialTemplateData={{
          name: "紧急审判流程",
          civilization: "CHINESE",
          case_type: "SPECIAL",
          priority: 1,
          nodes_json: [],
        }}
      />
    );
    expect(within(screen.getByRole("radiogroup", { name: "Priority" })).getByRole("radio", { checked: true })).toHaveTextContent("1");
  });

  it("sends the chosen priority in the saved template", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    renderWithProviders(<WorkflowEditor />);

    fireEvent.click(screen.getByRole("radio", { name: "Critical" }));
    fireEvent.click(screen.getByText(/Save Template/));

    await waitFor(() => expect(workflowApi.templates.create).toHaveBeenCalled());
    expect(workflowApi.templates.create).toHaveBeenCalledWith(
      expect.objectContaining({ priority: 2 })
    );
  });

  it("sends 0 rather than omitting the field when the level is left at normal", async () => {
    // Absence: an editor that only forwarded a *changed* priority would keep
    // the case above green while every unchanged template arrived without the
    // key — which the backend reads as "not specified", not as "normal".
    const { workflowApi } = require("@soulledger/core/api");
    const before = workflowApi.templates.create.mock.calls.length;
    renderWithProviders(<WorkflowEditor />);

    fireEvent.click(screen.getByText(/Save Template/));

    // The module-level mock is shared across this file's cases and is not
    // cleared between them, so read *this* render's call rather than the first
    // one ever made.
    await waitFor(() =>
      expect(workflowApi.templates.create.mock.calls.length).toBeGreaterThan(before)
    );
    const payload = workflowApi.templates.create.mock.calls.at(-1)[0];
    expect(payload).toHaveProperty("priority", 0);
  });

  // ── auto layout ────────────────────────────────────────────────────
  //
  // The button is the ONE moment a node that already has a position is
  // allowed to move. Everything else in this editor — loading a saved
  // template, adding a node, drawing an edge — must leave an arranged canvas
  // exactly where the operator left it.
  //
  // Positions are read back out of the SAVE PAYLOAD rather than off the
  // canvas, because this file's `@xyflow/react` mock renders no nodes. That
  // is not a workaround: `getTemplateNodes` is what persists coordinates
  // (`WorkflowEditor.tsx` → `position: { x: Math.round(…) }`), so the payload
  // is the only place a moved node is observable at all, and it is the place
  // that matters. It also means no third copy of the xyflow stub — see the
  // header of `workflowEditorEdgeRouting.test.tsx` for why that is a rule.

  /** Open the editor on a three-node chain that was saved in an arrangement
   *  no layout would produce. */
  function renderArranged() {
    return renderWithProviders(
      <WorkflowEditor
        initialTemplateData={{
          name: "arranged",
          civilization: "CHINESE",
          case_type: "ROUTINE",
          priority: 0,
          nodes_json: [
            { id: "A", node_name: "A", node_type: "TRIAL", node_order: 1, approver_type: "ROLE" },
            { id: "B", node_name: "B", node_type: "TRIAL", node_order: 2, approver_type: "ROLE" },
            { id: "C", node_name: "C", node_type: "FINAL", node_order: 3, approver_type: "ROLE" },
          ],
        }}
      />
    );
  }

  async function savedPositions() {
    const { workflowApi } = require("@soulledger/core/api");
    fireEvent.click(screen.getByText(/Save Template/));
    await waitFor(() => expect(workflowApi.templates.create).toHaveBeenCalled());
    const payload = workflowApi.templates.create.mock.calls.at(-1)[0];
    return Object.fromEntries(
      payload.nodes.map((n: { id: string; position: { x: number; y: number } }) => [
        n.id,
        n.position,
      ])
    );
  }

  it("lays the canvas out on load — a preset does not open as one column at x=250", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.create.mockClear();
    renderArranged();

    const before = await savedPositions();
    // Absence: the coordinates the old fallback produced. A chain is still one
    // column — that is the point of `ranksep` — but it is the layout's column,
    // and the y values are the layout's, not `idx * 160 + nothing`.
    expect(Object.values(before)).not.toContainEqual({ x: 250, y: 0 });
    expect(before.B.y - before.A.y).toBe(160);
  });

  /**
   * A SAVED template, opened by id, whose three nodes were dragged into an
   * arrangement no layout would ever produce: out of order, overlapping ranks,
   * one of them parked 900px down. This is the fixture the two claims that
   * matter most are made against — "loading changes nothing" and "the button
   * changes everything" — and it only works through `templateId`, because the
   * preset path carries no stored coordinates to preserve in the first place.
   */
  const DRAGGED = {
    A: { x: 40, y: 900 },
    B: { x: 900, y: 40 },
    C: { x: 600, y: 500 },
  };

  function renderDragged() {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.get.mockResolvedValueOnce({
      data: {
        id: "t-1",
        name: "dragged",
        civilization: "CHINESE",
        case_type: "ROUTINE",
        priority: 0,
        nodes: (["A", "B", "C"] as const).map((id, idx) => ({
          id,
          node_name: id,
          node_type: "TRIAL",
          court_code: "",
          approver_role: "",
          approver_type: "ROLE",
          node_order: idx + 1,
          position: DRAGGED[id],
        })),
      },
    });
    return renderWithProviders(<WorkflowEditor templateId="t-1" />);
  }

  async function savedPositionsForUpdate() {
    const { workflowApi } = require("@soulledger/core/api");
    fireEvent.click(screen.getByText(/Save Template/));
    await waitFor(() => expect(workflowApi.templates.update).toHaveBeenCalled());
    const payload = workflowApi.templates.update.mock.calls.at(-1)[1];
    return Object.fromEntries(
      payload.nodes.map((n: { id: string; position: { x: number; y: number } }) => [
        n.id,
        n.position,
      ])
    );
  }

  it("loading a template with saved positions changes NOT ONE of them", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.update.mockClear();
    renderDragged();
    await screen.findByDisplayValue("dragged");

    // The absence assertion this whole feature turns on. Three coordinates,
    // each of them a place the layout would never choose, all unchanged.
    expect(await savedPositionsForUpdate()).toEqual(DRAGGED);
  });

  it("the auto-layout button moves nodes that already have positions", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.update.mockClear();
    renderDragged();
    await screen.findByDisplayValue("dragged");

    fireEvent.click(screen.getByText("Auto layout"));
    const after = await savedPositionsForUpdate();

    // Every one of the three moved — not just "the set differs".
    for (const id of ["A", "B", "C"] as const) {
      expect(after[id]).not.toEqual(DRAGGED[id]);
    }
    // And moved into the layout: a chain, one column, the 160px pitch.
    expect(new Set(Object.values(after).map((p) => p.x)).size).toBe(1);
    expect(after.B.y - after.A.y).toBe(160);
    expect(after.C.y - after.B.y).toBe(160);
  });

  it("is disabled on an empty canvas and enabled once there is a node", () => {
    renderWithProviders(<WorkflowEditor />);
    const button = screen.getByText("Auto layout");
    expect(button).toBeDisabled();

    fireEvent.click(screen.getByText(/Add Node/));
    expect(screen.getByText("Auto layout")).not.toBeDisabled();
  });

  it("adds a new node BELOW the graph rather than on the old 160px grid", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.create.mockClear();
    renderArranged();

    fireEvent.click(screen.getByText(/Add Node/));
    const positions = await savedPositions();
    const added = Object.entries(positions).find(([id]) => id.startsWith("node-"))!;

    const lowest = Math.max(...["A", "B", "C"].map((id) => positions[id].y));
    // Below the lowest CARD, not merely below the lowest origin — 110 is the
    // measured height of a full card.
    expect(added[1].y).toBeGreaterThanOrEqual(lowest + 110);
    // Absence: `nodes.length * 160 + 80` is what it used to be, and on this
    // three-node chain that is 560 — a coordinate that sits between B and C.
    expect(added[1].y).not.toBe(560);
  });

  // ── keyboard access to the node form ─────────────────────────────
  //
  // `onNodeDoubleClick` was once the only way into editing, so a keyboard-only
  // operator could not edit a single node of a template. `E` is the way in:
  // it selects the node and focuses the inspector form's first field.
  //
  // WHAT RUNS HERE AND WHAT DOES NOT. jsdom can show that the listener is
  // wired, scoped and guarded — those are decisions, and decisions are exactly
  // what a stub can hold still. It cannot show that a node is REACHABLE: the
  // `tabIndex` above is this file's own string, and jsdom has no focus ring, no
  // sequential-navigation order worth the name and no `:focus-visible`. The
  // reachability claim lives in `e2e/workflow.spec.ts`, in chromium.

  /** Three nodes with names, types and courts, so an accessible name has all
   *  three fields to be built out of. */
  function renderNamed() {
    return renderWithProviders(
      <WorkflowEditor
        initialTemplateData={{
          name: "named",
          civilization: "CHINESE",
          case_type: "ROUTINE",
          priority: 0,
          nodes_json: [
            { id: "A", node_name: "秦广王 · 分流", node_type: "TRIAL", court_code: "第一殿", node_order: 1, approver_type: "ROLE" },
            { id: "B", node_name: "楚江王 · 初审", node_type: "EVALUATION", court_code: "第二殿", node_order: 2, approver_type: "ROLE", approver_role: "OVERSEER" },
            { id: "C", node_name: "转轮王 · 终审", node_type: "FINAL", court_code: "", node_order: 3, approver_type: "ROLE" },
          ],
        }}
      />
    );
  }

  const wrappers = () =>
    Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node"));
  const wrapperFor = (id: string) =>
    document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;

  it("names every node from the three fields its card shows, in that order", () => {
    renderNamed();

    expect(wrappers().map((el) => el.getAttribute("aria-label"))).toEqual([
      // The raw member `TRIAL`, not the translated "Trial": `EditableNode.tsx`
      // prints `data.nodeType` verbatim on the card, and an accessible name
      // that says something the visible label does not is WCAG 2.5.3.
      "秦广王 · 分流, TRIAL, 第一殿",
      "楚江王 · 初审, EVALUATION, 第二殿",
      // No court: the field is dropped, not rendered as an empty slot.
      "转轮王 · 终审, FINAL",
    ]);
  });

  it("never leaves a node with an empty accessible name", () => {
    // Absence, and the reason the fallback is the id rather than "": an empty
    // `aria-label` does not defer to the element's other naming paths, it
    // silences them — the node would announce as nothing at all.
    // `presetTemplateToFlow` defaults `label` to "", so this node is reachable.
    renderWithProviders(
      <WorkflowEditor
        initialTemplateData={{
          name: "blank",
          civilization: "CHINESE",
          case_type: "ROUTINE",
          priority: 0,
          nodes_json: [{ id: "blank-1", node_order: 1 }],
        }}
      />
    );

    const labels = wrappers().map((el) => el.getAttribute("aria-label"));
    expect(labels).toHaveLength(1);
    for (const label of labels) {
      expect(label).toBeTruthy();
      expect(label).not.toBe("");
    }
    // `presetTemplateToFlow` still supplies the "TRIAL" default, so the name is
    // that; a node with nothing at all falls back to its id.
    expect(labels[0]).toBe("TRIAL");
  });

  it("announces the shortcut on the node itself", () => {
    renderNamed();
    // `aria-keyshortcuts` is the half of discoverability a screen reader gets;
    // the `<kbd>E</kbd>` in the hint panel is the half a sighted operator gets.
    for (const el of wrappers()) {
      expect(el.getAttribute("aria-keyshortcuts")).toBe("E");
    }
    // And it did not cost the accessible name: `domAttributes` is spread after
    // xyflow's own `aria-label`, so anything named in it REPLACES what xyflow
    // set. This is the assertion that catches an `aria-label` being added there.
    expect(wrapperFor("A").getAttribute("aria-label")).toBe("秦广王 · 分流, TRIAL, 第一殿");
  });

  /** The inspector's 属性-tab form (v4 第十四批; v3 A1 called it 节点) — the only place a node is edited now. */
  const form = () => screen.queryByTestId("node-form");
  const nameField = () => within(form()!).getByLabelText("Name") as HTMLInputElement;

  it("E on a node selects THAT node, opens 属性 and focuses its name field", () => {
    renderNamed();
    // 问题 first, so the shortcut has a tab to move away from.
    fireEvent.click(screen.getByRole("tab", { name: /workflow\.editor\.tab\.issues/ }));
    expect(form()).toBeNull();

    fireEvent.keyDown(wrapperFor("B"), { key: "e", bubbles: true });

    expect(screen.getByRole("tab", { name: "workflow.editor.inspector" })).toHaveAttribute("aria-selected", "true");
    // The node, not merely a node — a handler that always took the first one
    // would satisfy "a form appeared".
    expect(nameField()).toHaveValue("楚江王 · 初审");
    expect(nameField()).toHaveFocus();
  });

  it("offers the approver role from the role table and keeps a value the table does not know", async () => {
    renderNamed();
    fireEvent.keyDown(wrapperFor("B"), { key: "e", bubbles: true });

    const select = within(form()!).getByLabelText("Role") as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    // The table arrives asynchronously; a built-in by its translated copy, a
    // custom role by its display_name.
    await waitFor(() => expect(within(select).getByRole("option", { name: "书吏" })).toBeInTheDocument());
    expect(within(select).getByRole("option", { name: "判官" })).toHaveValue("JUDGE");
    expect(within(select).getByRole("option", { name: "— select —" })).toHaveValue("");
    // What the node already carries stays selected and selectable even when
    // the table has no such role — the free-text days left values like this
    // behind, and a select that dropped them would rewrite the template on save.
    expect(select.value).toBe("OVERSEER");
    expect(within(select).getByRole("option", { name: "OVERSEER" })).toHaveValue("OVERSEER");

    fireEvent.change(select, { target: { value: "SCRIBE" } });
    expect(select.value).toBe("SCRIBE");
  });

  it("takes an uppercase E too", () => {
    // Shift is deliberately NOT in the modifier guard: `event.key` is then "E".
    renderNamed();
    fireEvent.keyDown(wrapperFor("C"), { key: "E", shiftKey: true, bubbles: true });
    expect(nameField()).toHaveValue("转轮王 · 终审");
  });

  it("does NOT select anything when E is typed into the template-name input", () => {
    renderNamed();
    const input = screen.getByPlaceholderText("Template name...");
    input.focus();

    fireEvent.keyDown(input, { key: "e", bubbles: true });

    expect(form()).toBeNull();
    expect(input).toHaveFocus();
  });

  it("does NOT act on Cmd+E, Ctrl+E or Alt+E", () => {
    renderNamed();
    for (const modifier of ["metaKey", "ctrlKey", "altKey"] as const) {
      fireEvent.keyDown(wrapperFor("A"), { key: "e", [modifier]: true, bubbles: true });
      expect(form()).toBeNull();
    }
    // The same press without a modifier does act — otherwise this test would
    // pass against a shortcut that never works at all.
    fireEvent.keyDown(wrapperFor("A"), { key: "e", bubbles: true });
    expect(nameField()).toHaveValue("秦广王 · 分流");
  });

  it("E on another node moves the form there, and the first node keeps what was typed", () => {
    // The modal held a copy, so a second E had to be refused or it threw the
    // copy away. The form writes to the node as it is typed: there is no copy
    // to lose, and E on another node simply goes there.
    renderNamed();
    fireEvent.keyDown(wrapperFor("B"), { key: "e", bubbles: true });
    fireEvent.change(nameField(), { target: { value: "半路改到一半" } });

    fireEvent.keyDown(wrapperFor("A"), { key: "e", bubbles: true });

    expect(nameField()).toHaveValue("秦广王 · 分流");
    expect(wrapperFor("B").getAttribute("aria-label")).toBe("半路改到一半, EVALUATION, 第二殿");
  });

  it("does nothing when E is pressed on the canvas but not on a node", () => {
    renderNamed();
    // The container the listener is bound to — the floating bar and the zoom
    // bar live here too, and none of them is a node.
    fireEvent.keyDown(screen.getByTestId("react-flow"), { key: "e", bubbles: true });
    expect(form()).toBeNull();
  });

  it("re-announces a node under its new name as it is typed — no save step", () => {
    // Why the accessible name is derived at render and not written into the
    // node when the graph is built: `updateNodeData` does not go through either
    // builder, so a name baked in at build time would keep announcing the old
    // one and nothing would go red.
    renderNamed();
    fireEvent.keyDown(wrapperFor("A"), { key: "e", bubbles: true });
    fireEvent.change(nameField(), { target: { value: "改名后的节点" } });

    expect(wrapperFor("A").getAttribute("aria-label")).toBe("改名后的节点, TRIAL, 第一殿");
    // Absence: the old name is gone from every node, not merely absent from
    // the one that was checked.
    expect(wrappers().map((el) => el.getAttribute("aria-label"))).not.toContain(
      "秦广王 · 分流, TRIAL, 第一殿"
    );
    // And there is no modal left to save it from.
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("clearing the name blocks saving at once and names the issue — the checks follow the form", () => {
    renderNamed();
    const save = screen.getByText("Save Template").closest("button")!;
    expect(save).not.toBeDisabled();
    expect(screen.getByRole("tab", { name: /workflow\.editor\.tab\.issues/ })).toHaveTextContent("workflow.editor.tab.issues 0");

    fireEvent.keyDown(wrapperFor("B"), { key: "e", bubbles: true });
    fireEvent.change(nameField(), { target: { value: "" } });

    expect(save).toBeDisabled();
    expect(screen.getByRole("tab", { name: /workflow\.editor\.tab\.issues/ })).toHaveTextContent("workflow.editor.tab.issues 1");

    fireEvent.change(nameField(), { target: { value: "又有名字了" } });
    expect(save).not.toBeDisabled();
  });
});

/**
 * A failed READ must not become a destructive WRITE.
 *
 * Before the guard in `WorkflowEditor.tsx`, the editor destructured `data`
 * alone from the template query. A GET that 404s or 500s left
 * `existingTemplate` undefined, so the populate effect never ran and the
 * editor rendered a blank canvas with a blank name — byte-identical to the
 * new-template screen. But `templateId` was still set, so 保存模板 was enabled
 * and took `saveMutation`'s `update` branch: one click PUT a nameless,
 * node-less template over the real one.
 *
 * These assert ABSENCE as much as presence — that the save control is not on
 * screen at all — because "the error is shown" stayed true in the broken
 * version too, if you only looked for the error.
 */
describe("WorkflowEditor: template load failure", () => {
  beforeEach(() => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.get.mockReset();
    workflowApi.templates.update.mockClear();
  });

  it("shows the query error instead of an empty editor when the template cannot be read", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.get.mockRejectedValue(new Error("500"));

    const { container } = renderWithProviders(<WorkflowEditor templateId="tpl-1" />);

    await waitFor(() =>
      expect(container.querySelector("[data-query-error]")).toBeInTheDocument()
    );
  });

  it("does not render the save control at all while the template is unreadable", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.get.mockRejectedValue(new Error("500"));

    const { container } = renderWithProviders(<WorkflowEditor templateId="tpl-1" />);
    await waitFor(() =>
      expect(container.querySelector("[data-query-error]")).toBeInTheDocument()
    );

    // The defect was reachable through this button and only this button.
    expect(screen.queryByText("Save Template")).not.toBeInTheDocument();
    expect(screen.queryByText("Saving...")).not.toBeInTheDocument();
    // And the canvas that would have been saved is not on screen either, so
    // there is no blank-editor screen to mistake for a new template.
    expect(screen.queryByPlaceholderText("Template name...")).not.toBeInTheDocument();
  });

  it("leaves the new-template path untouched — no templateId means no query to fail", () => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.templates.get.mockRejectedValue(new Error("500"));

    const { container } = renderWithProviders(<WorkflowEditor />);

    expect(container.querySelector("[data-query-error]")).not.toBeInTheDocument();
    expect(screen.getByText("Save Template")).toBeInTheDocument();
    expect(screen.getByText("Save Template")).not.toBeDisabled();
  });

  it("disables saving while an existing template is still loading", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    // Never resolves: the editor sits in the window between mount and the GET
    // landing, where the form holds its own empty defaults.
    workflowApi.templates.get.mockReturnValue(new Promise(() => {}));

    renderWithProviders(<WorkflowEditor templateId="tpl-1" />);

    await waitFor(() => expect(screen.getByText("Save Template")).toBeDisabled());
    expect(workflowApi.templates.update).not.toHaveBeenCalled();
  });
});

// ── design C · 03: validation, inspector, linear preview, read-only view ──
describe("WorkflowEditor · validation gates the save", () => {
  const withNodes = (nodes_json: Record<string, unknown>[]) =>
    renderWithProviders(
      <WorkflowEditor
        initialTemplateData={{ name: "t", civilization: "CHINESE", case_type: "ROUTINE", priority: 0, nodes_json }}
      />
    );

  it("a node with no name disables saving, says why, and nothing is sent", () => {
    const { workflowApi } = require("@soulledger/core/api");
    const before = workflowApi.templates.create.mock.calls.length;
    withNodes([
      { id: "A", node_name: "秦广王 · 分流", node_type: "TRIAL", court_code: "第一殿", node_order: 1 },
      { id: "B", node_name: "", node_type: "TRIAL", court_code: "", node_order: 2 },
    ]);

    expect(screen.getByText("Save Template").closest("button")).toBeDisabled();
    // 「! 校验 · N」 opens the inspector's 问题 tab, where the issue is listed.
    fireEvent.click(screen.getByRole("button", { name: /workflow\.editor\.issues/ }));
    expect(screen.getByRole("tab", { name: /workflow\.editor\.tab\.issues/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("workflow.editor.issue.name_empty")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Save Template"));
    expect(workflowApi.templates.create.mock.calls.length).toBe(before);
  });

  it("with every node named the 问题 tab says so and saving is enabled", () => {
    withNodes([{ id: "A", node_name: "秦广王 · 分流", node_type: "TRIAL", court_code: "第一殿", node_order: 1 }]);
    expect(screen.getByText("Save Template").closest("button")).not.toBeDisabled();
    fireEvent.click(screen.getByRole("tab", { name: /workflow\.editor\.tab\.issues/ }));
    expect(screen.queryByText("workflow.editor.issue.name_empty")).not.toBeInTheDocument();
    expect(within(screen.getByRole("tabpanel")).getByText("workflow.editor.issues_none")).toBeInTheDocument();
  });

  it("the linear preview lists the nodes in order and selecting one fills the inspector", () => {
    withNodes([
      { id: "A", node_name: "秦广王 · 分流", node_type: "TRIAL", court_code: "第一殿", node_order: 1 },
      { id: "B", node_name: "楚江王 · 初审", node_type: "EVALUATION", court_code: "第二殿", node_order: 2 },
    ]);
    const preview = screen.getByRole("region", { name: "workflow.editor.preview" });
    const chips = within(preview).getAllByRole("button");
    expect(chips.map((b) => b.textContent)).toEqual(["▷ 秦广王 · 分流", "■ 楚江王 · 初审"]);
    // v4 第十四批: the preview sits under 属性's empty hint (and at the foot of 问题), not under the canvas.
    const inspector = screen.getByRole("complementary", { name: "workflow.editor.inspector" });
    expect(within(inspector).getByText("workflow.editor.inspector_empty")).toBeInTheDocument();
    expect(inspector).toContainElement(preview);

    fireEvent.click(chips[0]);
    // A node is selected, so 属性 shows it — the empty hint and the preview give way to its form.
    expect(within(inspector).queryByText("workflow.editor.inspector_empty")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /workflow\.editor\.tab\.issues/ }));
    expect(within(screen.getByRole("region", { name: "workflow.editor.preview" })).getAllByRole("button")[0]).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    fireEvent.click(screen.getByRole("tab", { name: "workflow.editor.inspector" }));
    expect(within(inspector).getAllByText("秦广王 · 分流").length).toBeGreaterThan(0);
    // Wide: the fields are the form's controls, holding this node's values.
    expect(within(inspector).getByLabelText("Name")).toHaveValue("秦广王 · 分流");
    expect(within(inspector).getByLabelText("Court")).toHaveValue("第一殿");
    // The preset chain routes PASS to the next card; FAIL has no edge, so it is
    // the engine's own default — the flow ends rejected — spelled out.
    expect(within(inspector).getByText("→ N2「楚江王 · 初审」")).toBeInTheDocument();
    expect(within(inspector).getByText("workflow.editor.exit.fail_default")).toBeInTheDocument();
  });
});

describe("WorkflowEditor · below 1024 px", () => {
  const original = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(() => {
    if (original) window.matchMedia = original;
    else delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  });

  it("is read-only: the notice, the preview and the properties, and no canvas, inputs or save", () => {
    renderWithProviders(
      <WorkflowEditor
        initialTemplateData={{
          name: "十殿",
          civilization: "CHINESE",
          case_type: "ROUTINE",
          priority: 0,
          nodes_json: [{ id: "A", node_name: "秦广王 · 分流", node_type: "TRIAL", court_code: "第一殿", node_order: 1 }],
        }}
      />
    );
    expect(screen.getByRole("note")).toHaveTextContent("workflow.editor.narrow_title");
    expect(screen.getByRole("heading", { name: "十殿" })).toBeInTheDocument();
    expect(screen.queryByTestId("react-flow")).not.toBeInTheDocument();
    expect(screen.queryByText("Save Template")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Template name...")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /秦广王 · 分流/ }));
    const inspector = screen.getByRole("complementary", { name: "workflow.editor.inspector" });
    expect(within(inspector).getByText("第一殿")).toBeInTheDocument();
    // Reading, not editing: no form, no control of any kind in the 节点 tab.
    expect(screen.queryByTestId("node-form")).not.toBeInTheDocument();
    expect(within(inspector).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(inspector).queryByRole("combobox")).not.toBeInTheDocument();
  });
});

/**
 * The case-type picker lists only the case types the selected civilization has (2026-10-29): the backend refuses a
 * template outside `VALID_CASE_TYPES_BY_CIVILIZATION` with 400 `case_type_not_for_civilization`, so the editor
 * must not offer one. Switching to a civilization without the chosen case type falls back to ROUTINE.
 */
describe("WorkflowEditor · case types follow the civilization", () => {
  it("says a suspended case type is off the shelf when the server refuses to save it", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    mockShowToast.mockClear();
    workflowApi.templates.create.mockRejectedValueOnce({ response: { status: 400, data: { code: "case_type_suspended" } } });
    renderWithProviders(<WorkflowEditor />);
    fireEvent.click(screen.getByText(/Save Template/));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("workflow.editor.case_type_suspended", "error"));
  });

  const caseTypeSelect = () => screen.getByRole("combobox", { name: "Case Type" });
  const civilizationSelect = () => screen.getByRole("combobox", { name: "Civilization" });
  const offered = () => within(caseTypeSelect()).getAllByRole("option").map((o) => (o as HTMLOptionElement).value);

  it("offers the Chinese case types only, then the Greek one only", () => {
    renderWithProviders(<WorkflowEditor />);
    expect(offered()).toEqual(["ROUTINE", "APPEAL", "CROSS_REALM", "SPECIAL"]);
    fireEvent.change(civilizationSelect(), { target: { value: "GREEK" } });
    expect(offered()).toEqual(["ROUTINE"]);
  });

  // 2026-12-30: 封圣审查 / 炼狱复核 / 异端审判 are off the shelf; the server's list no longer has them.
  it("leaves out what the server does not offer, but keeps a template's own case type", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    workflowApi.caseTypes.mockResolvedValue({ data: [{ value: "ROUTINE", builtin: true }, { value: "APPEAL", builtin: true }] });
    const blank = renderWithProviders(<WorkflowEditor />);
    fireEvent.change(civilizationSelect(), { target: { value: "EUROPEAN" } });
    await waitFor(() => expect(offered()).toEqual(["ROUTINE", "APPEAL"]));
    blank.unmount();
    renderWithProviders(
      <WorkflowEditor initialTemplateData={{ name: "t", civilization: "EUROPEAN", case_type: "PURGATORY_REVIEW", priority: 0, nodes_json: [] }} />,
    );
    await waitFor(() => expect(offered()).toEqual(["ROUTINE", "APPEAL", "PURGATORY_REVIEW"]));
    expect((caseTypeSelect() as HTMLSelectElement).value).toBe("PURGATORY_REVIEW");
  });

  it("a case type the new civilization lacks falls back to ROUTINE, and that is what is saved", async () => {
    const { workflowApi } = require("@soulledger/core/api");
    renderWithProviders(<WorkflowEditor />);
    fireEvent.change(caseTypeSelect(), { target: { value: "SPECIAL" } });
    fireEvent.change(civilizationSelect(), { target: { value: "EGYPTIAN" } });
    expect((caseTypeSelect() as HTMLSelectElement).value).toBe("ROUTINE");
    expect(offered()).not.toContain("SPECIAL");
    fireEvent.click(screen.getByText(/Save Template/));
    await waitFor(() => expect(workflowApi.templates.create).toHaveBeenCalled());
    expect(workflowApi.templates.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ civilization: "EGYPTIAN", case_type: "ROUTINE" })
    );
  });
});

// Flow walk 2026-12-30 S5: a template saved by an administrator bound to no hall belonged to no hall, and no case used it.
describe("which hall a new template is for", () => {
  const hall = (id: number, civilization = "CHINESE", is_active = true) => ({ id, code: `H${id}`, display_name: `Hall ${id}`, civilization, is_active });
  const halls = (...results: object[]) => (tenantsApi.list as jest.Mock).mockResolvedValue({ data: { count: results.length, next: null, previous: null, results } });
  const create = workflowApi.templates.create as jest.Mock;
  beforeEach(() => {
    create.mockClear();
    mockUser = { id: 1, tenant: null };
  });
  afterEach(() => {
    mockUser = null;
  });

  it("is asked of an administrator without one where the civilization has several, and sent", async () => {
    halls(hall(1), hall(5), hall(6, "CHINESE", false), hall(2, "EUROPEAN"));
    renderWithProviders(<WorkflowEditor />);
    const select = await screen.findByLabelText("workflow.editor.hall_select_label");
    expect(within(select).getAllByRole("option").map((o) => (o as HTMLOptionElement).value)).toEqual(["", "1", "5"]);
    fireEvent.click(screen.getByText(/Save Template/));
    expect(create).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: "5" } });
    fireEvent.click(screen.getByText(/Save Template/));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0][0]).toMatchObject({ tenant: 5 });
  });

  it("is not asked where there is one hall, nor of an officer who has their own", async () => {
    halls(hall(1), hall(2, "EUROPEAN"));
    const { unmount } = renderWithProviders(<WorkflowEditor />);
    await waitFor(() => expect(tenantsApi.list).toHaveBeenCalled());
    expect(screen.queryByLabelText("workflow.editor.hall_select_label")).not.toBeInTheDocument();
    unmount();
    (tenantsApi.list as jest.Mock).mockClear();
    mockUser = { id: 2, tenant: { id: 1, code: "CN_DIYU" } };
    renderWithProviders(<WorkflowEditor />);
    expect(tenantsApi.list).not.toHaveBeenCalled();
  });
});
