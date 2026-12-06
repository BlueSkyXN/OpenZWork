import type { IServiceAccessor, ModelSelectionView } from "@zcode/services";

export type { IServiceAccessor };
import type { ModelSelection } from "@zcode/shared";

/** 继承（null）或自定义模型加思考强度的选择控件。 */
export interface ModelChoiceFieldProps {
  /** null 或缺省表示继承，由 inheritLabel 说明继承来源。 */
  value: ModelSelection | null | undefined;
  inheritLabel: string;
  modelSelectionView: ModelSelectionView | null;
  disabled?: boolean;
  testId?: string;
  onChange(next: ModelSelection | null): void;
}
