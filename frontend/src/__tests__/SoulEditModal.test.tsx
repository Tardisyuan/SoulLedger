/**
 * SoulEditModal: it edits the register, not the state. States move by actions, so the form has no state
 * control and sends none; a SETTLED soul must still be editable (its state once failed validation here).
 */
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { SoulEditModal } from "@/src/components/souls/SoulEditModal";
import type { Soul } from "@soulledger/core/api";

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock());

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());
let mockUser: unknown = null;
jest.mock("@/src/contexts/TenantContext", () => require("./support/mocks").tenantMock({ user: () => mockUser }));

const mockMutate = jest.fn();
jest.mock("@soulledger/core/hooks/useSouls", () => ({
  useUpdateSoul: () => ({ mutate: mockMutate, isPending: false }),
}));

const settledSoul: Soul = {
  id: "soul-1",
  name: "Ammit's Ward",
  civilization: "EGYPTIAN",
  current_state: "SETTLED",
  birth_date: null,
  death_date: null,
  origin_location: "Duat",
  description: "",
  merit_score: 0,
  demerit_score: 0,
  date_problems: [],
};

const aliveSoul: Soul = { ...settledSoul, id: "soul-2", current_state: "ALIVE" };

describe("SoulEditModal", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([["SETTLED", settledSoul], ["ALIVE", aliveSoul]])("offers no state control on a %s soul: states move by actions", (_state, soul) => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={soul} onUpdated={jest.fn()} />);
    expect(screen.getByDisplayValue("Ammit's Ward")).toBeInTheDocument();
    expect(screen.queryByLabelText(/souls\.form\.state_label/)).toBeNull();
    expect(screen.queryByRole("option", { name: "souls.states.LOST" })).toBeNull();
  });

  it("submits a name change on a SETTLED soul without failing validation, and sends no current_state", async () => {
    render(
      <SoulEditModal isOpen={true} onClose={jest.fn()} soul={settledSoul} onUpdated={jest.fn()} />
    );

    fireEvent.change(screen.getByLabelText("souls.form.name_label"), {
      target: { value: "Renamed Ward" },
    });
    fireEvent.click(screen.getByText("common.save"));

    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    const [{ id, data }] = mockMutate.mock.calls[0];
    expect(id).toBe("soul-1");
    expect(data.name).toBe("Renamed Ward");
    // Round-trips the existing state rather than sending undefined or ALIVE.
    expect(data).not.toHaveProperty("current_state");
  });
});

describe("SoulEditModal · 阳寿 (第五十一批 F-1)", () => {
  beforeEach(() => jest.clearAllMocks());

  const diyuSoul: Soul = {
    ...aliveSoul,
    id: "soul-3",
    civilization: "CHINESE",
    current_state: "JUDGING",
    birth_date: { year: 1472, month: 10, day: 31 },
    death_date: { year: 1529, month: 1, day: 9 },
    fated_death_date: null,
  };
  const fatedBox = () => screen.getByLabelText("souls.fated_death_date · hall_settings.visit.optional");

  it("地府: the fated date sits in the life-dates row, with its explanation", () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={diyuSoul} onUpdated={jest.fn()} />);
    expect(fatedBox()).toHaveAttribute("type", "date");
    expect(screen.getByText("souls.fated_death_help")).toBeInTheDocument();
  });

  it("other civilizations: neither the field nor its explanation, and nothing is sent", async () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={aliveSoul} onUpdated={jest.fn()} />);
    expect(screen.queryByLabelText(/souls\.fated_death_date/)).toBeNull();
    expect(screen.queryByText("souls.fated_death_help")).toBeNull();
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data).not.toHaveProperty("fated_death_date");
  });

  it("death before the fated date: the preview line appears before saving; on or after it, it does not", () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={diyuSoul} onUpdated={jest.fn()} />);
    expect(screen.queryByTestId("fated-death-preview")).toBeNull();
    fireEvent.change(fatedBox(), { target: { value: "1531-06-18" } });
    expect(screen.getByTestId("fated-death-preview")).toHaveTextContent("souls.fated_death_preview");
    fireEvent.change(fatedBox(), { target: { value: "1529-01-09" } });
    expect(screen.queryByTestId("fated-death-preview")).toBeNull();
  });

  it("the death date is read-only once a case has opened, with the reason; until then it can be corrected", () => {
    const death = () => screen.getByLabelText(/^souls\.death/);
    const show = (soul: Soul) => render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={soul} onUpdated={jest.fn()} />);
    const dead = show({ ...diyuSoul, death_date_locked: true });
    expect(death()).toBeDisabled();
    expect(screen.getByText("souls.form.death_date_fixed")).toBeInTheDocument();
    dead.unmount();
    for (const soul of [diyuSoul, { ...diyuSoul, death_date: null }, { ...diyuSoul, current_state: "ALIVE" as const }]) {
      const view = show(soul);
      expect(death()).toBeEnabled();
      expect(screen.queryByText("souls.form.death_date_fixed")).toBeNull();
      view.unmount();
    }
  });

  it("sends the fated date only when it changed, and an untouched death date not at all", async () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={diyuSoul} onUpdated={jest.fn()} />);
    fireEvent.change(fatedBox(), { target: { value: "1531-06-18" } });
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    const { data } = mockMutate.mock.calls[0][0];
    expect(data.fated_death_date).toBe("1531-06-18");
    expect(data).not.toHaveProperty("death_date");
  });
});

describe("SoulEditModal · 入殿前情形 (review P2-9)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("埃及: the passage is picked and sent; blank is a proper burial", async () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={aliveSoul} onUpdated={jest.fn()} />);
    const box = screen.getByLabelText("souls.duat_passage.label") as HTMLSelectElement;
    expect(box.value).toBe("");
    expect(screen.getByText("souls.duat_passage.help")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "NAMELESS" } });
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data.duat_passage).toBe("NAMELESS");
  });

  it("early death is offered only to a holder of judgment.assign, and stays listed where it is already set", () => {
    const option = () => screen.queryByRole("option", { name: "souls.duat_passage.EARLY_DEATH" });
    mockUser = { role: "CLERK", permissions: ["soul.update"], tenant: { code: "EG_DUAT" } };
    const a = render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={aliveSoul} onUpdated={jest.fn()} />);
    expect(option()).toBeNull();
    a.unmount();
    const b = render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={{ ...aliveSoul, duat_passage: "EARLY_DEATH" }} onUpdated={jest.fn()} />);
    expect(option()).toBeInTheDocument();
    b.unmount();
    mockUser = { role: "LEAD", permissions: ["judgment.assign"], tenant: { code: "EG_DUAT" } };
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={aliveSoul} onUpdated={jest.fn()} />);
    expect(option()).toBeInTheDocument();
    mockUser = null;
  });

  it("other civilizations: no field, nothing sent", async () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={{ ...aliveSoul, civilization: "GREEK" }} onUpdated={jest.fn()} />);
    expect(screen.queryByLabelText("souls.duat_passage.label")).toBeNull();
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data).not.toHaveProperty("duat_passage");
  });
});

describe("SoulEditModal · 受洗与否认灵魂不灭 (review E-2)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("欧洲: both facts are picked and sent; an untouched denial is not", async () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={{ ...aliveSoul, civilization: "EUROPEAN" }} onUpdated={jest.fn()} />);
    const baptism = screen.getByLabelText("souls.baptism.label") as HTMLSelectElement;
    const denied = screen.getByLabelText("souls.denied_immortality.label") as HTMLSelectElement;
    expect([baptism.value, denied.value]).toEqual(["UNRECORDED", "UNRECORDED"]);
    fireEvent.change(baptism, { target: { value: "UNBAPTISED" } });
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data).toEqual({ name: "Ammit's Ward", baptism: "UNBAPTISED" });

    fireEvent.change(denied, { target: { value: "YES" } });
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(2));
    expect(mockMutate.mock.calls[1][0].data.denied_immortality).toBe(true);
  });

  it("欧洲: the repentance is asked only beside a recorded denial, and sent once picked", async () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={{ ...aliveSoul, civilization: "EUROPEAN" }} onUpdated={jest.fn()} />);
    expect(screen.queryByLabelText("souls.denial_repented.label")).toBeNull();
    fireEvent.change(screen.getByLabelText("souls.denied_immortality.label"), { target: { value: "YES" } });
    fireEvent.change(screen.getByLabelText("souls.denial_repented.label"), { target: { value: "YES" } });
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data).toMatchObject({ denied_immortality: true, denial_repented: true });
  });

  it("other civilizations: no fields, nothing sent", async () => {
    render(<SoulEditModal isOpen={true} onClose={jest.fn()} soul={aliveSoul} onUpdated={jest.fn()} />);
    expect(screen.queryByLabelText("souls.baptism.label")).toBeNull();
    expect(screen.queryByLabelText("souls.denied_immortality.label")).toBeNull();
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data).not.toHaveProperty("baptism");
    expect(mockMutate.mock.calls[0][0].data).not.toHaveProperty("denied_immortality");
  });
});

describe("SoulEditModal · only what the operator changed is sent", () => {
  beforeEach(() => jest.clearAllMocks());

  const european: Soul = { ...aliveSoul, civilization: "EUROPEAN", denied_immortality: null };
  const form = (soul: Soul) => <SoulEditModal isOpen={true} onClose={jest.fn()} soul={soul} onUpdated={jest.fn()} />;

  it("a heresy ruling that lands while the form is open is not undone by saving another field", async () => {
    const view = render(form(european));
    view.rerender(form({ ...european, denied_immortality: true }));
    fireEvent.change(screen.getByLabelText("souls.form.name_label"), { target: { value: "Farinata" } });
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data).toEqual({ name: "Farinata" });
  });

  it("a birth date of which only the year is known shows blank and is not cleared", async () => {
    render(form({ ...european, birth_date: { year: 1212, month: null, day: null } }));
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data).toEqual({ name: "Ammit's Ward" });
  });

  it("a recorded place can still be cleared", async () => {
    render(form(european));
    fireEvent.change(screen.getByDisplayValue("Duat"), { target: { value: "" } });
    fireEvent.click(screen.getByText("common.save"));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0].data).toEqual({ name: "Ammit's Ward", origin_location: "" });
  });
});
