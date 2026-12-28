"use client";

import { useState, type ReactNode } from "react";
import { Badge, type BadgeTone } from "@/src/components/ui/Badge";
import { DomainEnum, DomainText, MissingValue } from "@/src/components/ui/DomainValue";
import { useI18n } from "@/src/contexts/I18nContext";
import {
  CIVILIZATION_SIGILS,
  formatSigil,
  sigilSystemName,
  type StatuteRef,
} from "@soulledger/core/config/civilizationSigil";
import type { JudgmentCitation, Statute, StatutePolarity } from "@soulledger/core/api";
import { readerNote } from "@/src/lib/readerNote";
import { sectionMark } from "@/src/lib/sectionMark";

/**
 * 附引条文 —— the articles a verdict rests on.
 *
 * Why this is a panel and not a line of text: the whole claim of the feature
 * is that a decided case can say *why*, and "why" is an article — a code, a
 * body, and where that body came from. A comma-separated list of titles would
 * make the citation decorative, which is the failure mode of every "reason"
 * field that ends up holding "see notes".
 *
 * ── THREE COLUMNS: 96px 节号 | 条文正文 | 160px 出处 ────────────────────────
 *
 * The sigil column is the reason this panel is the most civilization-specific
 * surface in the product, and it is why the layout gives it a fixed 96px slot
 * of its own instead of running the numbering inline with the title. A 功過格
 * article is cited as 救濟門 · 十七, an Inferno article as IX · XXVI, one of
 * the Forty-Two as § 27 / 42, and Plato by Stephanus page — four different
 * shapes, and the only way four different shapes read as one column is if they
 * are given one column. `formatSigil` builds all four; nothing here branches on
 * a civilization name, which is the whole point of that module living in
 * `src/config` rather than at four call sites.
 *
 * ── THREE THINGS THE RENDER MUST NOT SMOOTH OVER ──────────────────────────
 *
 *   * POLARITY. 功過相抵 is a rule of 冥律 — a cited 孝养父母 is credit, not an
 *     accusation, and the two must not read alike. Hence the tone split, and
 *     hence the badge rather than plain text.
 *   * DERIVATION. The Egyptian articles have no stored body; their text is
 *     read from the assessor's own record. `is_derived` is surfaced so a
 *     reader can tell a transcription from a reference, rather than being
 *     shown one thing that is silently two.
 *   * PROVENANCE AND ITS GAPS. `source` is always shown; `source_notes` carry
 *     the source's own caveats (docs/03 saying its Dante mapping is not
 *     one-to-one; docs/11's 十恶 table listing six). Dropping them would turn
 *     a documented uncertainty into an assertion.
 */

/**
 * Offence reads as a charge, merit as credit, denial as neither — a denial is
 * a claim the deceased makes, and Ma'at's scale is a threshold rather than an
 * accusation (see apps/ledger/readings.py).
 *
 * `error`/`success`/`info` resolve to the tint fills in `BADGE_TONE_CLASSES`
 * (第三十批淡染; `info` is neutral there); nothing here declares its own background.
 * The shape prefix is the spec's 罪业 − / 功德 + (Design v4 第三十批第一节第 2 条),
 * so the charge does not ride on colour alone.
 */
const POLARITY_GLYPH: Partial<Record<StatutePolarity, string>> = { OFFENCE: "−", MERIT: "+" };
const POLARITY_TONE: Record<StatutePolarity, BadgeTone> = {
  OFFENCE: "error",
  MERIT: "success",
  DENIAL: "info",
  // Neither for the soul nor against it. A Greek article is usually a rule the
  // court is bound by — who judges, where, on what evidence, to what purpose —
  // so colouring it `error` would read as an accusation the article does not
  // make. `neutral` is the same tone the `?? "neutral"` fallback below gives an
  // unknown member, and that is deliberate rather than lazy: a rule of
  // procedure genuinely carries no charge, so the two cases look alike on
  // purpose. What distinguishes them is the LABEL, which resolves through
  // `judgment.statute_polarity` for a known member and reads "unrecognized"
  // for one no bundle knows.
  PROCEDURE: "neutral",
};

/**
 * The parts of `Statute` a sigil is built from, narrowed off the wire.
 *
 * `payload_json` is `Record<string, unknown>` and each corpus fills a different
 * subset of it, so every field is checked for its own type rather than cast.
 * A `circle` that arrived as the string `"9"` is not a circle number — handing
 * it to `formatSigil` would print `IX` off a value the backend never promised
 * was numeric, which is the shape of fabrication this whole panel exists
 * against. It becomes `undefined`, and the formatter renders the bare ordinal.
 *
 * The three payload keys are named in `StatuteRef`'s own doc comments:
 * `gate` → `division` (the 門 of a 功過格 article, already written in Chinese),
 * `circle` (Inferno, 1–9, absent on the seven terraces) and `stephanus`
 * (transcribed, never derived).
 */
function statuteRef(statute: Statute): StatuteRef {
  const payload: Record<string, unknown> = statute.payload_json ?? {};
  const gate = payload.gate;
  const gateOrdinal = payload.gate_ordinal;
  const circle = payload.circle;
  const stephanus = payload.stephanus;
  return {
    ordinal: typeof statute.ordinal === "number" ? statute.ordinal : undefined,
    division: typeof gate === "string" ? gate : undefined,
    gateOrdinal: typeof gateOrdinal === "number" ? gateOrdinal : undefined,
    circle: typeof circle === "number" ? circle : undefined,
    stephanus: typeof stephanus === "string" ? stephanus : undefined,
  };
}

/**
 * The heading rule every part of the judgment document uses — 甲 身份, 丙 证据,
 * 丁 判词, 据 条文 …
 *
 * 规范 v1(第三类 A·01):等宽小字、下压 1 px 区块边界线,和灵魂账页的
 * `LedgerHeading` 是同一个样子;`mark` 是天干序号(甲乙丙丁戊),可省。
 * It was `border-b-2 border-ink-subtle` with sans text before the ledger pass.
 *
 * Exported from here rather than restated at each site: five sections across
 * three files spelling out the same class string is the copy-then-drift shape
 * this whole pass exists to end.
 */
export function JudgmentSectionHead({
  title,
  meta,
  id,
  mark,
}: {
  title: ReactNode;
  /** Right-aligned count or figure. Mono + tabular, so columns of them line up. */
  meta?: ReactNode;
  id?: string;
  mark?: string;
}) {
  const { locale } = useI18n();
  return (
    <div className="flex items-baseline gap-3 border-b border-[oklch(var(--color-block))] pb-1 text-2xs text-[oklch(var(--color-ink-subtle))]">
      {/* 区块标签用界面字体(2026-10-01 拍板);等宽只给右边的计数。它原先挂在外层 div 上,标签跟着继承成了等宽。 */}
      <h2 id={id} className="flex-1 text-2xs uppercase">
        {mark && <span aria-hidden="true">{sectionMark(mark, locale)} · </span>}
        {title}
      </h2>
      {meta ? <span className="font-mono tabular-nums">{meta}</span> : null}
    </div>
  );
}

export function JudgmentGroundsPanel({ citations }: { citations: JudgmentCitation[] }) {
  const { t } = useI18n();

  return (
    <section>
      <JudgmentSectionHead
        title={t("judgment.grounds.title")}
        meta={
          citations.length > 0
            ? t("judgment.grounds.count", { n: String(citations.length) })
            : undefined
        }
      />

      {citations.length === 0 ? (
        <p className="text-sm text-[oklch(var(--color-ink-subtle))] py-6">
          {/* Not "no data": a verdict given without citing anything is a fact
              about that verdict, and saying so is the point of the panel. */}
          {t("judgment.grounds.empty")}
        </p>
      ) : (
        <ul className="divide-y divide-[oklch(var(--color-line))]">
          {citations.map((citation) => (
            <GroundRow key={citation.id} citation={citation} />
          ))}
        </ul>
      )}
    </section>
  );
}

function GroundRow({ citation }: { citation: JudgmentCitation }) {
  const { t } = useI18n();
  const statute = citation.statute;
  const [comparing, setComparing] = useState(false);
  /* 已结案:读结案时的快照(或迁移补录的),不读今天的律条 —— 裁决依据的是当时那句话。
     未结案 `snapshot` 为 null,照读现行文本。 */
  const snap = citation.snapshot ?? null;
  const title = snap ? snap.display_title : statute.display_title;
  const text = snap ? snap.display_text : statute.display_text;
  const source = readerNote(snap ? snap.source : statute.source);

  /**
   * `formatSigil` THROWS for a civilization it has no numbering system for,
   * and that is correct for a programming error — but a statute's
   * `civilization` arrives as a wire string, and this union has drifted from
   * the backend before (see `StatuteCorpus`'s note in lib/api/judgment.ts,
   * where three declared members faced five real ones and the reader got a
   * badge saying "unrecognized"). A fifth civilization seeded server-side would
   * take the whole judgment page down rather than one row.
   *
   * So the miss is rendered instead of thrown — and rendered as a MISS, with
   * the em dash and the "not recorded" tooltip, not as a blank cell and never
   * as the ordinal. Three of the four systems do not number by ordinal at all,
   * so falling back to it would be a number in the right place meaning nothing.
   */
  const hasSystem = statute.civilization in CIVILIZATION_SIGILS;
  const sigil = hasSystem ? formatSigil(statute.civilization, statuteRef(statute)) : null;
  const system = hasSystem ? sigilSystemName(statute.civilization) : undefined;

  return (
    <li className="grid grid-cols-1 gap-2 py-4 md:grid-cols-[96px_1fr_160px] md:gap-6">
      {/* 节号 —— the article's number in its own civilization's system.
          `--civ-ink`, not `--civ-mark`: the sigil is glyphs, and the two
          aliases exist to keep that distinction (see globals.css). Both are
          the tenant's identity colour, stamped per [data-civ] on <html>, and
          both are NOT per-statute — a cross-civilization citation list marks
          every sigil in the viewing tenant's colour. That is what the token
          means, and the alternative — reading --color-civ-ink-{cn,eu,eg,gr}
          off the statute — is the four-way branch civilizationSigil.ts exists
          to prevent. */}
      <div className="min-w-0">
        <p
          className="font-mono tabular-nums text-sm text-[oklch(var(--color-ink-subtle))]"
          title={system}
        >
          {sigil ?? <MissingValue kind="unrecorded" reason={system} />}
        </p>
        {/* The article code is a citation key, not an opaque identifier —
            "CN-HL-O01" is how a reader looks the article up, so it is content
            and IDENTIFIER_POLICY does not reach it. */}
        <p className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))] mt-1">{statute.code}</p>
      </div>

      {/* 条文正文 */}
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-medium text-[oklch(var(--color-ink))]">{title}</h3>
          <Badge tone={POLARITY_TONE[statute.polarity] ?? "neutral"} glyph={POLARITY_GLYPH[statute.polarity]}>
            <DomainEnum namespace="judgment.statute_polarity" value={statute.polarity} />
          </Badge>
          <Badge tone="neutral">
            <DomainEnum namespace="judgment.statute_corpus" value={statute.corpus} />
          </Badge>
          {snap && (
            <Badge tone="neutral" data-testid="ground-snapshot-kind" title={snap.taken_at}>
              {snap.kind === "BACKFILLED" ? t("judgment.grounds.snapshot_backfilled") : t("judgment.grounds.snapshot_concluded")}
            </Badge>
          )}
        </div>

        {/* SERIF = WORDS SOMEONE SAID. An article is transcribed testimony from
            a document that exists — 《太微仙君功過格》, the Inferno, the Papyrus
            of Nebseni, the Gorgias — so it is set in the same serif the
            confession is, and not in the sans the court writes its own notes
            in. The rule is stated once, on the page, and this is its second
            landing site. */}
        <p className="font-serif text-md font-normal text-[oklch(var(--color-ink))] mt-2">
          <DomainText value={text} />
        </p>

        {snap?.current_differs && (
          <>
            <button
              type="button"
              aria-expanded={comparing}
              onClick={() => setComparing((v) => !v)}
              className="mt-2 text-xs underline text-[oklch(var(--color-accent-ink))]"
            >
              {t("judgment.grounds.revised")}
            </button>
            {comparing && (
              <div data-testid="ground-compare" className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2 border-t border-[oklch(var(--color-rule))] pt-2">
                <div>
                  <p className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">{t("judgment.grounds.compare_then")}</p>
                  <p className="font-serif text-sm text-[oklch(var(--color-ink))]">
                    <DomainText value={snap.display_text} />
                  </p>
                </div>
                <div>
                  <p className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">{t("judgment.grounds.compare_now")}</p>
                  <p className="font-serif text-sm text-[oklch(var(--color-ink))]">
                    <DomainText value={statute.display_text} />
                  </p>
                </div>
              </div>
            )}
          </>
        )}

        {citation.note && (
          <p className="text-sm text-[oklch(var(--color-ink-muted))] mt-2">
            {/* 适用理由 is the COURT's sentence about the article, not the
                article's own, so it stays sans. */}
            <span className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))] mr-2">
              {t("judgment.grounds.note")}
            </span>
            {citation.note}
          </p>
        )}
      </div>

      {/* 出处 */}
      <div className="min-w-0 text-xs text-[oklch(var(--color-ink-subtle))]">
        {(source || statute.is_derived) && <p>
          <span className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))] block">
            {statute.is_derived ? t("judgment.grounds.derived") : t("judgment.grounds.source")}
          </span>
          {source}
        </p>}
        {/* The caveat is prose, not a Latin title, so it separates from the
            source by ink and not by `italic` — this page reserves italic for
            what italic is for. */}
        {statute.source_notes?.map(readerNote).filter(Boolean).map((note, index) => (
          <p key={index} className="text-[oklch(var(--color-ink-subtle))] mt-2">
            {t("judgment.grounds.caveat")} {note}
          </p>
        ))}
      </div>
    </li>
  );
}
