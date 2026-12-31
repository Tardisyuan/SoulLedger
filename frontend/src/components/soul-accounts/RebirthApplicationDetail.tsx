"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { officerAppApi, type OfficerRebirthApplication } from "@soulledger/core/api";
import { localName } from "@soulledger/core/domain/localName";
import { useI18n } from "@/src/contexts/I18nContext";
import { BaseModal } from "@/src/components/ui/Modal";
import { DomainEnum, MissingValue } from "@/src/components/ui/DomainValue";
import { HandledBy } from "@/src/components/ui/HandledBy";
import { lifeNumber, rebirthBadgeClass } from "./soulAccountsView";
import { SoulCode } from "@/src/components/soul-accounts/SoulCode";
import { tenantLabel } from "@/src/lib/domainNames";

interface Props {
  application: OfficerRebirthApplication;
  onClose: () => void;
}

export function RebirthApplicationDetail({ application: a, onClose }: Props) {
  const { t, formatDateTime, locale } = useI18n();
  const step = a.current_step;
  // 功过结余 and the earlier steps: only the officer App's item detail carries them (`facts.merit_balance` /
  // `facts.history`). Not readable (out of scope, impersonating, an older server): neither is drawn.
  const item = useQuery({
    queryKey: ["officer-app", "item", "rebirth", a.id],
    queryFn: async () => (await officerAppApi.item("rebirth", a.id)).data,
    staleTime: 60_000,
    retry: false,
  });
  const merit = item.data?.facts?.merit_balance;
  const history = item.data?.facts?.history ?? [];

  const row = (label: string, value: React.ReactNode) => (
    <>
      <dt className="text-[oklch(var(--color-ink-subtle))]">{label}</dt>
      <dd className="min-w-0 break-words text-[oklch(var(--color-ink))]">{value}</dd>
    </>
  );

  // Rebirth stays in its civilization (2027-01-01). Only an application an earlier review marked as crossing says so:
  // the hall it really went to, or that it is now carried out at home.
  const crossText = a.target_hall
    ? t("soul_accounts.rebirth.cross_to", { hall: tenantLabel(t, a.target_hall, locale) })
    : t("soul_accounts.rebirth.cross_cancelled");

  const currentStep: React.ReactNode = step ? (
    <span className="inline-flex flex-wrap gap-1">
      <DomainEnum namespace="workflow.node_type" value={step.node_type} />
      <span aria-hidden="true">·</span>
      <DomainEnum namespace="users.roles" value={step.approver_role} />
      {step.is_appeal && <span>{t("soul_accounts.rebirth.step_appeal")}</span>}
    </span>
  ) : (
    <MissingValue kind="inapplicable" reason={t("soul_accounts.rebirth.no_current_node")} />
  );

  return (
    <BaseModal isOpen onClose={onClose} title={t("soul_accounts.rebirth.detail_title", { name: a.soul_name })}>
      <div className="space-y-4">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          {row(t("soul_accounts.fields.soul_code"), <SoulCode code={a.soul_code} />)}
          {row(t("soul_accounts.fields.cycle"), t("soul_accounts.life", { n: lifeNumber(a.cycle) }))}
          {row(
            t("soul_accounts.fields.status"),
            // 第五十九批 N14: who acted last, beside the tag, from the officer App's item detail (`handled_by` / `handled_at`).
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <DomainEnum namespace="soul_accounts.rebirth_status" value={a.status} className={rebirthBadgeClass(a.status)} />
              <HandledBy name={item.data?.handled_by?.name} at={item.data?.handled_at} />
            </span>
          )}
          {row(t("soul_accounts.rebirth.fields.desired_form"), <DomainEnum namespace="reincarnation.forms" value={a.desired_form} />)}
          {merit != null && row(t("ledger.journal.col_balance"), <span data-testid="rebirth-merit" className="font-mono">{String(merit)}</span>)}
          {row(t("soul_accounts.rebirth.fields.current_step"), currentStep)}
          {a.cross_civilization && row(t("soul_accounts.rebirth.fields.cross_civilization"), crossText)}
          {row(
            t("soul_accounts.rebirth.fields.appeal"),
            t(a.appeal_workflow ? "soul_accounts.rebirth.appeal.used" : a.can_appeal ? "soul_accounts.rebirth.appeal.available" : "soul_accounts.rebirth.appeal.none")
          )}
          {row(
            t("soul_accounts.rebirth.fields.decided_at"),
            a.decided_at ? <span className="font-mono">{formatDateTime(a.decided_at)}</span> : <MissingValue kind="unrecorded" />
          )}
          {a.cooldown_until &&
            row(
              t("soul_accounts.rebirth.fields.cooldown"),
              <span data-testid="rebirth-cooldown">{t("soul_accounts.rebirth.cooldown_until", { time: formatDateTime(a.cooldown_until) })}</span>
            )}
          {row(t("soul_accounts.rebirth.fields.created_at"), <span className="font-mono">{formatDateTime(a.created_at)}</span>)}
        </dl>

        <section>
          <h3 className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))] mb-1">{t("soul_accounts.rebirth.fields.statement")}</h3>
          <p className="text-sm whitespace-pre-wrap break-words">{a.statement || <MissingValue kind="unrecorded" reason={t("soul_accounts.rebirth.statement_empty")} />}</p>
        </section>
        {a.appeal_workflow && (
          <section>
            <h3 className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))] mb-1">{t("soul_accounts.rebirth.fields.appeal_statement")}</h3>
            <p className="text-sm whitespace-pre-wrap break-words">
              {a.appeal_statement || <MissingValue kind="unrecorded" reason={t("soul_accounts.rebirth.statement_empty")} />}
            </p>
          </section>
        )}
        {a.rejection_reason && (
          <section>
            <h3 className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))] mb-1">{t("soul_accounts.rebirth.fields.rejection_reason")}</h3>
            <p className="text-sm whitespace-pre-wrap break-words">{a.rejection_reason}</p>
          </section>
        )}

        {/* 前面几步, as the officer App draws it: 发起 → each decided node → the current one (◐). */}
        {history.length > 0 && (
          <section data-testid="rebirth-history">
            <h3 className="text-2xs uppercase text-[oklch(var(--color-ink-subtle))] mb-1">{t("officer_app.detail.history")}</h3>
            <ol className="space-y-2 text-sm">
              {history.map((s, i) => (
                <li key={`${s.kind}-${i}`} data-step={s.kind} className="grid grid-cols-[16px_minmax(0,1fr)] gap-x-2">
                  <span aria-hidden="true">{s.kind === "current" ? "◐" : "✓"}</span>
                  <span className="min-w-0 break-words">
                    {s.kind === "start" ? (
                      [t("officer_app.detail.requester"), s.actor, s.at ? formatDateTime(s.at) : null].filter(Boolean).join(" · ")
                    ) : s.kind === "current" ? (
                      [localName(s, locale), s.mine ? t("officer_app.detail.history_yours") : null].filter(Boolean).join(" · ")
                    ) : (
                      <>
                        {[localName(s, locale), s.actor].filter(Boolean).join(" · ")}
                        {s.verdict && <> · <DomainEnum namespace="workflow.verdicts" value={s.verdict} /></>}
                        {s.at && ` · ${formatDateTime(s.at)}`}
                      </>
                    )}
                    {s.comment && <span className="block text-xs text-[oklch(var(--color-ink-muted))]">「{s.comment}」</span>}
                  </span>
                </li>
              ))}
            </ol>
          </section>
        )}

        <Link href={`/workflow/${a.appeal_workflow ?? a.workflow}`} className="inline-block text-sm underline text-[oklch(var(--color-accent-ink))]">
          {t("soul_accounts.rebirth.open_workflow")}
        </Link>
      </div>
    </BaseModal>
  );
}
