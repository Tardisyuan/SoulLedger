/** What a node says about the verdicts it takes; the officer App's item detail and the web's node both carry it. */
type NodeVerdicts = { required_verdicts?: readonly string[] | null };

/** The verdicts that pass a node (`complete_node`: `verdict in [PASSED, CONFIRMED]`). */
const PASSING = ["PASSED", "CONFIRMED"] as const;
export type PassVerdict = (typeof PASSING)[number];

/**
 * The passing verdicts this node accepts, from its `required_verdicts` (empty list = no constraint,
 * so plain PASSED). One entry: the approval sends it. Several: the approve sheet lets the officer pick.
 * A node that declares only refusing verdicts has nothing to approve with; PASSED is returned and the
 * server answers 400, rather than the app inventing a verdict the node never listed.
 */
export function passVerdictsOf(detail: NodeVerdicts): PassVerdict[] {
  const declared = detail.required_verdicts ?? [];
  if (declared.length === 0) return ["PASSED"];
  const accepted = PASSING.filter((v) => declared.includes(v));
  return accepted.length > 0 ? accepted : ["PASSED"];
}

/** The refusing verdict to send: REJECTED unless the node declares verdicts and only lists FAILED. */
export function refuseVerdictOf(detail: NodeVerdicts): "REJECTED" | "FAILED" {
  const declared = detail.required_verdicts ?? [];
  return declared.length > 0 && !declared.includes("REJECTED") && declared.includes("FAILED") ? "FAILED" : "REJECTED";
}
