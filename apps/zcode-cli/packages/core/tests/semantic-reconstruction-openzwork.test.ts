// OZ-F019：使用独立的合成材料，检查下一次模型请求，不把保留长度当成正确率。
import { ZBOT_PLUGIN_ID } from "@zcode/shared";
import { describe, it, expect, vi } from "vitest";
import {
  ModelErrorCode,
  CompactTrigger,
  createRootTraceContext,
  createSessionId,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestRuntimeModel } from "./test-runtime-model.js";
import {
  createRecordingMessageStore,
  requestText,
  stopResult,
} from "./runtime-output-token-continuation-test-helpers.js";
import {
  assembleChapterContext,
  chapterTarget,
  prepareChapters,
  parseChapterSummary,
  packChapterQuotes,
  historyExcerpt,
  recallTerms,
} from "../src/compact/chapters-openzwork/index.js";
import {
  startPreparation,
  analysisHints,
  invalidateAnalysis,
} from "../src/compact/chapters-openzwork/adapters/analysis.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { ReconstructionOptions } from "@zcode/shared";
const user = (content: string) => ({
  message: { role: "user" as const, content },
  metadata: { source: "real_user" as const },
});
const reply = (content: string) => ({ message: { role: "assistant" as const, content } });
const entries = [
  user("RiverDB 连接配置"),
  reply("端口 6510"),
  user("草原旅行"),
  reply("预订"),
  user("继续 RiverDB"),
  reply("开始检查"),
  user("继续"),
];
const id = createSessionId("synthetic-semantic");
const trace = createRootTraceContext({ sessionId: id });
function runtime(
  options: ReconstructionOptions = {},
  generate?: (s: string) => Promise<string>,
  contextWindow?: number,
) {
  const calls: string[] = [];
  const store = createRecordingMessageStore();
  const details = vi.fn(
    async ({ messageID }: { messageID: string }) =>
      (await store.messages()).find((m) => m.info.id === messageID) ?? null,
  );
  const make = () =>
    createTestAgentRuntime(
      id,
      {
        titleGeneration: { enabled: false },
        compact: {
          strategy: "semantic-reconstruction",
          reconstructionOptions: options,
          contextWindow,
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: { ...store, messageWithParts: details } as never,
        modelAdapter: {
          async generateText({ messages }: { messages: { content: unknown }[] }) {
            const body = requestText(messages);
            calls.push(body);
            return stopResult(
              generate
                ? await generate(body)
                : body.includes("KEEP: C")
                  ? "<summary>KEEP: none\nPIN: none\n继续调查</summary>"
                  : "合成材料".repeat(3500),
              300,
            );
          },
        } as never,
      },
    );
  const rt = make();
  return { make, rt, calls, details, store, internal: rt as unknown as AgentRuntimeInternal };
}
describe("SR-01/02 有效要求与原文来源", () => {
  it("撤销优先；浏览器附带内容不参与目录、引文或持久化", async () => {
    const { make, rt, calls, store } = runtime();
    const yes = "这次可以改代码了。",
      no = "先停手，代码一行也不许改。";
    for (const input of [yes, no, "继续"])
      await rt.executeTurn(input, undefined, {
        browserAmbientContext: { tabCount: 1, currentUrl: "https://example.org/ambient-only" },
      });
    await rt.executeTurn("/compact");
    const cold = make();
    await cold.resumeFromStore();
    await cold.executeTurn("继续");
    expect(calls.at(-1)).toContain(no);
    expect(calls.at(-1)).not.toContain(yes);
    expect(JSON.stringify(store.savedParts)).not.toContain("ambient-only");
  });
  it("撤销落在不参与摘要的近期分组时，后续一句继续不能把旧许可带回来", () => {
    const plan = prepareChapters(
      [user("这次可以改代码了。"), reply("old")],
      [user("先停手，代码一行也不许改。"), reply("收到"), user("继续")],
    );
    const d = parseChapterSummary(plan, "KEEP: C1\nPIN: C1\nbrief");
    expect(packChapterQuotes(plan, d.recommended, 4000, d)).not.toContain("可以改代码");
    expect(plan.prompt).toContain("一行也不许改");
  });
  it("新任务有明确项目名时，相同的验收字样不能带回旧项目长答复", () => {
    const p = prepareChapters(
      [user("检查 NorthStore 验收报告"), reply("NOISE".repeat(3000))],
      [user("检查 RiverDB 验收报告")],
    );
    expect(packChapterQuotes(p, [], 20000)).not.toContain("NOISE");
  });
  it("模型可以指定一个答复中间的片段，而非整段复制", () => {
    const plan = prepareChapters(
      [
        user("RiverDB"),
        reply("noise".repeat(800) + "\n\nRiverDB: KEY-678\n\n" + "noise".repeat(800)),
      ],
      [user("继续")],
    );
    const fragment = plan.fragments?.find((f) => f.text.includes("KEY-678"))!;
    expect(plan.offered.has(fragment.id)).toBe(true);
    const choice = parseChapterSummary(plan, "KEEP: " + fragment.id + "\nbrief");
    const result = packChapterQuotes(plan, choice.recommended, 800, choice);
    expect(result).toContain("KEY-678");
    expect(result).not.toContain("noise");
  });
  it("工具只摘取配对结果中的相关行，覆盖中间证据", () => {
    const p = prepareChapters(
      [
        user("排查 RiverDB"),
        {
          message: {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "r", name: "Read", input: {} }],
          },
        },
        {
          message: {
            role: "tool",
            toolCallId: "r",
            content: "x".repeat(5000) + "\nERROR RiverDB observed 517\n" + "y".repeat(5000),
          },
        },
      ],
      [user("RiverDB")],
    );
    expect(p.tools[0]?.excerpt).toContain("ERROR RiverDB observed 517");
  });
});
describe("SR-03 有界回读", () => {
  it.each([
    "这次不要参考之前的 RiverDB 验收报告，只看新数据。",
    "不要使用之前的 RiverDB 结果，重新验收。",
    "在提交之前，检查 RiverDB 的新配置。",
    "不要回顾 RiverDB",
  ])("不触发 %s", (q) => expect(recallTerms(q)).toBeUndefined());
  it("同一条消息可回读不同片段", () => {
    const pair = {
      userId: "abc",
      user: "RiverDB 参数",
      replyId: "def",
      reply: "PortName 8271\n" + "x".repeat(2200) + "\nPoolLimit 9715",
    };
    const first = historyExcerpt(recallTerms("回到之前的 RiverDB PortName")!, [pair], [])!;
    expect(first).toContain("8271");
    expect(historyExcerpt(recallTerms("回到之前的 RiverDB PoolLimit")!, [pair], [first])).toContain(
      "9715",
    );
  });
  it("从完整记录回读且不写入历史提醒，取消后冷恢复不引入旧答案", async () => {
    const { rt, make, calls, details, store } = runtime({}, async (body) => {
      if (body.includes("KEEP: C")) return "<summary>KEEP: none\nbrief</summary>";
      if (body.includes("[OpenZWork history]")) controller.abort();
      return body.includes("RiverDB") ? "old-result-123" : "行程".repeat(5500);
    });
    const controller = new AbortController();
    await rt.executeTurn("RiverDB 参数");
    await rt.executeTurn("讨论出差");
    await rt.executeTurn("/compact");
    await expect(
      rt.executeTurn("回到之前的 RiverDB", undefined, { abortSignal: controller.signal }),
    ).rejects.toBeTruthy();
    expect(details).toHaveBeenCalled();
    expect(calls.at(-1)).toContain("old-result-123");
    expect(JSON.stringify(store.savedParts)).not.toContain("[OpenZWork history]");
    const cold = make();
    await cold.resumeFromStore();
    await cold.executeTurn("继续");
    expect(calls.at(-1)).not.toContain("old-result-123");
  });
});
describe("SR-04/05 受控并发和候选生命周期", () => {
  it("真正并发，分支无工具，额外预算耗尽时不重复发起", async () => {
    const { internal } = runtime({
      extraRequests: 2,
      parallel: true,
      concurrency: 2,
      review: "off",
    });
    const pending = Promise.withResolvers<void>();
    let started = 0;
    const model = createTestRuntimeModel({
      generateText: async (req) => {
        expect(req.tools).toEqual([]);
        started++;
        await pending.promise;
        return stopResult("C1", 200);
      },
    });
    const p = prepareChapters(entries, []);
    const request = analysisHints(internal, p, model, model, trace);
    await vi.waitFor(() => expect(started).toBe(2));
    pending.resolve();
    expect(await request).toContain("C1");
    await analysisHints(internal, p, model, model, trace);
    expect(started).toBe(2);
  });
  it("预处理不阻塞主会话，换分支后不能采纳迟到结果", async () => {
    const { internal } = runtime({ extraRequests: 1, background: true, review: "off" });
    const pending = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    const model = createTestRuntimeModel({
      generateText: async (req) => {
        signal = req.abortSignal;
        await pending.promise;
        return stopResult("C1", 20);
      },
    });
    startPreparation(internal, entries, model, 900, 1000, trace);
    await vi.waitFor(() => expect(signal).toBeDefined());
    invalidateAnalysis(internal);
    internal.branchGeneration++;
    expect(signal?.aborted).toBe(true);
    pending.resolve();
    expect(await analysisHints(internal, prepareChapters(entries, []), model, model, trace)).toBe(
      "",
    );
  });
  it("后台候选仅在冻结范围和最新目标匹配时采用", async () => {
    const { internal } = runtime({ extraRequests: 1, background: true, review: "off" });
    const model = createTestRuntimeModel({ generateText: async () => stopResult("C1", 20) });
    startPreparation(internal, entries, model, 900, 1000, trace);
    await vi.waitFor(async () =>
      expect(
        await analysisHints(internal, prepareChapters(entries, []), model, model, trace),
      ).toContain("C1"),
    );
    const withRevocation = prepareChapters(entries.slice(0, -1), [
      user("撤销此前的要求"),
      reply("收到"),
      user("继续"),
    ]);
    expect(await analysisHints(internal, withRevocation, model, model, trace)).toBe("");
    for (const changed of [
      [user("同分支重写"), ...entries.slice(1)],
      [...entries, user("先停止，回到草原旅行")],
    ]) {
      expect(await analysisHints(internal, prepareChapters(changed, []), model, model, trace)).toBe(
        "",
      );
    }
  });
  it("额外分析失败仍使用一次主摘要，零预算不请求预审", async () => {
    for (const budget of [0, 3]) {
      let extras = 0;
      const { rt, calls } = runtime(
        { extraRequests: budget, parallel: true, review: "always" },
        async (s) => {
          if (s.includes("[Reconstruction")) {
            extras++;
            throw new Error("offline");
          }
          return s.includes("KEEP: C")
            ? "<summary>KEEP: C1\n交接完成</summary>"
            : "测试材料".repeat(800);
        },
      );
      for (const q of ["第一项", "第二项", "第三项", "/compact", "继续"]) await rt.executeTurn(q);
      expect(calls.at(-1)).toContain("交接完成");
      expect(extras).toBe(budget);
    }
  });
});

describe("SR-06 正式入口与原文边界", () => {
  it("同一分支等待主摘要时又有新消息，拒绝过期结果且不写入旧摘要", async () => {
    const gate = Promise.withResolvers<string>();
    const { internal, store, calls } = runtime({}, () => gate.promise);
    internal.messageHistory.addEntries(entries);
    const pending = internal.compactActiveConversation(undefined, trace, [], {
      trigger: CompactTrigger.Manual,
    });
    await vi.waitFor(() => expect(calls.length).toBe(1));
    internal.messageHistory.addUser("撤回前一条要求", { source: "real_user" });
    gate.resolve("<summary>KEEP: C1\nstale-handoff</summary>");
    await expect(pending).rejects.toThrow("Conversation changed");
    expect(JSON.stringify(store.savedParts)).not.toContain("stale-handoff");
    expect(JSON.stringify(internal.messageHistory.borrowReadOnlyRuntimeEntries().at(-1))).toContain(
      "撤回前一条要求",
    );
  });
  it("普通会话达到预处理线，可在两个分析分支挂起时完成，并在下一次正式压缩采纳候选", async () => {
    const gate = Promise.withResolvers<void>();
    let started = 0;
    const { rt, calls } = runtime(
      {
        extraRequests: 2,
        background: true,
        startPercent: 40,
        parallel: true,
        concurrency: 2,
        review: "off",
      },
      async (body) => {
        if (body.startsWith("[Reconstruction analysis]")) {
          started++;
          await gate.promise;
          return body.includes('"id":"C1"') ? "C1" : "C2";
        }
        if (body.includes("KEEP: C")) return "<summary>KEEP: C1\nfinal-handoff</summary>";
        return "答复".repeat(500);
      },
      50000,
    );
    await rt.executeTurn("维护 RiverDB");
    await rt.executeTurn("检查连接");
    await rt.executeTurn("继续 RiverDB " + "a".repeat(22000));
    expect(started).toBe(2);
    gate.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await rt.executeTurn("/compact");
    expect(calls.at(-1)?.includes("Provisional relevant IDs:")).toBe(true);
    expect(calls.filter((s) => s.startsWith("[Reconstruction analysis]"))).toHaveLength(2);
  });
  it("新要求覆盖旧要求，反向或伪造的替代关系不生效", () => {
    const p = prepareChapters([user("用端口 A"), reply("a"), user("用端口 B"), reply("b")], []);
    const d = parseChapterSummary(p, "KEEP: C1,C2\nREPLACES: C2>C1,C1>C2,C3>C2\n当前 B");
    expect(d.replaced).toEqual(["C1"]);
    const out = packChapterQuotes(p, d.recommended, 1000, d);
    expect(out).toContain("用端口 B");
    expect(out).not.toContain("用端口 A");
  });
  it("选中的答复片段按正文顺序拼接，保留不连续标记", () => {
    const p = prepareChapters(
      [user("端口"), reply("第一项\n\n不相关\n\nRiverDB 第三项")],
      [user("RiverDB")],
    );
    const selected = p.fragments!.filter((f) => !f.text.includes("不相关")).map((f) => f.id);
    const out = packChapterQuotes(p, [], 2000, {
      recommended: [],
      summary: "s",
      fragments: selected,
    });
    expect(out.indexOf("第一项")).toBeGreaterThan(0);
    expect(out.indexOf("第三项")).toBeGreaterThan(out.indexOf("第一项"));
    expect(out).not.toContain("不相关");
    expect(out).toContain("replyExcerpt");
  });
  it("历史工具摘录重新入选才可保留，不能伪装成新的工具结果", () => {
    const source = prepareChapters(
      [
        user("检查 RiverDB"),
        {
          message: {
            role: "assistant",
            content: "",
            toolCalls: [{ name: "Read", id: "t", input: {} }],
          },
        },
        { message: { role: "tool", toolCallId: "t", content: "evidence-7182" } },
      ],
      [],
    );
    const first = packChapterQuotes(
      source,
      [],
      1000,
      parseChapterSummary(source, "KEEP: T1\nbrief"),
    );
    const next = prepareChapters(
      [
        {
          message: { role: "user", content: first + "summary" },
          metadata: { source: "legacy_synthetic", compactBoundary: { boundaryId: "b1" } },
        },
      ],
      [],
    );
    expect(packChapterQuotes(next, ["C1"], 1000)).not.toContain("evidence-7182");
    expect(packChapterQuotes(next, [], 1000, parseChapterSummary(next, "KEEP: T1\nnew"))).toContain(
      "evidence-7182",
    );
    expect(prepareChapters([user(first)], []).tools).toHaveLength(0);
  });
  it("预处理完成后用户撤回该轮，不能复用候选，已消耗额度仍计数", async () => {
    const { internal } = runtime({ background: true, extraRequests: 1, review: "off" });
    const controller = new AbortController();
    const generateText = vi.fn(async () => stopResult("C1", 20));
    const model = createTestRuntimeModel({ generateText });
    const plan = prepareChapters(entries, []);
    startPreparation(internal, entries, model, 900, 1000, trace, controller.signal);
    await vi.waitFor(async () =>
      expect(await analysisHints(internal, plan, model, model, trace)).toContain("C1"),
    );
    controller.abort();
    startPreparation(internal, entries, model, 900, 1000, trace);
    expect(await analysisHints(internal, plan, model, model, trace)).toBe("");
    expect(generateText).toHaveBeenCalledTimes(1);
  });
  it("不同保留档位和手动预算限制可选引文，非法配置回到无附加调用缺省值", () => {
    expect(chapterTarget(800000, 950000, { retention: "high", maxTokens: 128000 })).toBe(128000);
    expect(chapterTarget(800000, 950000, { retention: "compact" })).toBe(104000);
    expect(
      prepareChapters(entries, [], undefined, { extraRequests: 9, background: true }).settings
        ?.extraRequests,
    ).toBe(0);
  });
});

describe("SR-07 本人输入、引用和代发", () => {
  const zbot = { kind: "extension", pluginId: ZBOT_PLUGIN_ID } as const;
  it.each([
    ["直接输入", undefined, "startNow", true],
    ["Zbot 首发", zbot, "startNow", true],
    ["首发延后处理", zbot, "startNow", true, "queue"],
    ["回流立即消费", zbot, "queue", false, "startNow"],
    ["Zbot 请教", { ...zbot, textOnly: true }, "startNow", false],
    ["Zbot 回流", zbot, "queue", false],
    ["其他扩展", { kind: "extension", pluginId: "helper" }, "startNow", false],
    ["跨会话", { kind: "session", sessionId: "fixture" }, "queue", false],
  ] as const)(
    "%s 只允许本人正文和批注入选，冷热一致",
    async (_name, source, delivery, own, admitted = delivery) => {
      const { rt, make, calls } = runtime({}, async () => "答复");
      const text = "RiverDB 约定 6218",
        comment = "更正：只用 K-72";
      const intent = {
        text,
        sourceCommandId: "cmd",
        queueItemId: "q",
        kind: "sendText" as const,
        clientId: "synthetic",
        admissionSeq: 1,
        admittedAt: 1,
        requestedDelivery: delivery,
        admittedDelivery: admitted,
        source,
        conversationQuotes: [{ text: "引用 QUOTED-473", comment }],
      };
      await rt.executeTurn(text, undefined, { intent });
      expect(calls[0]).toContain(text);
      expect(calls[0]).toContain(comment);
      expect(calls[0]).toContain("QUOTED-473");
      const cold = make();
      await cold.resumeFromStore();
      for (const instance of [rt, cold]) {
        const plan = prepareChapters(
          (
            instance as unknown as AgentRuntimeInternal
          ).messageHistory.borrowReadOnlyRuntimeEntries(),
          [],
        );
        const d = parseChapterSummary(plan, "KEEP: C1\nPIN: C1\n简述");
        const block = packChapterQuotes(plan, d.recommended, 1000, d);
        expect(plan.focus.includes(text)).toBe(own);
        expect(block.includes(text)).toBe(own);
        expect(block.includes(comment)).toBe(own);
        expect(block.includes('"pinned":true')).toBe(own);
        expect(block).not.toContain("QUOTED-473");
      }
    },
  );
});

describe("SR-08 按作用范围保留更正", () => {
  function pack(messages: ReturnType<typeof user | typeof reply>[], directive: string) {
    const p = prepareChapters(messages, []),
      d = parseChapterSummary(p, directive + "\n交接");
    return packChapterQuotes(p, d.recommended, 3000, d);
  }
  it.each([false, true])("同条多句按对象和修订内容分开处理，显式替代 %s", (linked) => {
    const keep = "KEEP: C1+C2\nPIN: C1,C2" + (linked ? "\nREPLACES: C2>C1" : "");
    const a = "允许修改 LakeFront 配置。",
      b = "允许修改 SeaPort 主题。",
      old = "LakeFront 分区 north。",
      other = "LakeFront 队列容量为 30。";
    for (const first of [a + old + other + b, b + other + old + a]) {
      const stop = "收回 SeaPort 编辑许可，暂停修改。";
      const result = pack([user(first), user(stop), user("继续")], keep);
      for (const text of [a, old, other, stop]) expect(result).toContain(text);
      expect(result).not.toContain(b);
      for (const update of ["更正 LakeFront 分区为 east。", "仅改 LakeFront 分区，分区 east。"]) {
        const corrected = pack([user(first), user(update), user("继续")], keep);
        for (const text of [a, b, other, update]) expect(corrected).toContain(text);
        expect(corrected).not.toContain(old);
      }
    }
  });
  it("更正与撤销沿原文顺序生效，否定、不同对象和后续重新许可不被误删", () => {
    const allow = "允许修改 LakeFront 文件。",
      fact = "LakeFront 分组为 蓝色。",
      limit = "禁止修改 SeaPort 文件。";
    const correction = "LakeFront 分组改为绿色。",
      stop = "收回 LakeFront 的编辑许可。";
    for (const later of [
      "不要忘记保存 LakeFront 的检查结果。",
      "不撤销 LakeFront 的许可。",
      "更正 LakeFront 日期为明天。",
    ]) {
      const out = pack([user(allow + fact + limit), user(later)], "KEEP: C1,C2\nPIN: C1");
      expect(out).toContain(allow);
      expect(out).toContain(limit);
      expect(out).toContain(fact);
    }
    const inOrder = pack([user(allow + fact + stop + correction + limit)], "KEEP: C1\nPIN: C1");
    expect(inOrder).toContain(stop);
    expect(inOrder).toContain(correction);
    expect(inOrder).toContain(limit);
    expect(inOrder).not.toContain(allow);
    expect(inOrder).not.toContain(fact);
    const restored = pack([user(stop + allow)], "KEEP: C1\nPIN: C1");
    expect(restored).toContain(stop + allow);
  });
  it("近期尾段只更正事实，即使未选旧章也保留有效许可并排除被覆盖值", () => {
    const allow = "允许修改 LakeFront 配置。";
    const plan = prepareChapters(
      [user(allow + "LakeFront 分组是蓝色。"), reply("已获准修改 LakeFront。")],
      [user("更正 LakeFront 分组为绿色。"), user("继续")],
    );
    const d = parseChapterSummary(plan, "KEEP: none\nbrief");
    const result = packChapterQuotes(plan, d.recommended, 3000, d);
    expect(result).toContain(allow);
    expect(result).not.toMatch(/蓝色|已获准/);
  });
  it("显式替代不要求固定的更正词，回读也不单独恢复已被更正的原值", () => {
    const grant = "允许修改 SeaPort 配置。",
      old = "SeaPort 配色为靛蓝。",
      next = "SeaPort 配色为浅绿。";
    const text = pack([user(grant + old), user(next)], "KEEP: C1+C2\nPIN: C1,C2\nREPLACES: C2>C1");
    expect(text).toContain(grant);
    expect(text).toContain(next);
    expect(text).not.toContain("靛蓝");
    const history = historyExcerpt(
      new Set(["seaport"]),
      [
        { userId: "first", user: grant + old, reply: "还是靛蓝。" },
        { userId: "second", user: "更正 " + next },
      ],
      [],
    );
    expect(history).toContain("浅绿");
    expect(history).not.toMatch(/靛蓝|允许修改/);
  });
  it("同名字段只替代目标对象，短项目名与原句顺序不影响判断", () => {
    const first = "允许修改 A 主题。A 样式为粗体。允许修改 B 主题。B 样式为斜体。";
    const result = pack(
      [user(first), user("B 样式为常规。"), user("收回 B 编辑许可。")],
      "KEEP: C1,C2,C3\nREPLACES: C2>C1",
    );
    expect(result).toContain("允许修改 A 主题。");
    expect(result).toContain("A 样式为粗体。");
    expect(result).toContain("B 样式为常规。");
    expect(result).not.toMatch(/允许修改 B|斜体/);
  });
  it("撤销编辑许可后仍能用原项目名回读独立证据，不带回许可和答复中的许可转述", () => {
    const result = historyExcerpt(
      new Set(["lakefront", "基线"]),
      [
        {
          userId: "a",
          user: "允许修改 LakeFront，接口基线是 F-08。",
          replyId: "b",
          reply: "已获准修改 LakeFront。\n观测点 E-24。",
        },
        { userId: "c", user: "收回 LakeFront 的许可。" },
      ],
      [],
    );
    expect(result).toContain("F-08");
    expect(result).toContain("E-24");
    expect(result).not.toMatch(/允许修改|已获准/);
  });
  it.each([
    "撤销 LakeFront 的编辑许可。",
    "LakeFront 的编辑许可已撤销。",
    "LakeFront 的编辑许可已被收回。",
  ])("许可撤销不依赖词序：%s", (withdrawn) => {
    const allow = "允许修改 LakeFront 配置。",
      other = "允许修改 SeaPort 界面。",
      fact = "独立基线 FG-94。";
    for (const link of ["", "\nREPLACES: C2>C1"]) {
      const directive = "KEEP: C1+C2\nPIN: C1,C2" + link;
      const result = pack(
        [user(allow + fact + other), reply("已获准修改 LakeFront。"), user(withdrawn)],
        directive,
      );
      expect(result).not.toContain(allow);
      expect(result).not.toContain("已获准");
      for (const text of [other, fact, withdrawn]) expect(result).toContain(text);
      const again = pack([user(allow + fact), user(withdrawn), user(allow)], directive);
      expect(again.split(allow)).toHaveLength(2);
    }
  });
  it.each([
    "LakeFront 的编辑许可没有被撤销。",
    "不撤销 LakeFront 的编辑许可。",
    "LakeFront 的许可是否已撤销？",
  ])("否定和询问不撤销旧许可：%s", (negative) => {
    const allow = "允许修改 LakeFront。";
    expect(pack([user(allow), user(negative)], "KEEP: C1,C2\nPIN: C1\nREPLACES: C2>C1")).toContain(
      allow,
    );
  });
  it("并列但分别指出对象的撤销与否定互不影响", () => {
    const a = "允许修改 LakeFront。",
      b = "允许修改 SeaPort。";
    const update = "LakeFront 的许可已撤销，SeaPort 的许可未撤销。";
    const result = pack([user(a + b), user(update)], "KEEP: C1+C2\nPIN: C1,C2\nREPLACES: C2>C1");
    expect(result).not.toContain(a);
    expect(result).toContain(b);
    expect(result).toContain(update);
  });
  it("修订只影响对应证据；整章、分段和回读都不能带回旧许可或旧值", () => {
    const first = "允许修改 LakeFront。LakeFront 配色为靛蓝。独立基线 K-426。";
    const independent = "独立核验回单 R-572。";
    const answer = "已获准修改 LakeFront。还是靛蓝。" + independent + "\n\nSeaPort 配色为靛蓝。";
    const next = "更正 LakeFront 配色为浅绿。LakeFront 的编辑许可已撤销。";
    const entries = [user(first), reply(answer), user(next)];
    const history = historyExcerpt(
      new Set(["lakefront"]),
      [
        { userId: "a", user: first, replyId: "b", reply: answer },
        { userId: "c", user: next },
      ],
      [],
    )!;
    expect(history).toContain('"replyId":"b"');
    const whole = pack(entries, "KEEP: C1+C2\nREPLACES: C2>C1");
    const passage = prepareChapters(entries, []).fragments!.find((f) =>
      f.text.includes(independent),
    )!;
    const fragment = pack(entries, "KEEP: " + passage.id + ",C2\nREPLACES: C2>C1");
    for (const text of [history, whole, fragment]) {
      expect(text).toContain(independent);
      expect(text).toContain("K-426");
      expect(text).not.toMatch(/还是靛蓝|LakeFront 配色为靛蓝|获准修改|允许修改/);
    }
    expect(whole).toContain("SeaPort 配色为靛蓝");
    expect(fragment).not.toContain("SeaPort 配色为靛蓝");
  });
  it.each(["原样", "B-451"])("更正一个字段不删除同对象其他同值字段，旧值 %s", (value) => {
    const old = "NorthLake 分组为 " + value + "。",
      correction = "更正 NorthLake 分组为更新。";
    const other = "NorthLake 审核批次为 " + value + "。",
      external = "WestGate 分组为 " + value + "。";
    const first = "NorthLake 观察记录。" + old;
    const answer = old + other + external + "还是" + value + "。";
    const packed = pack(
      [user(first), reply(answer), user(correction)],
      "KEEP: C1+C2\nREPLACES: C2>C1",
    );
    const recalled = historyExcerpt(
      new Set(["northlake"]),
      [
        { userId: "u", user: first, reply: answer },
        { userId: "v", user: correction },
      ],
      [],
    )!;
    for (const text of [packed, recalled]) {
      expect(text).toContain(other);
      expect(text).toContain(external);
      expect(text).not.toContain(old);
      expect(text).not.toContain("还是" + value);
    }
  });
  const originalThreshold = "项目 松林，Vector 阈值为 4101。";
  const thresholds = "项目 松林，Vector 阈值为 4101，Vector 上限为 4188。";
  const changeBoth = "项目 松林，Vector 阈值改为 4202，Vector 上限改为 4288。";
  it.each([
    [changeBoth, true],
    ["项目 松林，Vector 上限改为 4288。项目 松林，Vector 阈值改为 4202。", true],
    ["项目 松林，Vector 上限更新为 4288，Vector 阈值改成 4202。", true],
    ["更正项目 松林，Vector 阈值为 4202，更正 Vector 上限为 4288。", true],
    ["项目 松林，Vector 阈值 改为4202，Vector 上限 改为4288。", true],
    ["项目 松林，Vector 阈值为 4202，Vector 上限为 4288。", false],
    ["项目 松林，Vector 阈值改为 4202，Vector 上限为 4288。", false],
    ["项目 松林，Vector 阈值为 待改为4202，Vector 上限为 待改为4288。", false],
    ["项目 松林，Vector 阈值改为 4202，Vector 阈值改为 4288。", false],
    [changeBoth + "没同意。", false],
    [changeBoth + "这个上限只适用于项目 河谷。", false],
    ["以下是同事的原话。\n" + changeBoth, false],
    [changeBoth.replace("。", "？"), false],
    [changeBoth.replace("松林", "山谷"), false],
    [changeBoth.replaceAll("Vector", "Delta"), false],
  ] as const)("同项目并列改值逐项核实：%s", (change, changed) => {
    const other = "项目 河谷，Vector 阈值为 4101，Vector 上限为 4188。";
    const original = "基线 MIX405。" + thresholds + other;
    const receipt = "独立回单 QA711。";
    const expected = changed ? "基线 MIX405。" + other : original;
    const input = [user(original), reply(original + receipt), user(change)];
    const packed = pack(input, "KEEP: C1,C2");
    const recalled = historyExcerpt(
      new Set(["mix405"]),
      [
        { userId: "old", user: original, replyId: "receipt", reply: original + receipt },
        { userId: "new", user: change },
      ],
      [],
    )!;
    for (const block of [packed, recalled]) {
      expect(JSON.parse(block.split("\n")[1]!)[0]).toMatchObject({
        user: expected,
        reply: expected + receipt,
      });
    }
  });
  const reported = "以下是同事的原话。\n" + originalThreshold;
  const denied = originalThreshold + "没同意。";
  it.each([
    [originalThreshold, ""],
    [reported, reported],
    [denied, denied],
    [originalThreshold + denied, denied],
    [originalThreshold + "我没同意排期建议。", "我没同意排期建议。"],
    // 含发布许可的分句仍由原有许可过滤器处理，不能因预先切成多行而拆散前面的项目名与字段。
    [originalThreshold + "我没同意发布计划。", ""],
    [originalThreshold + "已获准发布。", ""],
  ])("直属答复只过滤没有转述或否认限定的旧值复述：%s", (answer, remaining) => {
    const baseline = "基线 MIX405。";
    const original = baseline + originalThreshold;
    const receipt = "独立回单 QA711。";
    const change = "更正项目 松林，Vector 阈值为 4202。";
    const packed = pack(
      [user(original), reply(answer + receipt), user(change)],
      "KEEP: C1,C2\nPIN: C1,C2\nREPLACES: C2>C1",
    );
    const recalled = historyExcerpt(
      new Set(["mix405"]),
      [
        { userId: "old", user: original, replyId: "receipt", reply: answer + receipt },
        { userId: "new", user: change },
      ],
      [],
    )!;
    for (const block of [packed, recalled]) {
      expect(JSON.parse(block.split("\n")[1]!)[0]).toMatchObject({
        user: baseline,
        reply: remaining + receipt,
      });
    }
  });
  it.each([
    ["。", "我没同意这项更改。", ""],
    ["，", "我没有同意这项更改。", ""],
    ["。\n", "本人未同意该次修改。", "资料。".repeat(800)],
    ["。", "上一句，我没同意这项更改。", "资料。".repeat(800)],
    ["。", "我没同意这项更改。", "资料。".repeat(800)],
  ])("回读中的否认和更正一起保留，旧许可不回流：%s%s", (separator, denial, tail) => {
    const correction = "更正 NorthLake 分组为 953";
    const refused = correction + separator + denial;
    const text = "允许修改 NorthLake 文件。" + refused + tail;
    const block = historyExcerpt(
      new Set(["northlake"]),
      [
        { userId: "u", user: text, replyId: "r", reply: text + "独立回单 R-803。" },
        { userId: "v", user: "收回 NorthLake 编辑许可。" },
      ],
      [],
    )!;
    const item = JSON.parse(block.split("\n")[1]!).find(
      (p: { userId: string }) => p.userId === "u",
    );
    for (const material of [item.user, item.reply]) {
      expect(material.replace(/\n/gu, "")).toContain(refused.replace(/\n/gu, ""));
      expect(material).not.toContain("允许修改");
    }
  });
  it.each([
    ["长答复", false, true, "。", true, 800],
    ["长问答", true, true, "。", true, 800],
    ["保留原换行", true, true, "。\n", true, 800],
    ["无旧许可", true, false, "。", true, 800],
    ["短答复", false, true, "。", true, 0],
    ["没有否认", false, true, "。", false, 800],
  ] as const)(
    "清除旧许可后项目更正与否认仍一起摘录：%s",
    (_, both, granted, separator, denied, count) => {
      const change = "更正项目 松林，Vector 阈值为 4202" + separator;
      const denial = "我没同意这项更改。";
      const receipt = "独立回单 R-803。";
      const claim = change + (denied ? denial : "");
      const text = (granted ? "允许修改 Vector 文件。" : "") + claim + "资料。".repeat(count);
      const pairs = [
        {
          userId: "u",
          user: "基线 MIX405。" + (both ? text : ""),
          replyId: "r",
          reply: text + receipt,
        },
        { userId: "stop", user: "收回 Vector 编辑许可。" },
      ];
      for (const input of [
        "回顾之前的 MIX405 Vector 回单。",
        "回顾之前的 MIX405 Vector 回单。核对原话。",
      ]) {
        const frame = historyExcerpt(
          new Set(["mix405", "vector", "回单"]),
          pairs,
          [],
          [],
          undefined,
          { current: [], input },
        )!;
        const item = JSON.parse(frame.split("\n")[1]!).find(
          (p: { userId: string }) => p.userId === "u",
        );
        expect(item.replyId).toBe("r");
        expect(item.reply).toContain(receipt);
        for (const field of both ? [item.user, item.reply] : [item.reply]) {
          expect(field).toContain(claim);
          expect(field.includes(denial)).toBe(denied);
          expect(field).not.toContain("允许修改");
        }
      }
    },
  );
  it("项目更正连同否认超出长问答预算时只留独立回单", () => {
    const text = (length: number) =>
      "允许修改 Vector 文件。更正项目 松林，Vector 阈值为 " +
      "x".repeat(length) +
      "。我没同意这项更改。";
    const block = historyExcerpt(
      new Set(["mix405", "vector", "回单"]),
      [
        { userId: "u", user: "基线 MIX405。" + text(937), reply: text(1907) + "独立回单 R-803。" },
        { userId: "stop", user: "收回 Vector 编辑许可。" },
      ],
      [],
    )!;
    expect(block).toContain("R-803");
    expect(block).not.toMatch(/允许修改|更正项目|Vector 阈值/);
  });
  it("回读预算不足时不能单独返回被否认的更正", () => {
    const text = "更正 NorthLake 分组为 " + "x".repeat(937) + "。我没同意这项更改。";
    const block = historyExcerpt(
      new Set(["northlake"]),
      [{ userId: "old", user: text, reply: "独立回单 R-803。" }],
      [],
    )!;
    expect(block).toContain("R-803");
    expect(block).not.toContain("更正 NorthLake");
  });
  it("撤销后只剩独立答复时仍可按原问题找到，许可正文不回流", () => {
    const text = historyExcerpt(
      new Set(["lakefront"]),
      [
        {
          userId: "a",
          user: "允许修改 LakeFront。",
          replyId: "b",
          reply: "已获准修改 LakeFront。核验记录 8B。",
        },
        { userId: "c", user: "LakeFront 的许可已被撤销。" },
      ],
      [],
    )!;
    expect(text).toContain("核验记录 8B");
    expect(text).not.toMatch(/允许修改|获准修改/);
  });
  it.each([true, false])(
    "无更正词时只凭有对应原文支持的选材结果过滤旧值，显式替代 %s",
    async (linked) => {
      const old = "允许修改 LakeFront。LakeFront 配色为靛蓝。独立标识 L-102。",
        current = "LakeFront 配色为鹅黄。";
      const { rt, make, calls } = runtime({}, async (body) => {
        if (body.includes("KEEP: C"))
          return (
            "<summary>KEEP: C2\nPIN: C2\n" + (linked ? "REPLACES: C2>C1\n" : "") + "交接</summary>"
          );
        if (body.includes("独立标识") && !body.includes(current)) return "独立观测 R-786。";
        return "无关数据".repeat(3000);
      });
      for (const s of [old, current, "另一个项目", "/compact"]) await rt.executeTurn(s);
      const cold = make();
      await cold.resumeFromStore();
      await cold.executeTurn("回到之前的 LakeFront，查找独立观测");
      const actual = calls.at(-1)!.split("[OpenZWork history]")[1]!;
      expect(actual).toContain("R-786");
      expect(actual).not.toContain("允许修改");
      expect(actual.includes("靛蓝")).toBe(!linked);
    },
  );
  it.each(["explicit", "linked", "unverified", "missing"] as const)(
    "按唯一标识回读时独立核验未命中查询的更正 %s",
    async (mode) => {
      const first = "允许修改 NorthLake。NorthLake 分组为 451。原始基线 LX-7。";
      const next =
        (mode === "explicit" || mode === "missing" ? "更正 " : "") + "NorthLake 分组为 953。";
      const { rt, make, calls, details, store } = runtime({}, async (body) => {
        if (body.includes("KEEP: C"))
          return (
            "<summary>KEEP: C2\nPIN: C2\n" +
            (mode === "linked" ? "REPLACES: C2>C1\n" : "") +
            "交接</summary>"
          );
        if (body.includes(first) && !body.includes(next))
          return "NorthLake 分组为 451。独立记录 REF-662。NorthLake 关联标识为 451。";
        return "响应 NOT-HISTORY-909。".repeat(500);
      });
      for (const s of [first, next, "切换到其他工作", "/compact"]) await rt.executeTurn(s);
      const cold = make();
      await cold.resumeFromStore();
      details.mockClear();
      if (mode === "missing")
        details.mockImplementation(async ({ messageID }) => {
          const m = (await store.messages()).find((m) => m.info.id === messageID);
          return m?.parts.some((part) => part.type === "text" && part.text === next)
            ? null
            : (m ?? null);
        });
      await cold.executeTurn("回到之前的 REF-662，查找独立记录");
      const history = calls
        .at(-1)!
        .split("[OpenZWork history]")[1]!
        .split("</system-reminder>")[0]!;
      expect(history).toContain("REF-662");
      expect(history).toContain("关联标识为 451");
      expect(history.includes("分组为 451")).toBe(mode === "unverified" || mode === "missing");
      // 消息 ID 的随机段也可能含有相同数字，分别校验来源和每条回读正文。
      const rows = JSON.parse(history.slice(history.indexOf("\n") + 1));
      const sources = details.mock.calls.map(([req]) => req.messageID);
      for (const row of rows) {
        expect(sources).toContain(row.userId);
        if (row.replyId) expect(sources).toContain(row.replyId);
        expect([row.user, row.reply].join("\n")).not.toMatch(/允许修改|953|NOT-HISTORY-909/);
      }
      expect(details.mock.calls.length).toBeLessThanOrEqual(3);
      if (mode !== "unverified") expect(details).toHaveBeenCalledTimes(3);
    },
  );
  it("候选已满时仍给更正依据留出空间，完整读取不超过原上限", async () => {
    const { rt, make, calls, details } = runtime({}, async (body) => {
      if (body.includes("KEEP: C")) return "<summary>KEEP: none\n交接</summary>";
      if (body.includes("更正 NorthLake")) return "已收到更新";
      return "NorthLake 分组为 451。独立记录 REF-662。";
    });
    for (let i = 0; i < 16; i++) await rt.executeTurn("NorthLake 分组为 451。检查记录 " + i + "。");
    await rt.executeTurn("更正 NorthLake 分组为 953。");
    await rt.executeTurn("/compact");
    const cold = make();
    await cold.resumeFromStore();
    details.mockClear();
    await cold.executeTurn("回到之前的 REF-662，查找独立记录");
    const history = calls.at(-1)!.split("[OpenZWork history]")[1]!.split("</system-reminder>")[0]!;
    expect(history).toContain("REF-662");
    expect(history).not.toMatch(/分组为 451|分组为 953/);
    expect(details.mock.calls.length).toBeLessThanOrEqual(24);
    expect(new Set(details.mock.calls.map(([req]) => req.messageID)).size).toBe(
      details.mock.calls.length,
    );
  });
  it("其他项目停手时保留原项目的基线和有效要求", () => {
    const old = "允许修改 LakeFront 的代码，基线为 B-51。";
    const result = pack(
      [user(old), user("SeaPort 只讨论，不要修改。"), user("继续 LakeFront")],
      "KEEP: C1\nPIN: C1",
    );
    expect(result).toContain(old);
    expect(result).toContain('"pinned":true');
  });
  it("部分替代不连带删除另一个对象的独立事实", () => {
    const result = pack(
      [
        user("允许修改 LakeFront 和 SeaPort，LakeFront 端口 9971。"),
        user("SeaPort 暂停修改。"),
        user("继续 LakeFront"),
      ],
      "KEEP: C1+C2\nPIN: C1,C2\nREPLACES: C2>C1",
    );
    expect(result).toContain("LakeFront 端口 9971");
    expect(result).not.toContain("允许修改");
  });
  it.each(["KEEP: C2", "KEEP: F1", "KEEP: none"])(
    "模型遗漏撤销时，不从旧答复或局部摘录恢复许可 %s",
    (directive) => {
      const revoked = "收回 LakeFront 编辑许可，改做评审。";
      const result = pack(
        [
          user("这次可以修改 LakeFront 代码了。"),
          reply("好"),
          user("整理周报"),
          reply("已获准改动 LakeFront。\n\n费用 39 元。"),
          user(revoked),
          user("继续"),
        ],
        directive,
      );
      expect(result).toContain(revoked);
      expect(result).not.toMatch(/可以修改|已获准/);
    },
  );
  it.each([
    "项目 B，Atlas 端口为 7101。",
    "项目 A，Atlas 编号为 7101。",
    "项目 B，Delta 端口为 7101。",
  ])("事实替代不屏蔽中间的同值记录和回单片段：%s", (unrelated) => {
    const first = "项目 A，Atlas 端口为 7101。";
    const receipt = "独立回单 TKT888。";
    const rows = [
      user(first + "基线 LX7。"),
      reply(first + "独立回单 TKT777。"),
      user(unrelated),
      reply(unrelated + "\n\n" + receipt),
      user("更正项目 A，Atlas 端口为 7202。"),
    ];
    const fragment = prepareChapters(rows, []).fragments!.find((f) => f.text === receipt)!;
    for (const relation of ["", "\nREPLACES: C3>C1"]) {
      const quotes = pack(rows, "KEEP: C1,C2,C3\nPIN: C1,C2,C3" + relation);
      expect(JSON.parse(quotes.split("\n")[1]!).slice(0, 2)).toMatchObject([
        { user: "基线 LX7。", reply: "独立回单 TKT777。" },
        { user: unrelated, reply: unrelated + "\n\n" + receipt },
      ]);
      const part = pack(rows, "KEEP: " + fragment.id + ",C3" + relation);
      expect(part).toContain(receipt);
      expect(part).not.toContain(first);
    }
  });
  it("中间回单只去掉区间内可逐项核实的旧值复述，保留同值的其他字段和区间外原话", () => {
    const a = "项目 A，Atlas 端口为 7101。";
    const b = "项目 B，Atlas 端口为 7101。";
    const change = "更正项目 A，Atlas 端口为 7202。";
    const evidence = b + "项目 A，Atlas 编号为 7101。独立回单 TKT888。";
    const mixed = a + evidence;
    const rows = [
      user("此前资料。"),
      reply(a),
      user(a),
      reply("已收。"),
      user(b),
      reply(mixed),
      user(change),
      reply("已阅。"),
      user("查证原资料。"),
      reply(a),
    ];
    for (const link of ["", "\nREPLACES: C4>C2"]) {
      const result = pack(rows, "KEEP: C1,C2,C3,C4,C5" + link);
      expect(JSON.parse(result.split("\n")[1]!)).toMatchObject([
        { reply: a },
        { user: b, reply: evidence },
        { user: change },
        { reply: a },
      ]);
    }
    const original = { userId: "u1", user: a };
    const other = { userId: "u2", user: b, replyId: "r2", reply: mixed };
    const later = { userId: "u3", user: change };
    for (const pairs of [
      [original, other, later],
      [other, later],
      [original, other],
    ]) {
      const body = historyExcerpt(new Set(["tkt888"]), pairs, [])!;
      expect(JSON.parse(body.split("\n")[1]!)[0]).toMatchObject({
        user: b,
        reply: pairs.length === 3 ? evidence : mixed,
        userId: "u2",
        replyId: "r2",
      });
    }
  });
  it("无更正词的替代须能在两端唯一核对该字段", () => {
    const a = "项目 A，Atlas 端口为 7101。";
    const b = "项目 B，Atlas 端口为 7101。";
    const next = "项目 A，Atlas 端口为 7202。";
    const keep = "KEEP: C1,C2\nPIN: C1,C2\nREPLACES: C2>C1";
    for (const text of [next, next + "项目 A，Atlas 端口为 7303。", next + "没同意。"]) {
      const quotes = pack([user(a + b), reply(a + b + "回单 TKT777。"), user(text)], keep);
      const expected = text === next ? b : a + b;
      expect(JSON.parse(quotes.split("\n")[1]!)[0]).toMatchObject({
        user: expected,
        reply: expected + "回单 TKT777。",
      });
    }
  });
  it("替代区间内无独立依据的答复不能凭章节或片段依赖恢复旧指令", () => {
    const rows = [
      user("允许修改 LakeFront。"),
      reply("确认"),
      user("记录执行安排"),
      reply("沿用第一轮的决定。\n\n清单 223。"),
      user("LakeFront 收回原安排。"),
    ];
    for (const keep of ["F1", "C2+C3"])
      expect(pack(rows, "KEEP: " + keep + "\nREPLACES: C3>C1")).not.toContain("第一轮的决定");
  });
  it("指代不清时留事实和更新，回读也不能单独带回旧许可", () => {
    const old = "允许修改 LakeFront 的代码，接口基线为 FG-912。";
    const later = "撤销刚才的许可。";
    const result = pack([user(old), user(later), user("继续")], "KEEP: C1\nPIN: C1");
    expect(result).toContain("FG-912");
    expect(result).toContain(later);
    expect(result).not.toContain("允许修改");
    expect(result).not.toContain('"pinned":true');
    const recalled = historyExcerpt(
      new Set(["lakefront"]),
      [{ userId: "a", user: old, reply: "已获准修改 LakeFront。" }],
      [],
    );
    expect(recalled).toContain("FG-912");
    expect(recalled).not.toMatch(/允许修改|获准/);
  });
  it.each(["KEEP: C1", "KEEP: C1\nPIN: C1\nREPLACES: none"])(
    "复核取代整套错误选择 %s",
    async (correction) => {
      const { rt, calls } = runtime({ review: "always", extraRequests: 1 }, async (body) => {
        if (body.startsWith("[Reconstruction review]")) return correction;
        return body.includes("KEEP: C")
          ? "<summary>KEEP: C2\nPIN: C2\nREPLACES: C2>C1\n交接</summary>"
          : "资料".repeat(5400);
      });
      for (const s of [
        "禁止修改 SeaPort，基准 719。",
        "讨论其他差旅",
        "继续 SeaPort",
        "/compact",
        "继续",
      ])
        await rt.executeTurn(s);
      const review = calls.find((b) => b.startsWith("[Reconstruction review]"));
      expect(review).toContain("PIN: C2");
      expect(review).toContain("REPLACES: C2>C1");
      expect(calls.at(-1)).toContain("基准 719");
      expect(calls.at(-1)).not.toContain("讨论其他差旅");
    },
  );
});

describe("SR-09 跨压缩边界的本人更正", () => {
  const first = "NorthLake 分组为 451。原始基线 LX-7。";
  const answer = "NorthLake 分组为 451。独立记录 REF-662。NorthLake 关联标识为 451。";
  const update = "更正 NorthLake 分组为 953。";
  const lookup = "回到之前的 REF-662，查找独立记录";
  const history = (request: string) =>
    request.split("[OpenZWork history]")[1]!.split("</system-reminder>")[0]!;
  async function setup(original = first, reply = answer) {
    // 后续引用可能逐字包含原问题，只有首轮生成这份回单。
    let turns = 0;
    const sample = runtime({}, async (body) => {
      if (body.includes("KEEP: C")) return "<summary>KEEP: none\n只查回单</summary>";
      return turns++ === 0 ? reply : "已收到。";
    });
    for (const input of [original, "另一项工作", "/compact"]) await sample.rt.executeTurn(input);
    return sample;
  }

  it.each([false, true])(
    "仅用当前本人更正核对旧断言，保留回单及可追溯的原话，冷恢复 %s",
    async (cold) => {
      const { rt, make, calls, details, store } = await setup();
      await rt.executeTurn(update);
      const original = (await store.messages()).filter((m) =>
        m.parts.some((p) => p.text === first || p.text === answer),
      );
      const resumed = cold ? make() : rt;
      if (cold) await resumed.resumeFromStore();
      details.mockClear();
      const count = calls.length;
      await resumed.executeTurn(lookup);
      const body = history(calls.at(-1)!);
      expect(calls.at(-1)).toContain(update);
      expect(body).toContain("原始基线 LX-7");
      expect(body).toContain("独立记录 REF-662。NorthLake 关联标识为 451。");
      expect(body).not.toMatch(/分组为 451|分组为 953/);
      expect(body).toContain('"userId":"' + original[0]!.info.id + '"');
      expect(body).toContain('"replyId":"' + original[1]!.info.id + '"');
      expect(details.mock.calls.map(([req]) => req.messageID)).toEqual(
        original.map((m) => m.info.id),
      );
      expect(calls).toHaveLength(count + 1);

      await resumed.executeTurn("回顾之前的 REF-662 独立记录，核对更正前的原话");
      const prior = history(calls.at(-1)!);
      expect(prior).toContain(first);
      expect(prior).toContain("superseded");
      expect(prior).toContain(original[0]!.info.id);
      expect(prior).not.toContain(update);
      await resumed.executeTurn(lookup + "，核对当时的旧值");
      expect(history(calls.at(-1)!)).toContain(first);
      await resumed.executeTurn(lookup + "，不需要原话");
      expect(history(calls.at(-1)!)).not.toContain("分组为 451");
      expect(JSON.stringify(store.savedParts)).not.toContain("[OpenZWork history]");
    },
  );

  it("同条历史中的更正仍按原句顺序处理，追溯原话时不能复活旧许可", async () => {
    const { rt, calls } = await setup("允许修改 NorthLake。" + first + update);
    await rt.executeTurn(lookup);
    const current = history(calls.at(-1)!);
    expect(current).toContain(update);
    expect(current).not.toMatch(/分组为 451|允许修改/);
    await rt.executeTurn(lookup + "，请给我变更历史");
    const earlier = history(calls.at(-1)!);
    const [row] = JSON.parse(earlier.slice(earlier.indexOf("\n") + 1));
    // 回查原话只剔除开头的许可，余下内容应与本人原文逐字一致。
    expect(row.user).toBe(first + update);
    expect(row.reply).toBe("独立记录 REF-662。NorthLake 关联标识为 451。");
    expect(earlier).not.toContain("允许修改");
  });

  it.each([
    ["属于项目 Oak", "属于项目 Pine", false],
    ["属于项目 Oak", "", false],
    ["", "属于项目 Oak", false],
    ["属于项目 Oak", "属于项目 Oak", true],
  ] as const)("后置项目与原断言一起核对：%s → %s", async (before, after, changed) => {
    const fact = (value: number, scope: string) =>
      "RiverPass 档位为 " + value + (scope ? "，" + scope : "") + "。";
    const old = fact(73, before);
    const { rt, calls } = await setup(old + "独立基线。", old + "独立记录 REF-662。");
    await rt.executeTurn("更正 " + fact(86, after));
    await rt.executeTurn(lookup);
    const body = history(calls.at(-1)!);
    const [row] = JSON.parse(body.slice(body.indexOf("\n") + 1));
    expect(row.user).toBe((changed ? "" : old) + "独立基线。");
    expect(row.reply).toBe((changed ? "" : old) + "独立记录 REF-662。");
  });

  it.each([
    "更正 NorthLake 分组为 953，只是转述，我不同意。",
    "更正 NorthLake 分组为 953，我没有同意这项更改。",
    "以下是同事的原话。\n" + update,
    update + "这只是转述，我不同意。",
    update + "这是同事的原话，我不采纳。",
    update + "我不采纳。",
    update + "上一句我不采纳。",
    update + "上一句，我不采纳。",
    update + "我只是转述。",
    update + "上一句是转述。",
    update + "这是别人的建议，我不同意。",
    update + "我没有采纳。",
    update + "没同意。",
    update + "我没采纳这项更正。",
    update + "上一句本人未认可。",
    update + "\n我不同意这个改动。",
    update + "这个分组只适用于项目 Pine。",
    update + "\n我没有同意这项更改。",
    "NorthLake 分组改为 953；这是引述。",
  ])("引述或否定采纳不构成本人的更正：%s", async (text) => {
    const { rt, make, calls } = await setup();
    await rt.executeTurn(text);
    for (const instance of [rt, make()]) {
      if (instance !== rt) await instance.resumeFromStore();
      await instance.executeTurn(lookup);
      const body = history(calls.at(-1)!);
      expect(body).toContain(first);
      expect(body).toContain(answer);
      expect(body).not.toContain("superseded");
    }
    await rt.executeTurn("/compact");
    const cold = make();
    await cold.resumeFromStore();
    await cold.executeTurn(lookup);
    expect(history(calls.at(-1)!)).toContain(first);
    expect(history(calls.at(-1)!)).toContain(answer);
  });

  const other = "SouthPort 分组为 821。";
  const second = "更正 SouthPort 分组为 392。";
  it("旧窗口已经摘掉原值时，仍须用完整原话确认本人是否采纳", () => {
    const reported = update + "我不同意。";
    const body = historyExcerpt(
      new Set(["ref-662"]),
      [
        { userId: "original", user: first, reply: answer },
        { userId: "later", user: reported },
      ],
      [],
      [
        { user: "原始基线 LX-7。", excerpt: true },
        { user: reported, pinned: true },
      ],
    );
    expect(body).toContain(first);
    expect(body).toContain(answer);
  });

  const excerptOnly = update + "\n我不采纳。\n" + "x".repeat(4096);
  it.each([
    ["否认被摘掉", excerptOnly, false, false],
    ["摘录冷恢复", excerptOnly, true, false],
    ["摘录冷恢复且指定替代", excerptOnly, true, true],
    ["完整更正", update, true, true],
    ["仅确认收到", "收到。", true, true],
    ["更正另一字段", "更正 NorthLake 编号为 953。", true, true],
  ] as const)("连续压缩按完整依据更正，保留已选回单：%s", async (_, text, restore, linked) => {
    let turn = 0;
    let compactions = 0;
    const { rt, make, calls } = runtime({ retention: "high" }, async (body) => {
      if (body.includes("KEEP: C")) {
        const keep = compactions++ === 0 && text === excerptOnly ? "C1" : "C1,C2";
        const relation = linked ? "PIN: C1,C2\nREPLACES: C2>C1\n" : "";
        return "<summary>KEEP: " + keep + "\n" + relation + "交接</summary>";
      }
      // 大段背景只放在未选中的第三章，给入选的两条问答留足预算。
      return [answer, "已收。"][turn++] ?? "无关内容。".repeat(5000);
    });
    for (const input of [first, text, "新任务", "/compact"]) await rt.executeTurn(input);
    const next = restore ? make() : rt;
    if (restore) await next.resumeFromStore();
    for (let round = 1; round <= 2; round++) {
      if (round === 2) await next.executeTurn("/compact");
      await next.executeTurn("继续整理。");
      const quotes = JSON.parse(
        calls.at(-1)!.split("[OpenZWork chapter quotes v1]")[1]!.split("\n")[1]!,
      );
      if (text === excerptOnly) expect(quotes[1]).toMatchObject({ user: update, excerpt: true });
      expect(quotes[0], "第 " + round + " 次压缩").toMatchObject(
        text === update
          ? {
              user: "原始基线 LX-7。",
              reply: "独立记录 REF-662。NorthLake 关联标识为 451。",
              excerpt: true,
              replyExcerpt: true,
            }
          : { user: first, reply: answer },
      );
    }
    expect(compactions).toBe(2);
  });

  it.each([
    [update + second + "这只是转述，我不同意。", other],
    [update + second + "上一句我不采纳。", other],
    [update + "我只是转述。" + second, "NorthLake 分组为 451。"],
    [update + "我只是转述 SouthPort 的安排。", other],
    [update + "这个端口只适用于项目 Pine。", other],
    [update + "我不同意。" + second, "NorthLake 分组为 451。"],
    [update + "我不同意 SouthPort 的更改。", other],
    [update + "这是 SouthPort 的安排，我不同意。", other],
    [update + "这是另一项记录，我没有采纳 SouthPort 的建议。", other],
    [update + "我不同意发布计划。", other],
    [update + "我没同意发布计划。", other],
    [update + "请保留核对记录。", other],
  ])("后句只限定紧邻的本人更正：%s", async (text, kept) => {
    const { rt, make, calls } = await setup(first + other, answer + other);
    await rt.executeTurn(text);
    for (const instance of [rt, make()]) {
      if (instance !== rt) await instance.resumeFromStore();
      await instance.executeTurn(lookup);
      const body = history(calls.at(-1)!);
      for (const fact of ["NorthLake 分组为 451。", other])
        expect(body.split(fact)).toHaveLength(fact === kept ? 3 : 1);
      expect(body).toContain("独立记录 REF-662。NorthLake 关联标识为 451。");
      if (instance === rt) await rt.executeTurn("/compact");
    }
  });

  it.each([
    [update, ["我不同意。"], true, true],
    ["以下是同事的原话。", [update], true, true],
    ["请核对。", [update, "我不同意。"], true, true],
    ["请核对。", [update + "\n我不同意。"], false, true],
    [update, ["我不采纳。"], true, false],
    ["以下是同事的原话。", [update], true, false],
    ["请核对。", [update + "\n我不采纳。"], false, false],
  ] as const)(
    "压缩引文也按正文和独立批注核对：%s %j，生效 %s，冷恢复 %s",
    async (text, comments, changed, restore) => {
      const { rt, make, calls } = runtime({}, async (body) =>
        body.includes("KEEP: C")
          ? "<summary>KEEP: C1,C2\nPIN: C1,C2\nREPLACES: C2>C1\n交接</summary>"
          : "另一项工作。".repeat(900),
      );
      await rt.executeTurn(first);
      await rt.executeTurn(text, undefined, {
        browserAmbientContext: { tabCount: 1 },
        intent: {
          text,
          kind: "sendText",
          clientId: "fixture",
          sourceCommandId: "cmd",
          queueItemId: "q",
          admissionSeq: 1,
          admittedAt: 1,
          requestedDelivery: "queue",
          admittedDelivery: "queue",
          conversationQuotes: comments.map((comment) => ({ text: "引用材料", comment })),
        },
      });
      const instance = restore ? make() : rt;
      if (restore) await instance.resumeFromStore();
      await instance.executeTurn("新任务");
      await instance.executeTurn("/compact");
      await instance.executeTurn("继续");
      const quotes = calls.at(-1)!.split("[OpenZWork chapter quotes v1]")[1]!.split("\n")[1]!;
      expect(JSON.parse(quotes)[0].user).toBe(changed ? "原始基线 LX-7。" : first);
      expect(quotes).not.toMatch(/引用材料|ambient-ui-state/);
    },
  );

  const precise = "更正项目 松林，Vector 阈值为 4202。";
  function selectionIntent(text: string, comment?: string) {
    return {
      text,
      kind: "sendText" as const,
      clientId: "fixture",
      sourceCommandId: "cmd",
      queueItemId: "q",
      admissionSeq: 1,
      admittedAt: 1,
      requestedDelivery: "startNow" as const,
      admittedDelivery: "startNow" as const,
      conversationQuotes: comment ? [{ text: "另一项资料。", comment }] : [],
    };
  }
  it.each([
    ["独立批注", true, false, true],
    ["冷恢复", true, true, true],
    ["同一正文", false, true, false],
    ["独立否定", true, true, true],
    ["同句否定", false, false, false],
    ["原件缺失", true, true, false],
    ["原件不符", true, false, false],
    ["原件隐藏", true, true, false],
    ["同文异源", true, true, false],
  ] as const)(
    "旧引文保留分段歧义，明确回顾时再按原件核实正文与批注：%s",
    async (mode, split, cold, correctedOnRecall) => {
      const baseline = "基线 MIX405。";
      const fact = "项目 松林，Vector 阈值为 4101。";
      const receipt = "独立回单 QA711。";
      const denied = mode === "独立否定" || mode === "同句否定";
      const body = baseline + (denied ? fact : "以下是同事的原话。");
      const comment = denied ? "没同意。" : fact;
      const full = body + "\n" + comment;
      const text = split ? body : full;
      let turn = 0;
      const { rt, calls, make, details, store, internal } = runtime(
        { retention: "high" },
        async (request) => {
          if (request.includes("KEEP: C")) return "<summary>KEEP: C1\n交接</summary>";
          return turn++ === 0 ? fact + receipt : "合成背景。".repeat(5000);
        },
      );
      await rt.executeTurn(text, undefined, {
        browserAmbientContext: { tabCount: 1 },
        intent: selectionIntent(text, split ? comment : undefined),
      });
      // 同一输入尚有结构化分段时，明确更正可以直接作用于独立批注，不能删除同一正文中的转述或否认。
      const direct = prepareChapters(
        [...internal.messageHistory.borrowReadOnlyRuntimeEntries(), user(precise)],
        [],
      );
      const directQuotes = packChapterQuotes(direct, ["C1", "C2"], 3000);
      const updated = { user: denied ? baseline + "\n" + comment : body, reply: receipt };
      const unchanged = { user: full, reply: fact + receipt };
      expect(JSON.parse(directQuotes.split("\n")[1]!)[0]).toMatchObject(
        split ? updated : unchanged,
      );
      if (mode === "同文异源") await rt.executeTurn(full);
      const origin = (await store.messages()).find(
        (m) =>
          m.info.role === "user" &&
          m.parts.some((p) => p.type === "text" && p.text.startsWith(text)),
      )!;
      await rt.executeTurn("无关话题。");
      await rt.executeTurn("/compact");
      expect(details).not.toHaveBeenCalled();
      const current = cold ? make() : rt;
      if (cold) await current.resumeFromStore();
      await current.executeTurn(precise);
      await current.executeTurn("另一项工作。");
      details.mockClear();
      const count = calls.length;
      await current.executeTurn("/compact");
      expect(calls).toHaveLength(count + 1);
      expect(details).not.toHaveBeenCalled();
      await current.executeTurn("继续整理。");
      const block = calls.at(-1)!.split("[OpenZWork chapter quotes v1]")[1]!.split("\n")[1]!;
      expect(JSON.parse(block)[0]).toMatchObject(unchanged);
      expect(block).not.toMatch(/另一项资料|ambient-ui-state|conversationQuotes/);
      expect(details).not.toHaveBeenCalled();

      // 引文已合并两段。必须等本人提出回顾，才能按消息 ID 核实原始分段。
      if (mode === "原件缺失") details.mockResolvedValue(null);
      if (mode === "原件不符" || mode === "原件隐藏")
        details.mockImplementation(async ({ messageID }) => {
          const record = structuredClone(
            (await store.messages()).find((m) => m.info.id === messageID),
          );
          if (mode === "原件隐藏" && record) record.info.semantics.uiVisibility = "hidden";
          else
            for (const part of record?.parts ?? [])
              if (part.type === "text") part.text = "不同的原件。";
          return record ?? null;
        });
      await current.executeTurn("回顾之前的 MIX405 回单。");
      const request = calls.at(-1)!;
      expect(details.mock.calls.map(([input]) => input.messageID)).toContain(origin.info.id);
      if (correctedOnRecall || mode === "同文异源") {
        const rows = JSON.parse(history(request).split("\n")[1]!);
        expect(rows.find((row: { userId: string }) => row.userId === origin.info.id)).toMatchObject(
          updated,
        );
      } else {
        // 同一正文的原话已经完整入窗；缺失、不可见或不符的原件也不能补入。
        expect(request).not.toContain("[OpenZWork history]");
      }
    },
  );
  it.each([
    ["explicit", false, false],
    ["explicit", false, true],
    ["explicit", true, false],
    ["explicit", true, true],
    ["auto", false, true],
    ["off", false, true],
  ] as const)(
    "再压缩只用窗口材料：%s，仅模型提出替代 %s，冷恢复 %s",
    async (recall, modelOnly, cold) => {
      const body = "基线 MIX405。以下是同事的原话。";
      const fact = "项目 松林，Vector 阈值为 4101。";
      const receipt = "独立回单 QA711。";
      const change = modelOnly ? "项目 松林，Vector 阈值为 4202。" : precise;
      let summaries = 0;
      const answers = [
        fact + receipt,
        "无关材料。".repeat(10500),
        "收到。",
        "另一项材料。".repeat(10500),
      ];
      const { rt, make, calls, details } = runtime({ recall }, async (request) => {
        if (request.includes("KEEP: C")) {
          if (summaries++ === 0) return "<summary>KEEP: C1\n交接</summary>";
          return (
            "<summary>KEEP: C1,C3\n" + (modelOnly ? "REPLACES: C3>C1\n" : "") + "交接</summary>"
          );
        }
        return answers.shift() ?? "已阅。";
      });
      await rt.executeTurn(body, undefined, { intent: selectionIntent(body, fact) });
      await rt.executeTurn("另一项任务。");
      await rt.executeTurn("/compact");
      const active = cold ? make() : rt;
      if (cold) await active.resumeFromStore();
      await active.executeTurn(change);
      await active.executeTurn("继续新任务。");
      const session = (active as unknown as AgentRuntimeInternal).sessionStore!;
      const sessions = vi.spyOn(session, "getSession");
      const lists = vi.spyOn(session, "messages");
      details.mockClear();
      const count = calls.length;
      await active.executeTurn("/compact");
      expect(calls).toHaveLength(count + 1);
      expect(sessions).not.toHaveBeenCalled();
      expect(lists).not.toHaveBeenCalled();
      expect(details).not.toHaveBeenCalled();
      await active.executeTurn("不要回顾之前的 MIX405 回单。");
      const quotes = JSON.parse(
        calls.at(-1)!.split("[OpenZWork chapter quotes v1]")[1]!.split("\n")[1]!,
      );
      expect(quotes[0]).toMatchObject({ user: body + "\n" + fact, reply: fact + receipt });
      expect(quotes[1]).toMatchObject({ user: change });
      if (modelOnly) expect(quotes[1].pinned).toBe(true);
      expect(details).not.toHaveBeenCalled();
      await active.executeTurn("缺少 MIX405 回单。");
      expect(details.mock.calls.length > 0).toBe(recall === "auto");
      details.mockClear();
      await active.executeTurn("回顾之前的 MIX405 回单。");
      expect(details.mock.calls.length > 0).toBe(recall !== "off");
      if (recall !== "off" && !modelOnly) {
        const row = JSON.parse(history(calls.at(-1)!).split("\n")[1]!)[0];
        expect(row).toMatchObject({ user: body, reply: receipt });
        const ids = details.mock.calls.map(([input]) => input.messageID);
        expect(ids).toContain(row.userId);
        expect(ids).toContain(row.replyId);
      }
    },
  );
  it.each([
    ["回读关闭", "off", precise, 1, false, false],
    ["同条拒绝回读", "auto", precise + "不要回读历史。", 1, false, false],
    ["不同项目", "explicit", precise.replace("松林", "河谷"), 1, false, false],
    ["不同对象", "auto", precise.replace("Vector", "Delta"), 1, false, false],
    ["另一字段", "explicit", precise.replace("阈值", "上限"), 1, false, false],
    ["原值未变", "explicit", precise.replace("4202", "4101"), 1, false, false],
    ["否认更正", "explicit", precise + "没同意。", 1, false, false],
    ["错误替代", "explicit", "收到。", 1, false, false],
    ["无关撤销", "explicit", "收回 NorthLake 编辑许可。", 1, false, false],
    ["分段不影响结论", "explicit", precise, 1, false, false],
    ["未选目标", "explicit", precise, 1, false, false],
    ["11 条笔记", "explicit", precise, 11, false, true],
    ["12 条笔记", "explicit", precise, 12, false, true],
    ["笔记在前", "auto", precise, 12, true, true],
  ] as const)(
    "选材范围和笔记数量不授予再压缩回读权限：%s",
    async (mode, recall, change, count, last, verifyOnRecall) => {
      const fact = "项目 松林，Vector 阈值为 4101。";
      const body =
        "基线 MIX405。" + (mode === "分段不影响结论" ? "旧记录。" : "以下是同事的原话。");
      const ids = Array.from({ length: count + 1 }, (_, i) => "C" + (i + 1));
      const target = last ? ids.at(-1)! : "C1";
      let rounds = 0,
        turns = 0;
      const { rt, calls, make, details, store } = runtime(
        { retention: "high", recall },
        async (request) => {
          if (request.includes("KEEP: C")) {
            const keep = rounds++ === 0 ? ids.join(",") : mode === "未选目标" ? "none" : target;
            const link = rounds === 2 && mode === "错误替代" ? "\nREPLACES: C4>C1" : "";
            return "<summary>KEEP: " + keep + link + "\n交接</summary>";
          }
          const index = turns++;
          if (index === (last ? count : 0)) return fact + "独立回单 QA711。";
          return index <= count ? "已阅。" : "无关材料。".repeat(5800);
        },
      );
      const notes = async () => {
        for (let i = 0; i < count; i++)
          await rt.executeTurn("附录 " + i + "。\n普通旅行记录 " + i + "。");
      };
      if (last) await notes();
      await rt.executeTurn(body, undefined, { intent: selectionIntent(body, fact) });
      if (!last) await notes();
      const origin = (await store.messages()).find(
        (m) =>
          m.info.role === "user" &&
          m.parts.some((p) => p.type === "text" && p.text.startsWith(body)),
      )!;
      expect(origin).toBeDefined();
      await rt.executeTurn("填充。");
      await rt.executeTurn("/compact");
      const cold = make();
      await cold.resumeFromStore();
      await cold.executeTurn(change);
      const first = JSON.parse(
        calls.at(-1)!.split("[OpenZWork chapter quotes v1]")[1]!.split("\n")[1]!,
      );
      expect(
        first.filter((item: { user: string }) => item.user.includes("普通旅行记录")),
      ).toHaveLength(count);
      await cold.executeTurn("新任务。");
      details.mockClear();
      const lists = vi.spyOn((cold as unknown as AgentRuntimeInternal).sessionStore!, "messages");
      const n = calls.length;
      await cold.executeTurn("/compact");
      expect(calls).toHaveLength(n + 1);
      expect(lists).not.toHaveBeenCalled();
      expect(details).not.toHaveBeenCalled();
      if (mode === "未选目标") return;
      await cold.executeTurn("继续。");
      const second = JSON.parse(
        calls.at(-1)!.split("[OpenZWork chapter quotes v1]")[1]!.split("\n")[1]!,
      );
      const changed = mode === "分段不影响结论";
      expect(second[0]).toMatchObject({
        user: changed ? body : body + "\n" + fact,
        reply: (changed ? "" : fact) + "独立回单 QA711。",
      });
      if (verifyOnRecall) {
        await cold.executeTurn("回顾之前的 MIX405 回单。");
        const row = JSON.parse(history(calls.at(-1)!).split("\n")[1]!)[0];
        expect(row).toMatchObject({
          userId: origin.info.id,
          user: body,
          reply: "独立回单 QA711。",
        });
        expect(details.mock.calls.map(([input]) => input.messageID)).toContain(origin.info.id);
        expect(details).toHaveBeenCalledTimes(3);
      }
    },
  );
  it.each([
    ["项目 Orca，", "项目 Nova，", "更正 Atlas 端口为 7202。", false],
    ["Orca 项目，", "Nova 项目，", "更正 Atlas 端口为 7202。", false],
    ["项目 A，", "项目 B，", "更正项目 C，Atlas 端口为 7202。", false],
    ["项目 A，", "项目 B，", "更正项目 A，Atlas 端口为 7202。", true],
    ["项目 A，", "项目 B，", "更正项目 A，Atlas 端口为 7202。这个端口只适用于项目 A。", true],
    ["项目 A，", "项目 B，", "更正项目 A，Atlas 端口为 7202。这个端口只适用于项目 B。", false],
    ["项目 A，", "项目 B，", "项目 A，更正 Atlas 端口为 7202。", true],
    ["项目 A，", "项目 B，", "项目 A，更正，Atlas 端口为 7202。", true],
    ["项目 A，", "项目 B，", "更正，Atlas 端口为 7202，属于项目 A。", true],
    ["项目 Orca，", "项目 Nova，", "更正 Atlas 端口为 7202，属于项目 Orca。", true],
    ["项目 Orca，", "项目 Nova，", "Atlas 端口改为 7202，属于项目 Orca。", true],
  ] as const)("前置项目与字段一起核对：%s %s %s", async (a, b, change, changed) => {
    const old = a + "Atlas 端口为 7101。";
    const separate = b + "Atlas 端口为 7311。";
    const original = old + separate;
    const receipt = "独立记录 REF-662。";
    const expected = (changed ? "" : old) + separate;
    const plan = prepareChapters([user(original), reply(original + receipt), user(change)], []);
    const selected = packChapterQuotes(plan, ["C1", "C2"], 3000);
    expect(JSON.parse(selected.split("\n")[1]!)[0]).toMatchObject({
      user: expected,
      reply: expected + receipt,
    });
    const { rt, make, calls } = await setup(original, original + receipt);
    await rt.executeTurn(change);
    for (const instance of [rt, make()]) {
      if (instance !== rt) await instance.resumeFromStore();
      await instance.executeTurn(lookup);
      expect(JSON.parse(history(calls.at(-1)!).split("\n")[1]!)[0]).toMatchObject({
        user: expected,
        reply: expected + receipt,
      });
      if (instance === rt) await rt.executeTurn("/compact");
    }
  });

  it("同一句列出两个项目时，后一个项目不沿用第一个项目的范围", async () => {
    const a = "项目 A，Atlas 端口为 7101，";
    const b = "项目 B，Atlas 端口为 7311。";
    const { rt, calls } = await setup(a + b, a + b + "独立记录 REF-662。");
    await rt.executeTurn("更正项目 A，Atlas 端口为 7202。");
    await rt.executeTurn(lookup);
    const body = history(calls.at(-1)!);
    expect(body).not.toContain(a);
    expect(body.split(b)).toHaveLength(3);
  });

  const main = "Atlas 端口为 7101";
  const backup = "Atlas 备用端口为 9101";
  const grouped = "项目 A，" + main + "，" + backup + "。";
  const sibling = "项目 B，Atlas 端口为 7311，Atlas 备用端口为 9311。";
  const chinese = "项目甲，网关端口为 7101。项目乙，网关端口为 7311。";
  const originalPort = "项目 A，Atlas 端口为 7101。";
  const correctedPort = "更正项目 A，Atlas 端口为 7202。";
  const limitedPort = "项目 A，Atlas 端口为 7101，这个端口只适用于项目 B。";
  const confirmedPort = "更正项目 A，Atlas 端口为 7202，这个端口只适用于项目 A。";
  const separateBackup = "更正项目 A，Atlas 端口为 7202，这个备用端口只适用于项目 B。";
  const remainingBackup = "项目 A，Atlas 备用端口为 9101。";
  const atlas = "项目 A，Atlas 端口为 7101，备用端口为 9101。";
  const delta = "项目 A，Delta 端口为 7311，备用端口为 9311。";
  const projectOnly = "项目 A，备用端口为 9311。";
  const changeBackup = "更正项目 A，备用端口为 9202。";
  it("删去带对象名的首项后，下一次压缩不把剩余摘录当作项目字段", () => {
    const firstPlan = prepareChapters(
      [user(atlas + delta), reply(atlas + delta), user(correctedPort)],
      [],
    );
    const first = packChapterQuotes(firstPlan, ["C1", "C2"], 3000);
    const previous = JSON.parse(first.split("\n")[1]!)[0];
    expect(previous).toMatchObject({ excerpt: true, user: "项目 A，备用端口为 9101。" + delta });
    const again = prepareChapters(
      [
        {
          message: { role: "user", content: first + "交接" },
          metadata: { source: "legacy_synthetic", compactBoundary: { boundaryId: "old" } },
        },
        user(changeBackup),
      ],
      [],
    );
    const next = packChapterQuotes(again, ["C1", "C3"], 3000);
    expect(JSON.parse(next.split("\n")[1]!)[0]).toMatchObject({
      user: previous.user,
      reply: previous.reply,
    });
  });
  it.each([
    [atlas + delta, changeBackup],
    [atlas + projectOnly, changeBackup, atlas],
    [delta + projectOnly, changeBackup, delta],
    [atlas + delta, "更正项目 A，Atlas 备用端口为 9202。"],
    [grouped + delta, "更正项目 A，Atlas 备用端口为 9202。", originalPort + delta],
    [projectOnly + "基线 LX7。", changeBackup, "基线 LX7。"],
    ["以下是同事的原话。\n" + originalPort, correctedPort],
    [originalPort + "没同意。", correctedPort],
    [originalPort + "这个端口只适用于项目 B。", correctedPort],
    [limitedPort, correctedPort],
    ["项目 A，Atlas 端口为 7101, 这个端口只适用于项目 B。", correctedPort],
    [limitedPort, "项目 A，Atlas 端口为 7202。"],
    [grouped, "项目 A，Atlas 端口为 7202，这个端口只适用于项目 B。"],
    [grouped, "项目 A，Atlas 端口为 7202，这个端口只适用于项目 B。项目 A，Atlas 端口为 7303。"],
    [grouped, "更正项目 A，Atlas 端口为 7202, 这个端口只适用于项目 B。"],
    [grouped, confirmedPort, "项目 A，" + backup + "。"],
    [grouped, confirmedPort + "我没同意这项更改。"],
    [grouped, separateBackup, remainingBackup],
    [grouped, "更正项目 A，Atlas 端口为 7202, 这个备用端口只适用于项目 B。", remainingBackup],
    [grouped, "更正项目 A，Atlas 端口为 7202，这个备用端口只适用于项目 A。", remainingBackup],
    [
      "项目 A，Atlas 端口为 7101，Atlas 分组为 451。",
      "更正项目 A，Atlas 端口为 7202，该分组仅属于项目 B。",
      "项目 A，Atlas 分组为 451。",
    ],
    [grouped, separateBackup + "我没同意这项更改。"],
    [grouped, "更正项目 A，Atlas 端口为 7202，这个值只适用于项目 B。"],
    [grouped, "更正项目 A，Atlas 端口为 7202，这个配置只适用于项目 B。"],
    [grouped, "更正项目 A，Atlas 端口为 7202，它只适用于项目 B。"],
    [grouped, "项目 A，Atlas 端口为 7202，这个配置只适用于项目 B。"],
    [grouped, "项目 A，Atlas 端口为 7202，它只适用于项目 B。"],
    [grouped, "项目 A，Atlas 端口为 7202，它只适用于项目乙。"],
    [grouped, "项目 A，Atlas 端口为 7202，它只适用于项目 松林。"],
    [grouped, "项目 A，Atlas 端口为 7202, 它仅属于工程 青岚。"],
    [grouped, "更正项目 A，Atlas 端口为 7202，这个备用端口只适用于项目 松林。", remainingBackup],
    [atlas, separateBackup],
    ["项目 A，Atlas 端口为 7101，Delta 备用端口为 9101。", separateBackup],
    ["项目 A，Atlas 端口为 7101，Atlas 备用端口为 9101，Atlas 备用端口为 9111。", separateBackup],
    ["项目 A，Atlas 端口为 7101，Atlas 端口为 7111，Atlas 备用端口为 9101。", separateBackup],
    [
      grouped,
      "项目 A，Atlas 端口改为 7202，Atlas 备用端口改为 9202，这个备用端口只适用于项目 A。",
      "",
    ],
    [grouped, "项目 A，Atlas 端口改为 7202，Atlas 备用端口改为 9202，这个备用端口只适用于项目 B。"],
    [
      "项目 A，" + main + "，" + backup + "，该备用端口仅属于项目 B。",
      correctedPort,
      "项目 A，" + backup + "，该备用端口仅属于项目 B。",
    ],
    [grouped, "更正 Atlas 备用端口为 9202。", grouped],
    [grouped, "更正项目 A，Atlas 备用端口为 9202。", "项目 A，" + main + "。"],
    [grouped, "项目 A，更正 Atlas 端口为 7202。", "项目 A，" + backup + "。"],
    [grouped, "更正项目 A，Atlas 端口为 7202。这个端口只适用于项目 B。", grouped],
    [chinese, "更正项目甲，网关端口为 7202。", "项目乙，网关端口为 7311。"],
    [chinese, "项目丙，网关端口为 7401。", chinese],
    ["项目甲，网关端口为 7101。", "项目乙，网关端口为 7311。", "项目甲，网关端口为 7101。"],
  ] as const)("分组字段选材与回查保留原项目：%s → %s", async (original, change, expected) => {
    const extra = original === grouped ? sibling : "";
    const before = original + extra;
    const after = (expected ?? original) + extra;
    const receipt = "独立记录 REF-662。";
    const plan = prepareChapters([user(before), reply(before + receipt), user(change)], []);
    for (const relation of ["", "REPLACES: C2>C1\n"]) {
      const decision = parseChapterSummary(plan, "KEEP: C1,C2\nPIN: C1,C2\n" + relation + "交接");
      const quotes = packChapterQuotes(plan, decision.recommended, 3000, decision);
      expect(JSON.parse(quotes.split("\n")[1]!)[0]).toMatchObject({
        user: after,
        reply: after + receipt,
      });
    }
    const { rt, make, calls } = await setup(before, before + receipt);
    await rt.executeTurn(change);
    for (const instance of [rt, make()]) {
      if (instance !== rt) await instance.resumeFromStore();
      await instance.executeTurn(lookup);
      expect(JSON.parse(history(calls.at(-1)!).split("\n")[1]!)[0]).toMatchObject({
        user: after,
        reply: after + receipt,
      });
      if (instance === rt) await rt.executeTurn("/compact");
    }
  });

  it("尚未核实的另一字段不遮挡此前已明确的更正", () => {
    const source = originalPort + "独立原句。";
    const plan = prepareChapters(
      [user(source), user(correctedPort), user(separateBackup.replace("7202", "7101"))],
      [],
    );
    const quotes = packChapterQuotes(plan, ["C1", "C2", "C3"], 3000);
    expect(JSON.parse(quotes.split("\n")[1]!)[0].user).toBe("独立原句。");
  });

  it("直属答复中单独限定项目的原值不随原问题删去", async () => {
    const answer = limitedPort + "独立记录 REF-662。";
    const plan = prepareChapters([user(grouped), reply(answer), user(correctedPort)], []);
    const quotes = packChapterQuotes(plan, ["C1", "C2"], 3000);
    const expected = { user: "项目 A，" + backup + "。", reply: answer };
    expect(JSON.parse(quotes.split("\n")[1]!)[0]).toMatchObject(expected);
    const { rt, calls } = await setup(grouped, answer);
    await rt.executeTurn(correctedPort);
    await rt.executeTurn(lookup);
    expect(JSON.parse(history(calls.at(-1)!).split("\n")[1]!)[0]).toMatchObject(expected);
  });

  it.each([false, true])(
    "跨章更正后再次压缩仍保留余下字段的项目和中间回单，冷恢复 %s",
    async (cold) => {
      const receipt = "独立回单 TKT888。";
      const remaining = "项目 A，" + backup + "。";
      let turn = 0;
      const { rt, make, calls } = runtime({ retention: "high" }, async (body) => {
        if (body.includes("KEEP: C"))
          return "<summary>KEEP: C1,C2,C3\nPIN: C1,C2,C3\nREPLACES: C3>C1\n交接</summary>";
        return (
          [grouped + "独立回单 TKT777。", sibling + receipt, "已收。"][turn++] ??
          "无关内容。".repeat(5000)
        );
      });
      for (const input of [grouped, sibling, "更正项目 A，Atlas 端口为 7202。", "新任务"])
        await rt.executeTurn(input);
      for (let round = 0; round < 2; round++) {
        const next = cold ? make() : rt;
        if (cold) await next.resumeFromStore();
        await next.executeTurn("/compact");
        await next.executeTurn("继续整理。");
        const quotes = calls.at(-1)!.split("[OpenZWork chapter quotes v1]")[1]!.split("\n")[1]!;
        expect(JSON.parse(quotes).slice(0, 2)).toMatchObject([
          { user: remaining, reply: remaining + "独立回单 TKT777。", excerpt: true },
          { user: sibling, reply: sibling + receipt },
        ]);
      }
    },
  );
  it.each([
    ["完整同项目", "项目 A，Atlas 端口为 7202。", true, false],
    ["另一项目", "项目 B，Atlas 端口为 7202。", false, false],
    ["否认采纳", "项目 A，Atlas 端口为 7202。没同意。", false, false],
    ["同一原文的转述", "以下是同事的原话。\n项目 A，Atlas 端口为 7202。", false, false],
    ["独立的本人批注", "以下是同事的原话。\n项目 A，Atlas 端口为 7202。", true, true],
  ] as const)(
    "无改向词的固定原句按完整项目、批注来源和剩余摘录核对：%s",
    (_, text, changed, separate) => {
      const left = "项目 A，" + backup + "。";
      const receipt = "独立回单 TKT777。";
      for (const excerpt of [left, backup + "。"]) {
        const body = historyExcerpt(
          new Set(["tkt777"]),
          [
            { userId: "original", user: grouped, replyId: "receipt", reply: grouped + receipt },
            { userId: "next", user: text, userParts: separate ? text.split("\n") : undefined },
          ],
          [],
          [
            { user: excerpt, excerpt: true },
            { user: text, pinned: true },
          ],
        )!;
        const expected = changed && excerpt === left ? left : grouped;
        expect(JSON.parse(body.split("\n")[1]!)[0]).toMatchObject({
          user: expected,
          reply: expected + receipt,
          userId: "original",
          replyId: "receipt",
        });
      }
    },
  );
  it("当时的字段取值与当时的回单分开查询", async () => {
    const { rt, calls } = await setup();
    await rt.executeTurn(update);
    await rt.executeTurn(lookup + "，NorthLake 当时的分组是多少？");
    const prior = history(calls.at(-1)!);
    expect(prior).toContain("superseded");
    expect(prior).toContain(first);
    expect(prior).not.toContain(answer);
    for (const question of ["只看当时的回单", "NorthLake 当时的分组编号是多少？"]) {
      await rt.executeTurn(lookup + "，" + question);
      const receipt = history(calls.at(-1)!);
      expect(receipt).toContain("REF-662");
      expect(receipt).not.toMatch(/分组为 451|superseded/);
    }
  });

  it.each(["正文", "本人批注", "多条批注", "代发批注", "批注引述"] as const)(
    "转述说明仅约束所在的正文或批注：%s",
    async (mode) => {
      const { rt, make, calls } = await setup();
      const heading = "以下是同事的原话。";
      const text = mode === "正文" ? heading + "\n" + update : heading;
      const comments =
        mode === "多条批注"
          ? [heading, update]
          : mode === "批注引述"
            ? [heading + "\n" + update]
            : mode === "正文"
              ? []
              : [update];
      await rt.executeTurn(text, undefined, {
        intent: {
          text,
          sourceCommandId: "cmd",
          queueItemId: "q",
          kind: "sendText",
          clientId: "fixture",
          admissionSeq: 1,
          admittedAt: 1,
          requestedDelivery: "queue",
          admittedDelivery: "queue",
          source: mode === "代发批注" ? { kind: "session", sessionId: "other" } : undefined,
          conversationQuotes: [
            { text: update },
            ...comments.map((comment) => ({ text: first, comment })),
          ],
        },
      });
      const changed = mode === "本人批注" || mode === "多条批注";
      for (const instance of [rt, make()]) {
        if (instance !== rt) await instance.resumeFromStore();
        await instance.executeTurn(lookup);
        const body = history(calls.at(-1)!);
        expect(body).toContain("独立记录 REF-662。NorthLake 关联标识为 451。");
        expect(body.includes("分组为 451")).toBe(!changed);
      }
      const next = make();
      await next.resumeFromStore();
      await next.executeTurn("/compact");
      await next.executeTurn(lookup);
      const repeated = history(calls.at(-1)!);
      expect(repeated).toContain("独立记录 REF-662。NorthLake 关联标识为 451。");
      expect(repeated.includes("分组为 451")).toBe(!changed);
    },
  );

  it.each([
    ["更正 NorthLake 分组为 953，", false],
    ["NorthLake 分组改为 953,", false],
    ["更正 NorthLake 分组为 953。", false],
    ["更正 NorthLake 分组为 953吗，", true],
    ["更正 NorthLake 分组为 953，我不同意，", true],
    ["更正 NorthLake 分组为 953，核对后再定。", true],
    ["以下是同事的原话。\n更正 NorthLake 分组为 953，", true],
    ["更正 NorthLake 分组为 953，属于项目 Pine，", true],
  ] as const)("同轮先更正再回查：%s", async (prefix, keep) => {
    const { rt, calls, details } = await setup();
    const count = calls.length;
    details.mockClear();
    await rt.executeTurn(prefix + lookup);
    const body = history(calls.at(-1)!);
    expect(body.includes("分组为 451")).toBe(keep);
    expect(body).toContain("独立记录 REF-662。NorthLake 关联标识为 451。");
    expect(calls).toHaveLength(count + 1);
    expect(details).toHaveBeenCalledTimes(2);
  });

  const lake = "NorthLake 模块 BlueWing 分组为 451。";
  const port = "SouthPort 模块 BlueWing 分组为 451。";
  const red = "NorthLake 模块 RedWing 分组为 451。";
  it.each([
    ["更正 NorthLake 模块 BlueWing 分组为 953。", true],
    ["更正，NorthLake 模块 BlueWing 分组为 953。", true],
    ["更正 NorthLake 模块 BlueWing 分组为 953。附录：\n> 这是工单说明。", true],
    ["附录：\n> 更正 NorthLake 模块 BlueWing 分组为 953。", false],
    ["更正 NorthLake 模块 BlueWing 分组为 953。这只是转述，我不同意。", false],
    ["更正 NorthLake 模块 BlueWing 分组为 953，我不同意。", false],
    ["以下是同事的原话。\n更正 NorthLake 模块 BlueWing 分组为 953。", false],
    ["更正 NorthLake 模块 BlueWing 分组为 953？", false],
    ["更正 NorthLake 模块 BlueWing 分组为 953。请保留原始回单。", true],
    ["更正 NorthLake 模块 YellowWing 分组为 953。", false],
    ["更正 BlueWing 分组为 953。", false],
  ] as const)("压缩固定并指定替代时仍核对完整对象与本人表态：%s", async (text, changed) => {
    let turn = 0;
    const { rt, make, calls } = runtime({ retention: "high" }, async (body) => {
      if (body.includes("KEEP: C"))
        return "<summary>KEEP: C1,C2\nPIN: C1,C2\nREPLACES: C2>C1\n交接</summary>";
      return ["独立回单 REF-662。", "已收。"][turn++] ?? "无关记录。".repeat(5000);
    });
    for (const input of [lake + port + red + "基线 LX-7。", text, "新任务", "/compact"])
      await rt.executeTurn(input);
    const cold = make();
    await cold.resumeFromStore();
    await cold.executeTurn(lookup);
    const quotes = calls.at(-1)!.split("[OpenZWork chapter quotes v1]")[1]!.split("\n")[1]!;
    expect(JSON.parse(quotes)[0].user).toBe((changed ? "" : lake) + port + red + "基线 LX-7。");
    expect(JSON.parse(quotes)[0].reply).toBe("独立回单 REF-662。");
  });
  it.each([
    ["更正 NorthLake 模块 BlueWing 分组为 953。", lake],
    ["更正，NorthLake 模块 BlueWing 分组为 953。", lake],
    ["更正 NorthLake 模块 BlueWing 分组为 953。附录：\n> 这是工单说明。", lake],
    ["附录：\n> 更正 NorthLake 模块 BlueWing 分组为 953。", undefined],
    ["更正 NorthLake 模块 BlueWing 分组为 953，其他内容保持不变。", lake],
    ["NorthLake 模块 BlueWing 分组改为 953。", lake],
    ["更正 SouthPort 模块 BlueWing 分组为 953。", port],
    ["更正 NorthLake 模块 RedWing 分组为 953。", red],
    ["更正 NorthLake 模块 BlueWing 关联标识为 953。", undefined],
    ["更正 BlueWing 分组为 953。", undefined],
    ["NorthLake 模块 BlueWing 分组为 953。", undefined],
    ["更正 NorthLake 模块 BlueWing 分组为 953？", undefined],
    ["不要更正 NorthLake 模块 BlueWing 分组为 953。", undefined],
    ["同事转述：更正 NorthLake 模块 BlueWing 分组为 953。", undefined],
    ["转述：\n更正 NorthLake 模块 BlueWing 分组为 953。", undefined],
    ["NorthLake 模块 BlueWing 分组为 待更正。", undefined],
    ["“更正 NorthLake 模块 BlueWing 分组为 953。”", undefined],
  ] as const)("项目、对象、字段和本人改向都明确才过滤：%s", async (text, replaced) => {
    const original = lake + port + red;
    const { rt, calls } = await setup(original, original + "独立记录 REF-662。");
    await rt.executeTurn(text);
    await rt.executeTurn(lookup);
    const body = history(calls.at(-1)!);
    for (const fact of [lake, port, red])
      expect(body.split(fact)).toHaveLength(fact === replaced ? 1 : 3);
    expect(body).toContain("REF-662");
    // 同一更正进入下一次压缩后，仍只能替代目标字段。原回读未写入历史。
    await rt.executeTurn("/compact");
    await rt.executeTurn(lookup);
    const again = history(calls.at(-1)!);
    for (const fact of [lake, port, red])
      expect(again.split(fact)).toHaveLength(fact === replaced ? 1 : 3);
    expect(again).toContain("REF-662");
  });

  it("相同文本的隐藏副本不能把可见更正顺序倒过来", async () => {
    const { rt, make, calls, store } = await setup();
    const repeated = "更正 NorthLake 分组为 451。";
    for (const text of [repeated, update, repeated]) await rt.executeTurn(text);
    const part = store.savedParts.findLast((p) => p.text === repeated);
    store.savedMessages.find((m) => m.id === part.messageID).semantics.uiVisibility = "hidden";
    const cold = make();
    await cold.resumeFromStore();
    await cold.executeTurn(lookup);
    const body = history(calls.at(-1)!);
    expect(body).toContain("REF-662");
    expect(body).not.toContain("分组为 451");
  });

  it.each([
    "legacy",
    "forwarded",
    "quoted",
    "comment",
    "annotation",
    "hidden",
    "assistant",
    "epilogue",
  ] as const)("冷恢复只采信可见本人输入与批注，%s", async (mode) => {
    const { rt, make, calls, store } = await setup();
    const annotated = mode === "comment" || mode === "annotation";
    const text =
      mode === "annotation" ? "查看引用" : mode === "quoted" || annotated ? "请看选区" : update;
    const intent = {
      text,
      sourceCommandId: "cmd",
      queueItemId: "q",
      kind: "sendText" as const,
      clientId: "fixture",
      admissionSeq: 1,
      admittedAt: 1,
      requestedDelivery: "queue" as const,
      admittedDelivery: "queue" as const,
      source: mode === "forwarded" ? { kind: "session" as const, sessionId: "other" } : undefined,
      conversationQuotes: [{ text: update, comment: annotated ? update : "" }],
    };
    if (mode === "assistant") {
      await rt.executeTurn("问题");
      store.savedParts.findLast((p) => p.text === "已收到。").text = update;
    } else if (mode === "epilogue") {
      const question = "请确认。";
      await rt.executeTurn(question + "\n" + update, undefined, {
        epilogueStart: question.length,
      });
    } else if (mode === "hidden" || mode === "legacy") {
      await rt.executeTurn(text);
      const part = store.savedParts.find((p) => p.text === text);
      const info = store.savedMessages.find((m) => m.id === part.messageID);
      if (mode === "hidden") info.semantics.uiVisibility = "hidden";
      else delete info.semantics;
    } else await rt.executeTurn(text, undefined, { intent });
    const cold = make();
    await cold.resumeFromStore();
    await cold.executeTurn(lookup);
    const body = history(calls.at(-1)!);
    expect(body).toContain("REF-662");
    expect(body.includes("分组为 451")).toBe(mode !== "legacy" && !annotated);
  });
});

describe("SR-09 回读重试与预算上限", () => {
  it("相同短答对应不同问题，不能互相去重", () => {
    const pairs = [
      { userId: "a", user: "NorthBay 编号 117", reply: "收到。" },
      { userId: "b", user: "NorthBay 端口 903", reply: "收到。" },
    ];
    const q = new Set(["northbay"]);
    const text = historyExcerpt(q, pairs, ["别的项目", "收到。"])!;
    expect(text).toContain("117");
    expect(text).toContain("903");
    expect(historyExcerpt(q, pairs, [text])).toBeUndefined();
  });
  it("回读触发超窗后，恢复请求不重复附加同一段", async () => {
    const seen: boolean[] = [];
    let limit = false;
    const { rt } = runtime({}, async (body) => {
      if (body.includes("KEEP: C")) return "<summary>KEEP: none\n简述</summary>";
      if (limit) {
        const recalled = body.includes("[OpenZWork history]");
        seen.push(recalled);
        if (recalled)
          throw Object.assign(new Error("provider context window exceeded"), {
            code: ModelErrorCode.ModelContextExceeded,
          });
        return "完成";
      }
      return "材料".repeat(1800);
    });
    for (const input of ["NorthBay 编号 517", "其他内容", "/compact", "日程", "交通", "新闻"])
      await rt.executeTurn(input);
    limit = true;
    await rt.executeTurn("回到之前的 NorthBay 编号");
    expect(seen).toEqual([true, false]);
  });
  it.each([
    ["compact", 5144, 0],
    ["balanced", 8710, 0],
    ["adaptive", 8710, 9000],
    ["high", 10001, 10000],
  ] as const)("必要内容 %s %i 不因修订补偿超限或拆开工具组", (retention, used, maxTokens) => {
    const p = prepareChapters([user("更正：" + "L".repeat(1460))], [], undefined, {
      retention,
      maxTokens,
    });
    const decision = parseChapterSummary(p, "KEEP: none\nbrief");
    const group = [
      {
        message: {
          role: "assistant" as const,
          content: "",
          toolCalls: [{ id: "t", input: {}, name: "Read" }],
        },
      },
      { message: { role: "tool" as const, content: "required", toolCallId: "t" } },
    ];
    const result = assembleChapterContext({
      content: "brief",
      budget: chapterTarget(16274, 30000, p.settings),
      window: { before: 16274, threshold: 30000 },
      plan: p,
      decision,
      build: (s) => [user(s), ...group],
      measure: (entries) =>
        used +
        Math.floor(
          (String(entries[0]?.kind !== "attachment" && entries[0]?.message.content).length - 5) / 3,
        ),
    });
    expect(result.postCompactEntries).toEqual([user("brief"), ...group]);
    expect(result.truePostCompactTokenCount).toBe(used);
  });
});

describe("SR-10 工具证据完整度", () => {
  it.each([true, false])("上游截断 %s，重选不把片段升级成完整证据", (truncated) => {
    const text = "trace-" + "v".repeat(4600);
    const tool = {
      message: { role: "tool" as const, toolCallId: "t", content: text },
      ...(truncated ? { toolOutputTruncated: true as const } : {}),
    };
    const p = prepareChapters(
      [
        user("检查记录"),
        {
          message: {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "t", name: "Read", input: {} }],
          },
        },
        tool,
      ],
      [],
      undefined,
      { tools: "full" },
    );
    const first = packChapterQuotes(p, [], 5000, parseChapterSummary(p, "KEEP: T1\nbrief"));
    expect(first.includes(text)).toBe(!truncated);
    expect(first.includes("upstream-truncated")).toBe(truncated);
    expect(p.prompt.includes("upstream-truncated")).toBe(truncated);
    const repeated = prepareChapters(
      [
        {
          message: { role: "user", content: first + "brief" },
          metadata: { source: "legacy_synthetic", compactBoundary: { boundaryId: "old" } },
        },
      ],
      [],
      undefined,
      { tools: "full" },
    );
    expect(repeated.tools[0]?.coverage).toBe(truncated ? "upstream-truncated" : "as-recorded");
  });
});

// OW-P114：真实故障顺序为先保存消息组，再写边界和完成事件。
describe("SR-11 已提交摘要不能因通知失败而回退", () => {
  it.each(["standard", "semantic-reconstruction"] as const)(
    "%s 采用已落库窗口并报告失败",
    async (strategy) => {
      for (const failure of ["compact_boundary", "compact_completed"]) {
        const store = createRecordingMessageStore(),
          log = createTestSessionEventStore();
        const append = log.append.bind(log);
        const attempted: string[] = [];
        log.append = async (event) => {
          attempted.push(event.type);
          if (event.type === failure) throw new Error("offline event store unavailable");
          return append(event);
        };
        let calls = 0;
        const make = () =>
          createTestAgentRuntime(
            id,
            { compact: { strategy }, titleGeneration: { enabled: false } },
            {
              sessionStore: store as never,
              eventStore: log,
              modelAdapter: {
                async generateText() {
                  calls++;
                  return stopResult(
                    calls === 3 ? "<summary>BRIEF-114</summary>" : "材料".repeat(3000),
                    300,
                  );
                },
              } as never,
            },
          );
        const rt = make();
        await rt.executeTurn("议题一");
        await rt.executeTurn("议题二");
        const result = await rt.executeTurn("/compact");
        expect(result.response).toContain("timeline");
        expect(result.events.some((e) => e.type === failure)).toBe(false);
        expect(attempted.filter((type) => type === failure)).toHaveLength(1);
        expect(calls).toBe(3);
        const cold = make();
        await cold.resumeFromStore();
        for (const instance of [rt, cold]) {
          const active = (
            instance as unknown as AgentRuntimeInternal
          ).messageHistory.borrowReadOnlyRuntimeEntries();
          expect(active.filter((e) => e.metadata?.compactBoundary)).toHaveLength(1);
          expect(JSON.stringify(active)).toContain("BRIEF-114");
        }
      }
    },
  );
});

describe("SR-10 已选工具回执按观察保留", () => {
  it.each(["accepted", "approved", "authorized", "pending"])(
    "结构化状态 %s 不授予权限，不丢失回执",
    (status) => {
      const receipt = JSON.stringify({
        state: status,
        reference: "observation-319",
        detail: { step: "review" },
      });
      const plan = prepareChapters(
        [
          user("查询记录"),
          {
            message: {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "r1", name: "ReadRecord", input: {} }],
            },
          },
          { message: { role: "tool", toolCallId: "r1", content: receipt } },
          reply("已获准修改 LakeFront。"),
        ],
        [],
        undefined,
        { tools: "full" },
      );
      const choice = parseChapterSummary(plan, "KEEP: T1,C1\nPIN: T1\nbrief");
      const first = packChapterQuotes(plan, choice.recommended, 1400, choice);
      const rows = JSON.parse(first.split("\n")[1]!);
      expect(rows).toEqual([
        {
          user: "查询记录",
          historicalToolExcerpts: [{ name: "ReadRecord", text: receipt, coverage: "as-recorded" }],
        },
      ]);
      expect(first).not.toContain("已获准修改");
      expect(packChapterQuotes(plan, ["C1"], 1400)).not.toContain("observation-319");
      expect(packChapterQuotes(plan, choice.recommended, 100, choice)).not.toContain(
        "observation-319",
      );
      const again = prepareChapters(
        [
          {
            message: { role: "user", content: first + "brief" },
            metadata: { source: "legacy_synthetic", compactBoundary: { boundaryId: "b" } },
          },
        ],
        [],
        undefined,
        { tools: "full" },
      );
      const selected = parseChapterSummary(again, "KEEP: T1\nnew");
      expect(packChapterQuotes(again, [], 1400, selected)).toContain("observation-319");
      expect(packChapterQuotes(again, ["C1"], 1400)).not.toContain("observation-319");
    },
  );
});

describe("SR-10 主题提取线性时间与后台预处理不阻塞正式复核", () => {
  it("连续大写的混合标识不触发正则指数回溯，同时保留驼峰项目识别", () => {
    const adversarial = `禁止修改 My${"A".repeat(40)}1，保留 RiverDB 基准。`;
    const plan = prepareChapters(
      [user(adversarial), reply("已记录"), user("继续处理 OtherProject 任务"), reply("ok")],
      [user("继续 RiverDB")],
    );
    const choice = parseChapterSummary(plan, "KEEP: C1,C2\nPIN: C1\nbrief");
    const startedAt = performance.now();
    const packed = packChapterQuotes(plan, choice.recommended, 4000, choice);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(500);
    expect(packed).toContain("RiverDB");
  });

  it("后台预处理尚未完成时，正式压缩仍中止过时准备并执行 review: always 复核", async () => {
    const prepStarted = Promise.withResolvers<void>();
    const releasePrep = Promise.withResolvers<string>();
    let prepAborted = false;
    const seenPrompts: string[] = [];
    const { internal } = runtime({
      background: true,
      parallel: false,
      extraRequests: 2,
      review: "always",
    });
    const model = createTestRuntimeModel({
      providerId: "test",
      modelId: "compact-review",
      async generateText({ messages, abortSignal }) {
        const body = requestText(messages);
        seenPrompts.push(body);
        if (body.startsWith("[Reconstruction analysis]")) {
          abortSignal?.addEventListener(
            "abort",
            () => {
              prepAborted = true;
              releasePrep.resolve("");
            },
            { once: true },
          );
          prepStarted.resolve();
          return stopResult(await releasePrep.promise, 10);
        }
        if (body.startsWith("[Reconstruction review]")) {
          return stopResult("KEEP: C1\nPIN: C1\nREPLACES: none", 20);
        }
        return stopResult("", 10);
      },
    });
    startPreparation(internal, entries, model, 900, 1000, trace);
    await prepStarted.promise;
    const plan = prepareChapters(entries.slice(0, -1), entries.slice(-1));
    const initial = parseChapterSummary(plan, "KEEP: C2\nPIN: C2\n交接");
    const { reviewSelection } =
      await import("../src/compact/chapters-openzwork/adapters/analysis.js");
    const reviewed = await reviewSelection(internal, plan, initial, model, trace);
    expect(prepAborted).toBe(true);
    expect(seenPrompts.some((p) => p.startsWith("[Reconstruction review]"))).toBe(true);
    expect(reviewed.reviewed).toBe(true);
    expect(reviewed.recommended).toEqual(["C1"]);
    expect(reviewed.pinned).toEqual(["C1"]);
  });
});
