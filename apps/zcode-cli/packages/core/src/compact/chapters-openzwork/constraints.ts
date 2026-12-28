import type { ChapterDecision, ChapterPlan } from "./contract.js";
import { isWithdrawal } from "./content.js";

// 只用可辨认的对象判断两条要求互不相干。版本号、流水号不能证明它们属于不同项目。
function subjects(text: string) {
  const ids = new Set<string>();
  for (const m of text.matchAll(
    /\b[A-Z][a-z]+(?:[A-Z][a-zA-Z]*)+\b|\b[A-Z][a-zA-Z]*\b(?=\s*\p{Script=Han})|(?:项目|任务|模块|工程|project\s+|module\s+)\s*[:：]?\s*([A-Za-z][\w-]{0,62})\b|[「《“]([^」》”\n]{1,48})[」》”]/gu,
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

// 更正事实和撤回操作是两种关系。只在明确要求停止操作或撤回许可时淘汰旧许可，
// “不要忘记记录”“没有撤销”之类的句子仍以原貌参与排序。
function stopsAction(text: string) {
  if (/(?:没有|并未|不|未)(?:撤回|撤销|收回)|\b(?:do not|never) revoke\b/iu.test(text))
    return false;
  return /(?:撤回|撤销|收回|作废|取消)[^，,。；;\n]{0,48}(?:授权|许可|权限|要求|安排|编辑|修改)|停手|停下|只(?:看|读|讨论)|仅(?:看|讨论)|(?:暂停|停止|不许|不准|禁止|不能|不要|先别|先不|不允许|不再允许)\s*(?:再|继续|进行|对.{1,20}进行)?(?:改|修|编辑|动手|写|执行|提交|发布|部署|操作|开发|动|[。；！\n]|$)|\b(?:revoke|withdraw|read.only|stop|pause|(?:do not|don.t|no longer) (?:edit|write|deploy|commit))\b/iu.test(
    text,
  );
}

const correction = /更正|纠正|修正|仅改|只改|改为|改成|更新为/u;
// 只匹配简单的字段赋值，用原文中的字段名而非值的格式判断是否是同一事实。
function fieldName(part: string, scope: Set<string>) {
  if (grant.test(part) || isWithdrawal(part) || part.length > 512) return;
  let text = part
    .trim()
    .replace(/[。！？；;.!?]$/u, "")
    .toLowerCase();
  for (const id of scope) text = text.replace(id, " ");
  text = text.trim().replace(/^(?:更正|纠正|修正|仅改|只改)[：:\s]*/u, "");
  const key = /^(.+?)(?:改为|改成|更新为|为|是|[:：=]|\s+)\s*\S+$/u.exec(text.trim())?.[1];
  return (
    key
      ?.replace(correction, "")
      .replace(/[\s：:]/gu, "")
      .replace(/^的/u, "") || undefined
  );
}

function statements(text: string) {
  // 先按原句确定主体，逗号后的省略主语沿用本句对象。绝不将不同句的主体合并后统一判断。
  return (text.match(/[^。！？；;\n]+[。！？；;]?|[。！？；;\n]/gu) ?? []).map((raw) => {
    const scope = subjects(raw);
    const parts = raw.match(/[^，,]+[，,]?|[，,]/gu) ?? [];
    const fields = parts.map((part) => fieldName(part.replace(/[，,]$/u, ""), scope));
    return { raw, scope, parts, fields, stop: stopsAction(raw), corrects: correction.test(raw) };
  });
}

export function createRevisionFilter(mode: "active" | "history" = "active") {
  const stops = new Set<string>();
  let generalStop = false;
  const edits = new Map<string, Set<string>>();
  function apply(text: string, wholeReplacement = false, explicit?: Map<string, Set<string>>) {
    const sentences = statements(text);
    let changed = false;
    const kept: string[] = [];
    for (const sentence of sentences.reverse()) {
      const { scope, parts, fields, stop, corrects, raw } = sentence;
      const stopped = generalStop || (stops.size > 0 && !distinct(scope, stops));
      const original = parts
        .filter((_, i) => {
          const key = fields[i];
          const replacement = key && explicit?.get(key);
          if (replacement && !distinct(scope, replacement)) return false;
          const targets = key && edits.get(key);
          return !targets || !scope.size || distinct(scope, targets);
        })
        .join("");
      // 回读需要先用完整问题定位，再把许可从问题和答复中分别剔除。
      const remaining = mode === "active" && stopped ? passiveFacts(original) : original;
      if (remaining !== raw) changed = true;
      if (remaining) kept.push(remaining);
      // 倒序扫描，先处理当前原句再登记它的影响，不会让较早的撤销覆盖后续重新授权。
      if (stop) {
        if (!scope.size) generalStop = true;
        for (const id of scope) stops.add(id);
      }
      if (corrects && scope.size) {
        for (const key of fields) {
          if (!key) continue;
          const targets = edits.get(key) ?? new Set<string>();
          for (const id of scope) targets.add(id);
          edits.set(key, targets);
        }
      }
    }
    if (wholeReplacement && !changed) return "";
    return changed ? kept.reverse().join("").trim() : text;
  }
  return apply;
}

// 查明替代关系后，旧要求和更正之间的模型答复不能独立证明原要求仍有效。
// 章节编号只定位原文；存在明确局部更正时，不能据此删除整个章节。
export function effectiveChapters(plan: ChapterPlan, decision?: ChapterDecision) {
  const chapters = [...plan.chapters];
  const retainedFacts = new Set<string>(),
    excluded = new Set<string>(),
    blockedDerived = new Set<string>();
  const byId = new Map(chapters.map((c, i) => [c.id, i]));
  const scopes = chapters.map((c) => subjects(c.user));
  const replacedIds = new Set<string>(decision?.replacements ? [] : decision?.replaced);
  const targetedFields = new Map<string, Map<string, Set<string>>>();
  for (const pair of decision?.replacements ?? []) {
    const start = byId.get(pair.old),
      end = byId.get(pair.next);
    if (start === undefined || end === undefined || distinct(scopes[start]!, scopes[end]!))
      continue;
    const target = statements(chapters[end]!.user);
    if (!target.some((s) => s.stop || s.corrects || isWithdrawal(s.raw))) {
      // 无改向词的显式替代，只有两端字段确实相交才缩小替代范围。
      const keys = targetedFields.get(pair.old) ?? new Map<string, Set<string>>();
      for (const { scope, fields } of target) {
        for (const key of fields) {
          if (!key) continue;
          const targets = keys.get(key) ?? new Set<string>();
          for (const name of scope) targets.add(name);
          keys.set(key, targets);
        }
      }
      const matches = statements(chapters[start]!.user).some((s) =>
        s.fields.some((k) => k && keys.has(k) && !distinct(s.scope, keys.get(k)!)),
      );
      if (matches) targetedFields.set(pair.old, keys);
      else replacedIds.add(pair.old);
    }
    for (let i = start; i < end; i++) {
      if (!distinct(scopes[i]!, scopes[end]!)) blockedDerived.add(chapters[i]!.id);
    }
  }
  const apply = createRevisionFilter();
  for (const cue of plan.recentChanges ?? []) apply(cue);
  if (plan.focus !== chapters.at(-1)?.user) apply(plan.focus);
  for (let i = chapters.length - 1; i >= 0; i--) {
    const chapter = chapters[i]!;
    const current = apply(
      chapter.user,
      replacedIds.has(chapter.id),
      targetedFields.get(chapter.id),
    );
    if (!current) excluded.add(chapter.id);
    else if (current !== chapter.user) {
      retainedFacts.add(chapter.id);
      blockedDerived.add(chapter.id);
      chapters[i] = { id: chapter.id, user: current, excerpt: true };
    }
  }
  return { chapters, retainedFacts, excluded, blockedDerived };
}
