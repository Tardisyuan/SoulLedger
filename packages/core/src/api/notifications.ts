import { api } from "./client";
import type { components } from "./generated/schema";
import type { PaginatedResponse } from "./users";

type Schemas = components["schemas"];

/**
 * UserNotificationListSerializer — a row of `GET /notifications/`. `request_context`: on a password-help request
 * (`PASSWORD_HELP_REQUESTED`) the requesting account's hall (in the reader's language), role code, this request's
 * place among that account's requests in the last 24 hours, and its username (「去用户页」 opens
 * `/users?username=…`); null on every other notification.
 */
export type Notification = Required<Schemas["UserNotificationList"]>;

/** UserNotificationSerializer — the detail / `mark_read` shape: the row plus `user`. */
export type NotificationDetail = Required<Schemas["UserNotification"]>;

/** `GET /notifications/email-status/`: the caller's last failed email, or null. */
export type NotificationEmailStatus = Schemas["NotificationEmailStatus"];

export const notificationsApi = {
  emailStatus: () => api.get<NotificationEmailStatus>("/notifications/email-status/"),
  list: (params?: Record<string, string>) => api.get<PaginatedResponse<Notification>>("/notifications/", { params }),
  get: (id: string | number) => api.get<NotificationDetail>(`/notifications/${id}/`),
  markRead: (id: string | number) => api.post<NotificationDetail>(`/notifications/${id}/mark_read/`),
  markAllRead: () => api.post<Schemas["MarkAllReadResult"]>("/notifications/mark_all_read/"),
  /** 批量条:至多 100 个;别人的 / 不存在的 id 不报错也不被动到,`marked_read` 只数真正由未读变已读的。 */
  batchRead: (ids: Array<string | number>) =>
    api.post<Schemas["MarkAllReadResult"]>("/notifications/batch-read/", { ids: ids.map(Number) }),
  /** 同上的范围;软删,与单条 DELETE 一致。`deleted` 是真正删掉的条数。 */
  batchDelete: (ids: Array<string | number>) =>
    api.post<Schemas["BatchDeleteResult"]>("/notifications/batch-delete/", { ids: ids.map(Number) }),
};
