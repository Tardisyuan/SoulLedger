/**
 * Design 第五十七批 S-3 / S-4 / S-6 / S-7:勾魂卡的三步与原地撤销、待发勾魂牒的「超 N 天」、
 * 办转世选了人道才出现的「下一世部洲」、以土地公名义登记死亡的请求与失败那一句。
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { Disposition, Soul } from "@soulledger/core/api";

const mockShowToast = jest.fn();
const mockList = jest.fn();
const mockDue = jest.fn();
const mockIssue = jest.fn();
const mockCancel = jest.fn();
const mockCapture = jest.fn();
const mockHandOver = jest.fn();
const mockTudiList = jest.fn();
const mockRegister = jest.fn();
const mockTudiCreate = jest.fn();
const mockTudiRemove = jest.fn();
const mockCaseGet = jest.fn();
const mockSendOn = jest.fn();
const mockResubmit = jest.fn();

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, zh: "stable", tf: (_k: string, f: string) => f, locale: "zh-Hans", hydrated: true, formatDate: (v: string) => v.slice(0, 10), formatDateTime: (v: string) => v.slice(0, 16).replace("T", " ") }));
jest.mock("@/src/contexts/ToastContext", () => ({ useToast: () => ({ showToast: mockShowToast }) }));
jest.mock("@/src/components/ui/Toast", () => ({
  ...jest.requireActual("@/src/components/ui/Toast"),
  showToast: (...a: unknown[]) => mockShowToast(...a),
}));
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({
    user: { id: 1, username: "judge", role: "JUDGE", tenant: null, permissions: ["reincarnation.reborn", "soul.die", "tudi.register", "capture.read", "capture.issue", "capture.execute"] },
  }),
}));
jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));
jest.mock("@/src/components/plaque/Plaque", () => ({ usePlaque: () => undefined }));
jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  captureWarrantsApi: {
    list: (...a: unknown[]) => mockList(...a),
    due: (...a: unknown[]) => mockDue(...a),
    issue: (...a: unknown[]) => mockIssue(...a),
    cancel: (...a: unknown[]) => mockCancel(...a),
    capture: (...a: unknown[]) => mockCapture(...a),
    handOver: (...a: unknown[]) => mockHandOver(...a),
  },
  tudiGodsApi: {
    list: (...a: unknown[]) => mockTudiList(...a),
    registerDeath: (...a: unknown[]) => mockRegister(...a),
    create: (...a: unknown[]) => mockTudiCreate(...a),
    remove: (...a: unknown[]) => mockTudiRemove(...a),
  },
  cityGodCasesApi: {
    get: (...a: unknown[]) => mockCaseGet(...a),
    sendOn: (...a: unknown[]) => mockSendOn(...a),
    returnCase: jest.fn(),
    transfer: jest.fn(),
    resubmit: (...a: unknown[]) => mockResubmit(...a),
  },
}));

import { CapturePanel, daysOverdue } from "@/src/components/souls/detail/CapturePanel";
import { SoulActionsCard } from "@/src/components/souls/detail/SoulActionsCard";
import { TudiRegisterDeathDialog } from "@/src/components/tudi-gods/TudiRegisterDeathDialog";
import { TudiGodEditor } from "@/src/components/tudi-gods/TudiGodEditor";
import { mayRegisterUnder, tudiForPlace } from "@/src/components/tudi-gods/tudiDisplay";
import { CityGodCaseDrawer } from "@/src/components/city-gods/CityGodCaseDrawer";
import CaptureDuePage from "@/app/judgment/capture-due/page";
import { renderWithProviders, createTestQueryClient } from "./support/render";

const wrap = (node: React.ReactNode) =>
  renderWithProviders(node, { i18n: false });

const SOUL = {
  id: "s1",
  name: "钱谦益",
  civilization: "CHINESE",
  current_state: "ALIVE",
  fated_death_date: { year: 1664, month: 6, day: 17 },
  birth_continent: "NANZHAN",
} as unknown as Soul;

const warrant = (status: string, extra: Record<string, unknown> = {}) => ({
  id: `w-${status}`, soul: "s1", status, escort: "NIUTOU_MAMIAN", city_god: "cg1", city_god_name: "常熟县城隍",
  issued_at: "2026-10-27T22:00:00Z", captured_at: status === "ISSUED" ? null : "2026-10-27T22:10:00Z",
  handed_over_at: status === "HANDED_OVER" ? "2026-10-28T08:00:00Z" : null, judgment: null, cancel_reason: "", ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockList.mockResolvedValue({ data: { results: [], count: 0, next: null, previous: null } });
  mockDue.mockResolvedValue({ data: { count: 0, results: [] } });
});

describe("daysOverdue", () => {
  const now = new Date(2026, 9, 28, 15, 0);
  it("按本地日期数天;当天与将来是 0;认不出的日期是 0", () => {
    expect(daysOverdue("2026-10-26", now)).toBe(2);
    expect(daysOverdue("2026-10-28", now)).toBe(0);
    expect(daysOverdue("2026-11-01", now)).toBe(0);
    expect(daysOverdue("1664-06-17", now)).toBeGreaterThan(100_000);
    expect(daysOverdue("-005-01-01", now)).toBe(0);
  });
});

describe("待发勾魂牒页", () => {
  it("已发牒、已拘到各一栏,名字通到那个灵魂", async () => {
    mockList.mockImplementation(async (p: { status: string }) => ({
      data: { results: [warrant(p.status, { soul: `soul-${p.status}`, soul_name: `灵魂${p.status}` })], count: 1, next: null, previous: null },
    }));
    wrap(<CaptureDuePage />);
    for (const status of ["ISSUED", "CAPTURED"]) {
      const link = await screen.findByRole("link", { name: `灵魂${status}` });
      expect(link).toHaveAttribute("href", `/souls/soul-${status}`);
      expect(screen.getByTestId(`capture-${status.toLowerCase()}`)).toContainElement(link);
    }
  });
});

describe("勾魂卡(S-4)", () => {
  it("阳寿已到:▪ 发勾魂牒 → □ 拘到 → □ 交接城隍;鬼差默认选建议那位并写出规则;发的是那一位", async () => {
    mockDue.mockResolvedValue({ data: { count: 1, results: [{ id: "s1", suggested_escort: "NIUTOU_MAMIAN" }] } });
    mockIssue.mockResolvedValue({ data: {} });
    wrap(<CapturePanel soul={SOUL} canIssue canExecute />);
    expect(await screen.findByTestId("soul-capture-status")).toHaveTextContent("阳寿已到 · 1664-06-17");
    expect(screen.getByTestId("capture-steps")).toHaveTextContent("▪ 发勾魂牒→□ 拘到→□ 交接城隍");
    // 取到建议后下拉按 key 重挂(新的 <select>),所以每次重新取,不握着第一次渲染的那个。
    const escortSelect = () => screen.getByLabelText("鬼差") as HTMLSelectElement;
    await waitFor(() => expect(escortSelect().value).toBe("NIUTOU_MAMIAN"));
    const select = escortSelect();
    expect(select.selectedOptions[0].textContent).toBe("牛头马面 · 按功过建议");
    expect(screen.getByTestId("capture-escort-hint")).toHaveTextContent("功多于过，建议黑白无常；过多于功，建议牛头马面。");
    fireEvent.click(screen.getByRole("button", { name: "发勾魂牒" }));
    await waitFor(() => expect(mockIssue).toHaveBeenCalledWith({ soul: "s1", escort: "NIUTOU_MAMIAN" }));
  });

  it("已拘到:主按钮只有「交接城隍」;「撤销…」原地展开,理由必填,空着不发", async () => {
    mockList.mockResolvedValue({ data: { results: [warrant("CAPTURED")] } });
    mockCancel.mockResolvedValue({ data: {} });
    wrap(<CapturePanel soul={{ ...SOUL, current_state: "ALIVE" } as Soul} canIssue canExecute />);
    expect(await screen.findByRole("button", { name: "交接城隍" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "拘到" })).toBeNull();
    expect(screen.getByTestId("capture-steps")).toHaveTextContent("■ 发勾魂牒→■ 拘到→▪ 交接城隍");
    fireEvent.click(screen.getByRole("button", { name: "撤销…" }));
    expect(screen.getByTestId("capture-cancel-form")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull(); // 不叠弹层
    fireEvent.click(screen.getByRole("button", { name: "撤销勾魂牒" }));
    expect(await screen.findByText("请写明撤销理由")).toBeInTheDocument();
    expect(mockCancel).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/撤销理由/), { target: { value: "查无此人" } });
    fireEvent.click(screen.getByRole("button", { name: "撤销勾魂牒" }));
    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith("w-CAPTURED", "查无此人"));
  });

  it("交接先问一句死于何处,确认了才交;日期对不上的拒绝写成中文", async () => {
    mockList.mockResolvedValue({ data: { results: [warrant("CAPTURED")] } });
    mockHandOver.mockRejectedValue({ response: { status: 400, data: { code: "invalid_death_date" } } });
    wrap(<CapturePanel soul={SOUL} canIssue canExecute />);
    fireEvent.click(await screen.findByRole("button", { name: "交接城隍" }));
    expect(mockHandOver).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("死于何处"), { target: { value: "常熟" } });
    fireEvent.click(screen.getByRole("button", { name: "交接城隍" }));
    await waitFor(() => expect(mockHandOver).toHaveBeenCalledWith("w-CAPTURED", { location: "常熟" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("死亡日期与生年对不上，先更正日期再交接。", "error"));
  });

  it("已交接:三步都过了,一行「日期 交某城隍 · 去初审 →」,链接按这位城隍筛好", async () => {
    mockList.mockResolvedValue({ data: { results: [warrant("HANDED_OVER")] } });
    wrap(<CapturePanel soul={{ ...SOUL, current_state: "JUDGING" } as Soul} canIssue canExecute />);
    const line = await screen.findByTestId("capture-handed");
    expect(line).toHaveTextContent("2026-10-28 交常熟县城隍 · 去初审 →");
    expect(screen.getByRole("link", { name: "去初审 →" })).toHaveAttribute("href", "/city-god-cases?city_god=cg1");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("两个码分开(2026-10-29 从 soul.die 拆出):capture.execute 管拘到 / 交接,capture.issue 管发牒 / 撤销", async () => {
    mockList.mockResolvedValue({ data: { results: [warrant("ISSUED")] } });
    const { unmount } = wrap(<CapturePanel soul={{ ...SOUL, current_state: "ALIVE" } as Soul} canIssue={false} canExecute />);
    expect(await screen.findByRole("button", { name: "拘到" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "撤销…" })).toBeNull();
    unmount();
    wrap(<CapturePanel soul={{ ...SOUL, current_state: "ALIVE" } as Soul} canIssue canExecute={false} />);
    expect(await screen.findByRole("button", { name: "撤销…" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "拘到" })).toBeNull();
  });

  it("已撤销:灰字一行理由;阳寿已到就能重新发牒", async () => {
    mockList.mockResolvedValue({ data: { results: [warrant("CANCELLED", { cancel_reason: "查无此人" })] } });
    wrap(<CapturePanel soul={SOUL} canIssue canExecute />);
    expect(await screen.findByTestId("capture-cancelled")).toHaveTextContent("已撤销 · 查无此人");
    expect(await screen.findByRole("button", { name: "发勾魂牒" })).toBeInTheDocument();
  });
});

describe("下一世部洲(S-3)", () => {
  // The rebirth form lives on REINCARNATING since F-REB-01 (2026-11-12): DISPOSED has no rebirth button any more.
  const disp = [{ id: "d1", is_executed: true, realm_name: "人间" } as unknown as Disposition];
  const card = (rebirthForm: "HUMAN" | "ANIMAL", soul: Partial<Soul> = {}, onChange = jest.fn()) =>
    wrap(
      <SoulActionsCard
        soul={{ ...SOUL, current_state: "REINCARNATING", ...soul } as Soul}
        loading={false}
        actionLoading=""
        dispositions={disp}
        reincarnations={[]}
        rebirthForm={rebirthForm}
        nextContinent=""
        onNextContinentChange={onChange}
        onRebirthFormChange={jest.fn()}
        onDie={jest.fn()}
        onStartJudgment={jest.fn()}
        onReincarnate={jest.fn()}
      />
    );

  it("人道才出现,选填,默认「本世部洲 · 同本世」;选别的洲交给页面", () => {
    const onChange = jest.fn();
    card("HUMAN", {}, onChange);
    const select = screen.getByLabelText(/下一世部洲 · 选填/) as HTMLSelectElement;
    expect(select.selectedOptions[0].textContent).toBe("南瞻部洲 · 同本世");
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["", "DONGSHENG", "XINIU", "BEIJULU"]);
    expect(screen.getByText("不选就沿用本世的部洲。")).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "BEIJULU" } });
    expect(onChange).toHaveBeenCalledWith("BEIJULU");
  });

  it("本世部洲未登记写「不指定」;别的道不出现", () => {
    card("HUMAN", { birth_continent: "" } as Partial<Soul>);
    expect((screen.getByLabelText(/下一世部洲/) as HTMLSelectElement).selectedOptions[0].textContent).toBe("不指定");
  });

  it("畜生道没有这一项", () => {
    card("ANIMAL");
    expect(screen.queryByLabelText(/下一世部洲/)).toBeNull();
  });
});

describe("地府阳寿未到不画「标记死亡」(用户 2026-10-29)", () => {
  const nextYear = new Date().getFullYear() + 1;
  const alive = (soul: Record<string, unknown>) =>
    wrap(
      <SoulActionsCard
        soul={{ ...SOUL, current_state: "ALIVE", ...soul } as Soul}
        loading={false}
        actionLoading=""
        dispositions={[]}
        reincarnations={[]}
        rebirthForm={null}
        onRebirthFormChange={jest.fn()}
        onDie={jest.fn()}
        onStartJudgment={jest.fn()}
        onReincarnate={jest.fn()}
      />
    );
  const markDead = () => screen.queryByRole("button", { name: "标记死亡 → 开始审判" });

  it("地府、阳寿未到:没有按钮", () => {
    alive({ fated_death_date: { year: nextYear, month: 1, day: 1 } });
    expect(markDead()).toBeNull();
    expect(screen.getByTestId("soul-lifespan-not-yet")).toHaveTextContent(`阳寿到 ${nextYear}-01-01，未到之前不登记死亡。`);
  });

  it.each([
    ["地府、阳寿已到", {}],
    ["没登记阳寿的地府灵魂", { fated_death_date: null }],
    ["只登记了年份", { fated_death_date: { year: nextYear, month: null, day: null } }],
    ["别的文明,阳寿未到", { civilization: "EUROPEAN", fated_death_date: { year: nextYear, month: 1, day: 1 } }],
  ])("%s:照旧有按钮", (_label, over) => {
    alive(over);
    expect(markDead()).toBeInTheDocument();
    expect(screen.queryByTestId("soul-lifespan-not-yet")).toBeNull();
  });
});

describe("以土地公名义登记死亡(S-6)", () => {
  // 登记的人(id 1)是虞山土地名下的官员,不是尚湖土地的,也不持 tudi.manage。
  const TUDI = { id: "t1", name: "虞山土地", city_god: "cg1", city_god_name: "常熟县城隍", regions: [], officers: [{ id: 1, name: "judge" }] };
  const OTHER = { id: "t2", name: "尚湖土地", city_god: "cg1", city_god_name: "常熟县城隍", regions: [], officers: [{ id: 9, name: "别人" }] };

  it("从灵魂详情来:选土地公,标题下写土地公 · 上级城隍,发的是一条带幂等键的登记;「土地公所报」进 cause_of_death", async () => {
    mockTudiList.mockResolvedValue({ data: { results: [TUDI, OTHER] } });
    mockRegister.mockResolvedValue({ data: { status: "PROCESSED", error_code: "" } });
    const onClose = jest.fn();
    wrap(<TudiRegisterDeathDialog soul={{ id: "s1", name: "钱谦益" }} onClose={onClose} />);
    await screen.findByRole("option", { name: "虞山土地" });
    // 不是名下官员、又不持 tudi.manage:那位土地公不列(选了也是 403 not_tudi_officer)
    expect(screen.queryByRole("option", { name: "尚湖土地" })).toBeNull();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "t1" } });
    expect(screen.getByTestId("tudi-register-subtitle")).toHaveTextContent("虞山土地 · 常熟县城隍");
    expect(screen.getByText("登记后发给常熟县城隍初审。")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/死亡日期/), { target: { value: "1664-06-17" } });
    fireEvent.change(screen.getByLabelText(/死于何处/), { target: { value: "常熟 · 虞山" } });
    fireEvent.change(screen.getByLabelText(/土地公所报/), { target: { value: "病故于虞山" } });
    fireEvent.click(screen.getByTestId("tudi-register-submit"));
    await waitFor(() => expect(mockRegister).toHaveBeenCalled());
    const [id, body] = mockRegister.mock.calls[0];
    expect(id).toBe("t1");
    expect(body).toMatchObject({ soul_lookup: { soul_id: "s1" }, death_date: "1664-06-17", death_location: "常熟 · 虞山", cause_of_death: "病故于虞山" });
    expect(typeof body.idempotency_key).toBe("string");
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockShowToast).toHaveBeenCalledWith("已登记钱谦益的死亡", "success");
  });

  it("灵魂有出身地:默认选管那里的土地公;改选了就用改的", async () => {
    const other = { ...TUDI, id: "t3", name: "金陵土地", regions: ["金陵"] };
    mockTudiList.mockResolvedValue({ data: { results: [{ ...TUDI, regions: ["虞山"] }, other] } });
    wrap(<TudiRegisterDeathDialog soul={{ id: "s1", name: "钱谦益", origin_location: "江南金陵" }} onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getByRole("combobox")).toHaveValue("t3"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "t1" } });
    expect(screen.getByRole("combobox")).toHaveValue("t1");
  });

  it("回来的登记是 FAILED:弹层不关,写出那个码的中文,不写码", async () => {
    mockRegister.mockRejectedValue({ response: { status: 400, data: { status: 400, code: "SOUL_NOT_ALIVE", registration: { id: "r1", status: "FAILED", error_code: "SOUL_NOT_ALIVE" } } } });
    const onClose = jest.fn();
    wrap(<TudiRegisterDeathDialog soul={{ id: "s1", name: "钱谦益" }} tudi={TUDI as never} onClose={onClose} />);
    fireEvent.click(screen.getByTestId("tudi-register-submit"));
    const refusal = await screen.findByTestId("tudi-register-refusal");
    expect(refusal).toHaveTextContent("没有登记成功：灵魂已不在阳世");
    expect(refusal).not.toHaveTextContent("SOUL_NOT_ALIVE");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("管辖地外:写出那句拒绝;弹层里先写着他管哪几处", async () => {
    mockRegister.mockRejectedValue({ response: { status: 409, data: { status: 409, code: "tudi_outside_jurisdiction" } } });
    wrap(<TudiRegisterDeathDialog soul={{ id: "s1", name: "钱谦益" }} tudi={{ ...TUDI, regions: ["虞山", "尚湖"] } as never} onClose={jest.fn()} />);
    expect(screen.getByTestId("tudi-register-scope")).toHaveTextContent("虞山、尚湖");
    fireEvent.click(screen.getByTestId("tudi-register-submit"));
    expect(await screen.findByTestId("tudi-register-refusal")).toHaveTextContent("都不在这位土地公的管辖地内");
  });

  it("同一把幂等键再发被 409(已有那条):按那条登记收尾,当成功,不写拒绝", async () => {
    mockRegister.mockRejectedValue({ response: { status: 409, data: { status: 409, code: "registration_exists", registration: { id: "r1", status: "PROCESSED", error_code: "" } } } });
    const onClose = jest.fn();
    wrap(<TudiRegisterDeathDialog soul={{ id: "s1", name: "钱谦益" }} tudi={TUDI as never} onClose={onClose} />);
    fireEvent.click(screen.getByTestId("tudi-register-submit"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockShowToast).toHaveBeenCalledWith("已登记钱谦益的死亡", "success");
    expect(screen.queryByTestId("tudi-register-refusal")).toBeNull();
  });

  it("别的 409 / 403(不是一条登记):照旧写拒绝,不关弹层", async () => {
    mockRegister.mockRejectedValue({ response: { status: 403, data: { code: "not_tudi_officer" } } });
    const onClose = jest.fn();
    wrap(<TudiRegisterDeathDialog soul={{ id: "s1", name: "钱谦益" }} tudi={TUDI as never} onClose={onClose} />);
    fireEvent.click(screen.getByTestId("tudi-register-submit"));
    expect(await screen.findByTestId("tudi-register-refusal")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("土地公编辑:管辖地", () => {
  it("失焦不加标签,没回车的字保存时照样算上;下面写着怎么加", async () => {
    mockTudiCreate.mockResolvedValue({ data: {} });
    wrap(<TudiGodEditor god={null} onClose={jest.fn()} />);
    fireEvent.change(screen.getByLabelText(/^土地公/), { target: { value: "虞山土地" } });
    const input = screen.getByTestId("tudi-god-region-input");
    fireEvent.change(input, { target: { value: "虞山、尚湖" } });
    fireEvent.blur(input);
    expect(document.querySelectorAll("[data-region-tag]")).toHaveLength(0);
    expect(screen.getByText(/回车加入/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("tudi-god-save"));
    await waitFor(() => expect(mockTudiCreate).toHaveBeenCalledWith(expect.objectContaining({ regions: ["虞山", "尚湖"] })));
  });
});

describe("mayRegisterUnder(土地公登记入口的规则,同 tudi_views.register_death)", () => {
  const god = { officers: [{ id: 1 }] };
  it("名下官员能,别人不能;持 tudi.manage 的谁都能", () => {
    expect(mayRegisterUnder(god, 1, false)).toBe(true);
    expect(mayRegisterUnder(god, 2, false)).toBe(false);
    expect(mayRegisterUnder(god, undefined, false)).toBe(false);
    expect(mayRegisterUnder(god, 2, true)).toBe(true);
  });
});

describe("tudiForPlace(同后端 city_gods._best)", () => {
  const gods = [{ id: "a", regions: ["江南"] }, { id: "b", regions: ["陵"] }, { id: "c", regions: ["金陵"] }];
  it("取结束得最靠后的,再取更长的;都不命中没有", () => {
    expect(tudiForPlace(gods, "江南金陵")?.id).toBe("c");
    expect(tudiForPlace(gods, "江南")?.id).toBe("a");
    expect(tudiForPlace(gods, "长安")).toBeUndefined();
    expect(tudiForPlace(gods, null)).toBeUndefined();
  });
});

describe("删土地公", () => {
  it("要写理由,空着不发,写了就带上", async () => {
    mockTudiRemove.mockResolvedValue({});
    const god = { id: "t1", name: "钱塘土地", regions: ["钱塘"], city_god: null, officers: [] } as unknown as React.ComponentProps<typeof TudiGodEditor>["god"];
    wrap(<TudiGodEditor god={god} onClose={jest.fn()} />);
    fireEvent.click(await screen.findByTestId("tudi-god-delete"));
    fireEvent.click(await screen.findByTestId("tudi-god-delete-confirm"));
    expect(await screen.findByText("请写明理由")).toBeInTheDocument();
    expect(mockTudiRemove).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/记入审计日志/), { target: { value: " 撤庙 " } });
    fireEvent.click(screen.getByTestId("tudi-god-delete-confirm"));
    await waitFor(() => expect(mockTudiRemove).toHaveBeenCalledWith("t1", "撤庙"));
  });
});

describe("缓存:勾魂与城隍初审的动作让别的键族也失效(客户端审查 2026-10-29 #19)", () => {
  it("勾魂卡的动作(这里是撤销):灵魂、审判之外,城隍初审的键族也失效", async () => {
    mockList.mockResolvedValue({ data: { results: [warrant("CAPTURED")] } });
    mockCancel.mockResolvedValue({ data: {} });
    const qc = createTestQueryClient();
    const spy = jest.spyOn(qc, "invalidateQueries");
    renderWithProviders(<CapturePanel soul={SOUL} canIssue canExecute />, { client: qc, i18n: false });
    fireEvent.click(await screen.findByRole("button", { name: "撤销…" }));
    fireEvent.change(screen.getByLabelText(/撤销理由/), { target: { value: "查无此人" } });
    fireEvent.click(screen.getByRole("button", { name: "撤销勾魂牒" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ["city-gods"] }));
    expect(spy).toHaveBeenCalledWith({ queryKey: ["souls"] });
  });

  it("城隍解送:城隍、审判、灵魂三族都失效", async () => {
    mockCaseGet.mockResolvedValue({
      data: {
        id: "j1", case_number: "J-1", city_god: "cg1", city_god_name: "常熟县城隍", city_god_status: "PENDING", can_act: true,
        city_god_note: "", created_at: "2026-10-29T00:00:00Z", matched_region: null, origin_location: "", registered_via: "",
        returned_at: null, sent_on_at: null, soul_name: "钱谦益", soul_birth_year: null, soul_death_year: null, soul_fated_death_year: null,
      },
    });
    mockSendOn.mockResolvedValue({ data: {} });
    const qc = createTestQueryClient();
    const spy = jest.spyOn(qc, "invalidateQueries");
    renderWithProviders(<CityGodCaseDrawer caseId="j1" gods={[]} canManage={false} onClose={jest.fn()} />, { client: qc, i18n: false });
    fireEvent.click(await screen.findByTestId("city-god-send-on"));
    fireEvent.click(screen.getByTestId("city-god-case-confirm"));
    await waitFor(() => expect(mockSendOn).toHaveBeenCalledWith("j1", ""));
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ["souls"] }));
    expect(spy).toHaveBeenCalledWith({ queryKey: ["city-gods"] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["judgments"] });
  });
});

describe("退回的案子:已补正", () => {
  const returned = (over = {}) => ({
    data: {
      id: "j1", case_number: "J-1", city_god: "cg1", city_god_name: "常熟县城隍", city_god_status: "RETURNED", can_act: false,
      city_god_note: "缺籍贯", created_at: "2026-10-29T00:00:00Z", matched_region: null, origin_location: "", registered_via: "",
      returned_at: "2026-10-30T00:00:00Z", sent_on_at: null, soul: "s-9", soul_name: "钱谦益", soul_birth_year: null, soul_death_year: null,
      soul_fated_death_year: null, ...over,
    },
  });
  const open = (canManage: boolean) => wrap(<CityGodCaseDrawer caseId="j1" gods={[]} canManage={canManage} onClose={jest.fn()} />);

  it("持 city_god.manage 的能送回待初审;灵魂名链到灵魂详情", async () => {
    mockCaseGet.mockResolvedValue(returned());
    mockResubmit.mockResolvedValue({ data: {} });
    open(true);
    expect(await screen.findByRole("link", { name: "钱谦益" })).toHaveAttribute("href", "/souls/s-9");
    fireEvent.click(screen.getByTestId("city-god-resubmit"));
    await waitFor(() => expect(mockResubmit).toHaveBeenCalledWith("j1"));
  });

  it("名下官员没有这个键;没退回的案子也没有", async () => {
    mockCaseGet.mockResolvedValue(returned({ can_act: true }));
    const a = open(false);
    expect(await screen.findByText(/等管理员补好送回/)).toBeInTheDocument();
    expect(screen.queryByTestId("city-god-send-on")).toBeNull();
    expect(screen.queryByTestId("city-god-resubmit")).toBeNull();
    a.unmount();
    mockCaseGet.mockResolvedValue(returned({ city_god_status: "PENDING", returned_at: null }));
    open(true);
    expect(await screen.findByTestId("city-god-return")).toBeInTheDocument();
    expect(screen.queryByTestId("city-god-resubmit")).toBeNull();
  });
});
