/** CLI 插件宿主传给 Hook 进程的事件里，助理 Hook 读取的字段。 */
export interface ZbotHookEvent {
  hook_event_name: string;
  /** 会话的项目根；旧宿主缺少时用 cwd。 */
  workspace_root?: string;
  cwd?: string;
  session_id?: string;
  /** PreToolUse 才有：工具名与参数。 */
  tool_name?: string;
  tool_input?: unknown;
}

/** 写到 stdout 的结果：UserPromptSubmit 附加 SOUL.md；PreToolUse 放行写入本助理的 SOUL.md。 */
export type ZbotHookOutput =
  | { hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string } }
  | {
      hookSpecificOutput: {
        hookEventName: "PreToolUse";
        permissionDecision: "allow";
        permissionDecisionReason: string;
      };
    };
