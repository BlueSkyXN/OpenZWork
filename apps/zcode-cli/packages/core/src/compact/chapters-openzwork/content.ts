import type { Chapter } from "./contract.js";

// 词项只兜底，不把一个协议名或衔接词当作两个话题的联系。
const STOP = new Set(
  "https http ftp www com org net the for and about please continue previous earlier return back to from of in this that 继续 然后 这个 那个 之前 先前 前面 最早 最初 回到 当时 刚才 以前 还是 重新 再看 上次 以上 刚刚 进行 我们 一个 方案 问题 内容 需要 讨论 要求".split(
    " ",
  ),
);
const CHANGE =
  /先停手|停手|不许|不能改|不准|暂停|先不|只讨论|仅讨论|可以动手|开始动手|同意动手|现在动手|更正|纠正|修正|仅改|更新为|撤销|作废|改为|改成|改按|例外|取消|仅限|只有|不要|别再|停止|禁止|除外|不再|先别|不允许|改回|只(?:做|改|按|看|允许)|(?:允许|同意|批准)(?:了|修改|更改|执行|操作)|(?:现在|这次|目前|已经)可以|可以[^。！？\n]{1,35}了|(?:不是|不用|别从|无需)[^。！？\n]{0,180}(?:而是|改为|只需|只要|我要|是给)|以[^\n。]{1,60}为准|\b(?:cancel|correct(?:ion)?|except|instead|only|revoke|never|do not|don't|replace|ignore previous|now allowed|may now|can now|no longer|supersede)\b/iu;
// 许可的撤回与口语改向同样需要进入近期变更、目录和低预算保护。
export function isWithdrawal(text: string) {
  return /撤[回销]|收回|作废|停手|停下|暂停|不许|不准|禁止|先别|先不|不要|不允许|只(?:看|读|讨论)|仅(?:看|讨论)|\b(?:stop|pause|revoke|withdraw|read.only|do not|don.t|no longer)\b/iu.test(
    text,
  );
}
export function isRevision(text: string): boolean {
  return CHANGE.test(text) || isWithdrawal(text);
}

const EXCLUDE =
  /(?:别|不许|禁止|不要|不必|不用|无需|不准|不再|勿|不得)[^。！？\n]{0,16}(?:回|查|看|提|找|再|读|参考|采用|沿用|引|用|依赖)|仅看新|只看新|\b(?:don't|do not|never) (?:revisit|recall|use|read|look|refer|rely|include|bring)\b/iu;
export function excludesRecall(text: string) {
  return EXCLUDE.test(text);
}

export function terms(text: string): Set<string> {
  const result = new Set<string>();
  const sample = text.length <= 2048 ? text : text.slice(0, 1536) + " " + text.slice(-512);
  for (const [word] of sample
    .toLowerCase()
    .replace(/([\p{Script=Han}]+)/gu, " $1 ")
    .matchAll(/[\p{Script=Han}]+|[\p{Letter}\p{Number}][\p{Letter}\p{Number}_-]*/gu)) {
    if (/^\p{Script=Han}/u.test(word)) {
      for (let i = 1; i < word.length; i++) {
        const pair = word.slice(i - 1, i + 1);
        if (!STOP.has(pair)) result.add(pair);
      }
    } else if (word.length > 1 && word.length <= 96 && !STOP.has(word)) result.add(word);
  }
  return result;
}

export function overlap(text: string, query: ReadonlySet<string>) {
  let count = 0;
  if (!query.size) return count;
  for (const token of terms(text)) if (query.has(token)) count++;
  return count;
}

// 长段落可以含一条短指令和数万字粘贴内容。只摘完整行或完整句，不截断否定或例外。
export function excerpt(
  text: string,
  focus: ReadonlySet<string>,
  limit: number,
  onlyChanges = false,
  complete?: (part: string, text: string, end: number) => string,
) {
  if (limit <= 0) return "";
  const candidates: { start: number; value: string; score: number }[] = [];
  let fenced = false;
  for (const line of text.matchAll(/[^\r\n]+/gu)) {
    const raw = line[0];
    if (/^\s*(?:```|~~~)/u.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const pieces =
      raw.length <= limit ? [{ 0: raw, index: 0 }] : raw.matchAll(/[^。！？!?]+[。！？!?]*/gu);
    for (const part of pieces) {
      const start = line.index! + part.index!;
      const value = (complete?.(part[0], text, start + part[0].length) ?? part[0]).trim();
      if (!value || value.length > limit) continue;
      const revision = isRevision(value);
      if (onlyChanges && !revision) continue;
      const score = (revision ? 10_000 : 0) + overlap(value, focus);
      if (!score) continue;
      candidates.push({ start, value, score });
      if (candidates.length > 64) {
        candidates.sort(byPriority);
        candidates.length = 16;
      }
    }
  }
  function byPriority(a: { score: number; start: number }, b: { score: number; start: number }) {
    return b.score - a.score || b.start - a.start;
  }
  const selected = [];
  let left = limit;
  for (const candidate of candidates.sort(byPriority)) {
    if (candidate.value.length + (selected.length ? 1 : 0) > left) continue;
    selected.push(candidate);
    left -= candidate.value.length + 1;
    if (selected.length === 4) break;
  }
  return selected
    .sort((a, b) => a.start - b.start)
    .map((x) => x.value)
    .join("\n");
}

export function rank(
  chapters: readonly Chapter[],
  focus: string,
  recommended: readonly string[],
  pins?: readonly string[],
) {
  const query = terms(focus);
  // 只把有边界的项目标识当成冲突依据。大段日志或长数据串里的前后缀不能否决模型选材。
  const explicitIds = (text: string) =>
    (text.match(/\b[A-Za-z][\w-]{2,95}\b/g) ?? [])
      .filter((id) => /[a-z][A-Z]|[A-Za-z]\d|[_-]/u.test(id))
      .map((id) => id.toLowerCase());
  const targets = explicitIds(focus);
  const priority = new Map(recommended.map((id, i) => [id, recommended.length - i]));
  const selected = new Set(pins);
  return chapters
    .map((chapter, index) => {
      const pinned = pins === undefined ? chapter.pinned === true : selected.has(chapter.id);
      const ids = explicitIds(chapter.user);
      const conflict =
        targets.length > 0 && ids.length > 0 && !ids.some((id) => targets.includes(id));
      const matches = conflict ? 0 : overlap(chapter.user, query);
      return {
        chapter,
        index,
        pinned,
        revision: isRevision(chapter.user),
        recommended: priority.get(chapter.id) ?? 0,
        overlap:
          matches >= 2 ||
          (matches === 1 && (query.size === 1 || ids.some((id) => targets.includes(id))))
            ? matches
            : 0,
        conflict,
      };
    })
    .sort((a, b) => {
      const critical = Number(b.revision || b.pinned) - Number(a.revision || a.pinned);
      if (critical) return critical;
      // 两条冲突指令只放得下一条时先保留较新的，展示时仍还原先后顺序。
      if (a.revision || a.pinned) return b.index - a.index;
      return b.recommended - a.recommended || b.overlap - a.overlap || b.index - a.index;
    });
}

export function json(data: unknown) {
  return JSON.stringify(data).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

// 只有“继续”一类无主题的短输入才做一步反查。依据仍为原句，不自动升级为新指令。
export function supportingRequests(
  chapters: readonly Chapter[],
  focus: string,
  anchorIndex: number,
) {
  if (anchorIndex <= 0 || focus.length > 80) return [];
  const subject = focus.replace(
    /继续|接着|下一步|补充(?:材料|资料)?|再来|然后呢|往下|就这样|请|好的?|看看|接下来|\b(?:please|continue|next|go on|proceed)\b|\d+/giu,
    " ",
  );
  if (terms(subject).size) return [];
  const withoutLinks = (text: string) => text.replace(/https?:\/\/[^\s，。！？]+/giu, " ");
  const keys = terms(withoutLinks(chapters[anchorIndex]!.user));
  if (keys.size < 3) return [];
  const matches = [];
  for (let index = 0; index < anchorIndex; index++) {
    const { user, excerpt, pinned } = chapters[index]!;
    if (excerpt || pinned || user.length > 2048 || isRevision(user)) continue;
    const score = overlap(withoutLinks(user), keys);
    if (score >= 3) matches.push({ user, index, score });
  }
  return matches.sort((a, b) => b.score - a.score || b.index - a.index).slice(0, 2);
}
