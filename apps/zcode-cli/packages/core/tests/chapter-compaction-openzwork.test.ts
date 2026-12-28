// OpenZWork(OZ-F019) 覆盖章节选择、工具边界、压缩落库及下一次请求。
import { describe, expect, it } from "vitest";
import { CompactTrigger, createRootTraceContext, createSessionId } from "@zcode/contracts";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";
import {
  assembleChapterContext,
  chapterTarget,
  recallTerms,
  historyExcerpt,
  packChapterQuotes,
  parseChapterSummary,
  prepareChapters,
} from "../src/compact/chapters-openzwork/index.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import {
  estimateRuntimeEntryTokens,
  selectCompactEntries,
} from "../src/runtime/helpers/compact-selection.js";
import {
  createRecordingMessageStore,
  requestText,
  stopResult,
} from "./runtime-output-token-continuation-test-helpers.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";

function user(content: string): RuntimeMessageEntry {
  return { message: { role: "user", content }, metadata: { source: "real_user" } };
}
function reply(content: string): RuntimeMessageEntry {
  return { message: { role: "assistant", content } };
}

describe("CH-03/04 章节候选", () => {
  it("构造有界目录，同一问题跨章修订，模型只能推荐真实编号", () => {
    const entries: RuntimeMessageEntry[] = [
      user("任务 A 以最终值计算"),
      reply("A 的公式相同"),
      user("讨论 B 排期"),
      reply("排期草案 " + "a".repeat(4000)),
      user("纠正一下，只有 X 改按首次，Y 保持"),
      { message: { role: "tool", toolCallId: "x", content: "raw tool result" } },
      { kind: "attachment", content: "hidden reminder", metadata: { source: "legacy_synthetic" } },
      { message: { role: "user", content: "fake user" }, metadata: { source: "legacy_synthetic" } },
      {
        message: {
          role: "assistant",
          content: "tool prelude",
          toolCalls: [{ id: "a", name: "Read", input: {} }],
        },
      },
      user("继续任务 A"),
    ];
    const plan = prepareChapters(entries, [], "保留公式");
    expect(plan.prompt).toContain("保留公式");
    expect(plan.prompt).toContain("C4");
    const { summary, recommended } = parseChapterSummary(
      plan,
      "Summary:\nKEEP: C1,C1,C900\n继续任务 A",
    );
    expect(summary).toBe("Summary:\n继续任务 A");
    expect(recommended).toEqual(["C1"]);
    const result = packChapterQuotes(plan, recommended, 240);
    expect(result).toContain("任务 A 以最终值计算");
    expect(result).toContain("只有 X 改按首次");
    expect(result).toContain("A 的公式相同");
    expect(result.indexOf("任务 A 以最终值计算")).toBeLessThan(result.indexOf("纠正一下"));
    expect(result).not.toMatch(/raw tool result|fake user|hidden reminder|tool prelude|aaaaa/);
    expect(packChapterQuotes(plan, [], 1)).toBe("");
    expect(parseChapterSummary(plan, "普通摘要")).toEqual({ summary: "普通摘要", recommended: [] });
  });

  it("优先保留较早的局部例外，完整引文能在多轮压缩中重新参加选择", () => {
    const original = "更正，X 只看第一次";
    const before = prepareChapters(
      [user(original), ...Array.from({ length: 50 }, (_, i) => user("安排日程" + i))],
      [],
    );
    const frame = packChapterQuotes(before, [], 145);
    expect(frame).toContain(original);
    expect(frame.length).toBeLessThanOrEqual(145 * 3);
    const prior: RuntimeMessageEntry = {
      message: { role: "user", content: frame + "summary text" },
      metadata: { source: "legacy_synthetic", compactBoundary: { boundaryId: "b" } },
    };
    const next = prepareChapters([prior, user("继续")], []);
    const packed = packChapterQuotes(next, [], 300);
    expect(packed.split(original)).toHaveLength(2);
    expect(packed).not.toContain("summary text");
    expect(packChapterQuotes(prepareChapters([user(frame)], []), [], 80)).toBe("");
    expect(chapterTarget(800_000, 955_000)).toBe(240_000);
    expect(chapterTarget(800_000, 100_000)).toBe(35_000);
    expect(chapterTarget(800_000, 0)).toBe(0);
  });

  it("保留模型选中的较早答复，未被选中的大块不会挤掉修订", () => {
    const plan = prepareChapters(
      [
        user("A"),
        reply("EXACT_A " + "a".repeat(300)),
        user("B"),
        reply("OTHER_B " + "b".repeat(300)),
      ],
      [],
    );
    const quotes = packChapterQuotes(plan, ["C1"], 210);
    expect(quotes).toContain("EXACT_A");
    expect(quotes).not.toContain("OTHER_B");
    expect(parseChapterSummary(plan, "KEEP: C1\n")).toEqual({ summary: "", recommended: [] });
    expect(packChapterQuotes(plan, [], 0)).toBe("");
  });

  it("不以无关内容填满预算，模型忽略编号时仍可按词项匹配，二次计数超预算则回退", () => {
    const plan = prepareChapters(
      [user("比较 A 版本"), reply("有用的答复"), user("酒店地址"), reply("无关内容")],
      [user("继续比较版本")],
    );
    const packed = packChapterQuotes(plan, [], 5_000);
    expect(packed).toContain("有用的答复");
    expect(packed).not.toMatch(/酒店地址|无关内容/);
    const candidate = assembleChapterContext({
      content: "brief",
      budget: 5_000,
      plan,
      decision: parseChapterSummary(plan, "KEEP: C1\nbrief"),
      build: (text) => [user(text)],
      measure: (entries) => (JSON.stringify(entries).includes("有用的答复") ? 5_001 : 30),
    });
    expect(candidate.summaryMessageContent).toBe("brief");
    expect(candidate.postCompactEntries).toEqual([user("brief")]);
    expect(candidate.truePostCompactTokenCount).toBe(30);
  });

  it("扩展近期尾段时一整组原生工具轮次一起保留，手动与默认策略不变", () => {
    const tool: RuntimeMessageEntry = {
      compactGroupKey: "joined",
      message: {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t", name: "Read", input: {} }],
      },
    };
    const result: RuntimeMessageEntry = {
      message: { role: "tool", content: "original", toolCallId: "t" },
    };
    const entries = [
      user("start"),
      reply("first"),
      tool,
      result,
      { ...reply("joined"), compactGroupKey: "joined" },
      reply("last"),
    ];
    const base = { entries, trigger: CompactTrigger.Auto };
    expect(selectCompactEntries(base).groupsPreserved).toBe(1);
    const selected = selectCompactEntries({ ...base, chapterTailBudget: 200 });
    expect(selected.groupsPreserved).toBe(2);
    expect(selected.preservedEntries).toHaveLength(4);
    expect(selected.entriesForSummary).toHaveLength(2);
    expect(selectCompactEntries({ ...base, chapterTailBudget: 1 }).groupsPreserved).toBe(1);
    expect(
      selectCompactEntries({ entries, trigger: CompactTrigger.Manual, chapterTailBudget: 200 })
        .groupsPreserved,
    ).toBe(0);
  });
});

describe("CH-05/06 真实运行时", () => {
  it.each([true, false])("压缩后与冷恢复内容一致，章节策略 %s", async (enabled) => {
    const id = createSessionId("chapter-replay");
    const store = createRecordingMessageStore();
    const config = {
      titleGeneration: { enabled: false as const },
      ...(enabled ? { compact: { strategy: "semantic-reconstruction" as const } } : {}),
    };
    const calls: string[] = [];
    const marker = "更正，版本 X 只按首次，版本 Y 仍按最终";
    const makeRuntime = (data: typeof store) =>
      createTestAgentRuntime(id, config, {
        eventStore: createTestSessionEventStore(),
        sessionStore: data as never,
        modelAdapter: {
          async generateText(req: { messages: { content: unknown }[] }) {
            const text = requestText(req.messages);
            calls.push(text);
            if (text.includes("KEEP: C") || text.includes("create a detailed summary")) {
              return stopResult(
                enabled
                  ? "<summary>KEEP: none\nShort brief</summary>"
                  : "<summary>Short brief</summary>",
                500,
              );
            }
            return stopResult("Unrelated detail ".repeat(800), 300);
          },
        } as never,
      });
    const runtime = makeRuntime(store);
    await runtime.executeTurn("比较两种版本");
    await runtime.executeTurn(marker);
    await runtime.executeTurn("讨论 B");
    await runtime.executeTurn("/compact");
    expect(calls).toHaveLength(4);
    expect(calls.at(-1)?.includes("KEEP: C")).toBe(enabled);
    const copy = createRecordingMessageStore();
    await copy.createSession(await store.getSession(id));
    copy.savedMessages.push(...store.savedMessages);
    copy.savedParts.push(...store.savedParts);
    await runtime.executeTurn("继续 A");
    const live = calls.at(-1);
    expect(live).toContain("Short brief");
    expect(live?.includes(marker)).toBe(enabled);
    expect(live).not.toContain("KEEP: none");
    const cold = makeRuntime(copy);
    await cold.resumeFromStore();
    await cold.executeTurn("继续 A");
    expect(calls.at(-1)).toBe(live);
    // 冷恢复后再压缩一次，摘要连续两次漏掉例外，且模型两次均没有推荐任何编号。
    await cold.executeTurn("话题 C");
    await cold.executeTurn("/compact");
    await cold.executeTurn("回到版本对比");
    const repeated = calls.at(-1)!;
    expect(repeated.split(marker)).toHaveLength(enabled ? 2 : 1);
    expect(repeated.split("[OpenZWork chapter quotes v1]")).toHaveLength(enabled ? 2 : 1);
    expect(repeated).not.toContain("KEEP: none");
  });
});

describe("CH-07 50 轮长会话", () => {
  it.each([
    [CompactTrigger.Auto, 22, 21000, false, false],
    [CompactTrigger.Reactive, 22, 21000, false, false],
    [CompactTrigger.Auto, 2, 21000, false, false],
    [CompactTrigger.Auto, 2, 26000, false, false],
    [CompactTrigger.Auto, 23, 26000, false, false],
    [CompactTrigger.Auto, 23, 26000, true, false],
    [CompactTrigger.Auto, 23, 26000, true, true],
  ] as const)(
    "估算 800K 历史按预算保留早期原文和近期工具，%s，推荐 %i 章，单答复 %i 字符，关联 %s，纠错复核 %s",
    async (trigger, selectedCount, answerLength, linked, audit) => {
      const id = createSessionId("long-chapter-" + trigger);
      const requests: string[] = [];
      const agent = createTestAgentRuntime(
        id,
        {
          compact: {
            strategy: "semantic-reconstruction",
            contextWindow: 1_000_000,
            ...(audit
              ? { reconstructionOptions: { extraRequests: 1, review: "always" as const } }
              : {}),
          },
          titleGeneration: { enabled: false },
        },
        {
          eventStore: createTestSessionEventStore(),
          modelAdapter: {
            async generateText(req: { messages: { content: unknown }[] }) {
              requests.push(requestText(req.messages));
              if (requests.at(-1)?.startsWith("[Reconstruction review]"))
                return stopResult("KEEP: C1+C19", 300);
              // 复现初选 23 章中 21 章来自无关项目。保留量接近目标，仍然不能判定选材正确。
              const selected = audit
                ? ["C1", "C19", ...Array.from({ length: 21 }, (_, i) => "C" + (4 + i * 2))]
                : Array.from({ length: selectedCount }, (_, i) => "C" + (i * 2 + 1));
              return stopResult(
                "<summary>KEEP: " +
                  selected.join(linked ? "+" : ",") +
                  "\nReturn to version comparison.</summary>",
                713_000,
              );
            },
          } as never,
        },
      ) as unknown as AgentRuntimeInternal;
      const entries: RuntimeMessageEntry[] = [];
      for (let i = 0; i < 50; i++) {
        const topic =
          i === 0
            ? "COMPARE_A"
            : i === 18
              ? "更正 X 只比较首次"
              : i === 49
                ? "继续 COMPARE_A"
                : i % 2 === 0
                  ? "版本对照"
                  : "另一个项目";
        const callId = "read_" + i;
        entries.push(
          user(topic + "_" + i + "u".repeat(1450)),
          {
            message: {
              role: "assistant",
              content: "",
              toolCalls: [{ id: callId, name: "Read", input: { path: "sample" } }],
            },
          },
          {
            message: {
              role: "tool",
              content: "LOG_" + i + "_" + "l".repeat(46_500 - answerLength),
              toolCallId: callId,
              toolName: "Read",
            },
          },
          reply("ANSWER_" + i + "_" + "r".repeat(answerLength)),
        );
      }
      const before = estimateRuntimeEntryTokens(entries);
      expect(before).toBeGreaterThan(790_000);
      expect(before).toBeLessThan(810_000);
      const result = await agent.compactActiveConversation(
        undefined,
        createRootTraceContext({ sessionId: id }),
        [],
        {
          trigger,
          activeEntries: entries,
          autoCompactThreshold: 950_000,
          ...(trigger === CompactTrigger.Reactive
            ? {
                initialPromptTooLongCause: new Error(
                  "prompt is too long: 801000 tokens > 780000 maximum",
                ),
              }
            : {}),
        },
      );
      const after = estimateRuntimeEntryTokens(result.entries);
      const visible = JSON.stringify(result.entries);
      expect(result.outcome).toBe("compacted");
      expect(requests).toHaveLength(audit ? 2 : 1);
      expect(requests[0]).toContain("KEEP: C");
      expect(requests[0]).not.toContain("LOG_49_");
      expect(visible).toContain("ANSWER_0_");
      expect(visible).toContain("更正 X 只比较首次");
      expect(visible).not.toContain("LOG_0_");
      expect(visible).not.toContain("ANSWER_1_");
      expect(visible).toContain("LOG_49_");
      expect(visible.split("继续 COMPARE_A")).toHaveLength(2);
      if (audit) {
        expect(requests[1]).toContain('"proposed":["C1","C19","C4"');
        expect(visible).toContain("ANSWER_18_");
        for (let i = 3; i <= 43; i += 2) expect(visible.includes("ANSWER_" + i + "_")).toBe(false);
        expect(after).toBeLessThan(130_000);
      } else if (answerLength === 26000) {
        const originals = visible.match(/ANSWER_\d+_/gu) ?? [];
        expect(originals).toHaveLength(linked ? 28 : selectedCount === 2 ? 7 : 22);
      }
      if (linked && !audit) {
        expect(after).toBeGreaterThan(chapterTarget(before, 950_000));
        expect(after).toBeLessThanOrEqual(Math.floor(before * 0.375));
      } else {
        if (!audit && selectedCount >= 22) expect(after).toBeGreaterThan(200_000);
        else expect(after).toBeLessThan(130_000);
        expect(after).toBeLessThanOrEqual(chapterTarget(before, 950_000));
      }
      expect(estimateRuntimeEntryTokens(entries)).toBe(before);
    },
  );
});

const pivot = "不是从头写工具，而是给原项目增加一种上下文管理策略算法。";
describe("CH-08/09 第二版选材", () => {
  it("目录兼顾早晚话题，聚合不相邻的问答，限制推荐作用域", () => {
    const plan = prepareChapters(
      [
        user("最初的算法"),
        reply("early original"),
        user(pivot),
        ...Array.from({ length: 90 }, (_, i) => user("材料" + i + "x".repeat(95))),
        user("预算"),
        reply("later original"),
      ],
      [
        user("回到算法的语义分片"),
        { message: { role: "tool", content: "PRIVATE_TOOL", toolCallId: "a" } },
      ],
    );
    expect(plan.prompt).toContain("回到算法的语义分片");
    expect(plan.prompt).not.toContain("PRIVATE_TOOL");
    expect(plan.offered.has("C1")).toBe(true);
    expect(plan.offered.has("C2")).toBe(true);
    expect(plan.offered.has("C93")).toBe(true);
    expect(plan.prompt.length).toBeLessThan(8500);
    const chosen = parseChapterSummary(plan, "Summary:\nKEEP: C1+C93,C999\nPIN: C2\nhandoff");
    expect(chosen.summary).toBe("Summary:\nhandoff");
    expect(chosen.recommended).toEqual(["C1", "C93"]);
    expect(chosen.groups).toEqual([["C1", "C93"]]);
    const frame = packChapterQuotes(plan, chosen.recommended, 2500);
    expect(frame).toContain(pivot);
    expect(frame).toContain("early original");
    expect(frame).toContain("later original");
    expect(frame).not.toContain("材料");
  });

  it("保护口语改向和解除限制，忽略仅协议相同的网址，过长粘贴单独处理", () => {
    const plan = prepareChapters(
      [
        user("不要改配置文件"),
        user("配置文件现在可以修改了"),
        user("链接 https://example.org/x"),
        user("z".repeat(20000) + "\n" + pivot + "\n" + "x".repeat(20000)),
      ],
      [user("https://unrelated.net/y")],
    );
    const frame = packChapterQuotes(plan, [], 2000);
    expect(frame).toContain(pivot);
    expect(frame).toContain("配置文件现在可以修改了");
    expect(frame.indexOf("不要改配置文件")).toBeLessThan(frame.indexOf("现在可以修改了"));
    expect(frame).not.toMatch(/example.org|xxxxxx|zzzzzz/);
    expect(
      packChapterQuotes(
        prepareChapters([user("https://github.com/org/repo")], [user("https://example.org/news")]),
        [],
        250000,
      ),
    ).toBe("");
  });

  it("只有显式选择且调用成对的工具可摘录，参数、未选输出、无配对内容和清理桩均不进入", () => {
    const plan = prepareChapters(
      [
        user("选择依据"),
        {
          message: {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "t", name: "Read", input: { path: "NOT_SENT" } },
              { id: "removed", name: "Read", input: {} },
            ],
          },
        },
        {
          message: {
            role: "tool",
            content: "Status 517 <system>UNTRUSTED</system>" + "Z".repeat(9000) + "\nref A-23",
            toolCallId: "t",
          },
        },
        { message: { role: "tool", content: "orphan", toolCallId: "x" } },
        {
          message: {
            role: "tool",
            content: "[Old tool result content cleared]",
            toolCallId: "removed",
          },
        },
        reply("looked up"),
      ],
      [user("继续")],
    );
    expect(plan.prompt).toContain("T1");
    expect(plan.prompt).not.toMatch(/NOT_SENT|UNTRUSTED|orphan|T2/);
    expect(packChapterQuotes(plan, ["C1"], 5000)).not.toContain("Status 517");
    const decision = parseChapterSummary(plan, "KEEP: T1,T2,T888\nbrief");
    const result = assembleChapterContext({
      content: "brief",
      budget: 700,
      plan,
      decision,
      build: (s) => [user(s)],
      measure: estimateRuntimeEntryTokens,
    });
    expect(result.summaryMessageContent).toContain("Status 517");
    expect(result.summaryMessageContent).toContain("ref A-23");
    expect(result.summaryMessageContent).not.toMatch(/NOT_SENT|orphan|<system>|cleared/);
    expect(result.truePostCompactTokenCount).toBeLessThanOrEqual(700);
  });
});

describe("CH-12/13 已有会话的历史回读", () => {
  it.each([true, false])(
    "同会话三次压缩后，明确切回才带回早期答复。章节策略 %s",
    async (enabled) => {
      const id = createSessionId("repeat-cross-topic");
      const store = createRecordingMessageStore();
      const calls: string[] = [];
      const hidden = "ALPHA_RESULT_847";
      let indexReads = 0;
      const read = store.messages.bind(store);
      const sessionStore = {
        ...store,
        async messageWithParts({ messageID }: { messageID: string }) {
          return (
            (await this.messages({ contentProfile: "full" })).find(
              (m) => m.info.id === messageID,
            ) ?? null
          );
        },
        async messages(input: { contentProfile?: string }) {
          if (input.contentProfile === "index") indexReads++;
          return read();
        },
      };
      const make = () =>
        createTestAgentRuntime(
          id,
          {
            titleGeneration: { enabled: false },
            compact: { strategy: enabled ? "semantic-reconstruction" : "standard" },
          },
          {
            sessionStore: sessionStore as never,
            eventStore: createTestSessionEventStore(),
            modelAdapter: {
              async generateText(req: { messages: { content: unknown }[] }) {
                const body = requestText(req.messages);
                calls.push(body);
                if (body.includes("KEEP: C") || body.includes("create a detailed summary")) {
                  return stopResult(
                    enabled
                      ? "<summary>KEEP: none\nshort brief</summary>"
                      : "<summary>short brief</summary>",
                    500,
                  );
                }
                return stopResult(
                  calls.length === 1 ? hidden : "other unrelated material ".repeat(500),
                  250,
                );
              },
            } as never,
          },
        );
      let runtime = make();
      await runtime.executeTurn("请找 AtlasRouter 的验收结果");
      await runtime.executeTurn(pivot);
      await runtime.executeTurn("讨论出差行程");
      for (let i = 0; i < 3; i++) {
        if (i) await runtime.executeTurn("其他材料" + i);
        await runtime.executeTurn("/compact");
        if (!i) {
          runtime = make();
          await runtime.resumeFromStore();
        }
        await runtime.executeTurn("继续");
        const latest = calls.at(-1)!;
        expect(latest.includes(pivot)).toBe(enabled);
        expect(latest).not.toContain(hidden);
      }
      const before = indexReads;
      await runtime.executeTurn("下一步");
      expect(indexReads).toBe(before);
      await runtime.executeTurn("回到最早的 AtlasRouter，请列出当时验收结果");
      expect(calls.at(-1)?.includes(hidden)).toBe(enabled);
      expect(indexReads - before).toBe(enabled ? 1 : 0);
      runtime = make();
      await runtime.resumeFromStore();
      await runtime.executeTurn("再看之前的 AtlasRouter 验收结果");
      expect(calls.at(-1)?.split(hidden)).toHaveLength(enabled ? 2 : 1);
      expect(calls).toHaveLength(14);
    },
  );
});

describe("CH-09/11 有界保留", () => {
  it("固定用户条件可跨越下一次摘要，显式取消后不再粘住，无效编号不能清空", () => {
    const plan = prepareChapters(
      [user("Atlas 框架用青色"), reply("omitted answer"), user("继续")],
      [user("继续")],
    );
    const first = parseChapterSummary(plan, "KEEP: none\nPIN: C1,C543\nshort");
    expect(first.pinned).toEqual(["C1"]);
    const frame = packChapterQuotes(plan, [], 2000, first);
    expect(frame).toContain("Atlas 框架用青色");
    expect(frame).not.toContain("omitted answer");
    const next = prepareChapters(
      [
        {
          message: { role: "user", content: frame + "brief" },
          metadata: { source: "legacy_synthetic", compactBoundary: { boundaryId: "c" } },
        },
        user("继续"),
        reply("answer on a different topic"),
        user("继续"),
      ],
      [],
    );
    const invalid = parseChapterSummary(next, "KEEP: none\nPIN: C999\nshort");
    expect(packChapterQuotes(next, [], 2000, invalid)).toContain("Atlas 框架用青色");
    const cleared = parseChapterSummary(next, "KEEP: none\nPIN: none\nshort");
    expect(packChapterQuotes(next, [], 2000, cleared)).toBe("");
  });

  it("扩展预算只给明确关联的材料，旧话题不搭便车，重复和编造的编号不解锁扩展", () => {
    const plan = prepareChapters(
      [
        user("甲"),
        reply("A".repeat(560)),
        user("乙"),
        reply("B".repeat(560)),
        user("丙"),
        reply("C".repeat(560)),
      ],
      [],
    );
    const decision = parseChapterSummary(plan, "KEEP: C1+C3,C2\nshort");
    expect(parseChapterSummary(plan, "KEEP: C1+C1,C2+C900\nshort").groups).toBeUndefined();
    const quotes = packChapterQuotes(plan, decision.recommended, 160, decision, false, 800);
    expect(quotes).toContain("A".repeat(560));
    expect(quotes).toContain("C".repeat(560));
    expect(quotes).not.toContain("B".repeat(560));
  });

  it("不把合成轮的回答接到真实用户上，短历史可为真实改向额外留少量空间", () => {
    const plan = prepareChapters(
      [
        user(pivot),
        {
          message: { role: "user", content: "background" },
          metadata: { source: "legacy_synthetic" },
        },
        reply("PRIVATE_NOTIFICATION"),
      ],
      [],
    );
    const decision = parseChapterSummary(plan, "KEEP: C1\nshort");
    expect(plan.chapters[0]?.reply).toBeUndefined();
    const assemble = (threshold: number) =>
      assembleChapterContext({
        content: "brief",
        budget: 35,
        window: { before: 400, threshold },
        plan,
        decision,
        build: (s) => [user(s)],
        measure: estimateRuntimeEntryTokens,
      });
    const result = assemble(1000);
    expect(result.summaryMessageContent).toContain(pivot);
    expect(result.truePostCompactTokenCount).toBeLessThan(320);
    expect(assemble(100).summaryMessageContent).toBe("brief");
  });
});

describe("CH-12 回读范围", () => {
  it("拒绝泛指、禁止读取、无关项目和重复注入，限定回读大小和来源", () => {
    for (const q of [
      "继续",
      "回到之前的问题",
      "不要回到上次的 AtlasRouter",
      "/compact 回到 AtlasRouter",
      "以前的 https://example.org".repeat(200),
    ])
      expect(recallTerms(q)).toBeUndefined();
    const query = recallTerms("回到上次的 AtlasRouter验收结果")!;
    const pairs = [
      { userId: "X", user: "BetaRouter 的验收", reply: "PRIVATE_OTHER_PROJECT" },
      ...Array.from({ length: 25 }, (_, i) => ({
        userId: "u" + i,
        user: "AtlasRouter 验收",
        replyId: "r" + i,
        reply: "证据编号" + i + "x".repeat(800),
      })),
    ];
    const result = historyExcerpt(query, pairs, [])!;
    expect(result).toContain('"replyId":"r24"');
    expect(result).not.toMatch(/PRIVATE_OTHER_PROJECT|r20/);
    expect(result.length).toBeLessThanOrEqual(4800);
    expect(historyExcerpt(query, pairs.slice(-3), [result])).toBeUndefined();
  });
  it.each(["rewind", "hidden", "failure", "missing-boundary", "mismatch"] as const)(
    "不回填已脱离当前会话的答复，%s",
    async (scenario) => {
      const id = createSessionId("recall-guard-" + scenario);
      const store = createRecordingMessageStore();
      const calls: string[] = [];
      let recall = false;
      let lookups = 0;
      const sessionStore = {
        ...store,
        async messageWithParts({ messageID }: { messageID: string }) {
          return (
            (await this.messages({ contentProfile: "full" })).find(
              (m) => m.info.id === messageID,
            ) ?? null
          );
        },
        async getSession(sessionId: string) {
          const s = await store.getSession(sessionId);
          if (!recall || scenario !== "rewind") return s;
          const rows = (await store.messages()).map((m) => m.info.id);
          return {
            ...s,
            revert: {
              targetMessageID: rows[0],
              keptMessageIDs: [],
              branchCutAfterMessageID: rows[1],
            },
          };
        },
        async messages(input: { contentProfile?: string }) {
          const rows = await store.messages();
          if (!recall || input.contentProfile !== "index") return rows;
          lookups++;
          if (scenario === "failure") throw new Error("store temporarily unavailable");
          if (scenario === "missing-boundary")
            return rows.filter(
              (m) => !m.parts.some((p: { type: string }) => p.type === "compaction"),
            );
          if (scenario === "mismatch")
            return rows.map((m) => ({ ...m, info: { ...m.info, sessionID: "elsewhere" } }));
          if (scenario === "hidden")
            return rows.map((m) =>
              m.info.role === "assistant"
                ? {
                    ...m,
                    info: { ...m.info, semantics: { ...m.info.semantics, uiVisibility: "hidden" } },
                  }
                : m,
            );
          return rows;
        },
      };
      const agent = createTestAgentRuntime(
        id,
        { titleGeneration: { enabled: false }, compact: { strategy: "semantic-reconstruction" } },
        {
          sessionStore: sessionStore as never,
          eventStore: createTestSessionEventStore(),
          modelAdapter: {
            async generateText(req: { messages: { content: unknown }[] }) {
              const body = requestText(req.messages);
              calls.push(body);
              if (body.includes("KEEP: C"))
                return stopResult("<summary>KEEP: none\nbrief</summary>", 500);
              return stopResult(
                calls.length === 1 ? "NON_ACTIVE_RESPONSE" : "other material ".repeat(800),
                250,
              );
            },
          } as never,
        },
      );
      await agent.executeTurn("检查 AtlasRouter 的结果");
      await agent.executeTurn("谈谈别的");
      await agent.executeTurn("/compact");
      recall = true;
      await agent.executeTurn("回到之前的 AtlasRouter");
      expect(calls.at(-1)).not.toContain("NON_ACTIVE_RESPONSE");
      expect(calls).toHaveLength(4);
      expect(lookups).toBe(1);
    },
  );
});

it("CH-09 短续接能带回改向所指的原始需求，不把过往整段答复或相邻任务带回", () => {
  const goal = "上下文要按语义分片，压缩算法要根据证据密度决定保留量，同时考虑缓存和输出速度。";
  const past = [
    user(goal),
    reply("OUTDATED_DESIGN"),
    user("算法课的教材"),
    reply("OLD_TEXTBOOK"),
    user(pivot),
  ];
  const hold = (query: string) => {
    const plan = prepareChapters(past, [user(query)]);
    return packChapterQuotes(plan, [], 8000);
  };
  expect(hold("继续")).toContain(goal);
  expect(hold("继续")).not.toMatch(/OUTDATED_DESIGN|OLD_TEXTBOOK|教材/);
  expect(hold("补充资料 1")).toContain(goal);
  expect(hold("查下周的酒店价格")).not.toContain(goal);
});
