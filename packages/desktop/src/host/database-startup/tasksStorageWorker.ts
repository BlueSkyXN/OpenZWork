import { parentPort, workerData } from "node:worker_threads";
import { tasksStorageWorkerDataSchema } from "./contract.js";
import {
  prepareTasksIndexStorage,
  createSettingService,
  hasTasksIndexWalFrames,
} from "@zcode/services/storage-startup";
import {
  classifyDatabaseStartupError,
  databaseStartupErrorDetails,
  databaseMigrationFactsSchema,
} from "@zcode/shared";

const data = tasksStorageWorkerDataSchema.parse(workerData);
try {
  const onProgress: Parameters<typeof prepareTasksIndexStorage>[1] = (phase, migration) =>
    parentPort?.postMessage({ type: "progress", phase, migration });
  // 在打开主库前读取 WAL 证据，避免 SQLite 先恢复并回收它。
  const hasWalFrames = await hasTasksIndexWalFrames(data.path);
  // Worker 必须携带旧设置完成项目迁移，否则后续 Host 只能看到已记账的空项目种子。
  const settings = await createSettingService().get();
  await prepareTasksIndexStorage(
    data.path,
    onProgress,
    settings,
    hasWalFrames ? "wal" : "unchecked",
  );
  parentPort?.postMessage({ type: "done" });
} catch (error) {
  const migration = databaseMigrationFactsSchema.safeParse(
    error && typeof error === "object"
      ? (error as { startupMigration?: unknown }).startupMigration
      : undefined,
  );
  parentPort?.postMessage({
    type: "failed",
    migration: migration.success ? migration.data : undefined,
    errorCode: classifyDatabaseStartupError(error),
    ...databaseStartupErrorDetails(error),
  });
} finally {
  parentPort?.close();
}
