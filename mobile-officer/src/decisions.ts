/**
 * Sending a decision -- the officer app's one write that is a verdict. Out of `rules.ts` (cq-apps 2026-10-30 #9),
 * which is otherwise pure: the low-level approve / reject calls live only here (`decisionsAreChecked.test.ts`),
 * and every screen reaches this through `confirmedDecision` (deviceCheck.ts).
 */
import { dispatchApi } from "@soulledger/core/api/dispatch";
import { judgmentApi, type ConcludeJudgmentPayload } from "@soulledger/core/api/judgment";
import type { TodoItemDetail } from "@soulledger/core/api/officer-app";
import { soulAccountsApi } from "@soulledger/core/api/soul-accounts";
import { workflowApi } from "@soulledger/core/api/workflow";

import { passVerdictsOf, refuseVerdictOf, rulesOnRepentance, type PassVerdict, type Verdict } from "./rules";

export interface DecisionInput {
  detail: TodoItemDetail;
  verdict: Verdict;
  /** An approval of a workflow node: which passing verdict (when the node accepts several). */
  passVerdict?: PassVerdict;
  /** The reject reason (required to reject); an approval's optional note. */
  reason: string;
  /** Cooldown shortening only: the days to approve. */
  days?: number;
  /** Approving a heresy trial only: was the denial repented before death. Left out = what is on record stays. */
  denialRepented?: boolean;
}

/**
 * Sends one decision to the endpoint the desk already uses for that kind. `require_reason: true`
 * asks the server to enforce the same rule (400 `reason_required`). Rejects with the axios error;
 * `decisionFailure` reads it.
 */
export async function submitDecision({ detail, verdict, reason, days, passVerdict, denialRepented }: DecisionInput): Promise<void> {
  const note = reason.trim();
  if (verdict === "reject" && note === "") throw new Error("reason_required");
  if (detail.kind === "approval" || detail.kind === "rebirth") {
    if (!detail.workflow_id || !detail.node_id) throw new Error("no_node");
    await workflowApi.approveNode(detail.workflow_id, detail.node_id, {
      verdict: verdict === "approve" ? (passVerdict ?? passVerdictsOf(detail)[0]) : refuseVerdictOf(detail),
      notes: note,
      require_reason: true,
      // A rebirth rejection is read by the soul; the same words, since the officer wrote one reason.
      ...(detail.kind === "rebirth" && verdict === "reject" ? { rejection_reason_for_soul: note } : {}),
      ...(rulesOnRepentance(detail, verdict) && denialRepented !== undefined ? { denial_repented: denialRepented } : {}),
    });
    return;
  }
  if (detail.kind === "cooldown") {
    if (verdict === "approve") await soulAccountsApi.approveCooldownShortening(detail.id, days ?? 0, note);
    else await soulAccountsApi.rejectCooldownShortening(detail.id, note);
    return;
  }
  if (detail.kind === "reassignment") {
    if (verdict === "approve") await dispatchApi.approve(detail.id);
    else await dispatchApi.reject(detail.id, note);
    return;
  }
  throw new Error("unknown_kind");
}

/**
 * 滑卡审判落印(v4 S09):结一件原审。理由、文书与可医标记由 `verdict.ts` 组好;发落交给自动选殿(不带
 * destination / term / eternal),审批流程照服务端默认生成。拒绝时带 `code`(`FAIL_REASON_REFUSALS`、
 * 称心、受刑计划 …),`verdictFailure`(screens/swipe.tsx)读它。
 */
export function submitVerdict(id: string, payload: ConcludeJudgmentPayload): Promise<unknown> {
  return judgmentApi.conclude(id, payload);
}

/** 殿管理员答复「提请再审」(第三次起的再审,后端 `rehearing.decide`);驳回要写理由。同意后由判官自己落印。 */
export function answerRehearing(id: string, approve: boolean, reason?: string): Promise<unknown> {
  return judgmentApi.decideRehearing(id, approve, reason);
}
