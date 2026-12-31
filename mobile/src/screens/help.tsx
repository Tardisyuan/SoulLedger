/**
 * 帮助 (Design 第二十八批 S5): the questions people ask, in three groups, each question opening its answer in place
 * (the first-version answers are Design's words, in the language bundles). Under the list: 「没找到答案？」 and
 * 「写给本殿」, which goes to the feedback form.
 *
 * The sign-in page reaches the same screen as 「登录遇到问题」 with `only: "login"`: only 登录与账号, and no way to write
 * (a letter needs a signed-in soul), and where each hall's counter is (`GET /soul-auth/halls/`, public): 「到本殿窗口办理」
 * says nothing to someone who cannot sign in to see which hall that is. That is why this screen reads the session and nothing else -- it works signed out.
 */
import { soulApi, type SoulHall } from "@soulledger/core/api/soul";
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { civKey } from "@soulledger/core/domain/sentenceNodeStates";

import { useChat } from "../chat";
import { Icon } from "@soulledger/mobile-ui/src/emblems";
import { family } from "@soulledger/mobile-ui/src/fonts";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { useSession } from "../session";
import { Button, Screen, SectionLabel, Skeleton, Txt, useLayout, useRemote, useTheme, Press } from "@soulledger/mobile-ui/src/ui";
import { radius } from "@soulledger/mobile-ui/src/theme";
import type { AppStackParams } from "../navTypes";
import { useCurrentHall } from "../useCurrentHall";

/** [id, question key, answer key]. Written out so the copy harvest and the bundles' parity tests see every key. */
type Faq = readonly [string, string, string];
const GROUPS: readonly { id: "login" | "visit" | "contact" | "terms"; title: string; items: readonly Faq[] }[] = [
  {
    id: "login",
    title: "soul_app.help.group_login",
    items: [
      ["login", "soul_app.help.q_login", "soul_app.help.a_login"],
      ["forgot", "soul_app.help.q_forgot", "soul_app.help.a_forgot"],
      ["phone", "soul_app.help.q_phone", "soul_app.help.a_phone"],
    ],
  },
  { id: "visit", title: "soul_app.help.group_visit", items: [["slip", "soul_app.help.q_slip", "soul_app.help.a_slip"]] },
  { id: "contact", title: "soul_app.help.group_contact", items: [["contact", "soul_app.help.q_contact", "soul_app.help.a_contact"]] },
  // The words the pages use without saying what they mean (review 2026-11-01), the three appeals first.
  {
    id: "terms",
    title: "soul_app.help.group_terms",
    items: [
      ["appeals", "soul_app.help.q_appeals", "soul_app.help.a_appeals"],
      ["merit", "soul_app.help.q_merit", "soul_app.help.a_merit"],
      ["disposition", "soul_app.help.q_disposition", "soul_app.help.a_disposition"],
      ["sentence", "soul_app.help.q_sentence", "soul_app.help.a_sentence"],
      ["cooldown", "soul_app.help.q_cooldown", "soul_app.help.a_cooldown"],
      ["residing", "soul_app.help.q_residing", "soul_app.help.a_residing"],
      ["hall", "soul_app.help.q_hall", "soul_app.help.a_hall"],
    ],
  },
];

function Question({ item }: { item: Faq }) {
  const theme = useTheme();
  const { t } = useI18n();
  const { gutter } = useLayout();
  const [id, q, a] = item;
  const [open, setOpen] = useState(false);
  // 「受刑计划」 in 地府, 「去处计划」 elsewhere (v4 batch 12 §1): by the signed-in soul's home civilization.
  const { state } = useSession();
  const home = state.status === "signedIn" ? state.profile.home_civilization : undefined;
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: theme.hair }}>
      <Press
        testID={`help-q-${id}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={[styles.row, { paddingHorizontal: gutter }]}
      >
        <Txt variant="bodyLg" style={styles.fill}>
          {t(civKey(t, q, home))}
        </Txt>
        <Icon name={open ? "chevronDown" : "chevron"} size={14} color={theme.inkSubtle} />
      </Press>
      {open ? (
        <Txt testID={`help-a-${id}`} variant="bodyLg" tone="muted" style={[styles.answer, { paddingHorizontal: gutter }]}>
          {t(civKey(t, a, home))}
        </Txt>
      ) : null}
    </View>
  );
}

type Visit = Record<string, string> | undefined;

/** The hall's own words on where its counter is; a hall that has filled in nothing says so. */
export function VisitLines({ visit, testID }: { visit: Visit; testID: string }) {
  const { t } = useI18n();
  const lines = (
    [
      ["address", "soul_app.help.address"],
      ["hours", "soul_app.help.hours"],
      ["phone", "soul_app.help.phone"],
    ] as const
  ).filter(([k]) => visit?.[k]?.trim());
  if (!lines.length)
    return (
      <Txt testID={`${testID}-unset`} variant="body" tone="muted">
        {t("soul_app.help.visit_unset")}
      </Txt>
    );
  return (
    <>
      {lines.map(([k, label]) => (
        <Txt key={k} testID={`${testID}-${k}`} variant="bodyLg">
          {t(label)}
          {" · "}
          {visit?.[k]}
        </Txt>
      ))}
    </>
  );
}

/** Signed out: every open hall's counter. A failed read draws nothing — the answers above still stand. */
function HallsBlock() {
  const theme = useTheme();
  const { t, locale } = useI18n();
  const { gutter } = useLayout();
  const halls = useRemote<SoulHall[]>(soulApi.halls);
  if (halls.error && !halls.data) return null;
  return (
    <View testID="help-halls">
      <View style={[styles.groupLabel, { paddingHorizontal: gutter }]}>
        <SectionLabel>{t("soul_app.help.group_halls")}</SectionLabel>
      </View>
      {halls.data ? (
        halls.data.map((hall) => (
          <View key={hall.code} testID={`help-hall-${hall.code}`} style={[styles.hall, { paddingHorizontal: gutter, borderTopColor: theme.hair }]}>
            <Txt variant="bodyLg">{hall.hall_names[locale] || hall.display_name}</Txt>
            <VisitLines visit={hall.visit} testID={`help-hall-${hall.code}`} />
          </View>
        ))
      ) : (
        <View style={{ paddingHorizontal: gutter }}>
          <Skeleton lines={3} />
        </View>
      )}
    </View>
  );
}

export function HelpScreen({ only }: { only?: "login" }) {
  const theme = useTheme();
  const { t } = useI18n();
  const { gutter } = useLayout();
  const { state } = useSession();
  const chat = useChat();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const groups = GROUPS.filter((g) => !only || g.id === only);
  // Writing needs a signed-in soul and a hall to write to; the sign-in page's version has neither.
  const canWrite = !only && state.status === "signedIn" && chat.availability !== "not_configured";
  // 第四十批 S-d: no letters here — say which hall to go to. The hall the soul is in NOW (a residing soul's is the
  // one it resides in): that is where it can walk to. Design also shows the hall's address, hours and phone from
  // the hall's settings (`tenant.visit`, 第四十一批 H-a); empty ones are skipped.
  const inPerson = !only && state.status === "signedIn" && chat.availability === "not_configured";
  const hall = useCurrentHall();
  // The profile's `tenant` is where the soul is NOW, so a residing soul gets the residence hall's lines.
  // (`visit` is not in the generated schema until the next OpenAPI regeneration.)
  const visit = state.status === "signedIn" ? (state.profile.tenant as { visit?: Record<string, string> }).visit : undefined;
  return (
    <Screen testID="help">
      {groups.map((group) => (
        <View key={group.id} testID={`help-group-${group.id}`}>
          <View style={[styles.groupLabel, { paddingHorizontal: gutter }]}>
            <SectionLabel>{t(group.title)}</SectionLabel>
          </View>
          {group.items.map((item) => (
            <Question key={item[0]} item={item} />
          ))}
        </View>
      ))}
      {only ? <HallsBlock /> : null}
      {canWrite ? (
        <View testID="help-write-block" style={[styles.write, { paddingHorizontal: gutter }]}>
          <Txt variant="body" tone="muted">
            {t("soul_app.help.not_found")}
          </Txt>
          <Button testID="help-write" kind="secondary" title={t("soul_app.help.write")} onPress={() => navigation.navigate("Feedback")} />
        </View>
      ) : null}
      {inPerson ? (
        <View testID="help-in-person-block">
          <View style={[styles.groupLabel, { paddingHorizontal: gutter }]}>
            <SectionLabel>{t("soul_app.help.unresolved")}</SectionLabel>
          </View>
          <View testID="help-in-person" style={[styles.card, { marginHorizontal: gutter, borderColor: theme.hair, backgroundColor: theme.s1 }]}>
            <Txt variant="bodyLg" style={styles.cardTitle}>
              {t("soul_app.help.in_person_title", { hall })}
            </Txt>
            <Txt variant="bodyLg" tone="muted">
              {t("soul_app.help.in_person_body")}
            </Txt>
            <VisitLines visit={visit} testID="help-visit" />
          </View>
        </View>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  groupLabel: { paddingTop: 24, paddingBottom: 8 },
  row: { minHeight: 52, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8 },
  hall: { borderTopWidth: 1, paddingVertical: 12, gap: 4 },
  answer: { paddingTop: 0, paddingBottom: 16 },
  write: { paddingVertical: 24, gap: 8 },
  card: { borderWidth: 1, borderRadius: radius.dialog, padding: 16, gap: 8, marginBottom: 24 },
  cardTitle: { fontFamily: family.ui[600] },
});
