import {
  DEFAULT_RECONSTRUCTION_OPTIONS,
  reconstructionOptionsSchema,
  type ReconstructionOptions,
} from "@zcode/shared";
import type { Chapter, ReplyFragment } from "./contract.js";
import { json, overlap, terms } from "./content.js";

export function settingsFor(options?: ReconstructionOptions): Required<ReconstructionOptions> {
  if (!options) return DEFAULT_RECONSTRUCTION_OPTIONS;
  const clean = reconstructionOptionsSchema.safeParse(options);
  const settings = { ...DEFAULT_RECONSTRUCTION_OPTIONS };
  if (clean.success)
    for (const [key, value] of Object.entries(clean.data)) {
      if (value !== undefined) Object.assign(settings, { [key]: value });
    }
  return settings;
}

// 旧快照和插话可能只携带模型投影。浏览器提示里的 Do not、引用中的命令及 IM 指导都不是用户改向。
export function requestBody(text: string) {
  const marker = "## My request for ZCode:";
  if (text.startsWith('<in-app-browser-context source="ambient-ui-state">')) {
    const at = text.indexOf(marker);
    if (at < 0) return "";
    text = text.slice(at + marker.length).trimStart();
  }
  return text.split(
    /(?:^|\n\n)(?:<conversation_quote>\n|ZCode automatically delivers your final answer to the originating conversation\.)/u,
    1,
  )[0]!;
}

const FRAGMENT_LIMIT = 96;
const MAX_PART_LENGTH = 3200;
// 段落、标题和围栏作为局部边界，围栏内部不能被切开。编号只指向当次真实答复中的原文。
export function splitReply(text: string) {
  const result: string[] = [];
  let start = 0;
  let fence = "";
  for (const match of text.matchAll(/^.*$/gm)) {
    const line = match[0],
      index = match.index!;
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (fence === mark) fence = "";
      continue;
    }
    if (fence || (line.trim() && !/^#{1,5}\s/.test(line))) continue;
    const block = text.slice(start, index).trim();
    if (block) result.push(block);
    start = index;
    if (result.length >= 512) break;
  }
  const rest = text.slice(start).trim();
  if (rest) result.push(rest);
  return result;
}

export function replyFragments(
  chapters: readonly Chapter[],
  focus: string,
  offered: Set<string>,
  lines: string[],
) {
  const candidates: Array<{ chapter: string; text: string; score: number; order: number }> = [];
  const query = terms(focus);
  for (const chapter of chapters) {
    if (!chapter.reply || !offered.has(chapter.id)) continue;
    const parts = splitReply(chapter.reply);
    if (parts.length < 2) continue;
    for (const text of parts) {
      if (text.length > MAX_PART_LENGTH) continue;
      candidates.push({
        chapter: chapter.id,
        text,
        score: overlap(text, query),
        order: candidates.length,
      });
    }
  }
  let space = 6000 - lines.reduce((n, l) => n + l.length + 1, 0);
  const fragments: Array<ReplyFragment & { order: number }> = [];
  for (const { chapter, text, order } of candidates.sort((a, b) => b.score - a.score)) {
    const id = "F" + (fragments.length + 1);
    const line = id + " " + chapter + " " + json(text.slice(0, 60).replace(/\s+/gu, " "));
    if (line.length + 1 > space) continue;
    fragments.push({ id, chapter, text, order });
    lines.push(line);
    offered.add(id);
    space -= line.length + 1;
    if (fragments.length >= FRAGMENT_LIMIT) break;
  }
  return fragments.sort((a, b) => a.order - b.order);
}

// 对已撤回的编辑许可，不能只留下识别成功的旧许可。模糊冲突保留最新原话交给主会话判定。
const EDIT_PERMISSION =
  /(?:同意|可以|允许|批准|动手|开始|执行).{0,24}(?:改|写|编辑|提交|发布|部署|动手|实现)|\b(?:allowed to|may now|can now|go ahead and) (?:edit|write|deploy|commit)/iu;
const STOP_EDIT =
  /停手|停下|暂停|先别|不许|不准|不能|别动|先不|禁止|不要|不允许|只(?:看|读|讨论|做分析)|仅(?:看|讨论)|\b(?:stop|pause|read.only|do not|don.t|no longer)\b/iu;
export function obsoletePermissions(chapters: readonly Chapter[], cues: readonly string[]) {
  const result = new Set<string>();
  let stopped = cues.some((text) => STOP_EDIT.test(text));
  for (let i = chapters.length - 1; i >= 0; i--) {
    const chapter = chapters[i]!;
    if (STOP_EDIT.test(chapter.user)) stopped = true;
    else if (stopped && EDIT_PERMISSION.test(chapter.user)) result.add(chapter.id);
  }
  return result;
}

export function toolPassage(text: string, focus: string, mode: ReconstructionOptions["tools"]) {
  if (mode === "minimal") return "";
  if (mode === "full") return text;
  const size = mode === "detailed" ? 3200 : 640;
  if (text.length <= size) return text;
  const query = terms(focus);
  let best = "",
    score = 0;
  for (const { 0: line } of text.matchAll(/[^\r\n]+/gu)) {
    if (line.length > size / 2) continue;
    const weight =
      overlap(line, query) +
      Number(/\b(?:fail(?:ed)?|error|exception|assertion|warning)\b|错误|失败/iu.test(line)) * 2;
    if (weight > score) {
      best = line;
      score = weight;
    }
  }
  const divider = "\n[…]\n";
  const n = Math.floor((size - best.length - 2 * divider.length) / 2);
  const first = text.slice(0, n),
    last = text.slice(-n);
  return (
    first +
    divider +
    (best && !first.includes(best) && !last.includes(best) ? best + divider : "") +
    last
  );
}
