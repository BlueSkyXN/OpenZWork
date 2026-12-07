import type { ZbotEntryProps } from "./contract.js";

export const desktopZbotEntry: ZbotEntryProps = {};
export const remoteZbotEntry: ZbotEntryProps = {
  isWebRemoteControl: true,
  workspacePath: "/Users/example/project",
};
