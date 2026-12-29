/** 临时编号只对应一次压缩请求。旧引文再次选材时重新编号。 */
export interface Chapter {
  readonly id: string;
  readonly user: string;
  readonly reply?: string;
  readonly replyExcerpt?: boolean;
  readonly pinned?: boolean;
  readonly excerpt?: boolean;
}
export interface HistoricalToolExcerpt {
  name: string;
  text: string;
  coverage: "upstream-truncated" | "excerpt" | "as-recorded";
}
export interface ToolExcerpt {
  readonly coverage: HistoricalToolExcerpt["coverage"];
  readonly id: string;
  readonly chapter: string;
  readonly name: string;
  readonly excerpt: string;
}
export interface ReplyFragment {
  readonly id: string;
  readonly chapter: string;
  readonly text: string;
}
export interface ChapterPlan {
  readonly fragments?: readonly ReplyFragment[];
  readonly settings?: Readonly<Required<import("@zcode/shared").ReconstructionOptions>>;

  readonly prompt: string;
  readonly chapters: readonly Chapter[];
  readonly tools: readonly ToolExcerpt[];
  readonly offered: ReadonlySet<string>;
  readonly focus: string;
  readonly recentChanges?: readonly string[];
}
export interface ChapterDecision {
  readonly summary: string;
  readonly recommended: readonly string[];
  readonly pinned?: readonly string[];
  readonly evidence?: readonly string[];
  readonly fragments?: readonly string[];
  readonly replaced?: readonly string[];
  readonly replacements?: readonly { next: string; old: string }[];
  readonly reviewed?: boolean;
  readonly groups?: readonly (readonly string[])[];
}
