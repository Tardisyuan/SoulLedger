import { LOCALE_LABELS, SUPPORTED_LOCALES } from "@soulledger/core/config/locale";
import { responseData } from "@soulledger/core/api/client";
import { soulDeviceLoginFailure, soulErrorCode, soulErrorMessage, type SoulErrorMessage, type SoulHall } from "@soulledger/core/api/soul";
import { SOUL_CODE_LENGTH, formatSoulCode } from "@soulledger/core/domain/soulCode";
import { useNavigation, useRoute, type NavigationProp, type RouteProp } from "@react-navigation/native";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";
import Svg, { G, Path } from "react-native-svg";

import { LeavingRows, RowOut } from "@soulledger/mobile-ui/src/leavingRows";
import { LOGIN_MARK } from "@soulledger/mobile-ui/src/brandMark";
import { BrandMark } from "@soulledger/mobile-ui/src/brandMarkView";
import { useToast } from "@soulledger/mobile-ui/src/feedback";
import { family } from "@soulledger/mobile-ui/src/fonts";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { expiryOf, formatStamp } from "../rules";
import { useSession, type MfaChallenge } from "../session";
import { bioEnabled, bioOwner, clearCredential, forgetAccount, forgetNumber, isColdStart, readCredential, rememberedAccounts, revokeCredential, spendAutoPrompt, type RememberedAccount, knownBiometry } from "../deviceLogin";
import { LAPSE_KEYS, canSubmitLogin, isFinalLapse, lapseOfReason, shouldAutoPrompt, type Lapse } from "../loginRules";
import { forgetDevice } from "../mfa";
import { PasswordMatch, PasswordRules, usePasswordForm } from "@soulledger/mobile-ui/src/passwordRulesView";
import { RememberedCard } from "@soulledger/mobile-ui/src/rememberedCard";
import { radius, PENDING_OPACITY, typeScale } from "@soulledger/mobile-ui/src/theme";
import { SoulCodeField } from "../soulCodeView";
import { Block, Button, GUTTER, Interp, Input, Notice, Screen, SmallButton, Txt, useLayout, useTheme, Press } from "@soulledger/mobile-ui/src/ui";
import { useSubmit } from "@soulledger/mobile-ui/src/useSubmit";
import { useBiometry } from "@soulledger/mobile-ui/src/deviceCredential";
import { useNow } from "../useNow";
import { ForgetNumberSheet, SwitchAccountSheet } from "./bio";
import { VisitLines } from "./help";
import { LoginSecondStep } from "./loginMfa";

/** Refusals are the user's to fix (red); a rate limit or a dead network is not (neutral). */
export const NEUTRAL_ERRORS = new Set(["soul_app.errors.rate_limited", "soul_app.errors.network"]);

export function LanguageSwitch() {
  const t = useTheme();
  const { locale, setLocale } = useI18n();
  // Handoff 2d: at ≥ 1.7× text the three languages become three rows.
  const { stack } = useLayout();
  return (
    <View style={stack ? styles.languagesStacked : styles.languages}>
      {SUPPORTED_LOCALES.map((l) => {
        const on = l === locale;
        return (
          <Press
            key={l}
            testID={`locale-${l}`}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            onPress={() => setLocale(l)}
            style={[styles.language, { borderColor: on ? t.ink : "transparent" }]}
          >
            <Txt variant="meta" tone={on ? "ink" : "subtle"}>
              {LOCALE_LABELS[l]}
            </Txt>
          </Press>
        );
      })}
    </View>
  );
}

/**
 * 「QU3 ••• W5F」: the card's number (第五十批 C3; Design wrote 「EG-•••-0007」 with its own sample) -- the first and
 * last groups, enough to tell one's own from another remembered one, grouped as everywhere else in the app.
 */
export function maskSoulCode(code: string): string {
  const groups = formatSoulCode(code).split(/[\s-]+/);
  return groups.length >= 3 ? `${groups[0]} ••• ${groups[groups.length - 1]}` : formatSoulCode(code);
}

export type LoginParams = { passwordReset?: boolean; scanned?: string; at?: number } | undefined;

/** 「没有连上」: a refusal the soul did not cause, and the one the typed text survives (第二十批 §四). */
function NetworkNotice({ onRetry }: { onRetry: () => void }) {
  const theme = useTheme();
  const { t } = useI18n();
  return (
    <View testID="login-error" accessibilityRole="alert" style={[styles.network, { borderColor: theme.neg, backgroundColor: theme.s0 }]}>
      <View style={styles.fill}>
        <Txt testID="login-network-title" variant="section" style={{ color: theme.negInk }}>
          {t("soul_app.mfa.login.network")}
        </Txt>
        <Txt testID="login-network-body" variant="body" tone="muted">
          {t("soul_app.login.network_body")}
        </Txt>
      </View>
      <SmallButton testID="login-retry" title={t("soul_app.common.retry")} onPress={onRetry} />
    </View>
  );
}

/** ◇ + a title and a sentence: the credential on this phone no longer works. Neutral, not an error. */
/**
 * 第五十二批 C4: the fingerprint, 16 in --sub, after the number of the one row whose credential this phone holds, so
 * the list says which number 「用指纹登录」 will answer for. Read as 「这个编号开了{bio}登录」.
 */
function BioHere({ label, testID }: { label: string; testID: string }) {
  const theme = useTheme();
  return (
    <Svg testID={testID} width={16} height={16} viewBox="0 0 24 24" accessible accessibilityRole="image" accessibilityLabel={label}>
      <G fill="none" stroke={theme.inkMuted} strokeWidth={1.6} strokeLinecap="round">
        <Path d="M6.5 5.5A9 9 0 0 1 20 10.5" />
        <Path d="M4 9.5a9 9 0 0 1 1.2-2.7M4.2 14.5A8 8 0 0 1 4 12" />
        <Path d="M8 19.5c-1.2-1.7-2-3.9-2-7.5a6 6 0 0 1 12 0v1" />
        <Path d="M12 21c-1.6-2.3-3-4.8-3-9a3 3 0 0 1 6 0c0 2.6 1 4.4 2.2 6" />
        <Path d="M12 12c0 3.6 1.2 6.3 3 8.6" />
      </G>
    </Svg>
  );
}

function LapsedNotice({ lapse, bio }: { lapse: Lapse; bio: string }) {
  const theme = useTheme();
  const { t } = useI18n();
  const keys = LAPSE_KEYS[lapse];
  return (
    <View testID="login-lapsed" accessibilityRole="text" accessibilityLiveRegion="polite" style={[styles.lapsed, { borderColor: theme.inkSubtle, backgroundColor: theme.s0 }]}>
      <Txt accessibilityElementsHidden importantForAccessibility="no">
        ◇
      </Txt>
      <View style={styles.fill}>
        <Txt testID="login-lapsed-title" variant="section">
          {t(keys.title, { bio })}
        </Txt>
        <Txt testID="login-lapsed-body" variant="body" tone="muted">
          {t(keys.body, { bio })}
        </Txt>
      </View>
    </View>
  );
}

export function LoginScreen() {
  const theme = useTheme();
  const { t, locale } = useI18n();
  const navigation = useNavigation<NavigationProp<{ Login: LoginParams; ForgotPassword: undefined; ScanCode: undefined; Help: { only: "login" } }>>();
  // Set by the 「忘记密码」 flow on its way back here. It says the reset worked; it does not sign in.
  const params = useRoute<RouteProp<{ Login: LoginParams }, "Login">>().params;
  const reset = params?.passwordReset === true;
  const { state, signIn, deviceSignIn } = useSession();
  const bio = useBiometry(knownBiometry);
  const toast = useToast();
  // The numbers this phone remembers (第五十批 C4: up to five, used-last first). One: its card. Two or more: a list to
  // pick from (`picking`), unless 「用别的编号」 opened the empty form (`typing`).
  const [accounts, setAccounts] = useState(rememberedAccounts);
  // The account on the card (null: a first visit, 「换一个账号」, or none picked from the list yet).
  const [account, setAccount] = useState<RememberedAccount | null>(() => (accounts.length === 1 ? accounts[0] : null));
  const [typing, setTyping] = useState(false);
  const [forgetting, setForgetting] = useState<RememberedAccount | null>(null);
  // Whether 面容 / 指纹 login is on for the number on the card: one credential per phone, issued to one number.
  const [bioActive, setBioActive] = useState(bioEnabled);
  const bioHere = bioActive && account !== null && bioOwner() === account.code;
  const known = account !== null;
  const picking = !account && !typing && accounts.length >= 2;
  const [soulCode, setSoulCode] = useState("");
  const [password, setPassword] = useState("");
  const { busy, run } = useSubmit();
  // Where a filled-in number came from: the scanner (true), or 「忘记密码」 bringing it back ("reset", S2).
  const [scanned, setScanned] = useState<boolean | "reset">(false);
  const [lapse, setLapse] = useState<Lapse | null>(null);
  // The password box instead of the 面容 button: 「输入密码」 was tapped, or the system said no.
  const [wantPassword, setWantPassword] = useState(false);
  // "locked": the system refused at once (too many tries) -- retrying now would change nothing on screen.
  const [bioFailed, setBioFailed] = useState<false | "failed" | "locked">(false);
  // Two misses on this page and the retry goes: the password is the way in from there (user, 2026-10-16). A lock
  // from the system hides it at once -- retrying cannot work until the phone lifts it.
  const [bioMisses, setBioMisses] = useState(0);
  const offerBioRetry = bioFailed === "failed" && bioMisses < 2;
  const [switching, setSwitching] = useState(false);
  // Set when the password was right and the account has two-step verification on: the screen shows the second step.
  const [challenge, setChallenge] = useState<MfaChallenge | null>(null);
  const [error, setError] = useState<SoulErrorMessage | null>(state.status === "signedOut" ? (state.notice ?? null) : null);
  /** The initial password ran out (the password was right): the soul's own hall, whose counter resets it. */
  const [resetAt, setResetAt] = useState<Pick<SoulHall, "display_name" | "hall_names" | "visit"> | null>(null);
  const passwordRef = useRef<TextInput>(null);
  const code = account?.code ?? soulCode;
  const bioScreen = known && bioHere && !wantPassword && !bioFailed;
  // `popTo("Login")` returns to THIS screen, not a fresh one: an earlier failed
  // sign-in's error (which hid the notice) and the old password are still here.
  // Each arrival carries a new params object, so a second reset clears them too.
  // Adjusted during render (react.dev "storing information from previous renders"),
  // not in an effect, so the stale error is never painted over the notice.
  const [arrival, setArrival] = useState(params);
  if (arrival !== params) {
    setArrival(params);
    if (params?.passwordReset) {
      setError(null);
      setPassword("");
    }
    // The scanner (or a finished reset, S2) went back with a code: it is the number now, and the cursor belongs in
    // the password. Behind a remembered account's card the box is not shown, and the card is left as it is.
    if (params?.scanned && params.at !== arrival?.at) {
      setSoulCode(params.scanned);
      setScanned(params.passwordReset ? "reset" : true);
      setError(null);
    }
  }
  useEffect(() => {
    if (scanned) passwordRef.current?.focus();
  }, [scanned, params?.at]);

  /** The phone's credential is no good: forget it and say why; the number stays, the password box takes over. */
  const lapseTo = (why: Lapse, forCode: string) => {
    clearCredential();
    if (why === "reborn" || why === "devoured") forgetDevice(forCode);
    setBioActive(false);
    setBioFailed(false);
    setWantPassword(false);
    setLapse(why);
    setError(null);
  };

  const enter = async (next: Promise<MfaChallenge | null>) => {
    const challenged = await next;
    if (challenged) {
      setChallenge(challenged);
      setPassword("");
    }
  };

  const submit = async () => {
    if (!canSubmitLogin(code, password, busy)) return;
    await run(async () => {
      setError(null);
      setLapse(null);
      setResetAt(null);
      try {
        await enter(signIn(code, password));
      } catch (e) {
        // 第四十九批:the password was right and the heart has gone to Ammit -- the same notice as the 面容 path.
        if (soulErrorCode(e) === "account_devoured") return lapseTo("devoured", code);
        if (soulErrorCode(e) === "account_reincarnated") return lapseTo("reborn", code);
        setResetAt(responseData<{ home_tenant: SoulHall }>(e)?.home_tenant ?? null);
        setError(soulErrorMessage(e));
      }
    });
  };

  /** 「知道了」 on the final notice: nothing of this account stays on the phone; the page is blank next time. */
  const acknowledgeFinal = () => {
    forgetAccount(account?.code);
    const left = rememberedAccounts();
    setAccounts(left);
    setAccount(left.length === 1 ? left[0] : null);
    setBioActive(false);
    setSoulCode("");
    setPassword("");
    setLapse(null);
    setError(null);
  };
  const final = isFinalLapse(lapse);

  const signInWithBio = async () => {
    if (!account) return;
    await run(async () => {
      setError(null);
      const read = await readCredential();
      if (read.status === "cancelled") return;
      if (read.status === "invalidated") return lapseTo("bio_changed", account.code);
      if (read.status === "failed" || read.status === "locked") {
        setBioFailed(read.status);
        setBioMisses((n) => n + 1);
        return;
      }
      try {
        await enter(deviceSignIn(account.code, read.credential));
      } catch (e) {
        const failure = soulDeviceLoginFailure(e);
        if (failure.code === "revoked") lapseTo(lapseOfReason(failure.reason), account.code);
        else if (failure.code === "invalid") lapseTo("bio_changed", account.code);
        else {
          setError(failure.code === "rate_limited" ? { key: "soul_app.errors.rate_limited" } : soulErrorMessage(e));
        }
      }
    });
  };

  // The first sign-in page of a process opens the system prompt by itself, once (§一.4 C3).
  const autoDone = useRef(false);
  useEffect(() => {
    if (autoDone.current) return;
    autoDone.current = true;
    const cold = isColdStart();
    spendAutoPrompt();
    // On the next tick: the sign-in sets state, and an effect body does not.
    if (account && shouldAutoPrompt({ enabled: bioHere, coldStart: cold, cancelled: false, lapsed: lapse })) void Promise.resolve().then(signInWithBio);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the cold start is decided once, when the page first appears
  }, []);

  /** The card back to a clean page: the password, the notices and the 面容 state of the number that was on it go. */
  const clearPage = () => {
    setPassword("");
    setLapse(null);
    setError(null);
    setBioFailed(false);
    setBioMisses(0);
    setWantPassword(false);
  };

  /** 「换一个账号」 with two or more numbers remembered: back to the list; nothing is forgotten. */
  const backToList = () => {
    setAccount(null);
    clearPage();
  };

  /** 「忘掉这个编号」: the phone forgets it (and its 面容 / 指纹 login, if the credential is that number's). */
  const forget = async (target: RememberedAccount) => {
    setForgetting(null);
    await forgetNumber(target.code);
    const left = rememberedAccounts();
    setAccounts(left);
    setBioActive(bioEnabled());
    // One left: its card, as for a single remembered number.
    if (left.length === 1) setAccount(left[0]);
    toast(t("soul_app.accounts.forgotten", { id: maskSoulCode(target.code) }));
  };

  const switchAccount = async () => {
    setSwitching(false);
    if (bioEnabled()) await revokeCredential();
    forgetAccount(account?.code);
    setAccounts(rememberedAccounts());
    setAccount(null);
    setBioActive(false);
    setSoulCode("");
    setPassword("");
    setLapse(null);
    setError(null);
    setBioFailed(false);
    setBioMisses(0);
    setWantPassword(false);
    setScanned(false);
  };

  if (challenge) {
    return (
      <Screen scroll={false} edges={["top", "left", "right", "bottom"]} testID="login-mfa">
        <LoginSecondStep
          challenge={challenge}
          // A timed-out step goes back to the password with the soul code kept; "another account" clears it too.
          onRestart={() => {
            setChallenge(null);
            setError(null);
          }}
          // The back arrow. The number stays: someone whose step timed out and went back found the box empty
          // under 「✓ 已从二维码填入」 and had to scan again (iPhone 15 Pro Max, 2026-10-11). To sign in as someone
          // else there is 「换一个账号」 and the box itself.
          onChangeAccount={() => {
            setChallenge(null);
            setError(null);
          }}
        />
      </Screen>
    );
  }

  const network = error?.key === "soul_app.errors.network";
  const canSubmit = canSubmitLogin(code, password, busy);
  const forgot = (
    <Press testID="login-forgot" accessibilityRole="link" disabled={busy} onPress={() => navigation.navigate("ForgotPassword")} style={styles.forgot}>
      <Txt variant="meta" tone="muted" style={styles.underline}>
        {t("soul_app.forgot_password.link")}
      </Txt>
    </Press>
  );
  return (
    <Screen edges={["top", "left", "right", "bottom"]}>
      <View testID="login-brand" style={styles.brand}>
        <BrandMark testID="login-mark" size={LOGIN_MARK.size} color={theme.ink} />
        <Txt variant="display" style={styles.appName}>
          {t("soul_app.app_name")}
        </Txt>
        <Txt variant="value" tone="subtle" style={styles.wordmark}>
          SOULLEDGER
        </Txt>
      </View>
      <View style={[styles.login, { borderTopColor: theme.hair }]}>
        <Txt variant="title" accessibilityRole="header">
          {t("soul_app.login.title")}
        </Txt>
        <Txt testID="login-lead" tone="muted" style={styles.lead}>
          {t(known ? "auth.remembered.welcome" : picking ? "soul_app.accounts.title" : "soul_app.login.subtitle")}
        </Txt>
        {reset && !error ? (
          // 第三类 F 组 屏 3:1px 墨框,左侧 3px 功色;粗体一句,小字一句。
          <View
            testID="login-reset-notice"
            accessibilityRole="text"
            accessibilityLiveRegion="polite"
            style={[styles.gapTop, styles.resetNotice, { borderColor: theme.ink, borderLeftColor: theme.pos }]}
          >
            <Txt testID="login-reset-title" variant="section">
              {t("soul_app.forgot_password.success_title")}
            </Txt>
            <Txt testID="login-reset-body" variant="body" tone="muted">
              {t("soul_app.forgot_password.success_body")}
            </Txt>
          </View>
        ) : null}
        {network ? (
          <View style={styles.gapTop}>
            <NetworkNotice onRetry={() => void (bioScreen ? signInWithBio() : submit())} />
          </View>
        ) : error ? (
          <View style={styles.gapTop}>
            <Notice tone={NEUTRAL_ERRORS.has(error.key) ? "neutral" : "neg"} testID="login-error">
              {t(error.key, error.params)}
            </Notice>
            {resetAt ? (
              <View testID="login-reset-hall" style={styles.resetHall}>
                <Txt variant="section">{resetAt.hall_names[locale] || resetAt.display_name}</Txt>
                <VisitLines visit={resetAt.visit} testID="login-reset-hall" />
              </View>
            ) : null}
          </View>
        ) : null}
        {lapse ? (
          <View style={styles.gapTop}>
            <LapsedNotice lapse={lapse} bio={bio.word} />
          </View>
        ) : null}
        {/* 第四十九批:no way on from here -- no number, password, 面容, 忘记密码; one quiet 「知道了」. */}
        {final ? (
          <Button testID="login-devoured-ack" kind="secondary" style={styles.submit} title={t("soul_app.login.lapsed.devoured_ack")} onPress={acknowledgeFinal} />
        ) : picking ? (
          <View testID="login-accounts" style={styles.fields}>
            <View style={[styles.list, { borderColor: theme.hair, backgroundColor: theme.s1 }]}>
              <LeavingRows rows={accounts} keyOf={(a) => a.code}>
              {(shown) => shown.map(({ key, item: a, leaving }) => (
                <RowOut key={key} leaving={leaving}>
                <View style={[styles.listRow, { borderBottomColor: theme.hair }]}>
                  <RememberedCard
                    testID={`account-${a.code}`}
                    compact
                    name={a.name}
                    masked={maskSoulCode(a.code)}
                    afterCode={bioActive && bioOwner() === a.code ? <BioHere testID={`account-bio-${a.code}`} label={t("soul_app.accounts.bio_here", { bio: bio.word })} /> : undefined}
                    onPress={() => {
                      clearPage();
                      setAccount(a);
                    }}
                    trailing={
                      <Press
                        testID={`account-more-${a.code}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("soul_app.accounts.more", { name: a.name || maskSoulCode(a.code) })}
                        onPress={() => setForgetting(a)}
                        style={styles.more}
                      >
                        <Txt variant="bodyLg" tone="muted">
                          ⋯
                        </Txt>
                      </Press>
                    }
                  />
                </View>
                </RowOut>
              ))}
              </LeavingRows>
              <Press testID="accounts-other" accessibilityRole="button" onPress={() => setTyping(true)} style={styles.other}>
                <View style={[styles.plus, { borderColor: theme.hair2 }]}>
                  <Txt tone="muted">＋</Txt>
                </View>
                <Txt variant="bodyLg">{t("soul_app.accounts.other")}</Txt>
              </Press>
            </View>
            <Txt variant="caption" tone="muted">
              {t("soul_app.accounts.hint", { bio: bio.word })}
            </Txt>
          </View>
        ) : (
        <>
        {bioFailed ? (
          <Txt testID="login-bio-failed" accessibilityRole="alert" variant="section" style={styles.gapTop}>
            {t(bioFailed === "locked" ? "soul_app.bio.locked" : "soul_app.bio.failed", { bio: bio.word })}
          </Txt>
        ) : null}
        <View style={[styles.fields, busy && styles.dimmed]}>
          {account ? (
            // 第五十批 C3: the card both apps share. S1: a first sign-in that stopped at 改密 / the second step
            // remembered the number before the name (no name row then).
            <RememberedCard
              testID="login-known"
              name={account.name}
              masked={maskSoulCode(account.code)}
              disabled={busy}
              link={{ testID: "login-switch", label: t("soul_app.login.switch"), onPress: () => (accounts.length >= 2 ? backToList() : setSwitching(true)) }}
            />
          ) : (
            <SoulCodeField
              value={soulCode}
              onChange={(next) => {
                setSoulCode(next);
                setScanned(false);
              }}
              onComplete={() => passwordRef.current?.focus()}
              onScan={() => navigation.navigate("ScanCode")}
              editable={!busy}
              scanned={soulCode.length === SOUL_CODE_LENGTH && scanned}
            />
          )}
          {bioScreen ? null : (
            <Input
              testID="login-password"
              inputRef={passwordRef}
              label={t("soul_app.login.password")}
              labelAside={known ? undefined : <View style={styles.forgotAside}>{forgot}</View>}
              value={password}
              onChangeText={setPassword}
              editable={!busy}
              secureTextEntry
              secureToggle={{ show: t("soul_app.common.show"), hide: t("soul_app.common.hide") }}
              autoComplete="current-password"
              textContentType="password"
              autoFocus={known}
              onSubmitEditing={submit}
            />
          )}
        </View>
        {bioScreen ? (
          <Button
            testID="login-bio"
            style={styles.submit}
            title={t(busy ? "soul_app.login.sending" : "soul_app.bio.button", { bio: bio.word })}
            onPress={() => void signInWithBio()}
            busy={busy}
          />
        ) : (
          <Button
            testID="login-submit"
            style={styles.submit}
            title={t(busy ? "soul_app.login.sending" : "soul_app.login.submit")}
            onPress={submit}
            busy={busy}
            disabled={!canSubmit && !busy}
          />
        )}
        {offerBioRetry ? (
          <Button testID="login-bio-retry" kind="secondary" style={styles.retry} title={t("soul_app.bio.retry", { bio: bio.word })} onPress={() => void signInWithBio()} disabled={busy} />
        ) : null}
        {bioScreen ? (
          <Press testID="login-use-password" accessibilityRole="link" disabled={busy} onPress={() => setWantPassword(true)} style={styles.forgot}>
            <Txt variant="bodyLg" style={styles.underline}>
              {t("soul_app.login.use_password")}
            </Txt>
          </Press>
        ) : null}
        {known ? <View style={styles.leftLink}>{forgot}</View> : null}
        </>
        )}
      </View>
      <View style={styles.fill} />
      <View style={[styles.footer, { borderTopColor: theme.hair }]}>
        {/* 第二十八批 S5: the sign-in group of the help page, reachable signed out. */}
        {final ? <View /> : (
          <Press testID="login-trouble" accessibilityRole="link" disabled={busy} onPress={() => navigation.navigate("Help", { only: "login" })} style={styles.trouble}>
            <Txt variant="meta" tone="muted" style={styles.underline}>
              {t("soul_app.help.login_trouble")}
            </Txt>
          </Press>
        )}
        <LanguageSwitch />
      </View>
      <ForgetNumberSheet
        open={forgetting !== null}
        title={forgetting ? [forgetting.name, maskSoulCode(forgetting.code)].filter(Boolean).join(" · ") : ""}
        bio={bio.word}
        onCancel={() => setForgetting(null)}
        onConfirm={() => forgetting && void forget(forgetting)}
      />
      <SwitchAccountSheet
        open={switching}
        id={account ? formatSoulCode(account.code) : ""}
        bio={bio.word}
        onCancel={() => setSwitching(false)}
        onConfirm={() => void switchAccount()}
      />
    </Screen>
  );
}

type PasswordField = "old" | "new" | "confirm";

/** Which field a failure belongs to; anything else is shown above the button. */
const FIELD_OF: Record<string, PasswordField> = {
  "soul_app.errors.password_unchanged": "new",
  "soul_app.errors.invalid_old_password": "old",
};

export function ExpiryBox({ expiresAt, now }: { expiresAt: string | null; now: number }) {
  const theme = useTheme();
  const { t } = useI18n();
  const expiry = expiryOf(expiresAt, now);
  if (!expiry) return null;
  const warn = expiry.warning;
  const hours = <Txt variant="value" tone={warn ? "warn" : "subtle"} style={styles.inlineMono}>{String(expiry.hoursLeft)}</Txt>;
  return (
    <View
      testID="expiry-box"
      accessibilityRole={warn ? "alert" : undefined}
      style={[
        styles.expiry,
        warn
          ? { borderColor: theme.warn, backgroundColor: theme.warnBg }
          : { borderColor: theme.inkSubtle, backgroundColor: theme.s1 },
      ]}
    >
      <Txt variant="label" tone={warn ? "warn" : "muted"}>
        {t("soul_app.change_password.expires_label")}
      </Txt>
      <Txt variant="value" tone={warn ? "warn" : "ink"} style={styles.expiryValue}>
        {formatStamp(expiresAt)}
      </Txt>
      <Interp
        testID="expiry-remaining"
        variant="meta"
        tone={warn ? "warn" : "subtle"}
        text={t(
          expiry.expired
            ? "soul_app.change_password.expired_consequence"
            : !warn
              ? "soul_app.change_password.hours_left"
              : expiry.hoursLeft === 0
                ? "soul_app.change_password.under_hour_consequence"
                : "soul_app.change_password.hours_left_consequence"
        )}
        parts={{ hours }}
      />
    </View>
  );
}

export function ChangePasswordScreen() {
  const { t } = useI18n();
  const { state, changePassword, signOut, heldPassword } = useSession();
  const toast = useToast();
  const now = useNow();
  // The forced change right after a password sign-in: the initial password was just typed and the session still
  // holds it, so it is not asked for again (review 2026-11-01). A cold start, or a sign-in without a password, has
  // none held: then the field is there. If the server refuses the carried one, the field comes back.
  const [carried, setCarried] = useState(() => (state.status === "signedIn" ? null : heldPassword()));
  const [typedOld, setOld] = useState("");
  const oldPassword = carried ?? typedOld;
  const [newPassword, setNew] = useState("");
  const [confirm, setConfirm] = useState("");
  const { busy: sending, run } = useSubmit();
  // On success the screen leaves: the button stays shut until it is gone.
  const [leaving, setLeaving] = useState(false);
  const busy = sending || leaving;
  const [error, setError] = useState<SoulErrorMessage | null>(null);
  const navigation = useNavigation();
  // Signed in = opened from settings by choice: no 72-hour story, no "back to login", and success returns there.
  const voluntary = state.status === "signedIn";
  const expiresAt = state.status === "mustChangePassword" ? state.expiresAt : null;
  const { fields, holdScroller, holdSection, newJudged, confirmJudged, common: commonRejected, check, rejectCommon } = usePasswordForm({ old: oldPassword, next: newPassword, confirm });
  const field = error ? FIELD_OF[error.key] : undefined;
  // Someone who changed the initial password long ago is typing their current one (Design 第二十二批).
  const said = (key: string) => (voluntary && key === "soul_app.errors.invalid_old_password" ? "profile.password_old_wrong" : key);
  const fieldError = (name: PasswordField) => (error && field === name ? t(said(error.key), error.params) : null);
  const reveal = { show: t("soul_app.common.show"), hide: t("soul_app.common.hide") };

  const submit = async () => {
    // The checklist under the box says what is missing; nothing is sent until it is all met.
    if (!check()) return;
    await run(async () => {
      setError(null);
      try {
        await changePassword(oldPassword, newPassword, !voluntary);
        setLeaving(true);
        toast(t(voluntary ? "soul_app.change_password.success_others_out" : "soul_app.change_password.success"));
        if (voluntary && navigation.canGoBack()) navigation.goBack();
      } catch (e) {
        const message = soulErrorMessage(e);
        // Too common / too like the name: said in the checklist (Design 第二十三批 §三), not as a one-line error.
        if (message.key === "soul_app.errors.weak_password") rejectCommon();
        else setError(message);
        if (FIELD_OF[message.key] === "old") setCarried(null);
      }
    });
  };

  return (
    <Screen belowHeader scrollRef={holdScroller}>
      <Block last style={styles.stack}>
        {voluntary ? null : <Txt tone="muted">{t("soul_app.change_password.intro")}</Txt>}
        <ExpiryBox expiresAt={expiresAt} now={now} />
        <View style={styles.fields}>
          {carried !== null ? null : (
            <Input
              testID="old-password"
              label={t(voluntary ? "soul_app.change_password.current_password" : "soul_app.change_password.old_password")}
              value={typedOld}
              onChangeText={setOld}
              secureTextEntry
              secureToggle={reveal}
              error={fieldError("old")}
              {...fields.old}
            />
          )}
          <View ref={holdSection} collapsable={false} style={styles.ruleField}>
            <Input
              testID="new-password"
              label={t("soul_app.change_password.new_password")}
              value={newPassword}
              onChangeText={setNew}
              secureTextEntry
              secureToggle={reveal}
              error={fieldError("new")}
              {...fields.next}
            />
            <PasswordRules next={newPassword} old={oldPassword} judged={newJudged} common={commonRejected} />
          </View>
          <View style={styles.ruleField}>
            <Input
              testID="confirm-password"
              label={t("soul_app.change_password.confirm_password")}
              value={confirm}
              onChangeText={setConfirm}
              secureTextEntry
              secureToggle={reveal}
              error={fieldError("confirm")}
              {...fields.confirm}
            />
            <PasswordMatch next={newPassword} confirm={confirm} judged={confirmJudged} />
          </View>
        </View>
        {error && !field ? (
          <Notice tone={NEUTRAL_ERRORS.has(error.key) ? "neutral" : "neg"} testID="change-password-error">
            {t(error.key, error.params)}
          </Notice>
        ) : null}
        <Button
          testID="change-password-submit"
          style={styles.submit}
          title={t(busy ? "soul_app.change_password.submitting" : "soul_app.change_password.submit")}
          onPress={submit}
          busy={busy}
        />
        {voluntary ? null : <Button kind="secondary" title={t("soul_app.change_password.back_to_login")} onPress={signOut} />}
      </Block>
    </Screen>
  );
}

const styles = StyleSheet.create({
  ruleField: { gap: 8 },
  fill: { flex: 1 },
  // 16 / 20, not 48 / 32: on a 6.3" phone the language row fell below the fold (iPhone 17, 2026-11-21). The cold
  // start's mark lands on this one: its size and top come from `LOGIN_MARK` (brandMark.ts), which the cold start reads.
  brand: { alignItems: "center", paddingTop: LOGIN_MARK.top, paddingBottom: 16 },
  appName: { marginTop: 24, letterSpacing: 1.6 },
  wordmark: { marginTop: 8, fontSize: typeScale.xs.fontSize },
  login: { borderTopWidth: 1, marginHorizontal: 24, paddingTop: 24 },
  lead: { marginTop: 8 },
  gapTop: { marginTop: 16 },
  resetHall: { marginTop: 12, gap: 4 },
  fields: { marginTop: 24, gap: 24 },
  dimmed: { opacity: PENDING_OPACITY },
  submit: { marginTop: 24 },
  forgot: { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "flex-end" },
  // Beside the 密码 label the link keeps its 44 pt target but takes no height: the row is the label's, so 密码 sits
  // 24 under the field above like every other label, not 36 (iPhone 17, 2026-11-21: 「隔得太开」).
  forgotAside: { marginVertical: -12 },
  underline: { textDecorationLine: "underline" },
  resetNotice: { gap: 4, borderWidth: 1, borderRadius: radius.dialog, borderLeftWidth: 3, paddingVertical: 12, paddingHorizontal: 12 },
  footer: { borderTopWidth: 1, marginHorizontal: 24, marginTop: 24, paddingTop: 24, paddingBottom: 16 },
  languages: { flexDirection: "row", justifyContent: "center", flexWrap: "wrap" },
  languagesStacked: { flexDirection: "column", alignItems: "stretch" },
  language: { minWidth: 56, minHeight: 44, borderWidth: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 12 },
  stack: { gap: 16, paddingHorizontal: GUTTER + 8 },
  expiry: { borderWidth: 1, borderRadius: radius.dialog, borderLeftWidth: 3, paddingVertical: 12, paddingHorizontal: 16, gap: 4 },
  expiryValue: { ...typeScale.md, fontFamily: family.mono[500] },
  inlineMono: { fontSize: typeScale.xs.fontSize },
  network: { flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 1, paddingVertical: 12, paddingHorizontal: 16 },
  lapsed: { flexDirection: "row", gap: 8, borderWidth: 1, paddingVertical: 12, paddingHorizontal: 16 },
  list: { borderWidth: 1, borderRadius: radius.sheet, overflow: "hidden" },
  listRow: { borderBottomWidth: 1 },
  more: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
  other: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 64, paddingHorizontal: 16 },
  plus: { width: 40, height: 40, borderRadius: 20, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  retry: { marginTop: 12 },
  leftLink: { alignItems: "flex-start" },
  trouble: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", marginBottom: 8 },
});
