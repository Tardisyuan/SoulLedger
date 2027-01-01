/**
 * 「我的受刑」(受刑 handoff, app-civ/sentence): the life page's section (1b),
 * the full-screen station list (1c), and the rebirth page's refusal block (1d).
 *
 * The server has already merged the nine node states into what a soul sees
 * (`/me/sentence-plan/`, 1a): a removed station never arrives, a dispatch in
 * progress arrives as "not started". Nothing here re-derives that.
 *
 * A push lands here (1d) with the same highlight as an application's result:
 * a 3px rule and a 「新」 tag, gone once the page is left — no read timestamps.
 */
import {
  soulApi,
  soulErrorMessage,
  type MeSentencePlan,
  type MeSentenceStation,
  type SentenceStationStatus,
} from "@soulledger/core/api/soul";
import { NODE_STATES, REALM_SHOWN_TYPE, civKey, nodeStateNamespace } from "@soulledger/core/domain/sentenceNodeStates";
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Line } from "react-native-svg";

import { useKept } from "../kept";
import { AppHeader } from "../chrome";
import { Emblem, Node } from "@soulledger/mobile-ui/src/emblems";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { termServed } from "../rules";
import { SessionContext } from "../session";
import { civKeyOf, radius, GONE_OPACITY } from "@soulledger/mobile-ui/src/theme";
import {
  Button,
  Empty,
  enumText,
  FailedLine,
  GUTTER,
  OneLine,
  Press,
  Screen,
  ScreenError,
  Section,
  Skeleton,
  StaleLine,
  Txt,
  useLayout,
  useReloadOnRefocus,
  useTheme,
} from "@soulledger/mobile-ui/src/ui";
import type { SentenceLanding } from "../sentenceKinds";
import type { AppStackParams } from "../navTypes";
import { realmName, useResidenceNames } from "../residence";

export { SENTENCE_PUSH_KINDS, type SentenceLanding, type SentencePushKind } from "../sentenceKinds";

const STATUS_KEY: Record<SentenceStationStatus, string> = {
  pending: "soul_app.sentence.state.pending",
  active: "soul_app.sentence.state.active",
  waiting: "soul_app.sentence.state.waiting",
  done: "soul_app.sentence.state.done",
  eternal: "soul_app.sentence.state.eternal",
  pardoned: "soul_app.sentence.state.pardoned",
};

/** The officers' node state a station's status reads as, for v4's words by civilization and place (第十批第 3 条). */
const NODE_STATE: Partial<Record<SentenceStationStatus, string>> = { active: "ACTIVE", waiting: "WAITING", done: "COMPLETED", eternal: "ETERNAL" };

/**
 * The soul's own words go by the station's civilization × kind of place (v4 batch 12 §1.4): 「我的涤罪」 in 炼狱,
 * 「停留期」 in 天界 … Punishment keeps the base word (受刑、刑期). No station: the base word.
 */
export function placeKey(
  t: (key: string) => string,
  key: string,
  station: MeSentenceStation | null | undefined,
  greekAccount?: string | null
): string {
  return station ? civKey(t, key, station.civilization, REALM_SHOWN_TYPE[station.realm?.realm_code ?? ""], greekAccount) : key;
}

/** Plan-level words with no station (the empty state, the title before the plan loads): the soul's home civilization. */
function useHomeCiv(): string | undefined {
  const session = useContext(SessionContext);
  return session?.state.status === "signedIn" ? session.state.profile.home_civilization : undefined;
}

/**
 * The full-screen page's title (navigation's header): the life page section's words, by the current station once
 * the plan has loaded, by the home civilization before that (v4 batch 12 §1).
 */
export function useSentenceTitle(plan: MeSentencePlan | null | undefined): string {
  const { t } = useI18n();
  const home = useHomeCiv();
  const current = plan && plan.state !== "none" ? currentStation(plan) : null;
  return t(current ? placeKey(t, "soul_app.sentence.section_title", current, plan?.greek_account) : civKey(t, "soul_app.sentence.section_title", home));
}

/** 「涤罪中」 in 炼狱, 「行进中」 in 杜阿特 …; the soul app's own word (by place, batch 12) wherever v4 keeps the shared one. */
function stateKey(t: (key: string) => string, station: MeSentenceStation, greekAccount?: string | null): string {
  const node = NODE_STATE[station.status];
  const ns = node ? nodeStateNamespace(t, station.civilization, station.realm?.realm_code, node, greekAccount) : NODE_STATES;
  return ns === NODE_STATES ? placeKey(t, STATUS_KEY[station.status], station, greekAccount) : `${ns}.${node}`;
}

/** The soul is at this station (serving, held, or there for good). */
const OCCUPYING: SentenceStationStatus[] = ["active", "waiting", "eternal"];

/** The station the section details: where the soul is; else the next to start; else the last. */
export function currentStation(plan: MeSentencePlan): MeSentenceStation | null {
  const s = plan.stations;
  return s.find((x) => OCCUPYING.includes(x.status)) ?? (plan.state === "between" ? s.find((x) => x.status === "pending") : undefined) ?? s[s.length - 1] ?? null;
}

/** Which stations a landing marks 「新」 (1d's table): the named ones, the struck ones on a pardon, the last on completion. */
export function isNew(landing: SentenceLanding | undefined, station: MeSentenceStation, plan: MeSentencePlan): boolean {
  if (!landing) return false;
  if (landing.nodeIds.includes(station.id)) return true;
  if (landing.kind === "sentence_pardoned") return station.status === "pardoned";
  if (landing.kind === "sentence_waiting") return landing.nodeIds.length === 0 && station.status === "waiting";
  return landing.kind === "sentence_completed" && station === plan.stations[plan.stations.length - 1];
}

function NewTag({ testID }: { testID?: string }) {
  const theme = useTheme();
  const { t } = useI18n();
  return (
    <View testID={testID} style={[styles.newTag, { borderColor: theme.ink }]}>
      <Txt variant="label" tone="ink">
        {t("soul_app.sentence.amended_tag")}
      </Txt>
    </View>
  );
}

/** A station's node (1g): its own civilization's shape; mark when recorded, hair2 when not reached. */
function StationNode({ station, size = 13 }: { station: MeSentenceStation; size?: number }) {
  const theme = useTheme();
  const reached = station.status !== "pending" && station.status !== "pardoned";
  const civ = civKeyOf(station.civilization);
  return (
    <Node
      testID={`station-node-${station.n}-${civ}`}
      civ={civ}
      size={size}
      stroke={reached ? theme.ink : theme.hair2}
      filled={station.status === "done" || station.status === "eternal"}
      current={OCCUPYING.includes(station.status)}
    />
  );
}

/** Solid = recorded, dashed = not yet / never (1g). */
function Link({ recorded, vertical, testID }: { recorded: boolean; vertical?: boolean; testID?: string }) {
  const theme = useTheme();
  const common = { stroke: recorded ? theme.ink : theme.hair2, strokeWidth: 1.2, strokeDasharray: recorded ? undefined : "3 3" };
  return (
    <View testID={testID} style={vertical ? styles.linkV : styles.linkH}>
      <Svg width={vertical ? 2 : "100%"} height={vertical ? "100%" : 2}>
        {vertical ? <Line x1={1} y1={0} x2={1} y2="100%" {...common} /> : <Line x1={0} y1={1} x2="100%" y2={1} {...common} />}
      </Svg>
    </View>
  );
}

const recordedTo = (next: MeSentenceStation) => next.status !== "pending" && next.status !== "pardoned";

function termText(station: MeSentenceStation, t: (key: string, params?: Record<string, string>) => string): string {
  if (station.is_eternal) return t("soul_app.sentence.term_eternal");
  if (station.sentence_years !== null) return t("soul_app.sentence.term_years", { years: String(station.sentence_years) });
  return t("common.value.unrecorded");
}

const UNDERWORLDS = ["CHINESE", "EUROPEAN", "EGYPTIAN", "GREEK"];

/** A station's place by its underworld's name (中国地府 / 杜阿特 …, the welcome's words); an unknown code by the enum. */
function useUnderworld(): (civilization: string) => string {
  const { t, enumLabel } = useI18n();
  return (c) => (UNDERWORLDS.includes(c) ? t(`soul_app.welcome.realm.${c}`) : enumText(enumLabel("souls.civilizations", c), t));
}

/** 「中国地府 · 原属」/「杜阿特 · 暂居」: the station's civilization, and whether the soul is (or was) away there. */
function CivLine({ station }: { station: MeSentenceStation }) {
  const theme = useTheme();
  const { t } = useI18n();
  const underworld = useUnderworld();
  const civ = civKeyOf(station.civilization);
  const away = !station.is_home;
  const suffix = station.is_home ? t("soul_app.sentence.home_civ") : OCCUPYING.includes(station.status) ? t("soul_app.sentence.away_civ") : null;
  const name = underworld(station.civilization);
  return (
    <View style={styles.civLine}>
      <Emblem civ={civ} size={12} stroke={away ? theme.inkSubtle : theme.inkMuted} />
      <Txt variant="label" tone={away ? "subtle" : "muted"} style={styles.shrink}>
        {suffix ? `${name} · ${suffix}` : name}
      </Txt>
    </View>
  );
}

function Span({ station }: { station: MeSentenceStation }) {
  const { t } = useI18n();
  if (!station.started_on) return null;
  return (
    <Row label={t("soul_app.sentence.span")}>
      <OneLine variant="value" tone="muted">{`${station.started_on} — ${station.ends_on ?? ""}`}</OneLine>
    </Row>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.row}>
      <Txt variant="caption" tone="subtle" style={styles.rowLabel}>
        {label}
      </Txt>
      <View style={styles.shrink}>{children}</View>
    </View>
  );
}

function StationDetail({ station, fresh, landing, account }: { station: MeSentenceStation; fresh: boolean; landing?: SentenceLanding; account?: string }) {
  const { t, locale } = useI18n();
  const struck = station.status === "pardoned";
  // An amendment names only the stations it added (a reduction names none), so the note says "added".
  const added = landing?.kind === "sentence_amended" && landing.nodeIds.includes(station.id);
  return (
    <View testID={`station-${station.n}`} style={struck ? styles.struck : undefined}>
      <View style={styles.stationHead}>
        <Txt variant="value" tone="subtle">
          {t("soul_app.sentence.station", { n: String(station.n) })}
        </Txt>
        <Txt variant="bodyLg" style={[styles.shrink, struck && styles.strike]}>
          {station.realm ? realmName(station.realm, locale) : t("common.value.unrecorded")}
        </Txt>
        {fresh ? <NewTag testID={`station-${station.n}-new`} /> : null}
      </View>
      {added ? (
        <Txt testID={`station-${station.n}-added`} variant="caption" tone="muted">
          {t("soul_app.sentence.amended_note")}
        </Txt>
      ) : null}
      <CivLine station={station} />
      <View style={styles.rows}>
        <Row label={t(placeKey(t, "soul_app.sentence.term", station, account))}>
          <OneLine variant="value" tone="muted">
            {termText(station, t)}
          </OneLine>
        </Row>
        <Span station={station} />
      </View>
    </View>
  );
}

/** `withEnd`: where the soul is, the state line also says until when (1c 「受刑中 · 至 …」). */
function StatusText({ station, withEnd, account }: { station: MeSentenceStation; withEnd?: boolean; account?: string }) {
  const { t } = useI18n();
  const here = OCCUPYING.includes(station.status);
  const tone = station.status === "pending" ? "subtle" : station.status === "pardoned" ? "muted" : here ? "ink" : "muted";
  const state = t(stateKey(t, station, account));
  return (
    <Txt testID={`station-${station.n}-status`} variant="caption" tone={tone}>
      {withEnd && here && station.ends_on ? `${state} · ${t("soul_app.sentence.until", { date: station.ends_on })}` : state}
    </Txt>
  );
}

/** Points = stations (1b 一). Not a percentage: a term is counted in years. */
function Axis({ plan }: { plan: MeSentencePlan }) {
  return (
    <View testID="sentence-axis" style={styles.axis}>
      {plan.stations.map((s, i) => (
        <View key={s.id} style={i ? styles.axisStep : undefined}>
          {i ? <Link recorded={recordedTo(s)} testID={`axis-link-${s.n}`} /> : null}
          <StationNode station={s} />
        </View>
      ))}
    </View>
  );
}

function ApplyRow({ plan }: { plan: MeSentencePlan }) {
  const { t } = useI18n();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  if (!plan.rebirth_open || (plan.state !== "completed" && plan.state !== "pardoned")) return null;
  return <Button testID="sentence-apply" title={t("soul_app.sentence.go_apply")} onPress={() => navigation.navigate("Tabs", { screen: "Applications" })} />;
}

/**
 * 补足 B11: the fifth of the life page's six folding sections. One axis, the current
 * station in full, and — the page's one status colour — how much of its term is served;
 * the rest behind 「全部」. A push landing opens it, whatever the soul folded.
 */
export type SentenceRemote = ReturnType<typeof useSentencePlan>;

/**
 * The life page's request for the plan. Owned by the page, not the section: the
 * section only mounts once the life record has loaded, and a request started
 * that late outlives the page's own (the same moment the past lives start).
 */
export function useSentencePlan({ landing, reloadKey }: { landing?: SentenceLanding; reloadKey: number }) {
  const remote = useKept("sentencePlan", soulApi.sentencePlan);
  const { reload } = remote;
  useReloadOnRefocus(reload, remote);
  // A pull on the life page, or a push landing while the page is already open: the plan just changed.
  useEffect(() => {
    if (reloadKey || landing) void reload();
  }, [reloadKey, landing, reload]);
  return remote;
}

/** B11: the served share of the current station's term, in warn — the only status colour on the page. */
function Served({ station }: { station: MeSentenceStation }) {
  const theme = useTheme();
  const [now] = useState(() => Date.now());
  const served = station.is_eternal ? null : termServed(station.started_on, station.ends_on, now);
  if (served === null) return null;
  const pct = `${Math.round(served * 100)}%` as const;
  return (
    <View testID="sentence-served" accessible accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: Math.round(served * 100) }} style={styles.served}>
      <View style={[styles.servedTrack, { backgroundColor: theme.s2 }]}>
        <View testID="sentence-served-bar" style={[styles.servedBar, { width: pct, backgroundColor: theme.warn }]} />
      </View>
      <Txt variant="value" tone="muted">
        {pct}
      </Txt>
    </View>
  );
}

export function SentenceSection({
  remote,
  landing,
  onPlaced,
  open = true,
  onToggle,
  index,
}: {
  remote: SentenceRemote;
  /** v3: its number in the life tab's ledger (05). */
  index?: number;
  landing?: SentenceLanding;
  /** The section's top within its parent — the life page scrolls a landing to it. */
  onPlaced?: (y: number) => void;
  open?: boolean;
  onToggle?: () => void;
}) {
  const { t } = useI18n();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const plan = remote.data;
  const current = plan ? currentStation(plan) : null;
  const hasPlan = !!plan && plan.state !== "none";
  const final = plan?.state === "eternal";
  const home = useHomeCiv();
  return (
    <Section
      testID="section-sentence"
      index={index}
      title={t(hasPlan && current ? placeKey(t, "soul_app.sentence.section_title", current, plan.greek_account) : civKey(t, "soul_app.sentence.section_title", home))}
      count={hasPlan && current && !final ? t("soul_app.sentence.progress", { cur: String(current.n), total: String(plan.stations.length) }) : plan && !hasPlan ? t("soul_app.common.empty") : undefined}
      countTestID="sentence-progress"
      open={open || !!landing}
      onToggle={onToggle}
      highlighted={!!landing}
      onLayout={onPlaced && ((e) => onPlaced(e.nativeEvent.layout.y))}
    >
      {landing || hasPlan ? (
        <View style={styles.head}>
          {landing ? <NewTag testID="sentence-landing-tag" /> : null}
          <View style={styles.fill} />
          {hasPlan ? (
            <Press testID="sentence-all" accessibilityRole="button" hitSlop={13} onPress={() => navigation.navigate("Sentence", { landing })}>
              <Txt variant="body" tone="ink" style={styles.link}>{`${t("soul_app.sentence.all")} →`}</Txt>
            </Press>
          ) : null}
        </View>
      ) : null}
      {plan ? (
        !hasPlan ? (
          <Empty testID="sentence-empty" text={t(civKey(t, "soul_app.sentence.empty", home))} />
        ) : (
          <View style={styles.sectionBody}>
            {final ? null : <Axis plan={plan} />}
            {current ? (
              <>
                <StationDetail station={current} fresh={isNew(landing, current, plan)} landing={landing} account={plan.greek_account} />
                <StatusText station={current} account={plan.greek_account} />
                {OCCUPYING.includes(current.status) ? <Served station={current} /> : null}
              </>
            ) : null}
            {plan.state === "completed" && plan.rebirth_open ? <Txt variant="bodyLg">{t(placeKey(t, "soul_app.sentence.all_done_title", current, plan.greek_account))}</Txt> : null}
            <ApplyRow plan={plan} />
          </View>
        )
      ) : remote.error ? (
        <View testID="sentence-error">
          <FailedLine text={t("soul_app.sentence.error")} retryTestID="sentence-retry" onRetry={() => void remote.reload()} />
        </View>
      ) : (
        <View testID="sentence-loading" style={styles.sectionBody}>
          <Skeleton lines={2} />
          <Txt variant="caption" tone="subtle">
            {t("soul_app.sentence.loading")}
          </Txt>
        </View>
      )}
    </Section>
  );
}

/** The banner under the title bar (1c): the state's title and body, and the way on when there is one. */
function Banner({ plan }: { plan: MeSentencePlan }) {
  const theme = useTheme();
  const { t } = useI18n();
  const copy: Partial<Record<MeSentencePlan["state"], { title: string; body: string[]; tone: string }>> = {
    between: { title: "soul_app.sentence.next_not_started", body: ["soul_app.sentence.next_not_started_body"], tone: theme.hair2 },
    waiting: { title: "soul_app.sentence.state.waiting", body: ["soul_app.sentence.waiting_why"], tone: theme.ink },
    eternal: { title: "soul_app.sentence.eternal_title", body: ["soul_app.sentence.eternal_body", "soul_app.sentence.eternal_no_rebirth"], tone: theme.hair2 },
    pardoned: { title: "soul_app.sentence.pardoned_title", body: ["soul_app.sentence.pardoned_body"], tone: theme.pos },
    completed: {
      title: "soul_app.sentence.all_done_title",
      // The body says "you may apply now": only where there is a rebirth to apply for.
      body: plan.rebirth_open ? ["soul_app.sentence.all_done_body"] : [],
      tone: theme.pos,
    },
  };
  const c = copy[plan.state];
  if (!c) return null;
  // 天界、天国、芦苇原的「永居…」,炼狱的「蒙减免」(第十二批 1.4)。
  const here = currentStation(plan);
  return (
    <View testID={`sentence-banner-${plan.state}`} style={[styles.banner, { borderBottomColor: theme.hair, borderLeftColor: c.tone, backgroundColor: theme.s1 }]}>
      <Txt variant="bodyLg">{t(placeKey(t, c.title, here, plan.greek_account))}</Txt>
      {c.body.map((k) => (
        <Txt key={k} variant="caption" tone="muted">
          {t(placeKey(t, k, here, plan.greek_account), { total: String(plan.stations.length) })}
        </Txt>
      ))}
      <ApplyRow plan={plan} />
    </View>
  );
}

function StationRow({ station, next, plan, landing }: { station: MeSentenceStation; next?: MeSentenceStation; plan: MeSentencePlan; landing?: SentenceLanding }) {
  const theme = useTheme();
  const { t } = useI18n();
  const here = OCCUPYING.includes(station.status);
  return (
    <View style={styles.stationRow}>
      <View style={styles.rail}>
        <View style={styles.nodeNudge}>
          <StationNode station={station} />
        </View>
        {next ? <Link vertical recorded={recordedTo(next)} testID={`list-link-${next.n}`} /> : null}
      </View>
      <View style={[styles.fill, next && styles.stationGap]}>
        <View style={[here && [styles.here, { borderColor: theme.ink, backgroundColor: theme.s1 }]]}>
          <StationDetail station={station} fresh={isNew(landing, station, plan)} landing={landing} account={plan.greek_account} />
          <View style={styles.rows}>
            <Row label={t("soul_app.sentence.field_state")}>
              <StatusText station={station} withEnd account={plan.greek_account} />
            </Row>
          </View>
          {station.status === "waiting" ? (
            <Txt testID={`station-${station.n}-why`} variant="caption" tone="muted" style={[styles.why, { borderLeftColor: theme.inkSubtle }]}>
              {t("soul_app.sentence.waiting_why")}
            </Txt>
          ) : null}
        </View>
      </View>
    </View>
  );
}

/** 1c: the whole plan, one row per station, in the six states' words. */
export function SentenceScreen({ landing }: { landing?: SentenceLanding }) {
  const theme = useTheme();
  const { t } = useI18n();
  const { gutter, twoLine } = useLayout();
  const remote = useKept("sentencePlan", soulApi.sentencePlan);
  const residence = useResidenceNames();
  const plan = remote.data;
  const home = useHomeCiv();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  // The title bar says what the section says (「我的居所」 in 天界, 「我的千年」 for a Republic soul …), not the bare key.
  const title = useSentenceTitle(plan);
  useEffect(() => {
    navigation.setOptions({ header: () => <AppHeader title={title} onBack={navigation.goBack} assist="sentence" /> });
  }, [navigation, title]);
  if (remote.error && !plan) {
    return (
      <Screen scroll={false}>
        <ScreenError error={soulErrorMessage(remote.error)} onRetry={remote.reload} />
      </Screen>
    );
  }
  if (!plan) {
    return (
      <Screen>
        <View style={{ padding: gutter }}>
          <Skeleton lines={5} testID="sentence-screen-loading" />
        </View>
      </Screen>
    );
  }
  const current = currentStation(plan);
  return (
    <Screen refreshing={remote.loading} onRefresh={remote.reload} testID={`sentence-screen-${plan.state}`}>
      <StaleLine state={remote} onRetry={() => void remote.reload()} />
      {plan.state === "none" ? (
        <Empty testID="sentence-empty" text={t(civKey(t, "soul_app.sentence.empty", home))} />
      ) : (
        <>
          {residence ? (
            <View testID="sentence-residing" style={[styles.banner, { borderBottomColor: theme.hair, borderLeftColor: theme.ink, backgroundColor: theme.s1 }]}>
              <Txt variant="bodyLg">{t("soul_app.life.residing", residence)}</Txt>
              <Txt variant="body" tone="muted">
                {t("soul_app.sentence.residing_body", residence)}
              </Txt>
            </View>
          ) : null}
          <Banner plan={plan} />
          {/* S4: above 1.5× text, where the soul is now goes under the total, not beside it. */}
          <View style={[styles.summary, twoLine && styles.summaryTwoLine, { paddingHorizontal: gutter, borderBottomColor: theme.hair }]}>
            <Txt testID="sentence-total" variant="label" tone="subtle">
              {t("soul_app.sentence.total_stations", { total: String(plan.stations.length) })}
            </Txt>
            {twoLine ? null : <View style={styles.fill} />}
            {plan.state !== "eternal" && current ? (
              <View testID="sentence-summary-now" style={styles.summaryNow}>
                <OneLine variant="value" tone="muted">
                  {t("soul_app.sentence.progress", { cur: String(current.n), total: String(plan.stations.length) })}
                </OneLine>
                <OneLine variant="caption" tone="subtle">
                  {t(stateKey(t, current, plan.greek_account))}
                </OneLine>
              </View>
            ) : null}
          </View>
          <View style={{ padding: gutter }}>
            {plan.stations.map((s, i) => (
              <StationRow key={s.id} station={s} next={plan.stations[i + 1]} plan={plan} landing={landing} />
            ))}
          </View>
        </>
      )}
    </Screen>
  );
}

/**
 * 1d: the rebirth page when the server answers `sentence_in_progress`. Not the
 * plan again — only how many stations, where the soul is now, and until when.
 */
export function SentenceBlocked() {
  const theme = useTheme();
  const { t, locale } = useI18n();
  const underworld = useUnderworld();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const remote = useKept("sentencePlan", soulApi.sentencePlan);
  const plan = remote.data;
  const current = plan ? currentStation(plan) : null;
  // No station to read the place from: the home civilization's own words (batch 13 §3, §4).
  const home = useHomeCiv();
  const word = (key: string) => (current ? placeKey(t, key, current, plan?.greek_account) : civKey(t, key, home));
  return (
    <View testID="sentence-blocked" style={[styles.blocked, { borderColor: theme.hair, borderLeftColor: theme.ink, backgroundColor: theme.s1 }]}>
      <Txt variant="bodyLg">{t(word("soul_app.sentence.blocked_title"))}</Txt>
      <Txt variant="body" tone="muted">
        {plan && plan.stations.length
          ? t("soul_app.sentence.blocked_body", { total: String(plan.stations.length) })
          : t(civKey(t, "soul_app.errors.sentence_in_progress", home))}
      </Txt>
      {plan && current ? (
        <View style={[styles.blockedStation, { borderTopColor: theme.hair }]}>
          <View style={styles.stationHead}>
            <Txt variant="value" tone="subtle">
              {t("soul_app.sentence.progress", { cur: String(current.n), total: String(plan.stations.length) })}
            </Txt>
            <StatusText station={current} account={plan.greek_account} />
          </View>
          <Txt variant="body">
            {`${current.realm ? realmName(current.realm, locale) : t("common.value.unrecorded")} · ${underworld(current.civilization)}`}
          </Txt>
          {current.ends_on ? (
            <OneLine testID="sentence-blocked-until" variant="value" tone="subtle">
              {t("soul_app.sentence.until", { date: current.ends_on })}
            </OneLine>
          ) : null}
        </View>
      ) : null}
      <Press testID="sentence-blocked-link" accessibilityRole="link" hitSlop={13} onPress={() => navigation.navigate("Sentence", {})}>
        <Txt variant="body" tone="ink" style={styles.link}>{`${t(word("soul_app.sentence.blocked_link"))} →`}</Txt>
      </Press>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  head: { flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 8 },
  link: { textDecorationLine: "underline" },
  served: { flexDirection: "row", alignItems: "center", gap: 12 },
  servedTrack: { flex: 1, height: 6 },
  servedBar: { height: 6 },
  sectionBody: { gap: 12 },
  newTag: { borderWidth: 1, borderRadius: radius.control, paddingHorizontal: 4, paddingVertical: 2 },
  axis: { flexDirection: "row", alignItems: "center", paddingVertical: 8 },
  axisStep: { flex: 1, flexDirection: "row", alignItems: "center" },
  linkH: { flex: 1, height: 2, marginHorizontal: 8 },
  linkV: { flex: 1, width: 2, marginVertical: 4 },
  civLine: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 },
  stationHead: { flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" },
  rows: { marginTop: 8, gap: 4 },
  row: { flexDirection: "row", gap: 16 },
  rowLabel: { minWidth: 36 },
  struck: { opacity: GONE_OPACITY },
  strike: { textDecorationLine: "line-through" },
  banner: { paddingHorizontal: GUTTER, paddingVertical: 16, borderBottomWidth: 1, borderLeftWidth: 3, gap: 8 },
  summary: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 16, borderBottomWidth: 1 },
  summaryTwoLine: { flexDirection: "column", alignItems: "flex-start", gap: 4 },
  summaryNow: { flexDirection: "row", alignItems: "center", gap: 12, flexShrink: 1 },
  stationRow: { flexDirection: "row", gap: 16 },
  rail: { width: 13, alignItems: "center" },
  nodeNudge: { marginTop: 4 },
  stationGap: { paddingBottom: 16 },
  here: { borderWidth: 1, paddingHorizontal: 16, paddingVertical: 12 },
  why: { marginTop: 12, borderLeftWidth: 2, paddingLeft: 12 },
  blocked: { borderWidth: 1, borderRadius: radius.dialog, borderLeftWidth: 3, padding: 16, gap: 8 },
  blockedStation: { borderTopWidth: 1, paddingTop: 12, gap: 4 },
});
