/**
 * 抢转生名额的候场页(用户 2027-01-01):从「转生申请」的名额卡进来,一进来就要号。
 *
 * 开抢前 10 分钟开。那时在场的人到点抽签排号,之后才来的排在后面;号在服务端留 5 分钟(`apps/reincarnation/seats.py`),
 * 所以离开、锁屏、断网再回来都接着排。这一页只照着服务端的话画:前面几位、剩几个、约多久;结果也在这一页说。
 */
import { rebirthGrabWait, soulApi, soulErrorCode, soulErrorMessage, soulErrorStatus, type RebirthGrabWait, type SoulErrorMessage } from "@soulledger/core/api/soul";
import { useNavigation, useRoute, type NavigationProp, type RouteProp } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";

import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { space, STATE_WORD } from "@soulledger/mobile-ui/src/theme";
import { Block, Button, Loader, markWritten, Notice, Screen, Txt, useAnnounceOnMount, useTheme } from "@soulledger/mobile-ui/src/ui";
import type { AppStackParams } from "../navTypes";
import { formatStamp } from "../rules";

/** A failure that says nothing about the places (offline, a 5xx): ask again after this long, the number is kept. */
const RECONNECT_SECONDS = 5;

type Room =
  | { at: "wait"; wait: RebirthGrabWait | null; /** Ahead at first: what the bar measures from. */ from: number; lost: boolean }
  | { at: "held"; until: string | null }
  | { at: "full" }
  | { at: "error"; message: SoulErrorMessage };

type Wait = Extract<Room, { at: "wait" }>;
const ENTERING: Wait = { at: "wait", wait: null, from: 0, lost: false };

/** nginx answers a crowd without a number: what the server said before still stands. */
function waiting(before: Room, wait: RebirthGrabWait): Room {
  const known = before.at === "wait" ? before : ENTERING;
  if (wait.ahead === null && !wait.opensAt && known.wait) return { ...known, lost: false };
  return { at: "wait", wait, from: Math.max(known.from, wait.ahead ?? 0), lost: false };
}

function useRoom(): [Room, () => void] {
  const [room, setRoom] = useState<Room>(ENTERING);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let over = false;
    let asking = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (next: Room) => {
      over = true;
      setRoom(next);
    };
    const ask = async () => {
      if (over || asking) return;
      asking = true;
      clearTimeout(timer);
      let seconds = RECONNECT_SECONDS;
      try {
        const seat = await soulApi.grabRebirthSeat();
        if (!over) settle({ at: "held", until: seat.held_until });
      } catch (e) {
        if (over) return;
        const wait = rebirthGrabWait(e);
        const status = soulErrorStatus(e);
        const code = soulErrorCode(e);
        if (wait) {
          seconds = wait.seconds;
          setRoom((before) => waiting(before, wait));
        } else if (code === "rebirth_seat_held") settle({ at: "held", until: null }); // taken; its answer never arrived
        else if (code === "rebirth_grab_full") {
          markWritten(); // the card behind this page still offers a place
          settle({ at: "full" });
        } else if (status === null || status >= 500) setRoom((before) => (before.at === "wait" ? { ...before, lost: true } : before));
        else settle({ at: "error", message: soulErrorMessage(e) });
      } finally {
        asking = false;
      }
      // Up to a second more, so that a batch does not come back in the same instant.
      if (!over) timer = setTimeout(() => void ask(), (seconds + Math.random()) * 1000);
    };
    void ask();
    // Timers stand still while the phone is locked: back in front, ask at once.
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void ask();
    });
    return () => {
      over = true;
      clearTimeout(timer);
      sub.remove();
    };
  }, [turn]);
  const again = () => {
    setRoom(ENTERING);
    setTurn((n) => n + 1);
  };
  return [room, again];
}

/** "09:58" until `iso`, each second. Not a live region: a screen reader would never stop. */
function Countdown({ iso }: { iso: string }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.ceil((Date.parse(iso) - now) / 1000));
  const clock = `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`;
  return (
    <View>
      <Txt testID="room-opens" variant="caption" tone="muted">{t(left ? "soul_app.seat.opens_in" : "soul_app.seat.numbering")}</Txt>
      <Txt testID="room-countdown" variant="valueLg" style={STATE_WORD}>{clock}</Txt>
    </View>
  );
}

function Waiting({ room }: { room: Wait }) {
  const theme = useTheme();
  const { t } = useI18n();
  const { wait, from } = room;
  const lost = room.lost ? <Notice testID="room-lost" tone="neutral">{t("soul_app.seat.reconnecting")}</Notice> : null;
  if (!wait || (wait.ahead === null && !wait.opensAt))
    return (
      <>
        <Loader />
        <Txt testID="room-gate" variant="bodyLg" accessibilityLiveRegion="polite">{t("soul_app.seat.numbering")}</Txt>
        {lost}
      </>
    );
  if (wait.opensAt)
    return (
      <>
        <Countdown iso={wait.opensAt} />
        <Txt testID="room-rule" variant="body">{t("soul_app.seat.prequeue_rule")}</Txt>
        <Txt variant="caption" tone="muted">{t("soul_app.seat.prequeue_leave")}</Txt>
        {lost}
      </>
    );
  const ahead = wait.ahead ?? 0;
  const done = from > 0 ? 1 - ahead / from : 0;
  const minutes = Math.ceil(wait.estimate / 60);
  return (
    <>
      <View accessible accessibilityLiveRegion="polite">
        <Txt variant="caption" tone="muted">{t("soul_app.seat.ahead_label")}</Txt>
        <Txt testID="room-ahead" variant="valueLg" style={STATE_WORD}>{t("soul_app.seat.ahead", { n: String(ahead) })}</Txt>
        <Txt testID="room-estimate" variant="bodyLg">
          {wait.estimate < 60 ? t("soul_app.seat.estimate_seconds", { n: String(wait.estimate) }) : t("soul_app.seat.estimate_minutes", { n: String(minutes) })}
        </Txt>
      </View>
      <View
        testID="room-bar"
        accessibilityRole="progressbar"
        accessibilityValue={{ min: 0, max: 100, now: Math.round(done * 100) }}
        style={[styles.track, { backgroundColor: theme.hair }]}
      >
        <View style={[styles.fill, { width: `${done * 100}%`, backgroundColor: theme.ink }]} />
      </View>
      {wait.left === null ? null : (
        <Txt testID="room-left" variant="body">
          {t(ahead >= wait.left ? "soul_app.seat.left_tight" : "soul_app.seat.grab_left", { n: String(wait.left) })}
        </Txt>
      )}
      <Txt variant="caption" tone="muted">{t("soul_app.seat.line_leave")}</Txt>
      {lost}
    </>
  );
}

/** What came of it, read out as it appears. */
function Result({ testID, title, lines }: { testID: string; title: string; lines: (string | null)[] }) {
  const said = lines.filter((line) => line !== null);
  useAnnounceOnMount([title, ...said].join(" "));
  return (
    <View style={styles.result}>
      <Txt testID={testID} variant="title">{title}</Txt>
      {said.map((line) => <Txt key={line} variant="body" tone="muted">{line}</Txt>)}
    </View>
  );
}

export function SeatRoomScreen() {
  const { t } = useI18n();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const { position, nextOpening } = useRoute<RouteProp<AppStackParams, "SeatRoom">>().params;
  const [room, again] = useRoom();
  return (
    <Screen testID="seat-room">
      <Block last style={styles.stack}>
        {room.at === "wait" ? <Waiting room={room} /> : null}
        {room.at === "held" ? (
          <Result
            testID="room-held"
            title={t("soul_app.seat.held_GRAB")}
            lines={[room.until ? t("soul_app.seat.held_until", { date: formatStamp(room.until) ?? "" }) : null]}
          />
        ) : null}
        {room.at === "full" ? (
          <Result
            testID="room-full"
            title={t("soul_app.errors.rebirth_grab_full")}
            lines={[
              position ? t("soul_app.seat.still_in_line", { n: String(position) }) : null,
              nextOpening ? t("soul_app.seat.next_open", { date: formatStamp(nextOpening) ?? "" }) : null,
            ]}
          />
        ) : null}
        {room.at === "error" ? (
          <Notice testID="room-error" tone="neg" onRetry={again}>{t(room.message.key, room.message.params)}</Notice>
        ) : null}
        {room.at === "wait" ? null : (
          <Button testID="room-back" kind="secondary" title={t("soul_app.seat.back")} onPress={() => navigation.goBack()} />
        )}
      </Block>
    </Screen>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space[5] },
  track: { height: 4, overflow: "hidden" },
  fill: { height: 4 },
  result: { gap: space[2] },
});
