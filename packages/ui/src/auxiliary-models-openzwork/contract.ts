import type { IServiceAccessor, ModelSelectionView } from "@zcode/services";

export type { IServiceAccessor };
import type { ModelSelection } from "@zcode/shared";

/** 继承某个来源，或自定义模型加思考强度。 */
export type ModelChoice =
  | { kind: "inherit"; key: string }
  | { kind: "custom"; selection: ModelSelection };

export interface ModelChoiceInheritOption {
  key: string;
  label: string;
}

/** 继承或自定义模型加思考强度的选择控件。 */
export interface ModelChoiceFieldProps {
  value: ModelChoice;
  /** 可继承的来源，至少一项；继承状态的按钮文字取当前来源的 label。 */
  inheritOptions: readonly ModelChoiceInheritOption[];
  modelSelectionView: ModelSelectionView | null;
  disabled?: boolean;
  testId?: string;
  onChange(next: ModelChoice): void;
}
