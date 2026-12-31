"use client";

import { DataGrid, EnumBadge, type DataGridColumn } from "@/components/ui/data-grid";
import { formatListDate } from "@soulledger/core/domain/dates";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { useI18n } from "@/src/contexts/I18nContext";
import { Figure } from "@/src/components/ledger/QuantityFigure";
import { SUMMARY_QUANTITIES, recordCounts } from "@soulledger/core/api/ledgerQuantities";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
// Karma reads as a signed ledger, so the sign is part of the value, not decoration.
import { signedNumber, signedTone } from "@soulledger/core/domain/signedNumber";
import type { QueueLedger, QueueLedgerRecord, QueuePriorCycle, QueueRealm } from "@soulledger/core/api";

/**
 * What a verdict is weighed against besides the case itself: the karma ledger, prior cycles, and the realms this
 * verdict can send the soul to. Drawn under the open case on the case desk (`MoreEvidence`).
 *
 * Rendered through the shared data-grid rather than hand-rolled tables: the
 * column taxonomy already owns alignment, mono/sans, and — the part that
 * matters here — the empty-state wording, so "no prior lives" reads as "first
 * cycle" instead of a bare dash. Badge fills come from EnumBadge, which is the
 * only place the 10% status tint is declared (see
 * src/__tests__/dataGridToneContract.test.ts).
 */

/** `civilization`:灵魂的文明。埃及没有功德,同两个数读作羽侧 / 心侧(`_by_civ.eg`,用户 2026-11-08)。 */
export function LedgerPanel({ ledger, civilization }: { ledger: QueueLedger; civilization?: string }) {
  const { t, locale } = useI18n();

  const columns: DataGridColumn<QueueLedgerRecord>[] = [
    {
      key: "record_type",
      type: "enum",
      header: t("judgment.queue.ledger_type"),
      value: (row) => ({
        tone: row.type === "MERIT" ? "success" : "error",
        label: t(civKey(t, row.type === "MERIT" ? "judgment.queue.merit" : "judgment.queue.demerit", civilization)),
      }),
    },
    {
      key: "description",
      type: "text",
      header: t("judgment.queue.ledger_description"),
      value: (row) => row.description,
      emptyLabel: t("judgment.queue.not_recorded"),
    },
    {
      key: "weight",
      type: "numeric",
      header: t("judgment.queue.ledger_weight"),
      value: (row) => (row.type === "MERIT" ? row.effective_weight : -row.effective_weight),
      format: (n) => signedNumber(n),
      tone: signedTone,
      width: "10ch",
    },
    {
      key: "recorded_at",
      type: "timestamp",
      header: t("judgment.queue.ledger_recorded"),
      value: (row) => row.recorded_at,
      format: (value) => formatListDate(value, locale) ?? "",
      emptyLabel: t("judgment.queue.not_recorded"),
      width: "18ch",
    },
  ];

  return (
    <section aria-labelledby="queue-ledger-heading" className="v4-card rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] p-4">
      <h3 id="queue-ledger-heading" className="text-2xs uppercase text-[oklch(var(--color-ink-muted))] mb-3">
        {t("judgment.queue.ledger")}
      </h3>
      {/* The same three weight sums the soul detail page draws, at the moment
          of decision instead of after it, and until now the one place they were
          drawn bare. This card sits next to a Greek soul's road counts in the
          same operator's day; `91254bb` fixed the panel where those two meet
          and left the triage card, where the operator is actually choosing,
          saying nothing about what its numbers measure.

          Classified from `SUMMARY_QUANTITIES` rather than from a table of this
          file's own. `QueueLedger` and `LedgerSummary` are two declarations of
          one backend payload, and `QUEUE_LEDGER_NUMBERS_ARE_SUMMARY_NUMBERS` in
          lib/api/judgment.ts is what stops that from being an assumption.

          The grid below is left alone on purpose: its weight column names the
          scale in the column header, which is what a column can do and a lone
          numeral cannot. */}
      <div className="flex gap-6 mb-4">
        <div>
          <div className="text-xs text-[oklch(var(--color-ink-muted))]">{t(civKey(t, "judgment.queue.merit", civilization))}</div>
          <Figure
            field="merit_score"
            quantity={SUMMARY_QUANTITIES.merit_score}
            t={t}
            className="font-mono tabular-nums text-md text-[oklch(var(--color-status-success))]"
          >
            {signedNumber(ledger.merit_score)}
          </Figure>
        </div>
        <div>
          <div className="text-xs text-[oklch(var(--color-ink-muted))]">{t(civKey(t, "judgment.queue.demerit", civilization))}</div>
          <Figure
            field="demerit_score"
            quantity={SUMMARY_QUANTITIES.demerit_score}
            t={t}
            className="font-mono tabular-nums text-md text-[oklch(var(--color-status-error))]"
          >
            {signedNumber(-Math.abs(ledger.demerit_score))}
          </Figure>
        </div>
        {/* The balance is the one of the three that is not a fact about weight.
            Merit and demerit are sums this ledger holds whatever cosmology
            reads them; netting them is the 功過格's instrument, and
            `karmic_balance` is "the Chinese reading served to everyone" in its
            own backend words (apps/ledger/services.py:118).

            This card has no reading panel — the three sums are all an operator
            sees before choosing a verdict. So an Egyptian soul was triaged
            against 「余额 +6」in bold, with nothing on screen to say the Hall of
            Two Truths never subtracts; `_egyptian_reading`'s docstring is about
            that number specifically, and +6 sits on the passing side of any
            threshold. The soul list (app/souls/page.tsx) had already guarded
            its own balance column for this reason, and the detail card was
            guarded in the same change as this one. This was the third copy and
            the one closest to the decision.

            Marked "not applicable" rather than omitted, deliberately: the
            operator is choosing, and a column that quietly disappears is
            indistinguishable from a number nobody computed. The copy points at
            the soul detail page, which after that card's guard is where the
            instrument this cosmology actually reads on is shown.

            Fails closed. `reading` is optional on `QueueLedger` while the
            backend always sends it, so an absent reading is a payload nobody
            expected — and the safe rendering of "which cosmology is this?" with
            no answer is the one that does not net. */}
        <div>
          <div className="text-xs text-[oklch(var(--color-ink-muted))]">{t("judgment.queue.balance")}</div>
          {ledger.reading?.kind === "BALANCE" ? (
            <Figure
              field="karmic_balance"
              quantity={SUMMARY_QUANTITIES.karmic_balance}
              t={t}
              className="font-mono tabular-nums text-md text-[oklch(var(--color-ink))]"
            >
              {signedNumber(ledger.karmic_balance)}
            </Figure>
          ) : (
            <MissingValue kind="inapplicable" reason={t("souls.balance_not_applicable")} />
          )}
        </div>
      </div>
      <DataGrid<QueueLedgerRecord>
        caption={t("judgment.queue.ledger")}
        columns={columns}
        data={ledger.records.filter((row) => (row.type === "MERIT" || row.type === "DEMERIT") && recordCounts(row))}
        keyExtractor={(row, i) => row.id ?? String(i)}
        emptyMessage={t("judgment.queue.ledger_empty")}
      />
    </section>
  );
}

export function PriorCyclesPanel({ cycles }: { cycles: QueuePriorCycle[] }) {
  const { t, locale } = useI18n();

  const columns: DataGridColumn<QueuePriorCycle>[] = [
    {
      key: "cycle_count",
      type: "numeric",
      header: t("judgment.queue.cycle"),
      value: (row) => row.cycle_count,
      width: "8ch",
    },
    {
      key: "previous_realm",
      type: "identifier",
      header: t("judgment.queue.from_realm"),
      value: (row) => row.previous_realm,
      emptyLabel: t("judgment.queue.not_recorded"),
    },
    {
      key: "target_realm",
      type: "identifier",
      header: t("judgment.queue.to_realm"),
      value: (row) => row.target_realm,
      emptyLabel: t("judgment.queue.not_recorded"),
    },
    {
      key: "new_identity",
      type: "text",
      header: t("judgment.queue.new_identity"),
      value: (row) => row.new_identity,
      emptyLabel: t("judgment.queue.not_recorded"),
    },
    {
      key: "reincarnated_at",
      type: "timestamp",
      header: t("judgment.queue.reborn_at"),
      value: (row) => row.reincarnated_at,
      format: (value) => formatListDate(value, locale) ?? "",
      emptyLabel: t("judgment.queue.not_recorded"),
      width: "18ch",
    },
  ];

  return (
    <section aria-labelledby="queue-cycles-heading" className="v4-card rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] p-4">
      <h3 id="queue-cycles-heading" className="text-2xs uppercase text-[oklch(var(--color-ink-muted))] mb-3">
        {t("judgment.queue.prior_cycles")}
      </h3>
      <DataGrid<QueuePriorCycle>
        caption={t("judgment.queue.prior_cycles")}
        columns={columns}
        data={cycles}
        keyExtractor={(row, i) => row.id ?? String(i)}
        // "Not yet" rather than "no data" — a soul on its first pass through
        // has no prior lives, which is a fact about the soul, not a gap.
        emptyMessage={t("judgment.queue.cycles_empty")}
      />
    </section>
  );
}

export function RealmOptionsPanel({ realms }: { realms: QueueRealm[] }) {
  const { t } = useI18n();

  return (
    <section aria-labelledby="queue-realms-heading" className="v4-card rounded-panel border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] p-4">
      <h3 id="queue-realms-heading" className="text-2xs uppercase text-[oklch(var(--color-ink-muted))] mb-1">
        {t("judgment.queue.realm_options")}
      </h3>
      {/* The verdict picks the realm, not the operator — routing is
          DispositionService's job. These are shown so the operator can see
          where each outcome leads before choosing, which is the whole reason
          §4.2 lists "applicable realm options" as decision context. */}
      <p className="text-xs text-[oklch(var(--color-ink-subtle))] mb-3">{t("judgment.queue.realm_options_hint")}</p>
      {realms.length === 0 ? (
        <p className="text-sm text-[oklch(var(--color-ink-subtle))]">{t("judgment.queue.realms_empty")}</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {realms.map((realm) => (
            <li key={realm.id}>
              <EnumBadge
                value={{
                  tone: realm.is_eternal ? "warning" : "neutral",
                  label: realm.display_name || realm.name_local || realm.realm_code,
                  title: realm.realm_code,
                }}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
