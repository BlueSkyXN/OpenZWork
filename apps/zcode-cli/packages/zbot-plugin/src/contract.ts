/** CLI 插件宿主传给 Hook 进程的事件里，资料 Hook 读取的字段。 */
export interface ZbotHookEvent {
  hook_event_name: string;
  /** 会话的项目根；旧宿主缺少时用 cwd。 */
  workspace_root?: string;
  cwd?: string;
}

/** 有资料时写到 stdout 的结果，资料作为附加上下文进入本轮输入。 */
export interface ZbotHookOutput {
  hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string };
}
