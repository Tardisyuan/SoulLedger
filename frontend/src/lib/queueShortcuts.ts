/**
 * 案卷台的快捷键表:凡是列出它们的地方(案卷台的「?」、欢迎页清单)都读这一份。键位在 `CaseDesk.tsx` 与 `VerdictRail.tsx`。
 * 一键一义(用户 2026-11-14,fe-ia §3.4):1–4 只选中,⌘⏎ 是唯一的提交,落印后 5 秒内可撤回;S 是持久的「放进待定」,要写理由
 * (只读的人按 S 是看下一件)。2026-12-28 分诊并进案卷台,W / R 跟着过来(用户决定):W 只对非原审有用,
 * 原审落印时服务端总会生成审批流;R 放回本次在台上放进待定的。
 */
export const QUEUE_SHORTCUTS: readonly { key: string; label: string }[] = [
  { key: "J · K", label: "caseDesk.keys.move" },
  { key: "↵", label: "caseDesk.keys.open" },
  { key: "C", label: "caseDesk.keys.claim" },
  { key: "1–4", label: "judgment.queue.key_select" },
  { key: "⌘⏎", label: "judgment.queue.key_seal" },
  { key: "⌘Z · U", label: "judgment.queue.key_undo" },
  { key: "S", label: "judgment.queue.key_hold" },
  { key: "R", label: "judgment.queue.key_restore" },
  { key: "W", label: "judgment.queue.key_workflow" },
  { key: "N", label: "judgment.queue.key_notes" },
  { key: "/", label: "caseDesk.keys.search" },
];
