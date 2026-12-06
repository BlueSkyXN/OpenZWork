/**
 * extensions-service 模块清单（architecture-governance managed 模块）。
 * app 层：Window Host 门面 IExtensionsService；插件访问 App 的唯一适配层（能力网关）；按代际连接扩展进程。
 */
export const extensionsServiceModule = {
  id: "extensions-service",
  requires: [
    "services",
    "shared",
    "rpc",
    "extension-host-protocol",
    "credential-security", // OpenZWork(OZ-F015)：Zbot 凭据封装、小 bot 数据目录与定时仓储依赖。
    "data-directory",
    "session",
    "mcp-apps-protocol",
    "plugin-ui-bridge",
    "plugin-host-queries",
    "app-control",
    "session-control",
    "project",
  ],
  provides: ["extensions-service"],
  publicEntrypoints: ["index.ts", "contract.ts", "node.ts"],
} as const;
