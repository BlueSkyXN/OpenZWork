import type { ZbotHookEvent, ZbotHookOutput } from "./contract.js";

export const promptSubmitEvent: ZbotHookEvent = {
  hook_event_name: "UserPromptSubmit",
  workspace_root: "/home/me/.openzwork/zbot/assistants/core",
};

export const profileOutput: ZbotHookOutput = {
  hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext: "称呼：小 Z\n岗位要求：每天汇总项目进展。",
  },
};
