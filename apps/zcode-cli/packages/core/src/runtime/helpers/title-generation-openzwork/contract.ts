import type { ModelSelection } from "@zcode/contracts";

export type TitleGenerationStrategy = "auto" | "first_input" | "off";

export interface ResolvedTitleGenerationModel {
  selection: ModelSelection | undefined;
  /** 仅自定义标题模型且档位合法时带上；继承会话模型时不带，sidecar 用最低档。 */
  reasoningLevel?: string;
}
