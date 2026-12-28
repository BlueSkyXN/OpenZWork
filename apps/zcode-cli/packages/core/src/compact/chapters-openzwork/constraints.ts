import type { ChapterDecision, ChapterPlan } from "./contract.js";
import { isRevision, isWithdrawal } from "./content.js";

// 只用可辨认的对象判断两条要求互不相干。版本号、流水号不能证明它们属于不同项目。
function subjects(text: string) {
  const ids = new Set<string>();
  for (const m of text.matchAll(
    /\b[A-Z][a-z]+(?:[A-Z][a-zA-Z]*)+\b|(?:项目|任务|模块|工程|project\s+|module\s+)\s*[:：]?\s*([A-Za-z][\w-]{0,62})\b|[「《“]([^」》”\n]{1,48})[」》”]/gu,
  )) {
    ids.add((m[1] ?? m[2] ?? m[0]).toLowerCase());
  }
  return ids;
}
function distinct(a: Set<string>, b: Set<string>) {
  return a.size > 0 && b.size > 0 && ![...a].some((s) => b.has(s));
}

// 授权与普通事实按分句分开。只删整段许可，不能通过截掉否定词改变原意。
const grant =
  /(?:获准|已获.{0,20}(?:许可|授权)|(?:同意|可以|允许|批准|授权|开始|执行).{0,32}(?:改|写|编辑|提交|发布|部署|动手|实现))|\b(?:approved|authorized|allowed to|may now|can now|go ahead and)\b/iu;
export function passiveFacts(text: string) {
  if (!grant.test(text)) return text;
  return (text.match(/[^，,。；;！？!?\n]+[，,。；;！？!?]?/gu) ?? [])
    .filter((part) => !grant.test(part) || isWithdrawal(part))
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
}

// 所有选材通道先应用同一组修订。失效原文不能经原文扩展、关联查找、答复或工具证据重新出现。
export function effectiveChapters(plan: ChapterPlan, decision?: ChapterDecision) {
  const chapters = [...plan.chapters];
  const retainedFacts = new Set<string>();
  const excluded = new Set<string>();
  const blockedDerived = new Set<string>();
  const scopedChanges = new Set<string>();
  let unscoped = false;
  const register = (text: string) => {
    if (!isRevision(text)) return;
    const scope = subjects(text);
    // 话题调整不自动撤销无关许可。无明确对象时，只有涉及停手或许可的修订才沿时间线向前约束。
    if (
      !isWithdrawal(text) &&
      !(scope.size && !grant.test(text)) &&
      !/(?:许可|授权|permission)/iu.test(text)
    )
      return;
    if (!scope.size) unscoped = true;
    for (const subject of scope) scopedChanges.add(subject);
  };
  const affected = (scope: Set<string>) =>
    unscoped || (scopedChanges.size > 0 && !distinct(scope, scopedChanges));
  const byId = new Map(chapters.map((c, index) => [c.id, index]));
  const scopes = chapters.map((chapter) => subjects(chapter.user));
  // 查明替代关系后，旧要求和更正之间的模型答复、工具观察不能独立证明原要求仍有效。
  // 遇到有独立对象的章节，仍允许选用其证据。
  const replacedIds = new Set<string>();
  for (const pair of decision?.replacements ?? []) {
    const start = byId.get(pair.old),
      end = byId.get(pair.next);
    if (start === undefined || end === undefined || distinct(scopes[start]!, scopes[end]!))
      continue;
    replacedIds.add(pair.old);
    for (let i = start; i < end; i++) {
      if (!distinct(scopes[i]!, scopes[end]!)) blockedDerived.add(chapters[i]!.id);
    }
  }
  for (const cue of plan.recentChanges ?? []) register(cue);
  if (!chapters.length || plan.focus !== chapters.at(-1)?.user) register(plan.focus);
  for (let i = chapters.length - 1; i >= 0; i--) {
    const chapter = chapters[i]!;
    const scope = scopes[i]!;
    const replaced = decision?.replacements
      ? replacedIds.has(chapter.id)
      : decision?.replaced?.includes(chapter.id);
    const facts = replaced || affected(scope) ? passiveFacts(chapter.user) : chapter.user;
    if (facts !== chapter.user && facts) {
      retainedFacts.add(chapter.id);
      blockedDerived.add(chapter.id);
      chapters[i] = { id: chapter.id, user: facts, excerpt: true };
    } else if (replaced || !facts) {
      excluded.add(chapter.id);
    }
    register(chapter.user);
  }
  return { chapters, retainedFacts, excluded, blockedDerived };
}
