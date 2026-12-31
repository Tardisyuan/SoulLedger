"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { usersApi, type AssignRolesInput, type SecondFactorProof, type UserBatchDeactivateResult, type UserBatchUpdateResult } from "../api/index";
import { userKeys } from "../query_keys";

/**
 * 用户管理的写操作。三个都会改列表里的行(角色签、状态),所以成功后整个 `users` 根失效。
 * 只有管理员能调(服务端 `user.manage`,且 IsAdminPermission)。
 */

/** 设置主角色与 / 或兼任角色。`proof`:对方是另一位管理员时操作人自己的第二因素。 */
export function useAssignUserRoles() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, proof, ...body }: { id: string; proof?: SecondFactorProof } & AssignRolesInput) =>
      (await (proof ? usersApi.assignRoles(id, body, proof) : usersApi.assignRoles(id, body))).data,
    onSuccess: () => qc.invalidateQueries({ queryKey: userKeys.all }),
  });
}

/** 批量启用 / 停用。返回实际改到的行数 —— 管理员账号与自己不在范围内,所以可能小于所选数。 */
export function useBatchSetUsersActive() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ ids, active }: { ids: string[]; active: boolean }): Promise<UserBatchUpdateResult | UserBatchDeactivateResult> =>
      (active ? await usersApi.batchActivate(ids) : await usersApi.batchDeactivate(ids)).data,
    onSuccess: () => qc.invalidateQueries({ queryKey: userKeys.all }),
  });
}

/** Import step 1: the same row checks as the import, nothing written. 400 → `userImportFileErrorOf(error)`. */
export function useUserImportPreview() {
  return useMutation({ mutationFn: async (data: FormData) => (await usersApi.importPreview(data)).data });
}

/** Import step 2. The page only offers it once the preview has no error row. */
export function useUserImportCommit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (data: FormData) => (await usersApi.import(data)).data,
    onSuccess: () => qc.invalidateQueries({ queryKey: userKeys.all }),
  });
}
