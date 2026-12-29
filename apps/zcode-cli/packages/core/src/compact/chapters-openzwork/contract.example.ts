import type { ChapterPlan } from "./contract.js";
import { packChapterQuotes, parseChapterSummary } from "./index.js";

export function quoteSelectedChapters(plan: ChapterPlan, remainingTokens: number) {
  const decision = parseChapterSummary(
    plan,
    "Summary:\nKEEP: C1+C3\nPIN: C3\nContinue with the revised definition.",
  );
  return packChapterQuotes(plan, decision.recommended, remainingTokens, decision);
}
