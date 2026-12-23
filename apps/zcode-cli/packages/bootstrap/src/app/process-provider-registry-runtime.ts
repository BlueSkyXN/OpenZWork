// Modified for the private fork, 2026-09-21: account/OAuth wiring removed —
// this runtime now owns provider config only (no account overlay, no credential
// store, no Host-side sync entry).
import {
  NodeModelSelectionConfigRepository,
  NodeProviderRegistryRuntime,
  resolveNodeProviderRuntimePaths,
} from "@zcode/provider-node";
import { readLegacyCliPersonalProviderConfig } from "./legacy-cli-personal-provider-config-importer.js";

// OpenZWork(OZ-F017): 仅在已接入企业的本机按需使用宿主凭据桥或独立 CLI 凭据库。
import { createSharedZCodeCredentialStore, resolveSharedZCodeCredentialsPath } from "@zcode/adapters/auth";

export interface ProcessProviderRegistryRuntimeOptions {
  readonly loadEnterpriseCredentials?: (keys: readonly string[]) => Promise<Record<string, string | null>>;
  /** Standalone Prompt CLI / TUI 的一次性旧版个人配置导入。 */
  readonly standalone?: {
    readonly legacyCliUserConfigFilePath?: string;
  };
}

export async function startProcessProviderRegistryRuntime(
  env: Readonly<Record<string, string | undefined>>,
  options: ProcessProviderRegistryRuntimeOptions = {},
) {
  const paths = resolveNodeProviderRuntimePaths(env);
  if (!paths) {
    throw new Error("缺少进程 Provider Registry 的 ZCode Built-in / Personal Config 路径");
  }

  let standaloneStore: ReturnType<typeof createSharedZCodeCredentialStore> | undefined;
  const runtime = new NodeProviderRegistryRuntime({
    enterpriseCredentials: options.loadEnterpriseCredentials
      ? { loadMany: options.loadEnterpriseCredentials, deferredCredentialFile: resolveSharedZCodeCredentialsPath({ env }) }
      : { loadMany: keys => (standaloneStore ??= createSharedZCodeCredentialStore({ env })).loadMany(keys) },
    ...paths,
    ...(options.standalone?.legacyCliUserConfigFilePath
      ? {
          importLegacy: () =>
            readLegacyCliPersonalProviderConfig({
              filePath: options.standalone?.legacyCliUserConfigFilePath,
            }),
        }
      : {}),
  });
  // OZ-C003：start 读取内置配置之前已注册监听，失败时调用方尚未持有释放句柄。
  let modelSelectionConfigRepository: NodeModelSelectionConfigRepository | undefined;
  function dispose() {
    modelSelectionConfigRepository?.dispose();
    runtime.dispose();
  }
  try {
    await runtime.start();
    const snapshot = runtime.registryService.getSnapshot()!;
    modelSelectionConfigRepository = new NodeModelSelectionConfigRepository({
      personalRepository: runtime.personalRepository,
    });
    const configuredDefaultModelSelection = await modelSelectionConfigRepository.read();
    return Object.freeze({
      dispose,
      runtime,
      snapshot,
      modelSelectionConfigRepository,
      configuredDefaultModelSelection,
    });
  } catch (error) {
    dispose();
    throw error;
  }
}
