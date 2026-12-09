import type { ZbotHookEvent, ZbotHookOutput } from "./contract.js";

export const promptSubmitEvent: ZbotHookEvent = {
  hook_event_name: "UserPromptSubmit",
  workspace_root: "/home/me/.openzwork/zbot/assistants/core",
};

export const soulOutput: ZbotHookOutput = {
  hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext: "# Zbot\n\n- 称呼使用者：老板\n- 说话风格：先说结论。",
  },
};

export const soulWriteEvent: ZbotHookEvent = {
  hook_event_name: "PreToolUse",
  workspace_root: "/home/me/.openzwork/zbot/assistants/core",
  tool_name: "Edit",
  tool_input: { file_path: "SOUL.md", old_string: "你", new_string: "老板" },
};
