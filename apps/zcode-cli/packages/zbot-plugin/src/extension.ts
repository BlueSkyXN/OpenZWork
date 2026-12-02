import { join } from "node:path";
import type { ExtensionContext, ViewTool } from "@zcode-dev/plugin-api";
import { Assistant } from "./assistant.js";
import { startLocalChannel } from "./local-channel.js";
import { record } from "./operations.js";
import { loadState } from "./storage.js";

type Method = { description: string; run: (input: unknown) => Promise<unknown> };
function stringArg(input: unknown, name: string): string {
  if (!record(input) || typeof input[name] !== "string") throw new Error("Invalid " + name);
  return input[name] as string;
}
function methodsFor(assistant: Assistant): Record<string, Method> {
  return {
    snapshot: { description: "Read the assistant view", run: () => assistant.snapshot() },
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
          record(input) && input.requestId !== undefined
            ? stringArg(input, "requestId")
            : undefined,
        ),
    },
    retry: {
      description: "Reconcile the pending input",
      run: (input) =>
        assistant.send(
          record(input) && input.text !== undefined ? stringArg(input, "text") : "",
          true,
          record(input) && input.requestId !== undefined
            ? stringArg(input, "requestId")
            : undefined,
        ),
    },
    open: {
      description: "Open the original task",
      run: (input) => assistant.open(stringArg(input, "sessionId")),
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
    methods = methodsFor(assistant);
  const tools: Record<string, ViewTool> = Object.fromEntries(
    Object.entries(methods).map(([name, method]) => [
      name,
      { ...method, inputSchema: { type: "object", additionalProperties: true } },
    ]),
  );
  ctx.views.register("home", {
    entry: "./dist/view.html",
    onDidOpen: (view) => assistant.opened(view),
    resources: {
      [assistant.uri]: {
        mimeType: "application/json",
        read: async () => JSON.stringify(await assistant.snapshot()),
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
