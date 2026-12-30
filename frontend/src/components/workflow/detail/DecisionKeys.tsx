"use client";

import type { ApprovalNode, ApprovalWorkflow, NodeDecisionBody } from "@soulledger/core/api";
import { REBIRTH_APPLICATION_CASE_TYPE } from "@soulledger/core/api";
import { passVerdictsOf, refuseVerdictOf } from "@soulledger/core/domain/nodeVerdicts";
import { localNodeName } from "@soulledger/core/domain/localName";
import { useI18n } from "@/src/contexts/I18nContext";

type Verdict = NodeDecisionBody["verdict"];
type Flow = Pick<ApprovalWorkflow, "case_type" | "judgment" | "refusal_outcome">;

/** 这条流程在审什么,决定两个键怎么叫:一件判决、一份申诉、或别的(转生申请、没挂审判的流程)。 */
function wording(workflow: Flow): "judgment" | "appeal" | "other" {
  if (workflow.case_type === "APPEAL") return "appeal";
  return workflow.judgment && workflow.case_type !== REBIRTH_APPLICATION_CASE_TYPE ? "judgment" : "other";
}

/**
 * 审批节点的两个动作(此前是「通过 / 不过 / 确认 / 拒绝」四个键,看不出差别:后端只分过与不过)。送出去的裁决值与官员 App
 * 同一套(`passVerdictsOf` / `refuseVerdictOf`)。键下写明不同意会怎样:退回哪一站、第几次、什么时候终止 ——
 * 由后端 `refusal_outcome` 说,不在这里推。仍是一组单选:输入框视觉隐藏,标签就是键(v3 A1:高 74,字形在上,选中 2px ink)。
 */
export function DecisionKeys({
  workflow,
  node,
  selected,
  onSelect,
}: {
  workflow: Flow;
  node: ApprovalNode;
  selected: Verdict | "";
  onSelect: (verdict: Verdict) => void;
}) {
  const { t, locale } = useI18n();
  const words = wording(workflow);
  const declared = node.required_verdicts ?? [];
  const keys = [
    { verdict: passVerdictsOf(node)[0], glyph: "✓", label: t(`workflow.detail.decision.${words}.approve`) },
    { verdict: refuseVerdictOf(node), glyph: "✕", label: t(`workflow.detail.decision.${words}.refuse`) },
    // A node that lists the verdicts it accepts gets only those; the server refuses the rest (400).
  ].filter((key) => declared.length === 0 || (declared as readonly string[]).includes(key.verdict));

  const outcome = workflow.refusal_outcome;
  const refuse = t(`workflow.detail.decision.${words}.refuse`);
  const consequence = () => {
    if (!outcome) return null;
    if (outcome.kind !== "END") {
      return t(`workflow.detail.decision.${outcome.kind === "RETURN" ? "returns" : "jumps"}`, {
        action: refuse,
        node: localNodeName({ node_name: outcome.node_name ?? "", node_name_en: outcome.node_name_en ?? "" }, locale, t),
        nth: String(outcome.returns_used + 1),
        max: String(outcome.returns_max),
      });
    }
    const ends = t(outcome.returns_used >= outcome.returns_max ? "workflow.detail.decision.ends_limit" : "workflow.detail.decision.ends", {
      action: refuse,
      max: String(outcome.returns_max),
    });
    return outcome.reopens_case ? `${ends}${t("workflow.detail.decision.reopens")}` : ends;
  };
  const said = consequence();

  return (
    <fieldset>
      <legend className="mb-2 text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">
        {t("workflow.detail.select_verdict")}
      </legend>
      <div className="grid grid-cols-2 gap-2">
        {keys.map(({ verdict, glyph, label }) => {
          const on = selected === verdict;
          return (
            <label
              key={verdict}
              className={`relative flex flex-col items-center justify-center gap-1 h-[74px] cursor-pointer bg-[oklch(var(--color-surface-1))] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[oklch(var(--color-focus))] ${
                on
                  ? "border-2 border-[oklch(var(--color-ink))] font-medium"
                  : "border border-[oklch(var(--color-line-strong))] hover:bg-[oklch(var(--color-surface-2))]"
              }`}
            >
              <input
                type="radio"
                name="verdict"
                value={verdict}
                aria-label={label}
                aria-describedby={said ? "decision-consequence" : undefined}
                checked={on}
                onChange={() => onSelect(verdict)}
                className="absolute inset-0 opacity-0 cursor-pointer"
              />
              <span aria-hidden="true" className="text-xl leading-none text-[oklch(var(--color-ink))]">
                {glyph}
              </span>
              <span className="text-md text-[oklch(var(--color-ink))]">{label}</span>
            </label>
          );
        })}
      </div>
      {said && (
        <p id="decision-consequence" data-testid="decision-consequence" className="mt-2 text-sm text-pretty text-[oklch(var(--color-ink-muted))]">
          {said}
          {node.kind === "COUNTERSIGN" ? t("workflow.detail.decision.countersign") : null}
        </p>
      )}
    </fieldset>
  );
}
