---
id: officer-judgment-queue
screens: [judgment, corpus, dashboard]
audience: officer
civilizations: []
codes: []
questions:
  - "how does the judgment queue work"
  - "how do I claim a case"
  - "what does deferred mean"
  - "how many cases are in my queue"
  - "what if nobody can take a case"
---
Judgment queue (sidebar: "Judgment Queue"). The "Pending" tab splits open cases into four groups:
- "Mine": claimed by you.
- "Unclaimed": nobody has taken it; "Claim" takes it. There is a limit, set by the administrator in the hall settings, on how many open cases one officer may claim at once; at the limit, conclude one or put one back first. Cases reassigned to you are not limited. Claim a case before citing statutes on it. A case marked "Untimely death" and "Held until <date>" has its soul in the City of Wrongful Death and cannot be claimed before that day; see the fated-date paragraph in officer-souls-and-records.
- "Claimed by others": read-only for you; an officer with the reassign permission can move it with "Reassign…", or override the claim and edit it, which is recorded.
- "Deferred": set aside with "Defer", which requires a reason. A case still held, which nobody can claim, cannot be deferred.
Hearing a case again needs a reason and the new case goes back to the same judge; after a few rehearings of one case, the judge first asks the hall administrator to agree to another, with a reason (on the case page of the website, or under ⋯ on the case in the officer App; the administrator answers on the same page); once they agree the judge seals it, and a refusal comes back with its reason. A case without a verdict can be removed with "Delete case" on the case page, with a reason; it goes to the recycle bin. A case with a verdict can only be archived, and an open joint judgment has to be ended or cancelled first. Until an approver acts, the judge who sealed a case can use "Withdraw the seal", with a reason; the verdict text, citations and evidence rulings carry over to the new case. A seal set by an administrator without a hall is marked on the document as made on behalf of the hall.
Filters: court, civilization, sort (waiting longest / newest), search. Batch actions apply to every selected case or to none. When nobody can take a case: if the "Reassign…" layer lists nobody but you, it shows "Ask an administrator to reassign", which notifies the administrators of the case's hall. Opening the reassign layer needs the reassign permission; the request itself is checked by the server against the judgment execute permission only, not the reassign permission. The same case can be asked about only once in a short while.
The officer app's "Judgment" tab can claim and read cases and also write review comments and read others' (length-capped; a comment changes nothing about the case, and concluded cases accept them). Verdicts and seals are only at the officer desk.
Rule case by case on the "Case desk" ("Open the case desk" at the top right of the queue, or press Q): the stack on the left, the open case in the middle, verdict and seal on the right. Verdicts that need a written reason, and ruling on a narrow screen, are on the case page. Ruling needs the judgment execute permission. The "Corpus" page is for looking up statutes and copying a citation into a verdict.
For how many cases are in each group right now, use the judgment_queue_counts tool; the answer names no souls, so open the queue to see them.
