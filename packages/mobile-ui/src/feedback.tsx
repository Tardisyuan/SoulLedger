/**
 * Transient feedback: the toast (第三十批: card2 with a 3px rule on its left in the semantic colour, above the
 * tab bar, 16 from the sides; a success stays 4s, a notice 6s, a failure until it is closed; at most 3 stacked,
 * the newest at the bottom). It rises 8 as it fades in over 160 on the enter curve and sinks back as it fades out over 160
 * on the exit curve, as the web's toast (第五十八批 M2); under reduce motion an 80 fade, no rise (M3). And `Sheet`, v2's bottom sheet, at the end. The sign-out
 * confirmation is in `logout.tsx`: it reads `loginRules`, which the officer app (it shares this
 * file) has no use for.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ANIMATION_SOURCE,
  BottomSheetBackdrop,
  BottomSheetModal,
  BottomSheetScrollView,
  useBottomSheetInternal,
  useGestureEventsHandlersDefault,
  type BottomSheetBackdropProps,
} from "@gorhom/bottom-sheet";
import { Animated, BackHandler, Dimensions, Keyboard, Pressable, StyleSheet, View, type ScrollView, type TextInput } from "react-native";
import Reanimated, { Easing, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon } from "./emblems";
import { useI18n } from "./i18n";
import { curves, motion, radius, touch } from "./theme";
import { EASE, InSheetContext, SheetRevealContext, Txt, useReducedMotion, useReducedMotionDurations, useTheme, Press } from "./ui";

/** 第五十八批 M2: the web's toast rise, in pt. */
export const TOAST_RISE_PT = 8;

type ToastKind = "success" | "info" | "failure";
/**
 * `key`: toasts that report the same thing (one decision's outcome, retried) share a key, and a new one replaces
 * the shown one instead of stacking under it -- a cancelled check's line otherwise stayed on screen after the
 * retry that succeeded (官员端真机 2026-11-14, a failure stays until it is closed).
 */
/**
 * `action`: a text button at the toast's right (Design v4 第六十一批 三: 「重试」 after a mark that did not reach the
 * server). Pressing it runs the action and takes the toast down.
 */
export type ToastAction = { label: string; onPress: () => void };
type Show = (message: string, kind?: ToastKind, key?: string, action?: ToastAction) => void;
type Item = { message: string; kind: ToastKind; id: number; key?: string; action?: ToastAction };

/** 第三十批: at most three at once; a fourth pushes the oldest out. */
const MAX_TOASTS = 3;

/** Without a provider (a screen rendered alone in a test) a toast is a no-op, not a crash. */
const ToastContext = createContext<Show>(() => {});
export const useToast = () => useContext(ToastContext);
/** Takes down the toast shown with `key` (if any): a decision that succeeds silently clears the failure it replaced. */
const DismissContext = createContext<(key: string) => void>(() => {});
export const useDismissToast = () => useContext(DismissContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Item[]>([]);
  const seq = useRef(0);
  const show = useCallback<Show>(
    (message, kind = "success", key, action) =>
      setToasts((list) => [...list.filter((x) => key === undefined || x.key !== key), { message, kind, key, action, id: ++seq.current }].slice(-MAX_TOASTS)),
    []
  );
  const close = useCallback((id: number) => setToasts((list) => list.filter((x) => x.id !== id)), []);
  const dismiss = useCallback((key: string) => setToasts((list) => list.filter((x) => x.key !== key)), []);
  return (
    <ToastContext.Provider value={show}>
      <DismissContext.Provider value={dismiss}>
      {children}
      {toasts.length ? (
        <View pointerEvents="box-none" style={styles.stack}>
          {toasts.map((item, i) => (
            // The newest carries `toast`: what a screen just said (older ones are `toast-earlier`).
            <Toast key={item.id} item={item} newest={i === toasts.length - 1} onGone={close} />
          ))}
        </View>
      ) : null}
      </DismissContext.Provider>
    </ToastContext.Provider>
  );
}

function Toast({ item, newest, onGone }: { item: Item; newest: boolean; onGone: (id: number) => void }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const durations = useReducedMotionDurations();
  const reduced = useReducedMotion();
  const [opacity] = useState(() => new Animated.Value(0));
  const failure = item.kind === "failure";
  const bar = failure ? t.neg : item.kind === "success" ? t.pos : t.hair2;
  const icon = failure ? "alert" : item.kind === "success" ? "check" : "info";
  const leave = useCallback(() => {
    Animated.timing(opacity, { toValue: 0, duration: durations.toastOut, easing: EASE.exit, useNativeDriver: true }).start(() => onGone(item.id));
  }, [opacity, durations.toastOut, onGone, item.id]);
  useEffect(() => {
    Animated.timing(opacity, { toValue: 1, duration: durations.toastIn, easing: EASE.enter, useNativeDriver: true }).start();
    // A failure often leaves a draft for the person to deal with: it stays until it is closed.
    if (failure) return;
    const timer = setTimeout(leave, item.kind === "success" ? durations.toastHold : durations.toastInfoHold);
    return () => clearTimeout(timer);
  }, [opacity, durations, failure, item.kind, leave]);
  return (
    <Animated.View
      pointerEvents={failure || item.action ? "box-none" : "none"}
      accessibilityLiveRegion="polite"
      accessibilityRole="alert"
      style={[
        styles.toast,
        { opacity, backgroundColor: t.s2, borderColor: t.hair2, borderLeftColor: bar },
        reduced ? null : { transform: [{ translateY: opacity.interpolate({ inputRange: [0, 1], outputRange: [TOAST_RISE_PT, 0] }) }] },
      ]}
    >
      <View style={styles.toastIcon}>
        <Icon name={icon} size={15} color={failure ? t.neg : item.kind === "success" ? t.pos : t.inkMuted} strokeWidth={1.5} />
      </View>
      <Txt testID={newest ? "toast" : "toast-earlier"} variant="body" style={styles.toastText}>
        {item.message}
      </Txt>
      {item.action ? (
        <Press
          testID={newest ? "toast-action" : undefined}
          accessibilityRole="button"
          onPress={() => {
            item.action?.onPress();
            onGone(item.id);
          }}
          style={styles.toastAction}
        >
          <Txt variant="body" style={[styles.toastActionText, { color: t.ink }]}>
            {item.action.label}
          </Txt>
        </Press>
      ) : null}
      {failure ? (
        <Press
          testID={newest ? "toast-close" : undefined}
          accessibilityRole="button"
          accessibilityLabel={tr("common.close")}
          onPress={() => onGone(item.id)}
          style={styles.toastClose}
        >
          <Icon name="close" size={14} color={t.faintText} strokeWidth={1.4} />
        </Press>
      ) : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  // Above the tab bar, 16 from the sides (第三十批 窄屏), and above a case's row of buttons (二行的「下一件」最高).
  stack: { position: "absolute", left: 16, right: 16, bottom: 156, gap: 8 },
  toast: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    paddingLeft: 16,
    paddingRight: 4,
    paddingVertical: 12,
    borderWidth: 1,
    borderLeftWidth: touch.toastBar,
    borderRadius: radius.dialog,
  },
  toastIcon: { paddingVertical: 4 },
  toastText: { flex: 1, paddingVertical: 0, paddingRight: 12 },
  // A text button (第六十一批 三), underlined like the web's; a 44pt target.
  toastAction: { minHeight: touch.controlSm, marginVertical: -12, paddingHorizontal: 8, justifyContent: "center" },
  toastActionText: { textDecorationLine: "underline" },
  // The close is a 44pt target in the toast's corner.
  toastClose: { width: touch.controlSm, height: touch.controlSm, marginVertical: -12, alignItems: "center", justifyContent: "center" },
});

/**
 * A bottom sheet (v2 动效, 交互与动效 第 2 轮 原型 06) on @gorhom/bottom-sheet: it opens
 * over 240ms on the enter curve (`motion.sheetIn`), closes over 160 on the exit curve (`motion.sheetOut`; both 0 under
 * reduce-motion), drags down to close past 90pt or 0.6pt/ms (`useSheetGestures`), and also
 * closes on the scrim, on Android's back key, and from whatever button the caller puts
 * in it. Controlled — `open` in, `onClose` out, whichever way it was closed — so a
 * caller holds one boolean, as it did with the `Modal` this replaces. Square, no
 * shadow, a 1px top edge in `edge` (补足 A2). Needs `BottomSheetModalProvider` above
 * (navigation.tsx); the sheet renders in that provider, so it sees only its contexts.
 * Under reduce motion (第六十批 P4) it does not slide: it stands in place and fades in / out over `motion.reduced` (80),
 * and the scrim fades on the same value, so the two start and end together.
 */
/** 交互与动效 第 2 轮 原型 06: a release past 90pt, or faster than 0.6pt/ms downward, closes. */
export const SHEET_CLOSE_DRAG_PT = 90;
export const SHEET_CLOSE_SPEED_PT_PER_MS = 0.6;

/** 第 2 轮 §一 ease.enter / ease.exit / ease.standard: the shared curves (the web's --ease-*), as Reanimated easings (the sheet runs them in worklets). */
const EASE_ENTER = Easing.bezier(...curves.enter);
const EASE_EXIT = Easing.bezier(...curves.exit);
const EASE_STANDARD = Easing.bezier(...curves.standard);

/** `velocityY` is Gesture Handler's, in pt per SECOND. */
export function sheetReleaseCloses(translationY: number, velocityY: number): boolean {
  "worklet";
  return translationY > SHEET_CLOSE_DRAG_PT || velocityY / 1000 > SHEET_CLOSE_SPEED_PT_PER_MS;
}

/**
 * The library's own drag handling, with its release swapped for the prototype's: it
 * decides by snap-point projection, which has no distance or speed to name. Closing
 * runs `sheetOut` (close 160), springing back `sheetIn` (240); both 0 under
 * reduce-motion. The upward pull keeps the library's resistance (√d × 2.5: ≈16pt at 40).
 */
export function useSheetGestures() {
  const handlers = useGestureEventsHandlersDefault();
  const { animatedDetentsState, animateToPosition } = useBottomSheetInternal();
  const { sheetIn, sheetOut } = useReducedMotionDurations();
  const handleOnEnd: typeof handlers.handleOnEnd = useCallback(
    (source, payload) => {
      "worklet";
      const { closedDetentPosition, highestDetentPosition } = animatedDetentsState.get();
      if (closedDetentPosition === undefined || highestDetentPosition === undefined) return handlers.handleOnEnd(source, payload);
      const close = sheetReleaseCloses(payload.translationY, payload.velocityY);
      animateToPosition(close ? closedDetentPosition : highestDetentPosition, ANIMATION_SOURCE.GESTURE, 0, {
        duration: close ? sheetOut : sheetIn,
        easing: close ? EASE_EXIT : EASE_STANDARD,
      });
    },
    [handlers, animatedDetentsState, animateToPosition, sheetIn, sheetOut]
  );
  return { ...handlers, handleOnEnd };
}

export function Sheet({ open, onClose, edge, closeLabel, children }: { open: boolean; onClose: () => void; edge: string; closeLabel: string; children: ReactNode }) {
  const t = useTheme();
  const ref = useRef<BottomSheetModal>(null);
  const { sheetIn, sheetOut } = useReducedMotionDurations();
  const reduced = useReducedMotion();
  // Not the library's `useBottomSheetTimingConfigs`: it reads a duration of 0 (reduce motion) as "not given" and slides for 250.
  const timing = useMemo(() => ({ duration: sheetIn, easing: EASE_ENTER }), [sheetIn]);
  // 第六十批 P4: one opacity for the sheet and its scrim under reduce motion.
  const fade = useSharedValue(1);
  const fadeStyle = useAnimatedStyle(() => ({ opacity: fade.get() }));
  // Dismiss only a sheet that is up. Calling `dismiss()` on one that never opened (the mount,
  // `open` false) or already closed itself (a drag, the scrim) left @gorhom's modal status stuck at
  // DISMISSING, and every later `present()` rendered an empty portal: the long-lamp confirm did
  // not open on a post's first tap, and never again after a drag-close (emulator, 2026-10-01,
  // traced with the library's own logging: `handlePresent … status:6`).
  const up = useRef(false);
  // While it slides away it shows what it showed, and takes no touch. Callers clear the state the content reads in the
  // same press that closes it: live, 取消 turned 「不属实」's sheet into 「属实」's on its way down, its 确认 still pressable.
  const [held, setHeld] = useState<ReactNode>(children);
  if (open && held !== children) setHeld(children);
  useEffect(() => {
    if (open && !up.current) {
      up.current = true;
      if (reduced) {
        fade.set(0);
        // `Never`: Reanimated's default (System) jumps straight to the end under reduce motion, and this fade is the
        // reduced-motion version itself — an opacity change, which reduce motion allows.
        fade.set(withTiming(1, { duration: motion.reduced, easing: EASE_ENTER, reduceMotion: ReduceMotion.Never }));
      }
      ref.current?.present();
    } else if (!open && up.current) {
      up.current = false;
      // Left up, Android hands the keyboard to the page's first field as the sheet's own goes (评议, emulator 2027-01-02).
      Keyboard.dismiss();
      if (!reduced) {
        ref.current?.dismiss({ duration: sheetOut, easing: EASE_EXIT });
        return;
      }
      // Fade where it stands, then take it down without a slide.
      fade.set(withTiming(0, { duration: motion.reduced, easing: EASE_EXIT, reduceMotion: ReduceMotion.Never }));
      const gone = setTimeout(() => ref.current?.dismiss({ duration: 0 }), motion.reduced);
      return () => clearTimeout(gone);
    }
  }, [open, sheetOut, reduced, fade]);
  // Only a sheet that closed itself (a drag, the scrim) tells the caller. One the caller closed is gone a slide later,
  // when the caller may have opened the next: 「通过」's sheet closed the read-back that had just replaced it.
  const dismissed = useCallback(() => {
    if (!up.current) return;
    up.current = false;
    onClose();
  }, [onClose]);
  useEffect(() => {
    if (!open) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [open, onClose]);
  const sheetInsets = useSafeAreaInsets();
  // The sheet is already as tall as the screen when its content is long (改派: six people, a reason, 确认), so the
  // keyboard cannot lift it: instead the content gets the keyboard's height as room at the bottom, and a focused
  // field is scrolled until it and about one button under it sit above the keyboard (2026-10-17 simulator).
  const scrollRef = useRef<ScrollView>(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const pending = useRef<TextInput | null>(null);
  const BELOW_FIELD = 80;
  const offset = useRef(0);
  const scrollToField = useCallback((field: TextInput | null, height: number) => {
    if (!field || !height) return;
    field.measureInWindow((_x, y, _w, h) => {
      const keyboardTop = Dimensions.get("window").height - height;
      const overlap = y + h + BELOW_FIELD - keyboardTop;
      if (overlap > 0) scrollRef.current?.scrollTo({ y: offset.current + overlap, animated: true });
    });
  }, []);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", (e) => {
      const height = e.endCoordinates.height;
      setKeyboardHeight(height);
      scrollToField(pending.current, height);
    });
    const hide = Keyboard.addListener("keyboardDidHide", () => {
      setKeyboardHeight(0);
      pending.current = null;
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [scrollToField]);
  const reveal = useCallback(
    (field: TextInput | null) => {
      pending.current = field;
      if (keyboardHeight) scrollToField(field, keyboardHeight);
    },
    [keyboardHeight, scrollToField]
  );
  const backdrop = useCallback(
    (props: BottomSheetBackdropProps) =>
      reduced ? (
        <Reanimated.View testID="sheet-scrim" style={[props.style, { backgroundColor: t.scrim }, fadeStyle]}>
          <Pressable accessibilityRole="button" accessibilityLabel={closeLabel} onPress={onClose} style={StyleSheet.absoluteFill} />
        </Reanimated.View>
      ) : (
        <BottomSheetBackdrop
          {...props}
          appearsOnIndex={0}
          disappearsOnIndex={-1}
          opacity={1}
          pressBehavior="close"
          accessibilityLabel={closeLabel}
          style={[props.style, { backgroundColor: t.scrim }]}
        />
      ),
    [t.scrim, closeLabel, reduced, fadeStyle, onClose]
  );
  return (
    <BottomSheetModal
      ref={ref}
      // The library's default makes the whole sheet ONE element on iOS: VoiceOver could not reach a single button in it.
      accessible={false}
      onDismiss={dismissed}
      animationConfigs={timing}
      gestureEventsHandlersHook={useSheetGestures}
      backdropComponent={backdrop}
      style={reduced ? fadeStyle : undefined}
      backgroundStyle={{ backgroundColor: t.s1, borderRadius: 0, borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet, borderTopWidth: 1, borderTopColor: edge }}
      handleIndicatorStyle={{ backgroundColor: t.hair2 }}
      // The keyboard lifts the sheet with the focused field (its Inputs are BottomSheetTextInput, see
      // InSheetContext); a drag on the sheet puts the keyboard away, and closing it puts the sheet back.
      keyboardBehavior="interactive"
      keyboardBlurBehavior="restore"
      enableBlurKeyboardOnGesture
      android_keyboardInputMode="adjustResize"
      // Content taller than the screen (改派: six people, 更多, a reason, 确认) scrolls inside the sheet instead of
      // running off the bottom, and the sheet stops under the status bar (2026-10-17 simulator: 确认 was unreachable).
      topInset={sheetInsets.top}
    >
      <BottomSheetScrollView
        ref={scrollRef as never}
        keyboardShouldPersistTaps="handled"
        onScroll={(e) => {
          offset.current = e.nativeEvent.contentOffset.y;
        }}
        contentContainerStyle={{ paddingBottom: keyboardHeight }}
      >
        <InSheetContext.Provider value>
          <SheetRevealContext.Provider value={reveal}>
            {/* `pointerEvents` reaches the native view a few frames late: 确认 41ms after 取消 still sent (emulator, 2027-01-02).
                The capture reads the ref in the touch itself. */}
            <View pointerEvents={open ? "auto" : "none"} onStartShouldSetResponderCapture={() => !up.current}>
              {open ? children : held}
            </View>
          </SheetRevealContext.Provider>
        </InSheetContext.Provider>
      </BottomSheetScrollView>
    </BottomSheetModal>
  );
}
