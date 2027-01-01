/**
 * 灵魂详情 (Design batch 39, O-15): a three-line header, then five tabs 身份 · 审判 · 功过 · 去向 · 事件 that stick
 * under the header on scroll, then the read-only footer. Everything here only reads.
 *
 * Tabs follow permission CODES (`soulTabs`); a tab is loaded the first time it is opened and stays mounted after,
 * so going back to it keeps its 「加载更多」 state. A tab that fails says so inside itself, with 重试; the header and
 * the other tabs are untouched. Only the soul itself failing is the whole-page `state.error_*`.
 */
import { verdictNamespace } from "@soulledger/core/domain/verdictNames";
import { captureWarrantsApi } from "@soulledger/core/api/dispatch";
import { dispositionApi, type Disposition } from "@soulledger/core/api/disposition";
import { eventsApi, type SoulEvent } from "@soulledger/core/api/events";
import { judgmentApi, type Judgment } from "@soulledger/core/api/judgment";
import { reincarnationApi, type Reincarnation } from "@soulledger/core/api/reincarnation";
import { sentencePlansApi } from "@soulledger/core/api/sentence-plans";
import { soulsApi, type Soul } from "@soulledger/core/api/souls";
import { courtLabel } from "@soulledger/core/domain/courts";
import { originRegionLabel } from "@soulledger/core/domain/originRegion";
import { diyuStationOrdinal } from "@soulledger/core/domain/diyuStations";
import { civKey, nodeStateNamespace, termYearsKey } from "@soulledger/core/domain/sentenceNodeStates";
import { thisLifeLabel } from "@soulledger/core/domain/lifeLabel";
import { balanceApplies } from "@soulledger/core/domain/karmicBalance";
import { formatSoulCode } from "@soulledger/core/domain/soulCode";
import { latestLostEvent, lostSinceLabel } from "@soulledger/core/domain/lost";
import { formatHistoricalDate, type HistoricalDate } from "@soulledger/core/domain/dates";
import type { Locale } from "@soulledger/core/config/locale";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ScrollView, View } from "react-native";

import { DeedMark, civOf } from "../dossierSeal";
import { formatWhen } from "../format";
import { ActionButton, LoadingRows, RefreshFailed, Row, StateView, detailStateOf } from "../kit";
import { MoreRow, useMoreRows, type Page } from "../paged";
import { noteOpened } from "../recentOpened";
import { remembered } from "../remembered";
import { hallLabel } from "../rules";
import { useSession } from "../session";
import { GUTTER, Notice, OneLine, SectionLabel, Txt, family, radius, space, useI18n, useRemote, useTheme, Press, typeScale } from "../shared";
import { SOUL_PAGE, dedicationState, deedScore, eventDetail, karmaView, planStops, signed, soulTabs, type SoulTab } from "../soulView";
import { ServingFact } from "./servingFact";

/** The header and the tabs, opened again within a minute, are not asked again (remembered.ts: gone after any write). */
const lately = <T,>(key: string, fetcher: () => Promise<T>) => remembered(`soul:${key}`, 60_000, fetcher);

const NO_PERMISSIONS: string[] = [];

function usePermissionCodes(): readonly string[] {
  const { state } = useSession();
  return state.status === "signedIn" ? (state.user.permissions ?? NO_PERMISSIONS) : NO_PERMISSIONS;
}

/** A historical date in core's words (「前44年3月15日」); it was `[year, month, day].join("-")`, so 44 BC read `-44-3-15`. */
export function dateText(d: HistoricalDate | null | undefined, locale: Locale): string {
  return formatHistoricalDate(d, locale) ?? "—";
}

/**
 * A soul's name that opens this screen (待办详情、审判详情). Underlined with ›, at least 44 high; the code beside
 * it is never part of the link.
 */
export function SoulLink({ name, onOpen, variant = "bodyLg", testID }: { name: string; onOpen: () => void; variant?: "bodyLg" | "title" | "body"; testID?: string }) {
  const { t } = useI18n();
  return (
    <Press
      testID={testID}
      accessibilityRole="link"
      accessibilityLabel={t("officer_app.soul.open_label", { name })}
      onPress={onOpen}
      style={{ minHeight: 44, justifyContent: "center", alignSelf: "flex-start" }}
    >
      <Txt variant={variant}>
        <Txt variant={variant} style={{ textDecorationLine: "underline" }}>
          {name}
        </Txt>
        {" ›"}
      </Txt>
    </Press>
  );
}

export function SoulDetail({ id, onOpenJudgment, footer }: { id: string; onOpenJudgment: (id: string) => void; footer: ReactNode }) {
  const { t } = useI18n();
  const theme = useTheme();
  const permissions = usePermissionCodes();
  // The code is the soul's own identifier, not account data (Design 第四十批 第四节 4): `SoulSerializer` carries it
  // for every reader, so a judge without `soul_account.read` sees it too. A soul never given an account has none.
  const load = useCallback(async (): Promise<{ soul: Soul; code: string | null }> => {
    const soul = await lately(`${id}:head`, () => soulsApi.get(id).then((r) => r.data));
    return { soul, code: soul.soul_code ?? null };
  }, [id]);
  const { data, error, reload } = useRemote(load);
  const tabs = soulTabs(permissions);
  // 查询's 「最近打开」 (D2): every soul opened, from any list or link, once it has loaded.
  const soulName = data?.soul.name;
  useEffect(() => {
    if (soulName) noteOpened({ type: "soul", id, title: soulName });
  }, [id, soulName]);
  const [tab, setTab] = useState<SoulTab>("identity");
  const [opened, setOpened] = useState<SoulTab[]>(["identity"]);
  const view = detailStateOf({ data, error });
  if (view || !data) return <StateView state={view ?? "loading"} onRetry={reload} error={error} />;
  const { soul, code } = data;
  const pick = (next: SoulTab) => {
    setTab(next);
    setOpened((o) => (o.includes(next) ? o : [...o, next]));
  };
  return (
    <View testID="soul-detail" style={{ flex: 1 }}>
      <ScrollView stickyHeaderIndices={[1]} contentContainerStyle={{ paddingBottom: space[5] }}>
        <View>
          <RefreshFailed data={data} error={error} onRetry={reload} />
          <SoulHeader soul={soul} code={code} />
          {soul.current_state === "LOST" ? <LostBanner soulId={id} /> : null}
        </View>
        {/* The sticky wrapper is ScrollView's own (a column); the row lives one level down, or iOS stacks the tabs. */}
        <View style={{ backgroundColor: theme.s1 }}>
        <View testID="soul-tabs" accessibilityRole="tablist" style={{ minHeight: 44, flexDirection: "row", borderBottomWidth: 1, borderBottomColor: theme.hair, backgroundColor: theme.s1 }}>
          {tabs.map((k) => (
            <Press
              key={k}
              testID={`soul-tab-${k}`}
              accessibilityRole="tab"
              accessibilityState={{ selected: k === tab }}
              onPress={() => pick(k)}
              style={{ flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center", borderBottomWidth: 2, borderBottomColor: k === tab ? theme.ink : "transparent" }}
            >
              <Txt variant="body" tone={k === tab ? "ink" : "muted"} style={k === tab ? { fontFamily: family.ui[600] } : undefined}>
                {t(`officer_app.soul.tabs.${k}`)}
              </Txt>
            </Press>
          ))}
        </View>
        </View>
        <View>
          {tabs
            .filter((k) => opened.includes(k))
            .map((k) => (
              <View key={k} testID={`soul-panel-${k}`} style={k === tab ? undefined : { display: "none" }}>
                {k === "identity" ? <IdentityTab soul={soul} /> : null}
                {k === "judgments" ? <JudgmentsTab soul={soul} onOpen={onOpenJudgment} /> : null}
                {k === "karma" ? <KarmaTab soul={soul} /> : null}
                {k === "fate" ? <FateTab soulId={id} dispositions={permissions.includes("disposition.read")} reincarnations={permissions.includes("reincarnation.read")} /> : null}
                {k === "events" ? <EventsTab soulId={id} civilization={soul.civilization} /> : null}
              </View>
            ))}
        </View>
      </ScrollView>
      <View style={{ padding: space[4], gap: space[2], borderTopWidth: 1, borderTopColor: theme.hair, backgroundColor: theme.s1 }}>
        <Txt variant="caption" tone="muted">{t("officer_app.search.read_only")}</Txt>
        {footer}
      </View>
    </View>
  );
}

function Pill({ children, strong, testID }: { children: string; strong?: boolean; testID?: string }) {
  const theme = useTheme();
  return (
    <View testID={testID} style={{ minHeight: 26, paddingHorizontal: space[3], justifyContent: "center", borderWidth: 1, borderRadius: radius.control, borderColor: strong ? theme.ink : theme.inkSubtle }}>
      <Txt variant="caption" style={strong ? { fontFamily: family.ui[500] } : undefined}>{children}</Txt>
    </View>
  );
}

/** Monogram + name, code · civilization · life; the state pill (and 暂居); merit / demerit (/ balance, 地府 only); 已归档 dims it all. */
function SoulHeader({ soul, code }: { soul: Soul; code: string | null }) {
  const { t, enumLabel } = useI18n();
  const theme = useTheme();
  const archived = !!soul.is_archived;
  const tone = archived ? "muted" : "ink";
  const civ = enumLabel("souls.civilizations", soul.civilization);
  const meta = [code ? formatSoulCode(code) : null, civ.state === "known" ? civ.label : soul.civilization, thisLifeLabel(t, soul.civilization, (soul.life_index ?? 0) + 1) ?? t("souls.detail.generation", { n: String((soul.life_index ?? 0) + 1) })];
  const state = enumLabel("souls.states", soul.current_state);
  const figures: [string, number | undefined][] = [
    [t(civKey(t, "souls.detail.merit", soul.civilization)), soul.merit_score],
    [t(civKey(t, "souls.detail.demerit", soul.civilization)), soul.demerit_score == null ? undefined : -Math.abs(soul.demerit_score)],
  ];
  // 余额只在网页也画它的地方画(`balanceApplies`:地府);埃及只有羽侧 / 心侧(用户 2026-11-08)。
  if (balanceApplies(soul.civilization)) figures.push([t("souls.detail.balance"), soul.karmic_balance]);
  return (
    <View style={{ backgroundColor: theme.s1 }}>
      <View testID="soul-header" style={{ padding: GUTTER, gap: space[4] }}>
        <View style={{ flexDirection: "row", gap: space[3], alignItems: "center" }}>
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={{ width: 52, height: 52, borderWidth: 1, borderRadius: radius.control, borderColor: archived ? theme.inkSubtle : theme.ink, alignItems: "center", justifyContent: "center" }}
          >
            <Txt variant="title" tone={tone}>{Array.from(soul.name)[0] ?? ""}</Txt>
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Txt variant="title" tone={tone} accessibilityRole="header">{soul.name}</Txt>
            <Txt variant="caption" tone="muted" testID="soul-meta">{meta.filter(Boolean).join(" · ")}</Txt>
          </View>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
          {archived ? (
            <Pill testID="soul-archived-pill">{`□ ${t("records.archive.badge")}`}</Pill>
          ) : (
            <Pill strong testID="soul-state">{state.state === "known" ? state.label : soul.current_state}</Pill>
          )}
          {soul.is_residing ? (
            // Words and a glyph, never a colour.
            <Pill testID="soul-residing">{`▲ ${t("souls.detail.residing", { tenant: hallLabel(t, soul.home_tenant) ?? soul.home_civilization ?? "" })}`}</Pill>
          ) : null}
        </View>
        {soul.merit_score != null ? (
          // Absent for VIEWER (the serializer drops all three): then no cells at all.
          <View testID="soul-figures" style={{ flexDirection: "row", borderWidth: 1, borderRadius: radius.dialog, borderColor: theme.hair }}>
            {figures.map(([label, n], i) => (
              <View key={label} style={{ flex: 1, paddingVertical: space[2], paddingHorizontal: space[3], borderLeftWidth: i ? 1 : 0, borderLeftColor: theme.hair }}>
                <Txt variant="caption" tone="muted">{label}</Txt>
                <Txt variant="value" style={{ ...typeScale.lg }}>{n == null ? "—" : signed(n)}</Txt>
              </View>
            ))}
          </View>
        ) : null}
      </View>
      {archived ? (
        <View accessibilityRole="text" style={{ paddingHorizontal: GUTTER, paddingVertical: space[3], borderTopWidth: 1, borderTopColor: theme.inkSubtle, backgroundColor: theme.s0 }}>
          <Txt variant="body" testID="soul-archive-banner">
            {[
              t("records.archive.banner", { date: formatWhen(soul.archived_at).slice(0, 10), name: soul.archived_by_name ?? "" }),
              soul.archive_reason ? t("officer_app.dispatch_status.reason", { reason: soul.archive_reason }) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Txt>
        </View>
      ) : null}
    </View>
  );
}

function Fact({ label, value, wide, testID, muted }: { label: string; value: string; wide?: boolean; testID?: string; muted?: boolean }) {
  return (
    <View style={{ width: wide ? "100%" : "47%", gap: space[1] }}>
      <Txt variant="caption" tone="muted">{label}</Txt>
      <Txt variant="body" tone={muted ? "muted" : undefined} testID={testID}>{value}</Txt>
    </View>
  );
}

function IdentityTab({ soul }: { soul: Soul }) {
  const { t, locale } = useI18n();
  const diyu = soul.civilization === "CHINESE";
  return (
    <View testID="soul-identity" style={{ padding: GUTTER, flexDirection: "row", flexWrap: "wrap", gap: space[4] }}>
      <Fact label={t("souls.detail.birth")} value={[dateText(soul.birth_date, locale), soul.origin_location].filter(Boolean).join(" · ")} />
      {/* 出身地域(Design O-1):籍贯旁边,只读。「不详」是一个词,不是「—」。 */}
      <Fact testID="soul-origin-region" label={t("souls.origin_region.label")} value={originRegionLabel(t, soul.origin_region, locale)} />
      <Fact label={t("souls.detail.death")} value={dateText(soul.death_date, locale)} />
      {soul.birth_name && soul.birth_name !== soul.name ? <Fact label={t("officer_app.soul.birth_name")} value={soul.birth_name} /> : null}
      {soul.canonized_at ? <Fact testID="soul-canonized-at" label={t("souls.canonized_at")} value={formatWhen(soul.canonized_at).slice(0, 10)} /> : null}
      <ServingFact soulId={soul.id} />
      {diyu ? <StationFact soul={soul} /> : null}
      {diyu ? <CaptureFact soulId={soul.id} /> : null}
      {soul.description ? <Fact wide label={t("souls.detail.profile.description")} value={soul.description} /> : null}
    </View>
  );
}

/** 十三站(第五十七批 六):「第 n / 13 站 · 站名」,只读;不在路上写「不在路上」。挪站留在网页上。 */
function StationFact({ soul }: { soul: Soul }) {
  const { t, enumLabel } = useI18n();
  const at = diyuStationOrdinal(soul.diyu_station);
  const name = enumLabel("souls.diyu_station", soul.diyu_station);
  const value = at === null ? t("souls.diyu_station.NONE") : `${t("souls.diyu_station.ordinal", { n: String(at) })} · ${name.state === "known" ? name.label : soul.diyu_station}`;
  return <Fact testID="soul-diyu-station" label={t("souls.diyu_station.label")} value={value} />;
}

/**
 * 勾魂状态(第五十七批 六):最近一张勾魂牒的状态与鬼差,只读,接口同网页(`capture-warrants/?soul=`)。没有牒就不画。
 * 拉取失败时画一行灰字「勾魂状态暂时读不到」—— 不然和「没有牒」看起来一样(华为真机 10-29)。
 */
function CaptureFact({ soulId }: { soulId: string }) {
  const { t, enumLabel } = useI18n();
  const load = useCallback(() => lately(`${soulId}:capture`, () => captureWarrantsApi.list({ soul: soulId }).then((r) => r.data.results)), [soulId]);
  const { data, error } = useRemote(load);
  const latest = [...(data ?? [])].sort((a, b) => b.issued_at.localeCompare(a.issued_at))[0];
  if (!latest && error) return <Fact testID="soul-capture-unavailable" label={t("souls.capture.title")} value={t("souls.capture.unavailable")} muted />;
  if (!latest) return null;
  // enumLabel called with the literal namespace, so messages.test.ts sees both namespaces.
  const status = enumLabel("souls.capture.status", latest.status);
  const escort = enumLabel("souls.capture.escort", latest.escort);
  const value = [status.state === "known" ? status.label : latest.status, escort.state === "known" ? escort.label : latest.escort, latest.city_god_name]
    .filter(Boolean)
    .join(" · ");
  return <Fact testID="soul-capture" label={t("souls.capture.title")} value={value} />;
}

/** Inside one tab only: 「这一块没能载入，其余照常显示」 + 重试. */
function TabFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <View style={{ padding: GUTTER }}>
      <Notice tone="neg" onRetry={onRetry} testID="soul-tab-failed">
        {t("soul_app.errors.section")}
      </Notice>
    </View>
  );
}

function Empty({ children, testID }: { children: string; testID?: string }) {
  return (
    <View style={{ padding: GUTTER }}>
      <Txt variant="body" tone="muted" testID={testID}>{children}</Txt>
    </View>
  );
}

/** Full width 「加载更多」 and, under it, how many of how many are shown. No scroll-to-load: the end must be visible. */
function LoadMore({ more, shown, total, testID }: { more: (() => void) | null; shown: number; total: number; testID: string }) {
  const { t } = useI18n();
  if (total <= SOUL_PAGE) return null;
  return (
    <View style={{ padding: GUTTER, gap: space[2], alignItems: "center" }}>
      {more ? <ActionButton testID={`${testID}-more`} kind="outline" title={t("souls.detail.load_more")} onPress={more} style={{ alignSelf: "stretch" }} /> : null}
      <Txt variant="caption" tone="muted" testID={`${testID}-count`}>{t("officer_app.soul.shown_count", { shown: String(shown), total: String(total) })}</Txt>
    </View>
  );
}

const byLife = (a: Judgment, b: Judgment) => (b.cycle ?? 0) - (a.cycle ?? 0) || b.created_at.localeCompare(a.created_at);

/** 欧洲、埃及的这一世写「此生」(v4 第十批第 4 条,core lifeLabel.ts);前世照写「第 n 世」。 */
function thisLife(t: Parameters<typeof thisLifeLabel>[0], soul: Soul, cycle: number): string | null {
  return cycle === (soul.life_index ?? 0) ? thisLifeLabel(t, soul.civilization, cycle + 1) : null;
}

function JudgmentsTab({ soul, onOpen }: { soul: Soul; onOpen: (id: string) => void }) {
  const soulId = soul.id;
  const { t, enumLabel } = useI18n();
  // The plan rides along: it lives at the bottom of this tab, and a plan this hall may not read (a third hall gets
  // 404) is just not shown, not a failure of the tab.
  const load = useCallback(async () => {
    const [page, plans] = await Promise.all([
      lately(`${soulId}:judgments`, () => judgmentApi.list({ soul: soulId }).then((r) => r.data)),
      lately(`${soulId}:plans`, () => sentencePlansApi.list({ soul: soulId }).then((r) => r.data.results)).catch(() => []),
    ]);
    return { page, plans };
  }, [soulId]);
  const { data, error, reload } = useRemote(load);
  const fetchPage = useCallback((page: number) => judgmentApi.list({ soul: soulId, page: String(page) }).then((r) => r.data), [soulId]);
  const { rows, more, moreState } = useMoreRows<Judgment>(data?.page ?? null, fetchPage);
  if (!data || !rows) return error ? <TabFailed onRetry={reload} /> : <LoadingRows inContent />;
  const plan = [...data.plans].sort((a, b) => b.cycle - a.cycle)[0];
  const verdict = (j: Judgment) => {
    if (!j.verdict) return t("souls.detail.ledger.verdict_pending");
    // PURGATORY 按案子的文明叫(欧洲炼狱、埃及天平摇摆;第十一批 1a)。
    const d = enumLabel(verdictNamespace(t, j.civilization, j.verdict), j.verdict.toLowerCase());
    return d.state === "known" ? d.label : j.verdict;
  };
  const lifeMeta = (j: Judgment) => {
    const status = t(j.is_final ? "souls.detail.case_closed" : "souls.detail.case_open");
    const life = thisLife(t, soul, j.cycle ?? 0);
    return life
      ? t("officer_app.soul.judgment_meta_life", { life, verdict: verdict(j), status })
      : t("officer_app.soul.judgment_meta", { n: String((j.cycle ?? 0) + 1), verdict: verdict(j), status });
  };
  return (
    <View>
      {rows.length === 0 ? <Empty testID="soul-judgments-empty">{t("judgment.no_judgments")}</Empty> : null}
      {[...rows].sort(byLife).map((j) => (
        <Row
          key={j.id}
          testID={`soul-judgment-${j.id}`}
          minHeight={64}
          title={[j.case_number, courtLabel(t, j.court)].filter(Boolean).join(" · ")}
          lines={[{ one: lifeMeta(j) }]}
          onPress={() => onOpen(j.id)}
          right={<Txt tone="muted">›</Txt>}
        />
      ))}
      <MoreRow more={more} state={moreState} />
      {plan ? <PlanStops plan={plan} /> : null}
    </View>
  );
}

function PlanStops({ plan }: { plan: Parameters<typeof planStops>[0] & { tenant_code?: string | null; greek_account?: string } }) {
  const { t, enumLabel } = useI18n();
  const { nodes, current } = planStops(plan);
  return (
    <View testID="soul-plan" style={{ padding: GUTTER, gap: space[3] }}>
      {/* 地府叫「受刑计划」,别的文明叫「去处计划」(第十二批 1.2)。 */}
      <SectionLabel>{t(civKey(t, "sentence_plan.panel_title", plan.tenant_code))}</SectionLabel>
      {nodes.map((n) => {
        const realm = enumLabel("realms.names", n.realm_code);
        const status = enumLabel(nodeStateNamespace(t, n.tenant_code, n.realm_code, n.status, plan.greek_account), n.status);
        const term = n.is_eternal ? t("sentence_plan.eternal") : n.sentence_years != null ? t(termYearsKey(t, n.realm_code), { years: String(n.sentence_years) }) : t("sentence_plan.years_unrecorded");
        return (
          <View key={n.id} testID={`soul-plan-node-${n.id}`} style={{ gap: space[1] }}>
            <Txt variant="bodyLg">{`${n.order}. ${realm.state === "known" ? realm.label : n.realm_code}`}</Txt>
            <Txt variant="caption" tone="muted">{[status.state === "known" ? status.label : n.status, term].join(" · ")}</Txt>
            {n.id === current ? <Txt variant="body" testID="soul-plan-current">{t("officer_app.soul.current_stop")}</Txt> : null}
          </View>
        );
      })}
    </View>
  );
}

function KarmaTab({ soul }: { soul: Soul }) {
  const soulId = soul.id;
  const { t, enumLabel, locale } = useI18n();
  const theme = useTheme();
  const load = useCallback(() => lately(`${soulId}:records`, () => soulsApi.records(soulId).then((r) => r.data)), [soulId]);
  const { data, error, reload } = useRemote(load);
  // `/records/` is one unpaged array: the 20-a-time paging is on this side (`karmaView`).
  const [shown, setShown] = useState(SOUL_PAGE);
  if (!data) return error ? <TabFailed onRetry={reload} /> : <LoadingRows inContent />;
  const view = karmaView(data, shown);
  if (view.total === 0) return <Empty testID="soul-karma-empty">{t("souls.detail.no_ledger")}</Empty>;
  return (
    <View testID="soul-karma">
      {view.groups.map((g) => (
        <View key={g.cycle}>
          <View style={{ paddingHorizontal: GUTTER, paddingTop: space[3], paddingBottom: space[1] }}>
            <Txt variant="caption" tone="muted" style={{ fontFamily: family.ui[600] }} testID={`soul-karma-group-${g.cycle}`}>
              {thisLife(t, soul, g.cycle)
                ? t("officer_app.soul.karma_group_life", { life: thisLife(t, soul, g.cycle) ?? "", count: String(g.count) })
                : t("officer_app.soul.karma_group", { n: String(g.cycle + 1), count: String(g.count) })}
            </Txt>
          </View>
          {g.rows.map((r) => {
            const source = r.evidence_source ? enumLabel("souls.evidence_sources", r.evidence_source) : null;
            const uncounted = dedicationState(r);
            const when = r.event_date ? dateText(r.event_date, locale) : formatWhen(r.recorded_at).slice(0, 10);
            const kind = t(civKey(t, r.record_type === "DEMERIT" ? "officer_app.soul.demerit_short" : "officer_app.soul.merit_short", soul.civilization));
            return (
              <View key={r.id} testID={`soul-karma-row-${r.id}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space[3], paddingHorizontal: GUTTER, paddingVertical: space[3], borderBottomWidth: 1, borderBottomColor: theme.hair }}>
                {/* 第三十批 八.4:记号只答功还是过(形状),颜色只上数字;认不出文明的写字。 */}
                <View style={{ paddingTop: space[1] }}>
                  {civOf(soul.civilization) ? (
                    <DeedMark testID={`soul-karma-mark-${r.id}`} civilization={soul.civilization} demerit={r.record_type === "DEMERIT"} label={kind} />
                  ) : (
                    <Txt variant="caption" tone="muted">{kind}</Txt>
                  )}
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt variant="body" numberOfLines={2}>{r.description}</Txt>
                  <OneLine variant="caption" tone="muted">
                    {[when, source ? t("officer_app.soul.source", { source: source.state === "known" ? source.label : r.evidence_source! }) : null].filter(Boolean).join(" · ")}
                  </OneLine>
                  {uncounted ? (
                    <Txt testID={`soul-karma-uncounted-${r.id}`} variant="caption" tone="muted">{t(uncounted)}</Txt>
                  ) : null}
                  {r.late_reason ? (
                    <Txt testID={`soul-karma-late-${r.id}`} variant="caption" tone="muted">{t("ledger.book.late_shown", { reason: r.late_reason })}</Txt>
                  ) : null}
                </View>
                <OneLine variant="value" tone={uncounted ? "muted" : r.record_type === "DEMERIT" ? "neg" : "pos"} style={{ fontSize: typeScale.md.fontSize }}>{deedScore(r)}</OneLine>
              </View>
            );
          })}
        </View>
      ))}
      <LoadMore testID="soul-karma" more={view.shown < view.total ? () => setShown((n) => n + SOUL_PAGE) : null} shown={view.shown} total={view.total} />
    </View>
  );
}

const EMPTY_PAGE = { results: [], next: null, count: 0 };

/** 去向 = 处置 + 轮回, each only when the session may read it. */
function FateTab({ soulId, dispositions, reincarnations }: { soulId: string; dispositions: boolean; reincarnations: boolean }) {
  const { t, enumLabel } = useI18n();
  const load = useCallback(async () => {
    const [d, r] = await Promise.all([
      dispositions ? lately(`${soulId}:dispositions`, () => dispositionApi.list({ soul: soulId }).then((x) => x.data)) : Promise.resolve(EMPTY_PAGE),
      reincarnations ? lately(`${soulId}:reincarnations`, () => reincarnationApi.list({ soul: soulId }).then((x) => x.data)) : Promise.resolve(EMPTY_PAGE),
    ]);
    return { d: d as Page<Disposition>, r: r as Page<Reincarnation> };
  }, [soulId, dispositions, reincarnations]);
  const { data, error, reload } = useRemote(load);
  const dPage = useCallback((page: number) => dispositionApi.list({ soul: soulId, page: String(page) }).then((x) => x.data), [soulId]);
  const rPage = useCallback((page: number) => reincarnationApi.list({ soul: soulId, page: String(page) }).then((x) => x.data), [soulId]);
  const d = useMoreRows<Disposition>(data?.d ?? null, dPage);
  const r = useMoreRows<Reincarnation>(data?.r ?? null, rPage);
  if (!data || !d.rows || !r.rows) return error ? <TabFailed onRetry={reload} /> : <LoadingRows inContent />;
  const label = (ns: string, raw: string | null | undefined) => {
    const x = enumLabel(ns, raw);
    return x.state === "known" ? x.label : (raw ?? "—");
  };
  return (
    <View>
      {dispositions ? (
        <View testID="soul-dispositions">
          <View style={{ paddingHorizontal: GUTTER, paddingTop: space[4] }}>
            <SectionLabel>{t("souls.detail.timeline.stage_disposed")}</SectionLabel>
          </View>
          {d.rows.length === 0 ? <Empty testID="soul-dispositions-empty">{t("officer_app.soul.no_disposition")}</Empty> : null}
          {d.rows.map((x) => (
            <Row
              key={x.id}
              testID={`soul-disposition-${x.id}`}
              minHeight={64}
              title={x.realm_name || label("realms.names", x.realm_code)}
              lines={[
                {
                  one: [
                    x.is_eternal ? t("disposition.term_eternal") : x.sentence_years != null ? t(termYearsKey(t, x.realm_code), { years: String(x.sentence_years) }) : t("disposition.term_unrecorded"),
                    t(x.is_executed ? "disposition.executed" : "disposition.section_pending"),
                    formatWhen(x.executed_at ?? x.created_at),
                  ].join(" · "),
                },
              ]}
            />
          ))}
          <MoreRow more={d.more} state={d.moreState} />
        </View>
      ) : null}
      {reincarnations ? (
        <View testID="soul-reincarnations">
          <View style={{ paddingHorizontal: GUTTER, paddingTop: space[4] }}>
            <SectionLabel>{t("souls.detail.timeline.stage_reincarnating")}</SectionLabel>
          </View>
          {r.rows.length === 0 ? <Empty testID="soul-reincarnations-empty">{t("soul_app.common.empty")}</Empty> : null}
          {r.rows.map((x) => (
            <Row
              key={x.id}
              testID={`soul-reincarnation-${x.id}`}
              minHeight={64}
              title={x.new_identity}
              lines={[{ one: [t("souls.detail.generation", { n: String(x.cycle_count + 1) }), label("reincarnation.forms", x.rebirth_form), formatWhen(x.reincarnated_at)].join(" · ") }]}
            />
          ))}
          <MoreRow more={r.more} state={r.moreState} />
        </View>
      ) : null}
    </View>
  );
}

/** 第五十批 M-1:失踪时页头下的浅底块(起始时间 · 经办，下一行原因),只读;数据是最近一条「→ 失踪」的状态变更。 */
function LostBanner({ soulId }: { soulId: string }) {
  const { t } = useI18n();
  const theme = useTheme();
  // Its own query, not the events tab's first page (cq-apps 2026-10-30 #7): that page is the newest 20 of every kind,
  // so a soul lost 20 events ago had no banner. The soul carries no lost-since field; the newest STATE_CHANGED of a
  // soul that is LOST now is the one that made it so, and the server sorts newest first.
  const load = useCallback(() => lately(`${soulId}:lost`, () => eventsApi.list({ soul: soulId, event_type: "STATE_CHANGED", ordering: "-create_time" }).then((r) => r.data)), [soulId]);
  const { data } = useRemote(load);
  const event = data ? latestLostEvent(data.results) : null;
  if (!event) return null;
  const reason = (event.payload as { reason?: unknown } | null)?.reason;
  const head = `◌ ${t("souls.lost.since", { date: lostSinceLabel(event.create_time) })}${event.actor ? ` · ${t("souls.lost.by", { name: event.actor })}` : ""}`;
  return (
    <View testID="soul-lost-banner" style={{ marginHorizontal: GUTTER, marginTop: space[3], padding: space[3], backgroundColor: theme.s2, gap: space[1] }}>
      <Txt variant="caption">{head}</Txt>
      {typeof reason === "string" && reason ? <Txt variant="body">{reason}</Txt> : null}
    </View>
  );
}

/** Rows as on the desk's 灵魂事件 page, without the soul column: event · time · actor, and the detail when there is one. */
function EventsTab({ soulId, civilization }: { soulId: string; civilization?: string | null }) {
  const { t, enumLabel } = useI18n();
  const load = useCallback(() => lately(`${soulId}:events`, () => eventsApi.list({ soul: soulId }).then((r) => r.data)), [soulId]);
  const { data, error, reload } = useRemote(load);
  // Paged by the server (20 a page); 「加载更多」 asks for the next one.
  const fetchPage = useCallback((page: number) => eventsApi.list({ soul: soulId, page: String(page) }).then((r) => r.data), [soulId]);
  const { rows, more } = useMoreRows<SoulEvent>(data, fetchPage);
  if (!data || !rows) return error ? <TabFailed onRetry={reload} /> : <LoadingRows inContent />;
  if (rows.length === 0) return <Empty testID="soul-events-empty">{t("events.empty_all")}</Empty>;
  return (
    <View testID="soul-events">
      {rows.map((e) => {
        const type = enumLabel("souls.events", e.event_type);
        // 地府的受刑事件名保留「受刑计划…」(第十二批 1.2)。
        const byCiv = civKey(t, `souls.events.${e.event_type}`, civilization);
        const actor = !e.actor || e.actor === "system" ? t("events.actor_system") : e.actor;
        const detail = eventDetail(e, enumLabel, t, civilization);
        return (
          <Row
            key={e.id}
            testID={`soul-event-${e.id}`}
            minHeight={64}
            title={byCiv !== `souls.events.${e.event_type}` ? t(byCiv) : type.state === "known" ? type.label : e.event_type}
            lines={[{ one: `${formatWhen(e.create_time)} · ${actor}` }, ...(detail ? [detail] : [])]}
          />
        );
      })}
      <LoadMore testID="soul-events" more={more} shown={rows.length} total={data.count} />
    </View>
  );
}
