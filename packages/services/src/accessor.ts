import type { IZbotCompanionService } from "./zbot-openzwork/companion-contract.js"; // OpenZWork(OZ-F015)
import type { IRemoteProjectService } from "#src/remote-projects/contract.js";
import type { ITaskGroupService } from "#src/task-groups/contract.js";
import type { WindowProjectDirectoryServices } from "#src/window-project-directory/contract.js";
import type { IProjectService } from "#src/project/contract.js";
import type {
  IManagedWorktreeInventoryService,
  IManagedWorktreeService,
} from "#src/managed-worktree-tasks/contract.js";
import type { IGenUiService } from "./gen-ui/contract.js";
import type { IPluginUiBridgeService } from "./plugin-ui-bridge/contract.js";
import type { IPluginUiSamplingService } from "./plugin-ui-bridge/samplingContract.js";
import type { IPluginUiAppToolsService } from "./plugin-ui-bridge/appToolsContract.js";
import type { IFileService } from "./file/file.js";
import type { IMediaPreviewService } from "./media-preview/mediaPreview.js";
import type { IGitService } from "./git/git.js";
import type { IGitCheckpointService } from "./git/gitCheckpoint.js";
import type { ISystemService } from "./system/system.js";
import type { ITerminalService } from "./terminal/terminal.js";
import type { ISettingService } from "./setting/setting.js";
import type { ICredentialService } from "./credential/credential.js";
import type { IBroadcastService } from "./broadcast/broadcast.js";
import type { IZCodeTaskService } from "./session/zcodeTaskService.js";
import type { IZCodeAgentService } from "./zcode-agent/zcodeAgent.js";
import type { IZCodeSessionService } from "./zcode-session/zcodeSession.js";
// 吸收上游 v3.14.3 bots 服务合约；CUA 权限服务（D-14）不引入。
import type { IBotsService } from "./bots/bots.js";
import type { IFileWatcherService } from "./fileWatcher/fileWatcher.js";
import type {
  IModelSelectionService,
  IProviderSettingsService,
} from "./model-provider/providerFacadeServices.js";
import type { ISkillsService } from "./skills/skills.js";
import type { ISkillSyncService } from "./skill-sync/skillSync.js";
import type { IDeviceSyncStateService, IUserConfigSyncService } from "./data-sync/index.js";
import type { IProviderProvisioningStatusService } from "./provider-provisioning-status/index.js";
import type {
  IExtensionGrantsService,
  IExtensionsService,
  IExtensionViewsService,
} from "./extensions/index.js";
import type { IMcpSyncService } from "./mcp-sync/mcpSync.js";
import type { IPluginSyncService } from "./plugin-sync/pluginSync.js";
import type { IPluginsService } from "./plugins/plugins.js";
import type { IPluginManagementService } from "./plugins/pluginManagement.js";
import type { ISubagentsService } from "./subagents/subagents.js";
import type { ICommandsService } from "./commands/commands.js";
import type { IHooksService } from "./hooks/hooks.js";
import type { IMemoryService } from "./memory/memory.js";
import type { IOutputStyleService } from "./output-style/outputStyle.js";
import type { ISettingsSyncService } from "./settings-sync/settingsSync.js";
import type { IPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransfer.js";
import type { IWindowControllerService } from "./window-controller/windowController.js";
import type { IAppUsageService } from "./app-usage/appUsage.js";
import type { IZbotService, IZbotGrantService } from "./zbot-openzwork/contract.js"; // OpenZWork(OZ-F015)
import type { ISourceServerWorkspaceService } from "./source-server-workspace/sourceServerWorkspace.js";
import type { ISourceServerManagementService } from "./source-server-management/sourceServerManagement.js";

/** UI 层消费的统一服务接口 */
export interface IServiceAccessor {
  readonly taskGroupService?: ITaskGroupService;
  readonly projectService?: IProjectService;
  /** 受管 worktree 的创建编排；只有桌面 base attachment 提供，手机与旧 Host 缺省。 */
  readonly managedWorktreeService?: IManagedWorktreeService;
  /** 受管 worktree 的设备级管理（设置页）；本机 base 或远端设备的 source-settings attachment 提供。 */
  readonly managedWorktreeInventoryService?: IManagedWorktreeInventoryService;
  readonly remoteProjectService?: IRemoteProjectService;
  readonly windowProjectDirectory?: WindowProjectDirectoryServices;
  readonly fileService: IFileService;
  readonly mediaPreviewService?: IMediaPreviewService;
  readonly gitService: IGitService;
  readonly gitCheckpointService: IGitCheckpointService;
  readonly systemService: ISystemService;
  readonly terminalService: ITerminalService;
  readonly settingService: ISettingService;
  readonly credentialService: ICredentialService;
  readonly broadcastService: IBroadcastService;
  readonly zcodeTaskService: IZCodeTaskService;
  /** 窗口 Host 聚合面；旧 server wire 或测试 double 可暂不提供。 */
  readonly windowControllerService?: IWindowControllerService;
  readonly zcodeAgentService: IZCodeAgentService;
  readonly zcodeSessionService: IZCodeSessionService;
  // 吸收上游 v3.14.3 bots 服务；CUA、分享、usage-stats、coding-plan、client-config、
  // client-scenes、闲时任务与加速卡属我方净化删除面，不进聚合面。
  readonly botsService: IBotsService;
  readonly fileWatcherService: IFileWatcherService;
  /** 当前 Environment 的 Provider 配置与设置视图。 */
  readonly providerSettingsService: IProviderSettingsService;
  /** 当前 Environment Registry 发布的唯一模型选择 View。 */
  readonly modelSelectionService: IModelSelectionService;
  /** Source Server 端 workspace 身份解析；本地 Host 也注册一份以保持合同一致。 */
  readonly sourceServerWorkspaceService: ISourceServerWorkspaceService;
  /** 仅桌面窗口 Host 的 base attachment 注册；远端 / Web 不提供。 */
  readonly sourceServerManagementService?: ISourceServerManagementService;
  // OpenZWork：data-sync 域保留（本机→远端设备推送）；usage-stats/coding-plan/client-config/
  // client-scenes/闲时任务/加速卡属官方净化域，不进聚合面。
  /** 仅桌面本机 Host 注册：数据同步页的设备同步状态。 */
  // OpenZWork(OZ-F014): 只在桌面 base attachment 装配。
  readonly configPackageService?: import("./config-package/index.js").IConfigPackageService;
  // OpenZWork(OZ-F017): 仅桌面本机基础连接提供。
  readonly enterpriseSyncService?: import("./enterprise-sync/index.js").IEnterpriseSyncService;
  // OpenZWork(OZ-F018): 仅桌面基础连接和独立 Web 管理本机导出目标。
  readonly otelExportService?: import("./otel-export/index.js").IOtelExportService;
  readonly deviceSyncStateService?: IDeviceSyncStateService;
  /** 仅桌面本机 Host 注册：数据同步页模型提供商的 Provisioning lane 状态与重试。 */
  readonly providerProvisioningStatusService?: IProviderProvisioningStatusService;
  /** 仅桌面本机 Host 注册：扩展（docs/plugins/extension-host.md）。Web / 手机 / 远端不提供。 */
  readonly extensionsService?: IExtensionsService;
  /** 仅桌面本机 Host 注册：扩展视图（与 extensionsService 同一开关）。Web / 手机 / 远端不提供。 */
  readonly extensionViewsService?: IExtensionViewsService;
  /** 仅桌面本机 Host 注册：扩展授权（与 extensionsService 同一开关，§17.7）。Web / 手机 / 远端不提供。 */
  readonly extensionGrantsService?: IExtensionGrantsService;
  readonly skillsService: ISkillsService;
  readonly skillSyncService: ISkillSyncService;
  readonly mcpSyncService: IMcpSyncService;
  /** 插件 UI 桥；web 或旧 host 可不提供，UI 据此回退普通 MCP 卡片。 */
  readonly genUiService?: IGenUiService;
  readonly pluginUiBridgeService?: IPluginUiBridgeService;
  /** 页面 sampling；只有桌面本地任务开放。 */
  readonly pluginUiSamplingService?: IPluginUiSamplingService;
  /** App-Provided Tools；只有桌面本地 agent 时存在。 */
  readonly pluginUiAppToolsService?: IPluginUiAppToolsService;
  readonly pluginSyncService: IPluginSyncService;
  /** 数据同步：子智能体 / 命令 / 钩子共用的用户配置同步通道（按 category 区分）。 */
  readonly userConfigSyncService: IUserConfigSyncService;
  readonly pluginsService: IPluginsService;
  /** 设置页插件管理（UI 不再直触 zcodeAgentService 的 plugins/* 面） */
  readonly pluginManagementService: IPluginManagementService;
  /** Desktop 本机 usage 只读入口；未装配或非本机 Host 时省略。 */
  readonly appUsageService?: IAppUsageService;
  /** OpenZWork(OZ-F015)：只有桌面本机 Host 提供；Web 经远控通道使用同一服务。 */
  readonly zbotService?: IZbotService;
  readonly zbotGrantService?: IZbotGrantService;
  readonly zbotCompanionService?: IZbotCompanionService;
  readonly subagentsService: ISubagentsService;
  readonly commandsService: ICommandsService;
  readonly hooksService: IHooksService;
  readonly memoryService: IMemoryService;
  readonly outputStyleService: IOutputStyleService;
  readonly settingsSyncService: ISettingsSyncService;
  readonly promptAttachmentTransferService: IPromptAttachmentTransferService;
}
