import { api } from "./client";
import type { components } from "./generated/schema";
import type { PaginatedResponse } from "./users";

/**
 * `/api/v1/chat/inbox/` — letters souls write to the hall they are in now
 * (backend/apps/chat/views.py `OfficerInboxViewSet`). Reading needs
 * `soul_inbox.read`, replying `soul_inbox.reply`. Message bodies live in
 * Synapse, not in our database: `messages()` is a pass-through, newest first.
 *
 * Unread, archived and the draft are the CALLER's own (backend/apps/chat/inbox.py):
 * another officer reading, archiving or drafting changes nothing here.
 */
type Schemas = components["schemas"];
/** `can_reply` (feat-letters, 2026-11-01): false once the soul has been transferred to another hall — a reply
 *  then answers 409 `not_current_hall`. Hand-written and optional until the schema is regenerated. */
export type InboxConversation = Schemas["OfficerInbox"] & { can_reply?: boolean };
export type InboxMessage = Schemas["InboxMessage"];
export type InboxFolderCounts = Schemas["InboxFolders"];
export type InboxState = Schemas["InboxState"];
/** `created_by_name`: who wrote it (null once that account is gone). Optional until the schema is regenerated. */
export type InboxReplyTemplate = Schemas["InboxReplyTemplate"] & { readonly created_by_name?: string | null };
/** An officer: a conversation's assignee, or one candidate in 「标给同僚」. */
export type InboxOfficer = Schemas["InboxOfficer"];

/** The server's folders (`inbox.FOLDERS`). `awaiting_reply` comes oldest first; the rest newest first.
 *  `assigned_to_me` (交给我的) cuts across the others, like `drafts`: the caller is the conversation's assignee. */
export type InboxFolder = "all" | "awaiting_reply" | "replied" | "drafts" | "archived" | "assigned_to_me";

export interface InboxListParams {
  page?: number;
  folder?: InboxFolder;
  status?: "open" | "closed";
  hall?: number;
}

/** A fresh id for one reply (not one conversation): the server remembers it a week. */
export const newReplyTxn = () => `or${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}`;

/** A reply (and a draft) is at most this long -- `OfficerReplySerializer.body`, `inbox.DRAFT_MAX_LENGTH`. */
export const INBOX_REPLY_MAX = 4000;

export const soulInboxApi = {
  list: (params: InboxListParams) => api.get<PaginatedResponse<InboxConversation>>("/chat/inbox/", { params }),
  /** One conversation (soul name, hall names, `closed_at`, `last_from`). */
  get: (id: string) => api.get<InboxConversation>(`/chat/inbox/${id}/`),
  /** Totals per folder, the same filter as `list` — so a count is what paging to the end gives. */
  folders: () => api.get<InboxFolderCounts>("/chat/inbox/folders/"),
  /**
   * Newest first, at most 50. 503 `chat_not_configured` / `chat_unavailable` when Synapse is off or down.
   * `before` (a letter's `event_id`): the page older than that letter (「更早」); 400 `bad_before` if it is not in the room.
   */
  messages: (id: string, before?: string) =>
    before
      ? api.get<InboxMessage[]>(`/chat/inbox/${id}/messages/`, { params: { before } })
      : api.get<InboxMessage[]>(`/chat/inbox/${id}/messages/`),
  /**
   * 409 `closed` once the soul has been reborn. Clears the caller's draft and marks the thread read.
   * `txnId`: the same id sent again gets the first reply's event id back and sends nothing (a lost
   * response, or the outbox picking the reply up again).
   */
  reply: (id: string, body: string, txnId?: string) =>
    api.post<Schemas["MessageSent"]>(
      `/chat/inbox/${id}/reply/`,
      { body, ...(txnId ? { txn_id: txnId } : {}) },
      // The txn id doubles as the idempotency key: a replay by the outbox after a restart is the same request.
      txnId ? { headers: { "Idempotency-Key": txnId } } : undefined,
    ),
  markRead: (id: string) => api.post<InboxState>(`/chat/inbox/${id}/read/`),
  archive: (id: string) => api.post<InboxState>(`/chat/inbox/${id}/archive/`),
  unarchive: (id: string) => api.post<InboxState>(`/chat/inbox/${id}/unarchive/`),
  draft: (id: string) => api.get<InboxState>(`/chat/inbox/${id}/draft/`),
  /** Blank (or whitespace only) clears it. 409 `closed`: a closed thread is read-only. */
  saveDraft: (id: string, body: string) => api.put<InboxState>(`/chat/inbox/${id}/draft/`, { body }),
  clearDraft: (id: string) => api.delete<InboxState>(`/chat/inbox/${id}/draft/`),
  /**
   * 「标给同僚」. The assignee is shared by the hall (not the caller's own, unlike the three above), and
   * the letter never changes hall: 400 `invalid_assignee` unless the user is a serving officer of THIS hall
   * holding `soul_inbox.reply`; 409 `closed` on a closed thread. The assignee is notified.
   */
  assign: (id: string, userId: number) =>
    api.post<InboxConversation>(`/chat/inbox/${id}/assign/`, { user_id: userId }),
  unassign: (id: string) => api.post<InboxConversation>(`/chat/inbox/${id}/unassign/`),
  /** Who `assign` accepts for this conversation — the same rule, by username. */
  assignable: (id: string) => api.get<InboxOfficer[]>(`/chat/inbox/${id}/assignable/`),
};

/** `/api/v1/chat/inbox-templates/` — the hall's reply templates. Every action needs `soul_inbox.reply`. Not paginated. */
export const inboxTemplatesApi = {
  list: () => api.get<InboxReplyTemplate[]>("/chat/inbox-templates/"),
  create: (data: { title: string; body: string }) => api.post<InboxReplyTemplate>("/chat/inbox-templates/", data),
  update: (id: string, data: { title?: string; body?: string }) =>
    api.patch<InboxReplyTemplate>(`/chat/inbox-templates/${id}/`, data),
  remove: (id: string) => api.delete(`/chat/inbox-templates/${id}/`),
};

/** The only placeholders a template may carry (backend `TEMPLATE_PLACEHOLDERS`, which refuses any other). */
export const TEMPLATE_PLACEHOLDERS = ["soul_name", "hall_name"] as const;

/**
 * Fill a template before it goes into the reply box. Client-side on purpose: the
 * template never reaches Synapse, the filled text does. Only the two known
 * names are replaced; anything else is left as written (the server will not
 * have stored it).
 */
export function renderTemplate(body: string, values: { soul_name: string; hall_name: string }): string {
  return body.replace(/\{\{\s*(soul_name|hall_name)\s*\}\}/g, (_, name: "soul_name" | "hall_name") => values[name]);
}
