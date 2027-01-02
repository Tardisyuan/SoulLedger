import {
  DESIRED_REBIRTH_FORMS,
  rejectionReasonOf,
  soulApi,
  soulCodeMessage,
  soulErrorMessage,
  type DesiredRebirthForm,
  type MeRebirthApplication,
  type MeRebirthApplicationList,
  type MeRebirthSeat,
  type SoulErrorMessage,
} from "@soulledger/core/api/soul";
import { fetchFailureOf } from "@soulledger/core/api/client";
import { realmLabel } from "@soulledger/core/config/civilizations";
import { hasSixPaths } from "@soulledger/core/domain/sixPaths";
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Animated, StyleSheet, View } from "react-native";

import { Icon } from "@soulledger/mobile-ui/src/emblems";
import { useToast } from "@soulledger/mobile-ui/src/feedback";
import { useKept } from "../kept";
import { GoneScreen, useGone } from "../gone";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { APPLICATION_BADGES, buildFlow, daysLeft, formatStamp, stateNote, wasAppealed, type FlowStep } from "../rules";
import { SessionContext } from "../session";
import { publishVoiceNumber } from "@soulledger/mobile-ui/src/voiceCache";
import { radius, space, GONE_OPACITY, typeScale } from "@soulledger/mobile-ui/src/theme";
import { Block, Button, DataRow, DataRows, EnumBadge, enumText, EnumValue, FadeIn, GUTTER, Input, Interp, Notice, OneLine, PageEmptyArt, Quote, RadioMark, Screen, ScreenError, SectionLabel, Skeleton, StaleLine, Txt, useLandingFade, useLayout, useReducedMotion, useReloadOnRefocus, useTheme, Press } from "@soulledger/mobile-ui/src/ui";
import { useSubmit } from "@soulledger/mobile-ui/src/useSubmit";
import { CooldownShorteningBlock } from "./cooldown";
import { useDiscardGuard } from "./discardGuard";
import { ButtonPair, MfaSheet } from "./mfaParts";
import { useWaited } from "./lifeProgress";
import { useResidenceNames } from "../residence";
import type { AppStackParams } from "../navTypes";
import { SentenceBlocked } from "./sentence";

/**
 * The server's `soul_state` says only "not in a state that may apply" (`rebirth.py::eligibility`). Why is the
 * soul's own state, which the profile already carries: said per state, so 「当前状态不能申请转生」 is never the whole
 * answer (review 2026-11-01). A state not listed keeps the server's sentence.
 */
const SOUL_STATE_REASON: Record<string, string> = {
  ALIVE: "soul_app.applications.state_reason.ALIVE",
  JUDGING: "soul_app.applications.state_reason.JUDGING",
  DISPOSED: "soul_app.applications.state_reason.DISPOSED",
  LOST: "soul_app.applications.state_reason.LOST",
  SETTLED: "soul_app.applications.state_reason.SETTLED",
};

/**
 * Whether the "apply" entry is offered. The server decides (`can_apply`), and
 * a refusal is always explained under the disabled button — the reason code,
 * and the cooling-off end date when there is one.
 */
export function EligibilityCard({
  list,
  onApply,
  onChanged,
  landed,
}: {
  list: MeRebirthApplicationList;
  onApply: () => void;
  onChanged?: () => void;
  /** Opened from a tapped push (cooldown decision): the shortening block is washed once. */
  landed?: boolean;
}) {
  const theme = useTheme();
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const soulState = session?.state.status === "signedIn" ? session.state.profile.current_state : null;
  const stateReason = list.reason === "soul_state" && soulState ? SOUL_STATE_REASON[soulState] : undefined;
  const reason: SoulErrorMessage | null = stateReason ? { key: stateReason } : list.reason ? soulCodeMessage(list.reason) : null;
  const until = formatStamp(list.cooldown_until);
  // 受刑 1d: an unfinished sentence gets its own block (how many stations, where, until when) instead of the one-line reason.
  const sentence = !list.can_apply && list.reason === "sentence_in_progress";
  const cooling = !list.can_apply && list.reason === "cooldown";
  return (
    <Block testID="eligibility" last>
      {/* A11: the eligibility card and the shortening block share one panel: s1, a hairline, radius 6 (`radius.dialog`), 16 inside. */}
      <View style={[styles.panel, { backgroundColor: theme.s1, borderColor: theme.hair }]}>
        <Button
          testID="apply"
          title={t("soul_app.applications.new")}
          onPress={onApply}
          disabled={!list.can_apply}
          reasonTestID="eligibility-reason"
          reason={sentence ? undefined : reason ? t(reason.key, reason.params) : t("soul_app.applications.cannot_apply")}
        />
        {sentence ? <SentenceBlocked /> : null}
        {!list.can_apply && until ? (
          <View style={styles.untilRow}>
            <Interp
              testID="cooldown-until"
              variant="bodyLg"
              text={t("soul_app.applications.cooldown_until")}
              parts={{ date: <Txt variant="value" style={styles.untilDate}>{until}</Txt> }}
            />
            {/* An approved shortening moved the date: say so beside it; the original date lives in the officer's detail only. */}
            {cooling && list.cooldown_shortening?.status === "APPROVED" ? (
              <View testID="cooldown-brought-forward" style={[styles.forwardTag, { borderColor: theme.ink }]}>
                <Txt variant="meta" style={styles.forwardText}>
                  ↑ {t("soul_app.cooldown.brought_forward")}
                </Txt>
              </View>
            ) : null}
          </View>
        ) : null}
        {/* 缩短冷却:只在 cooldown 这一种拒绝下出现(服务端 can_shorten_cooldown / cooldown_shortening)。 */}
        {cooling ? (
          <>
            <View style={[styles.divider, { backgroundColor: theme.hair }]} />
            <CooldownShorteningBlock list={list} onChanged={onChanged ?? (() => undefined)} landed={landed} />
          </>
        ) : null}
      </View>
    </Block>
  );
}

/**
 * The month's rebirth places (user 2027-01-01): half by waiting order, half opened on the 1st to be taken here. A held
 * place is said first; without one, the number in line, what is left, and the button. The server decides (`can_grab`).
 * `grab_left` null = nothing is opened to be taken (any more) this month: no button. `limit` null = the path has no
 * limit: no line, only what the soul still waits for. Taking one happens on its own page (`SeatRoomScreen`), which opens
 * ten minutes before the places do.
 */
export function SeatCard({ seat }: { seat: MeRebirthSeat }) {
  const theme = useTheme();
  const { t } = useI18n();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  // The button comes up on time without asking: not every phone reloads in the same second.
  const [now, setNow] = useState(Date.now);
  const shut = seat.reason === "rebirth_grab_not_open" && (seat.grab_left ?? 0) > 0;
  const roomAt = shut && seat.room_opens_at ? Date.parse(seat.room_opens_at) : Infinity;
  const opensAt = shut && seat.opens_at ? Date.parse(seat.opens_at) : Infinity;
  useEffect(() => {
    const next = now < roomAt ? roomAt : opensAt;
    const ms = next - Date.now();
    if (now >= opensAt || !(ms < 3_600_000)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, ms));
    return () => clearTimeout(timer);
  }, [now, roomAt, opensAt]);
  const waitingRoom = now >= roomAt && now < opensAt;
  const canGrab = seat.can_grab || now >= roomAt;
  const enter = () =>
    navigation.navigate("SeatRoom", { position: seat.position, nextOpening: seat.can_grab ? seat.opens_at : null });
  const why = !canGrab && seat.reason ? soulCodeMessage(seat.reason) : null;
  return (
    <Block testID="rebirth-seat">
      <View style={[styles.panel, { backgroundColor: theme.s1, borderColor: theme.hair }]}>
        <SectionLabel>{t(seat.limit === null && !seat.held ? "soul_app.seat.next_title" : "soul_app.seat.title")}</SectionLabel>
        {seat.held ? (
          <>
            <Txt variant="bodyLg">{t(`soul_app.seat.held_${seat.held}`)}</Txt>
            <Txt variant="caption" tone="muted" style={styles.gap4}>
              {t("soul_app.seat.held_until", { date: formatStamp(seat.held_until) ?? "" })}
            </Txt>
          </>
        ) : seat.limit === null ? (
          <Txt testID="seat-next" variant="bodyLg">
            {t(seat.reason === "soup_not_taken" ? "soul_app.seat.soup_first" : "soul_app.seat.waiting_for_hall")}
          </Txt>
        ) : (
          <>
            {seat.position ? <Txt testID="seat-position" variant="bodyLg">{t("soul_app.seat.position", { n: String(seat.position) })}</Txt> : null}
            <Txt variant="caption" tone="muted" style={styles.gap4}>{t("soul_app.seat.queue_left", { n: String(seat.queue_left ?? 0) })}</Txt>
            {seat.grab_left === null ? (
              why ? <Txt testID="seat-reason" variant="caption" tone="muted" style={styles.gap4}>{t(why.key, why.params)}</Txt> : null
            ) : (
              <>
                <Txt variant="caption" tone="muted" style={styles.gap4}>{t("soul_app.seat.grab_left", { n: String(seat.grab_left) })}</Txt>
                <View style={styles.gap10}>
                  <Button
                    testID="grab-seat"
                    title={t(waitingRoom ? "soul_app.seat.enter_room" : "soul_app.seat.grab")}
                    onPress={enter}
                    disabled={!canGrab}
                    reasonTestID="grab-reason"
                    reason={why ? t(why.key, why.params) : undefined}
                  />
                </View>
              </>
            )}
            {!canGrab && seat.opens_at && Date.parse(seat.opens_at) > now ? (
              <Txt testID="seat-opens" variant="caption" tone="muted" style={styles.gap4}>
                {t("soul_app.seat.next_open", { date: formatStamp(seat.opens_at) ?? "" })}
              </Txt>
            ) : null}
          </>
        )}
      </View>
    </Block>
  );
}

/** `gone`: its detail turned out to be gone (O-c) -- greyed, and it opens nothing. */
function ApplicationRow({ a, onOpen, gone }: { a: MeRebirthApplication; onOpen: () => void; gone?: boolean }) {
  const theme = useTheme();
  const { t } = useI18n();
  const { gutter } = useLayout();
  const press = gone ? undefined : onOpen;
  return (
    <Press
      testID={`open-${a.id}`}
      accessibilityRole={press ? "button" : undefined}
      accessibilityState={gone ? { disabled: true } : undefined}
      disabled={!press}
      onPress={press}
      style={[styles.appRow, { paddingHorizontal: gutter, borderBottomColor: theme.hair }, gone && styles.gone]}
    >
      <View style={styles.fill}>
        <EnumBadge namespace="soul_app.status" table={APPLICATION_BADGES} value={a.status} />
        <View style={styles.gap10}>
          <EnumValue namespace="reincarnation.forms" value={a.desired_form} tone="ink" variant="bodyLg" />
        </View>
        <OneLine variant="value" tone="subtle" style={styles.gap4} onPress={press}>
          {formatStamp(a.created_at) ?? ""}
        </OneLine>
        {/* The hall waits for an answer here: said on the row too, for a soul that missed the push. */}
        {a.path_change ? (
          <Txt testID={`asked-${a.id}`} variant="caption" style={styles.gap4}>
            {t("soul_app.path_change.title")}
          </Txt>
        ) : null}
      </View>
      <Icon name="chevron" size={15} color={theme.inkSubtle} />
    </Press>
  );
}

function ResidenceNote() {
  const theme = useTheme();
  const { t } = useI18n();
  const { gutter } = useLayout();
  const names = useResidenceNames();
  if (!names) return null;
  return (
    <View testID="residence-applications" style={[styles.residenceNote, { paddingHorizontal: gutter, borderBottomColor: theme.hair, backgroundColor: theme.s1 }]}>
      <View style={styles.nudge}>
        <Icon name="info" size={14} color={theme.inkSubtle} strokeWidth={1.2} />
      </View>
      <Txt variant="caption" tone="muted" style={styles.fill}>
        {t("soul_app.applications.residing_note", names)}
      </Txt>
    </View>
  );
}

export function ApplicationsScreen({ landed }: { landed?: boolean } = {}) {
  const { t } = useI18n();
  const theme = useTheme();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const gone = useGone();
  const list = useKept("applications", soulApi.applications);
  const asked = list.data?.results.find((a) => a.path_change);
  useReloadOnRefocus(list.reload, list);
  // Siri's 「冷却还剩几天」 reads this number back (voiceCache.ts). Every fresh fetch re-stamps it;
  // a kept copy does not (it would say an old number as of now).
  useEffect(() => {
    if (list.data && !list.kept) publishVoiceNumber("cooldown", daysLeft(list.data.cooldown_until));
  }, [list.data, list.kept]);
  if (list.error && !list.data) {
    return (
      <Screen scroll={false} edges={["left", "right"]}>
        <ScreenError error={soulErrorMessage(list.error)} onRetry={list.reload} />
      </Screen>
    );
  }
  return (
    <Screen refreshing={list.loading && !!list.data} onRefresh={list.reload} edges={["left", "right"]}>
      <StaleLine state={list} onRetry={() => void list.reload()} />
      {!list.data ? (
        <Block>
          <Skeleton lines={3} />
        </Block>
      ) : (
        <FadeIn>
          <ResidenceNote />
          {/* The one thing here that waits for the soul, so it comes before what the soul waits for. */}
          {asked ? (
            <Block testID="path-change-asked">
              <View style={[styles.panel, { backgroundColor: theme.s1, borderColor: theme.hair }]}>
                <Txt variant="bodyLg">{t("soul_app.path_change.title")}</Txt>
                <View style={styles.gap10}>
                  <Button testID="path-change-open" title={t("soul_app.path_change.answer")} onPress={() => navigation.navigate("ApplicationDetail", { id: asked.id })} />
                </View>
              </View>
            </Block>
          ) : null}
          {list.data.seat ? <SeatCard seat={list.data.seat} /> : null}
          <EligibilityCard list={list.data} onApply={() => navigation.navigate("NewApplication")} onChanged={() => void list.reload()} landed={landed} />
          {/* No terminal-cosmology variant: the civilizations without rebirth have no 转生 tab (v4; removed 2026-11-06). */}
          {list.data.results.length === 0 ? (
            <View testID="applications-empty" style={styles.empty}>
              <PageEmptyArt />
              <Txt variant="body" tone="subtle" style={styles.center}>
                {t("soul_app.applications.empty")}
              </Txt>
            </View>
          ) : null}
          {list.data.results.map((a) => (
            <ApplicationRow
              key={a.id}
              a={a}
              gone={gone.has(`application:${a.id}`)}
              onOpen={() => navigation.navigate("ApplicationDetail", { id: a.id })}
            />
          ))}
        </FadeIn>
      )}
    </Screen>
  );
}

function FormCard({ form, selected, onPick }: { form: DesiredRebirthForm; selected: boolean; onPick: () => void }) {
  const theme = useTheme();
  const { t } = useI18n();
  const { compact } = useLayout();
  return (
    <Press
      testID={`form-${form}`}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      onPress={onPick}
      style={[
        styles.formCard,
        { backgroundColor: theme.s0, borderLeftColor: selected ? theme.ink : "transparent" },
      ]}
    >
      <View style={styles.dot}>
        <RadioMark on={selected} />
      </View>
      <View style={styles.fill}>
        {/* 320pt: the enum member moves under the name (handoff 2c). */}
        <View style={compact ? undefined : styles.formName}>
          <Txt variant="bodyLg">{t(`reincarnation.forms.${form}`)}</Txt>
          <OneLine variant="value" tone="subtle" style={styles.formCode} onPress={onPick}>
            {form}
          </OneLine>
        </View>
        <Txt variant="caption" tone="subtle">
          {t(`soul_app.form_notes.${form}`)}
        </Txt>
      </View>
    </Press>
  );
}

export function NewApplicationScreen() {
  const theme = useTheme();
  const { t } = useI18n();
  const toast = useToast();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const [form, setForm] = useState<DesiredRebirthForm | null>(null);
  const [statement, setStatement] = useState("");
  const { busy: sending, run } = useSubmit();
  // On success the screen leaves: the button stays shut until it is gone.
  const [leaving, setLeaving] = useState(false);
  const busy = sending || leaving;
  const [error, setError] = useState<SoulErrorMessage | null>(null);
  const guard = useDiscardGuard(!!statement.trim(), "application");
  // 六道只属于地府(G-2):别的文明(能转生的只有希腊)的再生不选一道,申请不带 desired_form,服务端记 OTHER。
  // 按原属文明,与服务端同一条规则(core hasSixPaths);此前写成 `!== GREEK`,欧 / 埃会被要求选道。
  const session = useContext(SessionContext);
  const sixPaths = hasSixPaths(session?.state.status === "signedIn" ? session.state.profile.home_civilization : null);

  const submit = async () => {
    if (sixPaths && !form) return setError({ key: "soul_app.applications.choose_form" });
    await run(async () => {
      setError(null);
      try {
        const created = await soulApi.submitApplication(sixPaths ? form : null, statement);
        toast(t("soul_app.applications.submitted"));
        guard.release();
        setLeaving(true);
        navigation.goBack();
        navigation.navigate("ApplicationDetail", { id: created.id });
      } catch (e) {
        setError(soulErrorMessage(e));
      }
    });
  };

  return (
    <Screen>
      {guard.sheet}
      <Block last style={styles.stack}>
        <View style={[styles.note, { borderLeftColor: theme.hair2 }]}>
          <Interp
            variant="caption"
            tone="muted"
            text={t("soul_app.applications.expectation")}
            parts={{ hope: <Txt variant="caption">{t("soul_app.applications.expectation_word")}</Txt> }}
          />
        </View>
        {sixPaths ? (
          <View>
            <SectionLabel style={styles.heading}>
              {t("soul_app.applications.desired_form")}
            </SectionLabel>
            <View accessibilityRole="radiogroup" style={[styles.forms, { backgroundColor: theme.hair }]}>
              {DESIRED_REBIRTH_FORMS.map((f) => (
                <FormCard key={f} form={f} selected={form === f} onPick={() => setForm(f)} />
              ))}
            </View>
          </View>
        ) : null}
        <View style={styles.statement}>
          <Input
            testID="statement"
            label={t("soul_app.applications.statement")}
            hint={t("soul_app.applications.statement_hint")}
            value={statement}
            onChangeText={setStatement}
            multiline
            maxLength={2000}
          />
        </View>
        {error ? (
          <Notice tone="neg" testID="new-application-error">
            {t(error.key, error.params)}
          </Notice>
        ) : null}
        <Button
          testID="submit-application"
          title={t(busy ? "soul_app.applications.submitting" : "soul_app.applications.submit")}
          onPress={submit}
          busy={busy}
          disabled={sixPaths && !form}
          reason={t("soul_app.applications.choose_form")}
          reasonTestID="submit-application-reason"
        />
        <Button kind="secondary" title={t("soul_app.common.cancel")} onPress={() => navigation.goBack()} />
      </Block>
    </Screen>
  );
}

/**
 * The flow (handoff 2e): done = solid ink with its time; now = hollow ink, 2px,
 * no time; todo = 1px empty box. The rail joins what has happened; after the
 * current step it is dashed, because how many steps follow is unknown. At
 * large text the rail goes and the boxes grow to 16.
 */
/** A namespace, not a key: messages.test harvests quoted `soul_app.*` literals as keys, and covers this namespace separately. */
const STATUS_NAMESPACE = ["soul_app", "status"].join(".");

function Flow({ steps }: { steps: FlowStep[] }) {
  const theme = useTheme();
  const { t, enumLabel } = useI18n();
  const { stack } = useLayout();
  const waited = useWaited();
  return (
    <View testID="timeline">
      {steps.map((step, i) => {
        const last = i === steps.length - 1;
        const dot =
          step.state === "done"
            ? { backgroundColor: theme.ink, borderColor: theme.ink, borderWidth: 1 }
            : step.state === "now"
              ? { backgroundColor: theme.s0, borderColor: theme.ink, borderWidth: 2 }
              : { backgroundColor: "transparent", borderColor: theme.hair2, borderWidth: 1 };
        const name = step.name.status
          ? t(step.name.key, { status: enumText(enumLabel(STATUS_NAMESPACE, step.name.status), t) })
          : t(step.name.key);
        const sub = [step.role ? enumText(enumLabel("users.roles", step.role), t) : null, step.note ? t(step.note) : null, waited(step.since)]
          .filter(Boolean)
          .join(" · ");
        return (
          <View key={step.key} testID={`step-${step.key}`} style={styles.step}>
            <View style={[styles.rail, stack && styles.railStacked]}>
              <View testID={`step-${step.key}-${step.state}`} style={[stack ? styles.stepDotLarge : styles.stepDot, dot]} />
              {last || stack ? null : (
                <View
                  testID={step.dashedAfter ? `step-${step.key}-dashed` : undefined}
                  style={
                    step.dashedAfter
                      ? [styles.stepLineDashed, { borderColor: theme.hair2 }]
                      : [styles.stepLine, { backgroundColor: theme.hair }]
                  }
                />
              )}
            </View>
            <View style={[styles.fill, !last && styles.stepGap]}>
              <Txt variant="bodyLg" tone={step.state === "todo" ? "subtle" : "ink"} style={styles.stepName}>
                {name}
              </Txt>
              {step.at ? (
                <OneLine variant="value" tone="subtle" style={styles.stepWhen}>
                  {formatStamp(step.at) ?? ""}
                </OneLine>
              ) : null}
              {sub ? (
                <Txt variant="caption" tone="subtle" style={styles.stepWhen}>
                  {sub}
                </Txt>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/**
 * Handoff 3c: the block a tapped notification points at — a 3px mark rule on
 * the left, the surface one step up, a "新结果" tag top right. The surface and the tag
 * fade on the shared landing recipe (`useLandingFade`: held 1600, faded over 400, 2s in
 * all; 第四十批 S-e); the rule stays, so the landing is still findable.
 * Under reduce-motion nothing moves: only the rule is drawn.
 */
function LandingHighlight({ on, children }: { on: boolean; children: ReactNode }) {
  const theme = useTheme();
  const { t } = useI18n();
  const reduced = useReducedMotion();
  const opacity = useLandingFade(on, reduced);
  if (!on) return <>{children}</>;
  return (
    <View testID="landing-highlight">
      {reduced ? null : <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity, backgroundColor: theme.s1 }]} />}
      {children}
      <View testID="landing-rule" pointerEvents="none" style={[styles.landingRule, { backgroundColor: theme.ink }]} />
      {reduced ? null : (
        <Animated.View pointerEvents="none" style={[styles.landingTag, { borderColor: theme.ink, opacity }]}>
          <Txt testID="landing-tag" variant="label" tone="ink">
            {t("soul_app.detail.new_result")}
          </Txt>
        </Animated.View>
      )}
    </View>
  );
}

const REASON_LABEL: Record<string, string> = {
  APPEAL_REJECTED: "soul_app.detail.appeal_rejection_reason",
  TERMINATED: "soul_app.detail.termination_reason",
};

/**
 * The hall asks to take another path because the one asked for has no place (2027-01-01). Nothing changes until the
 * soul answers, and 「保留原来的道」 is as good an answer as agreeing.
 */
function PathChangeBlock({ application: a, onAnswered }: { application: MeRebirthApplication; onAnswered: () => Promise<unknown> }) {
  const theme = useTheme();
  const { t, enumLabel } = useI18n();
  const toast = useToast();
  const { busy, run } = useSubmit();
  const [error, setError] = useState<SoulErrorMessage | null>(null);
  const [asking, setAsking] = useState(false);
  const ask = a.path_change;
  if (!ask) return null;
  const forms = {
    from: enumText(enumLabel("reincarnation.forms", a.desired_form), t),
    to: enumText(enumLabel("reincarnation.forms", ask.rebirth_form), t),
  };
  const answer = async (accept: boolean) => {
    await run(async () => {
      setError(null);
      try {
        await soulApi.answerPathChange(a.id, accept);
        toast(t(accept ? "soul_app.path_change.accepted" : "soul_app.path_change.declined", forms));
        await onAnswered();
      } catch (e) {
        setError(soulErrorMessage(e));
      } finally {
        setAsking(false);
      }
    });
  };
  return (
    <Block testID="path-change" style={[styles.stack, { backgroundColor: theme.s1 }]}>
      <View>
        <SectionLabel>{t("soul_app.path_change.title")}</SectionLabel>
        <Txt testID="path-change-body" variant="bodyLg" style={styles.hint}>
          {t("soul_app.path_change.body", forms)}
        </Txt>
      </View>
      {ask.reason ? <Quote testID="path-change-reason" text={ask.reason} /> : null}
      {error ? <Notice tone="neg">{t(error.key, error.params)}</Notice> : null}
      <ButtonPair>
        <Button testID="path-change-decline" kind="secondary" title={t("soul_app.path_change.decline", forms)} onPress={() => void answer(false)} busy={busy} style={styles.fill} />
        <Button testID="path-change-accept" title={t("soul_app.path_change.accept", forms)} onPress={() => setAsking(true)} busy={busy} style={styles.fill} />
      </ButtonPair>
      <MfaSheet testID="path-change-confirm-sheet" open={asking} onClose={() => setAsking(false)} closeLabel={t("soul_app.common.cancel")}>
        <Txt variant="title" accessibilityRole="header">
          {t("soul_app.path_change.confirm_title", forms)}
        </Txt>
        <Txt variant="bodyLg">{t("soul_app.path_change.confirm_body", forms)}</Txt>
        <ButtonPair>
          <Button testID="path-change-confirm-cancel" kind="secondary" title={t("soul_app.common.cancel")} onPress={() => setAsking(false)} style={styles.fill} />
          <Button testID="path-change-confirm" title={t("soul_app.path_change.accept", forms)} onPress={() => void answer(true)} busy={busy} style={styles.fill} />
        </ButtonPair>
      </MfaSheet>
    </Block>
  );
}

export function ApplicationDetailScreen({ id, landed }: { id: string; landed?: boolean }) {
  const theme = useTheme();
  const { t } = useI18n();
  const toast = useToast();
  const fetcher = useCallback(() => soulApi.application(id), [id]);
  const app = useKept(`application:${id}`, fetcher);
  const residence = useResidenceNames();
  const [appeal, setAppeal] = useState("");
  const [asking, setAsking] = useState(false);
  const guard = useDiscardGuard(!!appeal.trim(), "application-appeal");
  const { busy, run } = useSubmit();
  const [error, setError] = useState<SoulErrorMessage | null>(null);

  if (app.error && !app.data) {
    return (
      <Screen scroll={false}>
        {/* Gone (withdrawn, or not this soul's): retrying would never succeed. */}
        {fetchFailureOf(app.error) === "gone" ? (
          <GoneScreen testID="application-gone" goneKey={`application:${id}`} fallback="soul_app.tabs.applications" />
        ) : (
          <ScreenError error={soulErrorMessage(app.error)} onRetry={app.reload} />
        )}
      </Screen>
    );
  }
  if (!app.data) {
    return (
      <Screen>
        <Block>
          <Skeleton lines={5} />
        </Block>
      </Screen>
    );
  }
  const a = app.data;
  const reason = rejectionReasonOf(a);
  const appealed = wasAppealed(a);
  const note = stateNote(a);
  const unrecorded = t("soul_app.detail.not_recorded");

  const submitAppeal = async () => {
    await run(async () => {
      setError(null);
      try {
        await soulApi.appeal(a.id, appeal.trim());
        setAppeal("");
        toast(t("soul_app.detail.appealed"));
        await app.reload();
      } catch (e) {
        setError(soulErrorMessage(e));
      } finally {
        setAsking(false);
      }
    });
  };

  return (
    <Screen refreshing={app.loading} onRefresh={app.reload}>
      {guard.sheet}
      <StaleLine state={app} onRetry={() => void app.reload()} />
      <FadeIn>
        <LandingHighlight on={!!landed}>
        <Block testID="application-detail">
          {/* Items here do not shrink: they wrap as whole pills. ("↺" over "申诉中" on iOS
              was the pill's own flexWrap, not shrinking — see Badge in ui.tsx.) */}
          <View style={styles.badgeRow}>
            <View testID="status-badge-slot" style={styles.badgeItem}>
              <EnumBadge testID="status-badge" namespace="soul_app.status" table={APPLICATION_BADGES} value={a.status} />
            </View>
            {residence ? (
              <View style={[styles.handler, styles.badgeItem, { borderColor: theme.hair2 }]}>
                <Txt testID="handled-by" variant="label" tone="muted">
                  {t("soul_app.detail.handled_by", { home: residence.home })}
                </Txt>
              </View>
            ) : null}
          </View>
          {note ? (
            <Txt testID="state-note" variant="caption" tone="muted" style={styles.stateNote}>
              {t(note.key, note.params)}
            </Txt>
          ) : null}
          <View style={styles.formTitle}>
            <EnumValue namespace="reincarnation.forms" value={a.desired_form} tone="ink" variant="display" />
          </View>
          <DataRows style={styles.facts}>
            <DataRow label={t("soul_app.detail.created_at")} mono>
              {formatStamp(a.created_at) ?? t("common.value.unrecorded")}
            </DataRow>
            {a.decided_at ? (
              <DataRow label={t("soul_app.detail.decided_at")} mono>
                {formatStamp(a.decided_at) ?? t("common.value.unrecorded")}
              </DataRow>
            ) : null}
            {a.current_step ? (
              <>
                <DataRow label={t("soul_app.detail.current_step")}>
                  <EnumValue namespace="workflow.node_type" value={a.current_step.node_type} />
                </DataRow>
                <DataRow label={t("soul_app.detail.approver_role")}>
                  <EnumValue namespace="users.roles" value={a.current_step.approver_role} />
                </DataRow>
              </>
            ) : null}
            {/* Rebirth stays home since 2027-01-01: only a past decision still says anything here. */}
            {a.cross_civilization ? (
              <DataRow label={t("soul_app.detail.cross_civilization")}>
                {a.target_hall
                  ? t("soul_app.detail.cross_to", { hall: realmLabel(t, a.target_hall.code, a.target_hall.display_name) })
                  : t("soul_app.detail.cross_cancelled")}
              </DataRow>
            ) : null}
          </DataRows>
        </Block>
        </LandingHighlight>

        <PathChangeBlock application={a} onAnswered={app.reload} />

        <Block>
          <SectionLabel style={styles.heading}>
            {t("soul_app.detail.flow")}
          </SectionLabel>
          <Flow steps={buildFlow(a)} />
        </Block>

        {a.statement ? (
          <Block>
            <SectionLabel style={styles.headingTight}>
              {t("soul_app.detail.statement")}
            </SectionLabel>
            <Quote text={a.statement} />
          </Block>
        ) : null}

        {/* The first rejection survives an appeal (first_rejection_reason / first_decided_at);
            applications appealed before those columns existed say "unrecorded", not nothing. */}
        {appealed ? (
          <Block style={{ backgroundColor: theme.s1 }} testID="first-rejection">
            <View style={styles.headingRow}>
              <SectionLabel>{t("soul_app.detail.first_rejection_reason")}</SectionLabel>
              <OneLine testID="first-rejection-at" variant="value" tone="subtle" style={styles.meta}>
                {formatStamp(a.first_decided_at) ?? unrecorded}
              </OneLine>
            </View>
            {a.first_rejection_reason ? (
              <Quote testID="first-rejection-reason" text={a.first_rejection_reason} tone="rejection" />
            ) : (
              <Txt testID="first-rejection-reason" variant="caption" tone="subtle">
                {unrecorded}
              </Txt>
            )}
          </Block>
        ) : null}

        {reason ? (
          <Block style={{ backgroundColor: theme.s1 }} testID="rejection">
            <View style={styles.headingRow}>
              <SectionLabel>
                {t(REASON_LABEL[a.status] ?? "soul_app.detail.rejection_reason")}
              </SectionLabel>
              {a.decided_at ? (
                <OneLine variant="value" tone="subtle" style={styles.meta}>
                  {formatStamp(a.decided_at) ?? ""}
                </OneLine>
              ) : null}
            </View>
            <Quote text={reason} tone="rejection" />
          </Block>
        ) : null}

        {a.appeal_statement ? (
          <Block>
            <SectionLabel style={styles.headingTight}>
              {t("soul_app.detail.appeal_statement")}
            </SectionLabel>
            <Quote text={a.appeal_statement} tone="appeal" />
          </Block>
        ) : null}

        {a.can_appeal ? (
          <Block last testID="appeal" style={styles.appealBlock}>
            <View>
              <SectionLabel>{t("soul_app.detail.appeal")}</SectionLabel>
              <Txt variant="caption" tone="subtle" style={styles.hint}>
                {residence ? t("soul_app.detail.appeal_hint_residing", { home: residence.home }) : t("soul_app.detail.appeal_hint")}
              </Txt>
            </View>
            <Input
              testID="appeal-statement"
              label={t("soul_app.detail.appeal_statement")}
              value={appeal}
              onChangeText={setAppeal}
              multiline
              maxLength={2000}
            />
            {error ? <Notice tone="neg">{t(error.key, error.params)}</Notice> : null}
            <Button
              testID="submit-appeal"
              title={t(busy ? "soul_app.applications.submitting" : "soul_app.detail.appeal_submit")}
              onPress={() => setAsking(true)}
              disabled={!appeal.trim()}
              busy={busy}
            />
            <MfaSheet testID="appeal-confirm-sheet" open={asking} onClose={() => setAsking(false)} closeLabel={t("soul_app.common.cancel")}>
              <Txt variant="title" accessibilityRole="header">
                {t("soul_app.detail.appeal_confirm_title")}
              </Txt>
              <Txt variant="bodyLg">{t("soul_app.detail.appeal_confirm_body")}</Txt>
              <ButtonPair>
                <Button testID="appeal-confirm-cancel" kind="secondary" title={t("soul_app.common.cancel")} onPress={() => setAsking(false)} style={styles.fill} />
                <Button testID="appeal-confirm" title={t("soul_app.detail.appeal_submit")} onPress={() => void submitAppeal()} busy={busy} style={styles.fill} />
              </ButtonPair>
            </MfaSheet>
          </Block>
        ) : null}
      </FadeIn>
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  gone: { opacity: GONE_OPACITY },
  gap4: { marginTop: 4 },
  gap10: { marginTop: 12 },
  /** A11 panel: radius 6 (`radius.dialog`), 16 inside, 12 between the eligibility items. */
  panel: { borderWidth: 1, borderRadius: radius.dialog, padding: space[4], gap: space[3] },
  untilRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space[2] },
  untilDate: { ...typeScale.md },
  /** 12 above and below from the panel's gap, plus 4 each: 16 either side of the hairline. */
  divider: { height: 1, marginVertical: space[1] },
  /** 24 high, 1px ink outline, 12 / 16 600 (the `label` variant is 12 / 18: the nearest on the type scale). */
  forwardTag: { height: 24, borderWidth: 1, borderRadius: radius.control, paddingHorizontal: space[2], justifyContent: "center" },
  forwardText: { fontWeight: "600" },
  appRow: { flexDirection: "row", alignItems: "center", gap: 16, paddingHorizontal: GUTTER, paddingVertical: 16, borderBottomWidth: 1 },
  stack: { gap: 24 },
  note: { borderLeftWidth: 2, paddingLeft: 12 },
  heading: { marginBottom: 12 },
  headingTight: { marginBottom: 12 },
  headingRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 8, marginBottom: 12 },
  meta: { fontSize: typeScale.xs.fontSize },
  forms: { gap: 2 },
  formCard: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingVertical: 16, paddingHorizontal: 16, borderLeftWidth: 2 },
  dot: { marginTop: 4 },
  formName: { flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", columnGap: 8 },
  formCode: { fontSize: typeScale.xs.fontSize },
  statement: { marginTop: 4 },
  formTitle: { marginTop: 16 },
  stateNote: { marginTop: 8 },
  landingRule: { position: "absolute", left: 0, top: 0, bottom: 0, width: 3 },
  landingTag: { position: "absolute", top: 12, right: 12, borderWidth: 1, borderRadius: radius.control, paddingHorizontal: 8, paddingVertical: 2 },
  badgeRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  badgeItem: { flexShrink: 0, maxWidth: "100%" },
  handler: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 4 },
  residenceNote: { flexDirection: "row", gap: 8, paddingVertical: 16, borderBottomWidth: 1 },
  nudge: { marginTop: 4 },
  facts: { marginTop: 16 },
  step: { flexDirection: "row", columnGap: 16 },
  rail: { width: 22, alignItems: "center" },
  stepDot: { width: 11, height: 11, marginTop: 4 },
  stepLine: { flex: 1, width: 1, marginVertical: 4 },
  stepLineDashed: { flex: 1, width: 0, marginVertical: 4, borderLeftWidth: 1, borderStyle: "dashed" },
  stepDotLarge: { width: 16, height: 16, marginTop: 4 },
  railStacked: { width: 16 },
  empty: { alignItems: "center", gap: 12, paddingHorizontal: 24, paddingVertical: 32 },
  center: { textAlign: "center" },
  stepGap: { paddingBottom: 24 },
  stepName: { ...typeScale.md },
  stepWhen: { marginTop: 4 },
  hint: { marginTop: 8 },
  appealBlock: { gap: 16, paddingBottom: 32 },
});
