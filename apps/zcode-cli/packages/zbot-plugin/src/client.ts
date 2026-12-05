import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { clearClientInput, prepareClientInput, requestIdentity } from "./requests.js";
import { parseArgs } from "node:util";
import { assistantDataPath, connectOrWake, openLocalUrl } from "./connection.js";
export { assistantDataPath, connectAssistant, connectOrWake } from "./connection.js";

const HELP = `zcode zbot <command> [--wake] [--json]
  start                                 启动或连接当前用户的 OpenZWork 助理
  daemon <bot-name-or-id>               守候已配对的飞书/Lark 私聊，按需唤起桌面
  status | tasks | models | bots         查看会话、委托、模型或小 bot 名册
  send <message> --bot UUID              发给指定小 bot；接纳未知时用 retry --bot UUID 核对
  send <message> | retry [--request-id UUID]                 提交一条消息，或核对上次未确定的提交
  answer <interaction-id> <option-id>    回答助理审批
  chats [title] [--cursor CURSOR]        查找本人可操作的本机会话
  questions <session-id>                 查看该会话当前的普通提问
  answer <interaction-id> --answers JSON [--chat SESSION]  提交本人对当前问题的回答
  send <message> --revision-of KEY       要求修改指定委托的交付
  profile [--name N] [--role TEXT] [--memory TEXT]  查看或更新人设与补充记忆
  model <provider/model|default>         选择模型
  reports <on|off>                       设置自动汇报
  reports pending                        列出需要处理的汇报批次
  reports <resend|discard> <批次 ID>     用当前模型重发或放弃指定批次
  web [--print-link]                     打开本机浏览器面板
  watch                                 在终端持续接收状态变更
--wake 在助理离线时通过本机 OpenZWork 应用唤起。首次使用请启用 Zbot 并在桌面授权。
`;
async function runGateway(
  root: string,
  botId: string,
  enabled: () => Promise<boolean>,
  write: (s: string) => void,
) {
  const entry = resolve(process.argv[1] ?? ""),
    dir = dirname(entry);
  const dev = /[\\\\/]apps[\\\\/]zcode-cli[\\\\/]packages[\\\\/]cli[\\\\/](src|dist)$/.test(dir);
  const gateway = dev
    ? resolve(dir, "../../../../../packages/server/dist/entry-zbot.js")
    : resolve(dir, "../server/entry-zbot.js");
  try {
    await access(gateway);
  } catch {
    throw new Error(
      "找不到私聊接收器。请使用完整 OpenZWork CLI 发行包；源码开发先构建 @zcode/server。",
    );
  }
  const module = (await import(pathToFileURL(gateway).href)) as {
    runPrivateGateway: (
      root: string,
      bot: string,
      signal: AbortSignal,
      status: (s: string) => void,
      enabled: () => Promise<boolean>,
    ) => Promise<void>;
  };
  const controller = new AbortController(),
    stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await module.runPrivateGateway(root, botId, controller.signal, write, enabled);
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
type ClientOptions = {
  dataRoot: () => Promise<string>;
  enabled?: () => Promise<boolean>;
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  open?: (url: string) => Promise<void>;
};
export async function runZbotClient(argv: string[], options: ClientOptions): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        wake: { type: "boolean" },
        "request-id": { type: "string" },
        "print-link": { type: "boolean" },
        name: { type: "string" },
        role: { type: "string" },
        memory: { type: "string" },
        answers: { type: "string" },
        chat: { type: "string" },
        bot: { type:"string" },
        cursor: { type: "string" },
        "revision-of": { type: "string" },
      },
    });
    const [command, ...args] = positionals;
    if (!command || command === "help" || values.help) {
      options.stdout.write(HELP);
      return 0;
    }
    const supported = [
      "start",
      "daemon",
      "status",
      "tasks",
      "bots",
      "models",
      "chats",
      "questions",
      "send",
      "retry",
      "answer",
      "profile",
      "model",
      "reports",
      "web",
      "watch",
    ];
    if (!supported.includes(command))
      throw new Error("未知 Zbot 命令。运行 zcode zbot --help 查看用法。");
    const reportAction = command === "reports" && (args[0] === "resend" || args[0] === "discard");
    const expected = reportAction
      ? 2
      : ["send", "model", "reports", "daemon", "questions"].includes(command)
        ? 1
        : command === "answer"
          ? values.answers !== undefined
            ? 1
            : 2
          : 0;
    if (command === "chats" ? args.length > 1 : args.length !== expected)
      throw new Error("命令参数不正确。运行 zcode zbot --help 查看用法。");
    if (
      (command !== "profile" &&
        [values.name, values.role, values.memory].some((v) => v !== undefined)) ||
      (command !== "answer" && values.answers !== undefined) ||
      (values.chat !== undefined && (command !== "answer" || !values.answers)) ||
      (values.bot !== undefined && (!["send","retry"].includes(command) || values["revision-of"]!==undefined)) ||
      (values.cursor !== undefined && command !== "chats") ||
      (values["revision-of"] !== undefined && command !== "send") ||
      (command !== "web" && values["print-link"])
    )
      throw new Error("选项与命令不匹配。");
    if (command === "reports" && !reportAction && !["on", "off", "pending"].includes(args[0]!))
      throw new Error("使用 reports pending 查看待处理批次，或用 reports on/off 设置自动汇报。");
    if (values["request-id"] !== undefined && !["send", "retry"].includes(command))
      throw new Error("--request-id 用于 send 或 retry。");
    const dataRoot = await options.dataRoot(),
      root = assistantDataPath(dataRoot),
      open = options.open ?? openLocalUrl;
    if (command === "daemon") {
      await runGateway(
        dataRoot,
        args[0]!,
        async () => (await options.dataRoot()) === dataRoot && (await options.enabled?.()) === true,
        (s) => options.stdout.write(s + "\n"),
      );
      return 0;
    }
    const client = await connectOrWake(
      root,
      "assistant",
      command === "start" || values.wake ? () => open("openzwork://zbot/open") : undefined,
    ).catch((error) => {
      if (command !== "start" && !values.wake)
        throw new Error("Zbot 未连接。使用 zcode zbot start，或先在 OpenZWork 中启用并授权 Zbot。");
      throw error;
    });
    const write = (v: unknown) =>
      options.stdout.write(JSON.stringify(v, null, values.json ? undefined : 2) + "\n");
    const snapshot = () => client.action("snapshot");
    if (command === "start" || command === "status") write(await snapshot());
    else if (command === "bots") write(await client.action("bots"));
    else if (command === "chats")
      write(await client.action("chats", { query: args[0], cursor: values.cursor }));
    else if (command === "questions")
      write(await client.action("questions", { sessionId: args[0] }));
    else if (command === "tasks" || command === "models") {
      const state = await snapshot();
      write(command === "tasks" ? state.items : state.models);
    } else if (command === "send" || command === "retry") {
      const explicit =
        values["request-id"] === undefined ? undefined : requestIdentity(values["request-id"]);
      const bot=values.bot === undefined ? undefined : requestIdentity(values.bot);
      const pendingRoot=bot?resolve(root,"bots",bot,"client"):root;
      const entry = await prepareClientInput(
        pendingRoot,
        command === "send" ? args[0] : undefined,
        explicit,
        values["revision-of"],
      );
      const id = entry?.requestId ?? explicit;
      let result;
      try {
        if(bot && !entry)throw new Error("请使用原消息和请求 ID 再次发送给这个小 bot。");
        result = await client.action(bot?"companionSend":command, {
          ...(bot?{bot}:{}),
          ...(id ? { requestId: id } : {}),
          ...(entry ? { text: entry.text, revisionOf: entry.revisionOf } : {}),
        });
      } catch (error) {
        if (id)
          throw new Error(
            (error instanceof Error ? error.message : String(error)) + "（请求 ID " + id + "）",
          );
        throw error;
      }
      if (typeof result?.accepted !== "boolean" || (id && result.requestId !== id))
        throw new Error("助理回执未确认，请使用相同请求 ID 核对。");
      if (entry) await clearClientInput(pendingRoot, entry.requestId);
      if (!result.accepted) throw new Error(result.reason ?? "助理拒绝了这次提交。");
      write(result);
    } else if (command === "answer")
      write(
        await client.action(values.chat ? "answerQuestion" : "answer", {
          ...(values.chat ? { sessionId: values.chat } : {}),
          id: args[0],
          option: args[1] ?? "",
          ...(values.answers === undefined ? {} : { answers: JSON.parse(values.answers) }),
        }),
      );
    else if (command === "profile") {
      const old = await client.action("profile");
      const patch = Object.fromEntries(
        ["name", "role", "memory"]
          .filter((k) => values[k as "name"] !== undefined)
          .map((k) => [k, values[k as "name"]]),
      );
      write(
        Object.keys(patch).length ? await client.action("saveProfile", { ...old, ...patch }) : old,
      );
    } else if (reportAction) {
      write(await client.action("resolveReport", { action: args[0], requestId: args[1] }));
    } else if (command === "reports" && args[0] === "pending") {
      write((await snapshot()).pendingReports ?? []);
    } else if (command === "model" || command === "reports") {
      write(
        await client.action(
          "preferences",
          command === "model"
            ? { model: args[0] === "default" ? "" : args[0] }
            : { automatic: args[0] === "on" },
        ),
      );
    } else if (command === "web") {
      const link = await client.webLink();
      if (values["print-link"]) options.stdout.write(link + "\n");
      else {
        await open(link);
        options.stdout.write("已打开 Zbot 网页。\n");
      }
    } else if (command === "watch") {
      let revision = -1;
      for (;;) {
        const next = await client.watch(revision);
        if (next !== revision) {
          revision = next;
          write(await snapshot());
        }
      }
    }
    return 0;
  } catch (error) {
    options.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    return 1;
  }
}
