import { join } from "node:path";
import type { ExtensionContext, ViewInstance, ViewTool } from "@zcode-dev/plugin-api";
import { companionChats } from "./companion-chat.js";
import { Assistant } from "./assistant.js";
import { startLocalChannel } from "./local-channel.js";
import { record } from "./operations.js";
import { loadState } from "./storage.js";

type Method = { description: string; run: (input: unknown) => Promise<unknown> };
function stringArg(input: unknown, name: string): string {
  if (!record(input) || typeof input[name] !== "string") throw new Error("Invalid " + name);
  return input[name] as string;
}
function optionalString(input: unknown, name: string) {
  return record(input) && input[name] !== undefined ? stringArg(input, name) : undefined;
}
function methodsFor(assistant: Assistant, ctx:ExtensionContext): Record<string, Method> {
  const peers=companionChats(ctx);
  return {
    bots:{description:"List active companions",run:peers.list},
    companionChat:{description:"Read a companion conversation",run:input=>peers.read(stringArg(input,"bot"))},
    companionSend:{description:"Send a user message to a companion",run:input=>peers.send(stringArg(input,"bot"),stringArg(input,"text"),stringArg(input,"requestId"))},
    automationOverview: {description:"Read schedules and today’s automatic turn count",run:()=>assistant.automationOverview()},
    snapshot: { description: "Read the assistant view", run: () => assistant.snapshot() },
    resolveReport: {
      description: "Resend or discard an unconfirmed progress report",
      run: (input) => {
        const action = stringArg(input, "action");
        if (action !== "resend" && action !== "discard") throw new Error("请选择重发或放弃。");
        return assistant.resolveReport(stringArg(input, "requestId"), action);
      },
    },
    profile: { description: "Read your saved assistant profile", run: () => assistant.profile() },
    saveProfile: {
      description: "Save your assistant profile",
      run: (input) => assistant.updateProfile(stringArg(input, "revision"), input),
    },
    grant: {
      description: "Request desktop session access",
      run: async () => {
        await assistant.authorize(true);
        return { ok: true };
      },
    },
    refresh: {
      description: "Refresh grants and pairing requests",
      run: async () => {
        await assistant.authorize(false);
        return assistant.snapshot();
      },
    },
    send: {
      description: "Submit a user message",
      run: (input) =>
        assistant.send(
          stringArg(input, "text"),
          false,
          optionalString(input, "requestId"),
          optionalString(input, "revisionOf"),
        ),
    },
    retry: {
      description: "Reconcile the pending input",
      run: (input) =>
        assistant.send(
          record(input) && input.text !== undefined ? stringArg(input, "text") : "",
          true,
          optionalString(input, "requestId"),
          optionalString(input, "revisionOf"),
        ),
    },
    open: {
      description: "Open the original task",
      run: (input) => assistant.open(stringArg(input, "sessionId")),
    },
    chats: {
      description: "Find local chats you can operate",
      run: (input) =>
        assistant.chats(optionalString(input, "query"), optionalString(input, "cursor")),
    },
    questions: {
      description: "Read the selected chat's ordinary questions",
      run: (input) => assistant.questions(stringArg(input, "sessionId")),
    },
    answerQuestion: {
      description: "Submit your answer to the selected chat",
      run: (input) => {
        if (!record(input) || !record(input.answers)) throw new Error("请填写当前问题的回答。");
        const answers = Object.fromEntries(
          Object.entries(input.answers).map(([q, value]) => {
            const values = typeof value === "string" ? [value] : value;
            if (!Array.isArray(values) || !values.every((v) => typeof v === "string"))
              throw new Error("回答应为文本或多选文本列表。");
            return [q, values as string[]];
          }),
        );
        return assistant.answerQuestion(
          stringArg(input, "sessionId"),
          stringArg(input, "id"),
          answers,
        );
      },
    },
    delivery: {
      description: "Read the result of a completed assignment",
      run: (input) => {
        const offset = record(input) ? input.offset : undefined;
        if (offset !== undefined && typeof offset !== "number")
          throw new Error("请重新打开这次交付。");
        return assistant.delivery(stringArg(input, "key"), offset);
      },
    },
    preferences: {
      description: "Update model and progress reports",
      run: async (input) => {
        if (
          !record(input) ||
          (input.model !== undefined && typeof input.model !== "string") ||
          (input.automatic !== undefined && typeof input.automatic !== "boolean") ||
          (input.model === undefined && input.automatic === undefined)
        )
          throw new Error("Invalid preferences");
        await assistant.preferences(
          input.model as string | undefined,
          input.automatic as boolean | undefined,
        );
        return { ok: true };
      },
    },
    answer: {
      description: "Respond to an assistant interaction",
      run: (input) => {
        const answers =
          record(input) && record(input.answers)
            ? Object.fromEntries(
                Object.entries(input.answers).filter(
                  (pair): pair is [string, string] => typeof pair[1] === "string",
                ),
              )
            : undefined;
        return assistant.answer(stringArg(input, "id"), stringArg(input, "option"), answers);
      },
    },
    pair: {
      description: "Confirm the Feishu recipient on the desktop",
      run: async (input) => {
        await assistant.pair(stringArg(input, "nonce"));
        return { ok: true };
      },
    },
  };
}
let current:
  | { assistant: Assistant; channel?: Awaited<ReturnType<typeof startLocalChannel>> }
  | undefined;
export async function activate(ctx: ExtensionContext) {
  const state = await loadState(ctx.extension.dataPath);
  const runtime: { assistant: Assistant; channel?: Awaited<ReturnType<typeof startLocalChannel>> } =
    { assistant: new Assistant(ctx, state, () => runtime.channel?.changed()) };
  current = runtime;
  const { assistant } = runtime,
    methods = methodsFor(assistant,ctx);
  const tools: Record<string, ViewTool> = Object.fromEntries(
    Object.entries(methods).map(([name, method]) => [
      name,
      { ...method, inputSchema: { type: "object", additionalProperties: true } },
    ]),
  );
  // 定位来自被点击的通知，每个视图单独读取，其他入口的当前位置不受影响。
  const viewSnapshot = (view: ViewInstance) =>
    assistant.snapshot(view.input?.kind === "notification" ? view.input.anchor : undefined);
  tools.snapshot = { ...tools.snapshot!, run: (_input, { view }) => viewSnapshot(view) };
  ctx.views.register("home", {
    entry: "./dist/view.html",
    onDidOpen: (view) => assistant.opened(view),
    resources: {
      [assistant.uri]: {
        mimeType: "application/json",
        read: async ({ view }) => JSON.stringify(await viewSnapshot(view)),
      },
    },
    tools,
  });
  const ready = assistant.start().catch((error) => assistant.fail(error));
  try {
    const channel = await startLocalChannel(
      ctx.extension.dataPath,
      join(ctx.extension.path, "dist"),
      {
        invoke: async (method, args) => {
          await ready;
          if (method === "privateChannelModel")
            return assistant.privateChannelModel(stringArg(args, "brainId"));
          if (!Object.hasOwn(methods, method)) throw new Error("Unknown Zbot action");
          if (method === "pair" || method === "grant")
            throw new Error("请在 OpenZWork 桌面的 Zbot 面板中确认权限和收件人。");
          return methods[method]!.run(args);
        },
      },
    );
    if (current === runtime) runtime.channel = channel;
    else await channel.close();
  } catch (error) {
    assistant.fail(error);
  }
}
export async function deactivate() {
  const runtime = current;
  current = undefined;
  if (runtime) {
    try {
      await runtime.channel?.close();
    } finally {
      await runtime.assistant.dispose();
    }
  }
}
