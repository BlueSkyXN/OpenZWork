import type { ModelChoiceFieldProps } from "./contract.js";

export const inheritSessionModel: Pick<ModelChoiceFieldProps, "value" | "inheritOptions"> = {
  value: { kind: "inherit", key: "session" },
  inheritOptions: [{ key: "session", label: "继承会话模型" }],
};
