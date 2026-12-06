import type { ModelChoiceFieldProps } from "./contract.js";

export const inheritSessionModel: Pick<ModelChoiceFieldProps, "value" | "inheritLabel"> = {
  value: null,
  inheritLabel: "继承会话模型",
};
