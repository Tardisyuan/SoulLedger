import { redirect } from "next/navigation";

/**
 * 分诊并进了案卷台(2026-12-28,用户决定):一件一件判只在 `/desk`。旧网址(书签、邮件、已发出的链接)跳过去,
 * `?at=<案子>` 换成案卷台的 `?case=`;那一件不在摞上时案卷台打开它的卷宗。权限门在 `/desk` 上。
 */
export default async function TriageMovedToTheDesk({ searchParams }: { searchParams: Promise<{ at?: string | string[] }> }) {
  const { at } = await searchParams;
  redirect(typeof at === "string" && at ? `/desk?case=${encodeURIComponent(at)}` : "/desk");
}
