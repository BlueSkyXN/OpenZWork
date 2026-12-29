import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { Chapter, ToolExcerpt } from "./contract.js";
import { json, rank } from "./content.js";

const DIRECTORY_CHARS = 6000;
const MAX_TOOLS = 64;

// 未配对工具、占位符、图片和恢复用签名块不能作为普通引文。摘录延迟到确认任务后。
export function collectEvidence() {
  const tools: ToolExcerpt[] = [];
  const pending = new Map<string, string>();
  function observe(entry: RuntimeMessageEntry, chapter: string) {
    if (entry.kind === "attachment") return;
    const { role, toolCallId, content, toolCalls } = entry.message;
    if (role === "assistant") {
      pending.clear();
      for (const call of toolCalls ?? []) pending.set(call.id, call.name);
      return;
    }
    if (role !== "tool" || !toolCallId) return;
    const name = pending.get(toolCallId);
    pending.delete(toolCallId);
    if (
      !name ||
      typeof content !== "string" ||
      !content.trim() ||
      content.includes("[Old tool result content cleared]")
    )
      return;
    const excerpt = content;
    // 旧快照可能只有预算器生成的末尾截断标记；不能仅凭结果长度认定完整。
    const truncated =
      entry.toolOutputTruncated ||
      /\[Tool output truncated by resultBudget: [^\n]*\]$/u.test(content);
    tools.push({
      id: "T" + (tools.length + 1),
      chapter,
      name: name.slice(0, 48),
      excerpt,
      coverage: truncated ? "upstream-truncated" : "as-recorded",
    });
  }
  return { tools, observe, reset: () => pending.clear() };
}

export function directory(
  chapters: readonly Chapter[],
  tools: readonly ToolExcerpt[],
  focus: string,
) {
  const ranked = rank(chapters, focus, []);
  const offered = new Set<string>();
  const lines: string[] = [];
  let remaining = DIRECTORY_CHARS;
  function add(id: string, line: string) {
    if (line.length + 1 > remaining || offered.has(id)) return;
    offered.add(id);
    lines.push(line);
    remaining -= line.length + 1;
  }
  const toolBudget = Math.min(Math.floor(DIRECTORY_CHARS / 4), tools.length * 25);
  const userBudget = DIRECTORY_CHARS - toolBudget;
  const width = Math.min(
    88,
    Math.max(16, Math.floor(userBudget / Math.max(1, chapters.length)) - 12),
  );
  // 关键修订、当前命中与跨时段代表先占位，避免长目录只剩最后半小时。
  const order = new Set<number>();
  for (const item of ranked) if (item.revision || item.pinned) order.add(item.index);
  for (const item of ranked.filter((item) => item.overlap).slice(0, 32)) order.add(item.index);
  const samples = Math.min(32, chapters.length);
  for (let i = 0; i < samples; i++)
    order.add(Math.floor((i * (chapters.length - 1)) / Math.max(1, samples - 1)));
  for (const item of ranked) order.add(item.index);
  for (const i of order) {
    const chapter = chapters[i]!;
    const title = chapter.user.slice(0, width).replace(/\s+/gu, " ");
    const line = chapter.id + " " + json(title);
    if (remaining - toolBudget >= line.length + 1) add(chapter.id, line);
  }
  // 每轮先列一项，再给同轮额外工具分配位置，避免单次批量调用独占目录。
  const byChapter = new Map<string, ToolExcerpt[]>();
  for (const tool of tools) {
    if (!offered.has(tool.chapter)) continue;
    const group = byChapter.get(tool.chapter) ?? [];
    group.push(tool);
    byChapter.set(tool.chapter, group);
  }
  let count = 0;
  for (let pass = 0; pass < MAX_TOOLS && remaining >= 10; pass++) {
    let found = false;
    for (const { chapter } of ranked) {
      const tool = byChapter.get(chapter.id)?.at(-pass - 1);
      if (!tool) continue;
      found = true;
      add(
        tool.id,
        tool.id +
          " " +
          tool.chapter +
          " " +
          json(tool.name) +
          (tool.coverage === "as-recorded" ? "" : " " + tool.coverage),
      );
      if (++count >= MAX_TOOLS) break;
    }
    if (!found || count >= MAX_TOOLS) break;
  }
  return { offered, lines };
}
