import { z } from "zod";
import { normalizeUnknownError } from "./errors.js";

// 只在同一次迁移的私有 MessagePort 上使用；根路径与已校验的原始迁移请求精确比较。
export const dataBaseDirRecoveryRequestSchema = z
  .object({
    requestId: z.uuid(),
    dataBaseDir: z.string().max(32_767).optional(),
  })
  .strict();

export const dataBaseDirRecoveryReplySchema = dataBaseDirRecoveryRequestSchema.extend({
  confirmed: z.boolean(),
});

export const DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE =
  "DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR";

export const DATA_BASE_DIR_MIGRATION_UNVERIFIED_ERROR_CODE = "DATA_BASE_DIR_MIGRATION_UNVERIFIED";
export const DATA_BASE_DIR_MIGRATION_CORRUPT_ERROR_CODE = "DATA_BASE_DIR_MIGRATION_CORRUPT";
export const DATA_BASE_DIR_MIGRATION_SYMLINK_ERROR_CODE = "DATA_BASE_DIR_MIGRATION_SYMLINK";

export function getDataBaseDirMigrationErrorCode(error: unknown) {
  const { code, message } = normalizeUnknownError(error);
  // Electron invoke 和 Host 消息可能只保留 Error.message；只识别开头的固定错误码，不匹配路径正文。
  const prefix = message.replace(
    /^(?:Error invoking remote method '[^']+':\s*)?(?:Error:\s*)*/,
    "",
  );
  return (
    [
      DATA_BASE_DIR_MIGRATION_UNVERIFIED_ERROR_CODE,
      DATA_BASE_DIR_MIGRATION_CORRUPT_ERROR_CODE,
      DATA_BASE_DIR_MIGRATION_SYMLINK_ERROR_CODE,
    ] as const
  ).find((candidate) => code === candidate || prefix.split(/[\s:]/, 1)[0] === candidate);
}

export function isDataBaseDirForbiddenWindowsInstallDirError(error: unknown): boolean {
  const normalized = normalizeUnknownError(error);
  return (
    normalized.code === DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE ||
    normalized.message.includes(DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE)
  );
}

export const DATA_DIRECTORY_MANAGED_WORKTREES = "DATA_DIRECTORY_MANAGED_WORKTREES";

export function getBlockingManagedWorktrees(error: unknown): string[] | undefined {
  let paths: unknown;
  if (error && typeof error === "object" && "code" in error &&
      error.code === DATA_DIRECTORY_MANAGED_WORKTREES && "details" in error) {
    paths = error.details;
  } else {
    // Electron invoke 跨进程只保留 message，路径列表由 Host 经过结构校验后编码。
    const message = normalizeUnknownError(error).message.replace(
      /^(?:Error invoking remote method '[^']+':\s*)?(?:Error:\s*)*/, "",
    );
    const prefix = DATA_DIRECTORY_MANAGED_WORKTREES + ": ";
    if (!message.startsWith(prefix)) return undefined;
    try {
      paths = JSON.parse(message.slice(prefix.length));
    } catch {
      return undefined;
    }
  }
  return Array.isArray(paths) && paths.every((path) => typeof path === "string") ? paths : undefined;
}
