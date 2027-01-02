/**
 * 滑卡审判(v4 S09,Design 第三~六批):「我手上」的案子叠成三张卡,一次判一件。
 *
 * - 右滑过 35% 宽度(或点 72 的圆钮):通过。希腊要先选文书(《高尔吉亚》/《理想国》),所以弹一个
 *   只有这一问的底页 —— 定稿没有画它,后端要(`greek_account_required`)。面容过后卡片飞出,顶部 3 秒「撤回」,
 *   3 秒到了才发请求(用户 2026-11-14:判过的案子服务端撤不回);判下一张、离开这一页、切到后台都立即发。
 *   「我的 › 落印前先确认」打开时(`prefs.tsx`)没有这 3 秒:先弹回读底页(人名 · 案号 · 判决),按「落印」当场发,不计时。
 * - 左滑过线(或点左边圆钮):卡停在左边,底部弹出「不过」的理由(S10),选够了「不过 · 落印」才可点。
 * - 按住:只认中间圆钮(卡片本身不响应按住,免得和滚动、长按菜单冲突),0.5 秒外圈走满,卡片上浮 26 并浮出
 *   「待定」印;松手后写理由(用户 D5:待定仍必填理由),放进待定分组,换下一张,顶部 5 秒「撤回」。
 * - 埃及:天平判了通过就挡左滑,判了不过就挡右滑 —— 只拖得出 14,同方向的圆钮变淡不可点,提示 2 秒。
 *
 * 发落交给自动选殿;要自选去处或引用条文的案子在官员台做(这里不画那两样)。服务端判不了的
 * (`conclude_refusal` 非空:城隍、候审、防腐、杜阿特未走完、未渡)不进卡堆,仍在队列里。
 * 落印走 `confirmedDecision`(我的 › 批准前验证面容 / 指纹),同其他决定。
 */
import { problemDetail } from "@soulledger/core/api/client";
import { concludeRefusalOf, judgmentApi, type ConcludeJudgmentPayload, type Judgment, type JudgmentDetail } from "@soulledger/core/api/judgment";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Animated, AppState, Easing, BackHandler, Pressable, StyleSheet, View, useWindowDimensions, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Svg, { Circle } from "react-native-svg";

import { submitVerdict } from "../decisions";
import { DECISION_TOAST, confirmedDecision, decisionFailureKind, notConfirmedKey } from "../deviceCheck";
import { ActionButton } from "../kit";
import { EASE, Icon, Txt, motion, radius, space, useI18n, useOnline, useReducedMotion, useReducedMotionDurations, useRemote, useTheme, useToast, useDismissToast, Press } from "../shared";
import { BLOCKED_DRAG, SWIPE_FRACTION, blockedSide, deadlineText, waitedDays, type Side } from "../verdict";
import { ReasonSheet } from "./judgmentActions";
import { PassSheet, RejectSheet, SealReadbackSheet } from "./rejectSheet";
import { sealReadbackWished } from "../prefs";

/** A verdict's haptic, the seal sheet's and the swipe's alike. The system's haptics setting turns it off; a phone without
 *  a motor does nothing, and a rejected promise must not surface as an unhandled one. */
export const buzz = (p: Promise<void>) => void p.catch(() => {});

type T = (key: string, vars?: Record<string, string>) => string;
type Overlay = "reject" | "pass" | "defer" | "readback" | null;

const HOLD_MS = 500;
const HOLD_LIFT = 26;
const UNDO_MS = 5000;
/** 通过之后、发请求之前的撤回窗口。减少动态效果时同样 3 秒(只是没有动画)。 */
export const PASS_UNDO_MS = 3000;
const HINT_MS = 2000;
/** 预取的详情最多算多久的新。 */
const AHEAD_MS = 30_000;
const RING = 30; // 60 的圆钮,外圈半径
const RING_C = 2 * Math.PI * (RING - 2);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);

/** 3 秒内点了「撤回」:什么都没发,卡片回来,不出提示。 */
class Undone extends Error {}
/** 前一件通过被拒、回到了顶上:这一张不判了(它没动过)。 */
class Skipped extends Error {}
/** 通过了、还没发:`commit` 立即发,`undo` 撤回;`settled` 在这一件有了结果时给出是否落印。 */
type PendingPass = { id: string; commit: () => void; undo: () => void; settled: Promise<boolean> };

/**
 * 落印被拒:面容没过、天平、受刑计划、理由各有自己译好的话;别的拒绝(如欧洲未受洗的灵魂不能判炼狱)照服务端
 * 回的那句(`detail` / `error`)写出来(用户 2026-11-13);什么都没回的(断网、5xx 无正文)说一句没成。
 */
export function verdictFailure(t: T, e: unknown): string {
  const unconfirmed = notConfirmedKey(e);
  if (unconfirmed) return t(unconfirmed);
  const refusal = concludeRefusalOf(e);
  if (refusal?.kind === "weighing") return t(`judgment.weighing.errors.${refusal.code}`);
  if (refusal?.kind === "plan") return t(`sentence_plan.errors.${refusal.code}`);
  if (refusal?.kind === "fail_reason") return t(`judgment.fail_reason_errors.${refusal.code}`);
  if (refusal?.code === "heresy_trial_open") return t("judgment.claim.heresy_trial_open");
  return problemDetail(e)?.trim() || t("officer_app.state.error_title");
}

export function SwipeScreen({ onBack }: { onBack: () => void }) {
  const { t } = useI18n();
  const theme = useTheme();
  const toast = useToast();
  const dismissToast = useDismissToast();
  const reduced = useReducedMotion();
  const { offline } = useOnline();
  const { width } = useWindowDimensions();
  const threshold = width * SWIPE_FRACTION;

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onBack();
      return true;
    });
    return () => sub.remove();
  }, [onBack]);

  // ponytail: 只取「我手上」的第一页;卡堆快空时再问一次(判过的、放进待定的服务端已不在这一组)。
  const loadList = useCallback(() => judgmentApi.list({ group: "mine" }).then((r) => r.data.results), []);
  // 拆开取:在整个返回对象上调 `.reload()`,编译器就当它可能被改,连带从 `data` 算出的 `topId`。
  const { data: rows, error: listError, reload: reloadList } = useRemote(loadList);
  const loadCounts = useCallback(() => judgmentApi.queueCounts().then((r) => r.data), []);
  const { data: countsData, reload: reloadCounts } = useRemote(loadCounts);
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  // 落印(用户 2026-11-06):面容 / 指纹一过,卡片就飞出,提交在后台跑。飞出结束到服务端回话之间,那张卡
  // 不在卡堆里(`away`);被拒(网络失败同样)时它回到卡堆顶上,从飞出去的那一侧弹回原位(`back`)。
  const [away, setAway] = useState<string | null>(null);
  const [back, setBack] = useState<{ id: string; x: number } | null>(null);
  const judgeable = (j: Judgment) => !j.conclude_refusal && !done.has(j.id) && j.id !== away;
  // `topId` 直接从 `rows` 算,不经 `stack`:`stack` 与 `top` 会被交给子组件与回调,编译器当它们可能被改,
  // 依赖它的 `loadDetail` 就保不住手写的 useCallback(react-hooks/preserve-manual-memoization)。
  const topId = (rows ?? []).find(judgeable)?.id ?? null;
  const stack = (rows ?? []).filter(judgeable);
  const top = stack[0] ?? null;
  // 顶上那张的详情:埃及要天平的读数(挡哪一边)。
  // 下一张的详情先取好:轮到它时,30 秒内取的那份就是答案;更早的、或没取到的,照旧现取,取到之前不能落印。
  const ahead = useRef<{ id: string; at: number; answer: Promise<JudgmentDetail> } | null>(null);
  const loadDetail = useCallback((): Promise<JudgmentDetail | null> => {
    if (!topId) return Promise.resolve(null);
    const ask = () => judgmentApi.get(topId).then((r) => r.data);
    const early = ahead.current;
    return early?.id === topId && Date.now() - early.at < AHEAD_MS ? early.answer.catch(ask) : ask();
  }, [topId]);
  const { data: detailData } = useRemote(loadDetail);
  const nextId = (rows ?? []).filter(judgeable)[1]?.id ?? null;
  useEffect(() => {
    if (!nextId) return;
    const answer = judgmentApi.get(nextId).then((r) => r.data);
    answer.catch(() => {}); // asked again when its turn comes
    ahead.current = { id: nextId, at: Date.now(), answer };
  }, [nextId]);
  const current = detailData && detailData.id === topId ? detailData : null;
  const blocked = current ? blockedSide(current) : null;

  const [overlay, setOverlay] = useState<Overlay>(null);
  const [busy, setBusy] = useState(false);
  // The cases whose verdict is out: two taps on 确认 before a redraw both read `busy` as false.
  const sending = useRef(new Set<string>());
  const [held, setHeld] = useState(false);
  const [hint, setHint] = useState(false);
  const [undo, setUndo] = useState<Judgment | null>(null);
  const [pending, setPending] = useState<PendingPass | null>(null);
  /** 偏好「落印前先确认」打开时,等回读底页答复的那一印(`prefs.tsx`)。 */
  const [ask, setAsk] = useState<ConcludeJudgmentPayload | null>(null);
  // 每张卡一个 pan:飞出结束、下一张顶上来的那一帧,它的 pan 已经是 0。此前共用一个,要等 useEffect 才归零,
  // 下一张有一帧还在屏外(1.5 倍屏宽)。被拒弹回的那张从飞出去的位置起,在下面的 layout effect 里弹回。
  const pan = useMemo(() => new Animated.Value(back && back.id === topId ? back.x : 0), [topId, back]);
  const backX = back && back.id === topId ? back.x : 0;
  const [hold] = useState(() => new Animated.Value(0));
  // 提示条 2 秒、撤回 5 秒:计时放在 effect 里,不放 ref —— 手势回调在渲染时交给 Gesture,碰到 ref 编译器就拒绝
  // (react-hooks/refs);ui.tsx 的下拉刷新也是回调里只有 state 与 Animated 值。
  useEffect(() => {
    if (!hint) return;
    const id = setTimeout(() => setHint(false), HINT_MS);
    return () => clearTimeout(id);
  }, [hint]);
  useEffect(() => {
    if (!undo) return;
    const id = setTimeout(() => setUndo(null), UNDO_MS);
    return () => clearTimeout(id);
  }, [undo]);

  // 3 秒到了、切到后台、离开这一页(卸载时的 cleanup)都立即发。`commit` / `undo` 是 promise 的 resolve / reject,
  // 只认第一次:撤回之后 cleanup 里那次 `commit` 什么都不做。
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(pending.commit, PASS_UNDO_MS);
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "background") pending.commit();
    });
    return () => {
      clearTimeout(timer);
      sub.remove();
      pending.commit();
    };
  }, [pending]);

  // 飞出去的那一张在飞完之前仍在顶上:等着撤回时不能再判它一次。
  const canAct = !!current && !busy && !offline && overlay === null && pending?.id !== topId;
  const durations = useReducedMotionDurations();

  useEffect(() => {
    hold.setValue(0);
  }, [topId, hold]);

  // 第五十八批 M12:松手回位 160、出曲线、不回弹(此前是 spring,轻弹两下)。减少动态效果时直接回原位。
  const snapBack = useCallback(() => {
    if (reduced) pan.setValue(0);
    else Animated.timing(pan, { toValue: 0, duration: motion.sheetOut, easing: EASE.exit, useNativeDriver: false }).start();
  }, [pan, reduced]);
  // 已经亮着就不再设:否则每一帧拖动都重排一次 2 秒。
  const flashBlocked = () => {
    if (!hint) setHint(true);
  };

  const finish = (id: string) => {
    setDone((prev) => new Set(prev).add(id));
    setOverlay(null);
    void reloadCounts();
    if (stack.length <= 2) void reloadList();
  };

  // 飞出:验证通过的那一刻(`confirmedDecision` 在发请求前调它)。飞完才把卡拿出卡堆;中途被拒就不拿:
  // 被拒时 `setBack` 换了一个新 pan,卡片改绑新 pan,旧 pan 没了子节点就被 Animated detach,detach 会
  // `stopAnimation()` —— 这段飞出以 finished 为 false 收尾,所以下面只在 finished 时 `setAway`。
  const flyOut = <R,>(id: string, x: number, submit: () => Promise<R>): Promise<R> => {
    setOverlay(null);
    // Leaving the screen: the exit curve, like snapBack's return.
    Animated.timing(pan, { toValue: x, duration: durations.sheetOut, easing: EASE.exit, useNativeDriver: false }).start(({ finished }) => {
      if (finished) setAway(id);
    });
    return submit();
  };

  // 不用 `useSubmit`:3 秒撤回期间要放开 `busy`,下一张才能判,而这一件还没发。
  /* eslint-disable no-restricted-syntax */
  // 通过:面容过后先等 3 秒撤回(不占 `busy`,下一张能判;判它就先把这一件发出去)。别的判决直接放行。
  // 「落印前先确认」打开时没有这个窗口:回读底页上按了「落印」就是决定,当场发(WCAG 2.2.1 的「可关」)。
  const undoWindow = (id: string, payload: ConcludeJudgmentPayload, settled: Promise<boolean>): Promise<void> => {
    if (payload.verdict !== "PASSED" || sealReadbackWished()) return Promise.resolve();
    return new Promise<void>((commit, stop) => {
      setPending({ id, commit, undo: () => stop(new Undone()), settled });
      setBusy(false);
      AccessibilityInfo.announceForAccessibility(t("swipe.pass_pending"));
    }).finally(() => {
      setPending(null);
      setBusy(true);
    });
  };

  // 提交期间 `busy`:下一张卡能看,不能落印(`canAct`)。还有一件通过在等撤回时,先把它发出去,它落印了才判这一张;
  // 它被拒回到顶上,这一张就不判了(卡还在卡堆里)。
  const send = (payload: ConcludeJudgmentPayload) => {
    if (!top || busy || sending.current.has(top.id)) return;
    const id = top.id;
    sending.current.add(id);
    const x = (payload.verdict === "PASSED" ? 1.5 : -1.5) * width;
    const before = pending ? (pending.commit(), pending.settled) : Promise.resolve(true);
    let landed: (ok: boolean) => void = () => {};
    const settled = new Promise<boolean>((r) => (landed = r));
    let ok = false;
    setBusy(true);
    before
      .then((prev) => {
        if (!prev) throw new Skipped();
        setBusy(true);
        return confirmedDecision(t("officer_app.biometric.prompt"), () => flyOut(id, x, () => undoWindow(id, payload, settled).then(() => submitVerdict(id, payload))));
      })
      .then(() => {
        // A swipe that lands says nothing itself; the failure an earlier try left up must not outlive it.
        dismissToast(DECISION_TOAST);
        // The same buzz as the seal sheet's for the same verdict (sealSheet.tsx).
        buzz(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success));
        finish(id);
        ok = true;
      })
      .catch((e: unknown) => {
        setOverlay(null);
        if (e instanceof Skipped) return;
        // 撤回:什么都没发,不出提示,卡片从右边回来。
        // 面容没过、服务端拒绝、网络失败:都回到原位,写出原因。卡若已经飞走,从飞出去的那一侧回来。
        if (!(e instanceof Undone)) {
          if (decisionFailureKind(e) === "failure") buzz(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error));
          toast(verdictFailure(t, e), decisionFailureKind(e), DECISION_TOAST);
        }
        setAway(null);
        if (notConfirmedKey(e)) snapBack();
        else setBack({ id, x });
      })
      .finally(() => {
        sending.current.delete(id);
        setBusy(false);
        // 在 `setBusy(false)` 之后:等着它的下一张随后 `setBusy(true)`,不被这里盖掉。
        landed(ok);
      });
  };
  /* eslint-enable no-restricted-syntax */

  // 被拒的那张回到顶上时,它的 pan 从飞出去的位置起(上面的 useMemo),这里在绘制之前开始弹回。
  useLayoutEffect(() => {
    if (backX !== 0) snapBack();
  }, [pan, backX, snapBack]);

  /** 通过:偏好「落印前先确认」关着就直接发(3 秒撤回);开着先停在线上、弹回读底页。 */
  const sealOrAsk = (payload: ConcludeJudgmentPayload) => {
    if (!sealReadbackWished()) return send(payload);
    // Settling onto the line (here, the Greek pass and the reject below): the card arrives and stops — enter, no overshoot.
    Animated.timing(pan, { toValue: threshold, duration: durations.sheetIn, easing: EASE.enter, useNativeDriver: false }).start();
    setAsk(payload);
    setOverlay("readback");
  };
  const pass = () => {
    if (!current) return;
    if (blocked === "right") return flashBlocked();
    Animated.timing(pan, { toValue: threshold, duration: durations.sheetIn, easing: EASE.enter, useNativeDriver: false }).start();
    setOverlay("pass");
  };
  const fail = () => {
    if (!current) return;
    if (blocked === "left") return flashBlocked();
    pending?.commit(); // 判下一张:等着撤回的那一件立即发
    Animated.timing(pan, { toValue: -0.6 * width, duration: durations.sheetIn, easing: EASE.enter, useNativeDriver: false }).start();
    setOverlay("reject");
  };
  const putBack = () => {
    setOverlay(null);
    snapBack();
  };

  // 拖动只在顶上那张卡上,且只认横向;被挡的方向只出得去 14。每次渲染都新建(同 ui.tsx 的下拉刷新):
  // GestureDetector 留着原生的 handler,只换配置与回调,拖到一半重渲染(提示条出现)也不断。
  const drag = Gesture.Pan()
    .withTestId("swipe-drag")
    .runOnJS(true)
    .enabled(canAct)
    .activeOffsetX([-8, 8])
    .failOffsetY([-12, 12])
    .onUpdate((e) => {
      const side: Side = e.translationX < 0 ? "left" : "right";
      if (side === blocked) {
        pan.setValue(Math.sign(e.translationX) * Math.min(Math.abs(e.translationX), BLOCKED_DRAG));
        if (Math.abs(e.translationX) > BLOCKED_DRAG * 2) flashBlocked();
      } else pan.setValue(e.translationX);
    })
    .onEnd((e, ok) => {
      const side: Side = e.translationX < 0 ? "left" : "right";
      if (ok && side !== blocked && Math.abs(e.translationX) > threshold) (side === "right" ? pass : fail)();
      else snapBack();
    });

  // 按住:0.5 秒走满一圈;不到就松手,退回原样(退回是离场,EASE.exit)。
  const holdIn = () => {
    if (!canAct) return;
    pending?.commit();
    // A countdown, not a movement: linear, so the ring's fill is the time held.
    Animated.timing(hold, { toValue: 1, duration: reduced ? 0 : HOLD_MS, easing: Easing.linear, useNativeDriver: false }).start();
  };
  const holdOut = () => {
    if (held) {
      setHeld(false);
      setOverlay("defer");
    } else Animated.timing(hold, { toValue: 0, duration: durations.fade, easing: EASE.exit, useNativeDriver: false }).start();
  };
  const dropHold = () => {
    setOverlay(null);
    Animated.timing(hold, { toValue: 0, duration: durations.fade, easing: EASE.exit, useNativeDriver: false }).start();
  };

  const undoDefer = (j: Judgment) => {
    setUndo(null);
    judgmentApi.undefer(j.id).then(
      () => {
        setDone((prev) => {
          const next = new Set(prev);
          next.delete(j.id);
          return next;
        });
        void reloadList();
        void reloadCounts();
      },
      () => toast(t("officer_app.state.error_title"), "failure")
    );
  };

  const deg = (width / 100) * 6; // 每 100 ≈ 6°,绕底部转
  const rotate = pan.interpolate({ inputRange: [-width, 0, width], outputRange: [`-${deg}deg`, "0deg", `${deg}deg`] });
  const passInk = pan.interpolate({ inputRange: [0, threshold], outputRange: [0, 0.85], extrapolate: "clamp" });
  const failInk = pan.interpolate({ inputRange: [-threshold, 0], outputRange: [0.85, 0], extrapolate: "clamp" });
  const lift = hold.interpolate({ inputRange: [0, 1], outputRange: [0, -HOLD_LIFT] });
  const deferInk = hold.interpolate({ inputRange: [0, 0.6, 1], outputRange: [0, 0, 0.85] });
  const ring = hold.interpolate({ inputRange: [0, 1], outputRange: [RING_C, 0] });

  const n = countsData ? countsData.mine : stack.length;
  const m = countsData?.deferred ?? 0;

  return (
    <View testID="swipe-screen" style={{ flex: 1, backgroundColor: theme.s0 }}>
      <Press
        testID="swipe-screen-back"
        accessibilityRole="button"
        accessibilityLabel={t("officer_app.back")}
        onPress={onBack}
        style={[styles.back, { borderBottomColor: theme.hair }]}
      >
        <Icon name="back" size={16} color={theme.ink} />
        <Txt variant="nav">{t("officer_app.back")}</Txt>
      </Press>
      <View style={styles.head}>
        <Txt variant="title">{t("swipe.title")}</Txt>
        <Txt variant="caption" tone="muted" testID="swipe-count">
          {t("swipe.count", { n: String(n), m: String(m) })}
        </Txt>
      </View>
      {pending ? <UndoBar testID="swipe-pass-undo" text={t("swipe.pass_pending")} onUndo={pending.undo} /> : null}
      {undo ? <UndoBar testID="swipe-undo" text={t("desk.deferred_toast")} onUndo={() => undoDefer(undo)} /> : null}

      <View style={styles.deck}>
        {listError && !rows ? (
          <View style={styles.empty}>
            <Txt variant="body">{t("officer_app.state.error_title")}</Txt>
            <ActionButton testID="swipe-retry" kind="outline" title={t("common.retry")} onPress={() => void reloadList()} />
          </View>
        ) : rows && !top ? (
          <View testID="swipe-empty" style={styles.empty}>
            {theme.civ !== "neutral" ? <Txt variant="title">{t(`empty.${theme.civ}`)}</Txt> : null}
            <Txt variant="body" tone="muted">
              {t("empty.body")}
            </Txt>
          </View>
        ) : (
          // 后面的先画(压在下面)。按下标取,不 reverse:就地翻转让编译器把 `stack`(连同 `topId`)当成会被改动的值。
          [2, 1, 0]
            .filter((depth) => depth < stack.length)
            .map((depth) => {
              const j = stack[depth];
              if (depth > 0) {
                return (
                  <View
                    key={j.id}
                    pointerEvents="none"
                    importantForAccessibility="no-hide-descendants"
                    style={[styles.card, { backgroundColor: theme.s1, borderColor: theme.hair, opacity: depth === 1 ? 0.6 : 0.35, transform: [{ translateY: depth * 12 }, { scale: 1 - depth * 0.05 }] }]}
                  >
                    <CardBody j={j} />
                  </View>
                );
              }
              return (
                <GestureDetector key={j.id} gesture={drag}>
                <Animated.View
                  testID={`swipe-card-${j.id}`}
                  style={[
                    styles.card,
                    { backgroundColor: theme.s1, borderColor: theme.hair2, transformOrigin: "bottom", transform: [{ translateX: pan }, { translateY: lift }, { rotate }] },
                  ]}
                >
                  <CardBody j={j} detail={current} />
                  <Stamp label={t("judgment.verdicts.passed")} color={theme.pos} opacity={passInk} style={{ top: space[6], left: space[5], transform: [{ rotate: "-12deg" }] }} />
                  <Stamp label={t("judgment.verdicts.failed")} color={theme.neg} opacity={failInk} style={{ top: space[6], right: space[5], transform: [{ rotate: "12deg" }] }} />
                  <Stamp label={t("judgment.queue.defer")} color={theme.inkMuted} opacity={deferInk} dashed style={{ top: space[6], alignSelf: "center" }} />
                </Animated.View>
                </GestureDetector>
              );
            })
        )}
      </View>

      {hint ? (
        <View testID="swipe-blocked-hint" accessibilityLiveRegion="polite" style={[styles.hint, { backgroundColor: theme.warnBg }]}>
          <Icon name="info" size={14} color={theme.warn} />
          <Txt variant="caption">{t("reject_reason.eg.scale_decided")}</Txt>
        </View>
      ) : held ? (
        <Txt variant="caption" tone="muted" style={styles.hintText}>
          {t("swipe.hold_release")}
        </Txt>
      ) : null}

      {top ? (
        <View style={styles.controls}>
          <View style={styles.buttons}>
            <RoundButton
              testID="swipe-fail"
              size={60}
              label={t("judgment.verdicts.failed")}
              disabled={!canAct || blocked === "left"}
              border={theme.neg}
              onPress={fail}
            >
              <Icon name="close" size={22} color={theme.neg} strokeWidth={1.6} />
            </RoundButton>
            <Pressable
              testID="swipe-hold"
              accessibilityRole="button"
              accessibilityLabel={t("swipe.hint.hold")}
              accessibilityState={{ disabled: !canAct }}
              disabled={!canAct}
              delayLongPress={HOLD_MS}
              onPressIn={holdIn}
              onLongPress={() => setHeld(true)}
              onPressOut={holdOut}
              style={[styles.round, { width: 60, height: 60, borderColor: theme.faint, opacity: canAct ? 1 : 0.4 }]}
            >
              <Svg width={60} height={60} style={StyleSheet.absoluteFill}>
                <AnimatedCircle
                  cx={RING}
                  cy={RING}
                  r={RING - 2}
                  stroke={theme.ink}
                  strokeWidth={2}
                  fill="none"
                  strokeDasharray={`${RING_C}`}
                  strokeDashoffset={ring}
                  transform={`rotate(-90 ${RING} ${RING})`}
                />
              </Svg>
              <Icon name="clock" size={20} color={theme.ink} />
            </Pressable>
            <RoundButton
              testID="swipe-pass"
              size={72}
              label={t("judgment.verdicts.passed")}
              disabled={!canAct || blocked === "right"}
              fill={theme.ink}
              onPress={pass}
            >
              <Icon name="check" size={26} color={theme.s0} strokeWidth={1.6} />
            </RoundButton>
          </View>
          <View style={styles.labels}>
            <Txt variant="caption" tone="muted">{t("swipe.hint.left")}</Txt>
            <Txt variant="caption" tone="muted">{t("swipe.hint.hold")}</Txt>
            <Txt variant="caption" tone="muted">{t("swipe.hint.right")}</Txt>
          </View>
        </View>
      ) : null}

      {current ? (
        <>
          <RejectSheet key={`reject-${current.id}`} open={overlay === "reject"} judgment={current} busy={busy} onCancel={putBack} onConfirm={send} />
          <PassSheet key={`pass-${current.id}`} open={overlay === "pass"} judgment={current} busy={busy} onCancel={putBack} onConfirm={sealOrAsk} />
          <SealReadbackSheet
            key={`readback-${current.id}`}
            open={overlay === "readback"}
            judgment={current}
            verdict={ask?.verdict ?? null}
            busy={busy}
            onCancel={() => {
              setAsk(null);
              putBack();
            }}
            onConfirm={() => {
              if (ask) send(ask);
              setAsk(null);
            }}
          />
        </>
      ) : null}
      {top ? (
        <ReasonSheet
          key={`defer-${top.id}`}
          open={overlay === "defer"}
          testID="swipe-defer-sheet"
          title={t("officer_app.case.defer_title")}
          body={t("queue.deferred_hint")}
          label={t("officer_app.case.defer_reason")}
          confirm={t("officer_app.case.defer_confirm")}
          data={top}
          onClose={dropHold}
          onSubmit={(reason) =>
            judgmentApi.defer(top.id, reason.trim()).then(() => {
              hold.setValue(0);
              finish(top.id);
              setUndo(top);
              return true as const;
            })
          }
        />
      ) : null}
    </View>
  );
}

/**
 * 卡面:名字、案号与已等几天、期限,和这一文明的读数(地府功 / 过,埃及天平)。
 * 七宗罪不上卡面(用户 2026-11-07):它只在炼狱判决里列 —— 展开详情与判决文书照旧。
 */
function CardBody({ j, detail }: { j: Judgment; detail?: JudgmentDetail | null }) {
  const { t } = useI18n();
  const weighed = detail?.admitted_balance?.weighing?.weighed_verdict;
  return (
    <View style={{ gap: space[2] }}>
      <Txt variant="display">{j.soul_name}</Txt>
      <Txt variant="caption" tone="muted">
        {t("swipe.waited", { case: j.case_number, n: String(waitedDays(j)) })}
      </Txt>
      <Txt variant="caption" tone={j.is_overdue ? "neg" : "muted"} testID={`swipe-deadline-${j.id}`}>
        {`${t("queue.col.deadline")} · ${deadlineText(t, j)}`}
      </Txt>
      {j.civilization === "CHINESE" && j.merit_score != null ? (
        <Txt variant="valueLg">{`${j.merit_score}/${j.demerit_score ?? 0}`}</Txt>
      ) : j.civilization === "EGYPTIAN" && weighed ? (
        <Txt variant="bodyLg">{t(weighed === "FAILED" ? "desk.eg.fail" : "desk.eg.pass")}</Txt>
      ) : null}
    </View>
  );
}

/** 顶部一条「… · 撤回」:待定(5 秒)与通过(3 秒)共用。撤回钮至少 44×44。 */
function UndoBar({ testID, text, onUndo }: { testID: string; text: string; onUndo: () => void }) {
  const { t } = useI18n();
  const theme = useTheme();
  return (
    <View testID={testID} style={[styles.undo, { backgroundColor: theme.ink }]}>
      <Txt variant="body" style={{ color: theme.s0, flex: 1 }}>
        {text}
      </Txt>
      <Press testID={`${testID}-button`} accessibilityRole="button" accessibilityLabel={t("action.undo")} onPress={onUndo} style={styles.undoButton}>
        <Txt variant="nav" style={{ color: theme.s0 }}>
          {t("action.undo")}
        </Txt>
      </Press>
    </View>
  );
}

function Stamp({ label, color, opacity, dashed, style }: { label: string; color: string; opacity: Animated.AnimatedInterpolation<number>; dashed?: boolean; style: ViewStyle }) {
  return (
    <Animated.View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      style={[styles.stamp, { borderColor: color, borderStyle: dashed ? "dashed" : "solid", opacity }, style]}
    >
      <Txt variant="title" style={{ color }}>
        {label}
      </Txt>
    </Animated.View>
  );
}

function RoundButton({
  testID,
  size,
  label,
  disabled,
  border,
  fill,
  onPress,
  children,
}: {
  testID: string;
  size: number;
  label: string;
  disabled: boolean;
  border?: string;
  fill?: string;
  onPress: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.round,
        { width: size, height: size, borderColor: border ?? fill ?? theme.faint, backgroundColor: fill ?? "transparent", opacity: disabled ? 0.4 : pressed ? 0.75 : 1 },
      ]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  back: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[5], borderBottomWidth: 1 },
  head: { paddingHorizontal: space[5], paddingTop: space[4], gap: space[1] },
  undo: { flexDirection: "row", alignItems: "center", gap: space[3], marginHorizontal: space[5], marginTop: space[3], paddingHorizontal: space[4], minHeight: 44, borderRadius: radius.control },
  undoButton: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  deck: { flex: 1, margin: space[5] },
  card: { ...StyleSheet.absoluteFill, borderWidth: 1, borderRadius: radius.dialog, padding: space[5] },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: space[3] },
  stamp: { position: "absolute", borderWidth: 2, borderRadius: radius.control, paddingHorizontal: space[3], paddingVertical: space[1] },
  hint: { flexDirection: "row", alignItems: "center", gap: space[2], marginHorizontal: space[5], padding: space[3], borderRadius: radius.control },
  hintText: { textAlign: "center", paddingHorizontal: space[5] },
  controls: { paddingHorizontal: space[5], paddingBottom: space[5], gap: space[2] },
  buttons: { flexDirection: "row", alignItems: "center", justifyContent: "space-evenly" },
  round: { borderRadius: radius.pill, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  labels: { flexDirection: "row", justifyContent: "space-between" },
});
