import { prepareWebRemoteControlSessionEventsFixture } from "./web-remote-control-session-events-fixture.js";

/** 保留的手机工作区与会话场景复用当前设备配对 fixture。 */
export async function prepareWebRemoteControlAuthGateFixture(options: {
  specs: string[];
  credentialsFile: string;
  settingsFile: string;
  workspacePath: string;
  webUrl?: string;
}): Promise<(() => Promise<void>) | null> {
  if (
    options.specs.some(
      (spec) =>
        spec.endsWith("conversation-session-virtual-project-mobile.test.ts") ||
        spec.endsWith("conversation-session-composer-settlement.test.ts") ||
        spec.endsWith("conversation-session-switch-stability.test.ts") ||
        spec.endsWith("conversation-session-new-task-missing-root-mobile.test.ts") ||
        spec.endsWith("command-center-history-search.test.ts") ||
        spec.endsWith("conversation-session-web-remote-terminal.test.ts") ||
        spec.endsWith("conversation-session-web-remote-terminal-ssh.test.ts") ||
        spec.endsWith("conversation-session-archive-management.test.ts") ||
        // 项目管理用例在创建本机数据后会通过手机配对核对同一项目列表。
        spec.endsWith("conversation-session-project-management.test.ts") ||
        spec.endsWith("conversation-session-runtime-restart.test.ts") ||
        spec.endsWith("conversation-session-fork-cold-start-membership.test.ts") ||
        spec.endsWith("conversation-session-background.test.ts") ||
        spec.endsWith("conversation-session-shared-cli.test.ts") ||
        // 修复依据（OpenZWork）：app-control 三个 spec 与 mobile-event-push 等在净化裁剪时被从
        // 手机配对 fixture 的 spec 名单移除，但 spec 本体保留且依赖 loopback Web 前端
        // （MRO03 requires loopback Web frontend）；恢复这些保留场景的入口，官方登录桩仍不恢复。
        spec.endsWith("app-control-explicit-navigation.test.ts") ||
        spec.endsWith("app-control-cross-project-search.test.ts") ||
        spec.endsWith("app-control-session-lifecycle.test.ts") ||
        // 远程批量 runner 的 HOME 没有登录态；复用本地账号/relay，避免卡在配对链接门禁。
        spec.endsWith("conversation-session-r3-mobile.test.ts") ||
        spec.endsWith("conversation-session-r3-mobile-permission.test.ts") ||
        spec.endsWith("conversation-session-r3-mobile-startup-restore.test.ts") ||
        spec.endsWith("conversation-session-web-remote-project-directory.test.ts") ||
        spec.endsWith("conversation-session-remote-draft-prewarm.test.ts") ||
        spec.endsWith("conversation-session-web-remote-recovery.test.ts") ||
        spec.endsWith("conversation-session-web-remote-unread.test.ts") ||
        spec.endsWith("conversation-session-web-remote-unread-ssh.test.ts") ||
        spec.endsWith("conversation-session-workspace-mcp-trust.test.ts") ||
        spec.endsWith("conversation-session-id-compatibility.test.ts") ||
        spec.endsWith("conversation-session-gen-ui-context.test.ts") ||
        spec.endsWith("conversation-session-v4-session-action-locks.test.ts") ||
        spec.endsWith("conversation-session-assistant-block-order.test.ts") ||
        spec.endsWith("conversation-session-hooks-mobile.test.ts") ||
        // HK19：手机远控设置页的 Workspace Hook 信任行；配对两端需要同一测试登录态。
        spec.endsWith("conversation-session-hook-trust.test.ts") ||
        spec.endsWith("conversation-session-pdf-preview-mobile.test.ts") ||
        spec.endsWith(
          "conversation-session-assistant-code-comment-tolerant-syntax-mobile.test.ts",
        ) ||
        spec.endsWith("conversation-session-mcp-async-startup-wait.test.ts") ||
        // PLM-EXT-P3C：扩展发的消息在手机上也显示「来自插件」。
        spec.endsWith("plugin-extension-sessions-write.test.ts") ||
        // WT04（受管 worktree 手机查看）：依赖 loopback Web 前端与本地 relay，
        // 与上面保留场景同一配对链路；官方登录桩仍不恢复。
        spec.endsWith("git-worktree-remote-view.test.ts") ||
        spec.endsWith("conversation-session-zbot-assistant-models.test.ts"), // OpenZWork(OZ-F015)：ZB-08 网页远控打开 Zbot。
    )
  )
    return prepareWebRemoteControlSessionEventsFixture({
      ...options,
      // 新回归使用独立端口；既有手机用例仍保留固定入口。
      webUrl:
        options.webUrl ??
        (options.specs.some(
          (spec) =>
            spec.endsWith("conversation-session-web-remote-terminal.test.ts") ||
            spec.endsWith("conversation-session-web-remote-terminal-ssh.test.ts") ||
            spec.endsWith("conversation-session-archive-management.test.ts") ||
            spec.endsWith("conversation-session-composer-settlement.test.ts") ||
            spec.endsWith("conversation-session-switch-stability.test.ts") ||
            spec.endsWith("conversation-session-runtime-restart.test.ts") ||
            spec.endsWith("conversation-session-fork-cold-start-membership.test.ts") ||
            spec.endsWith("conversation-session-background.test.ts") ||
            spec.endsWith("conversation-session-shared-cli.test.ts") ||
            spec.endsWith("conversation-session-queue-edit-freeze-mobile.test.ts") ||
            spec.endsWith("conversation-session-status-panel-inline-layout.test.ts") ||
            spec.endsWith("conversation-session-background-history-layout.test.ts") ||
            spec.endsWith("conversation-session-v4-queue.test.ts") ||
            spec.endsWith("conversation-session-v4-composer-toolbar.test.ts") ||
            spec.endsWith("conversation-session-r3-mobile-startup-restore.test.ts") ||
            spec.endsWith("conversation-session-project-management.test.ts") ||
            spec.endsWith("conversation-session-new-task-missing-root-mobile.test.ts") ||
            spec.endsWith("conversation-session-v4-session-action-locks.test.ts") ||
            spec.endsWith("conversation-session-hooks-mobile.test.ts") ||
            spec.endsWith("conversation-session-hook-trust.test.ts") ||
            spec.endsWith("conversation-session-pdf-preview-mobile.test.ts") ||
            spec.endsWith(
              "conversation-session-assistant-code-comment-tolerant-syntax-mobile.test.ts",
            ) ||
            spec.endsWith("plugin-extension-sessions-write.test.ts") ||
            spec.endsWith("conversation-session-zbot-assistant-models.test.ts"), // OpenZWork(OZ-F015)
        )
          ? "http://127.0.0.1:0/remote/v4"
          : "http://127.0.0.1:5173/remote/v4"),
    });
  if (options.specs.some((spec) => spec.endsWith("mobile-event-push.test.ts")))
    return prepareWebRemoteControlSessionEventsFixture({ ...options, mobilePush: true });
  if (options.specs.some((spec) => spec.endsWith("web-remote-control-session-events.test.ts")))
    return prepareWebRemoteControlSessionEventsFixture(options);
  if (options.specs.some((spec) => spec.endsWith("web-remote-control-startup-restore.test.ts")))
    return prepareWebRemoteControlSessionEventsFixture({
      ...options,
      // 上次在另一个项目开启远控；重启只恢复激活的 workspacePath，该项目不在窗口里。
      lastEnabledWorkspacePath: `${options.workspacePath}-previous`,
    });
  return null;
}
