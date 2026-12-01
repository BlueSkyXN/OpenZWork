import { execFile } from "node:child_process";
import { join, basename, dirname, resolve } from "node:path";
import { access } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import {
  identityProof,
  newSecret,
  readRuntimeAddress,
  sameSecret,
  type EndpointKind,
  type LocalRuntimeAddress,
} from "./local-access.js";

const run = promisify(execFile);
const HELP = `zcode zbot <command> [--wake] [--json]
  start                                 启动或连接当前用户的 OpenZWork 助理
  daemon <bot-name-or-id>               守候已配对的飞书/Lark 私聊，按需唤起桌面
  status | tasks | models                查看会话、委托或模型
  send <message> | retry                 提交一条消息，或核对上次未确定的提交
  answer <interaction-id> <option-id>    回答助理审批
  answer <interaction-id> --answers JSON 回答助理提问
  profile [--name N] [--role TEXT] [--memory TEXT]  查看或更新人设与补充记忆
  model <provider/model|default>         选择模型
  reports <on|off>                       设置自动汇报
  web [--print-link]                     打开本机浏览器面板
  watch                                 在终端持续接收状态变更
--wake 在助理离线时通过本机 OpenZWork 应用唤起。首次使用请启用 Zbot 并在桌面授权。
`;
export function assistantDataPath(storageRoot: string) {
  const cli = basename(storageRoot) === "cli" ? storageRoot : join(storageRoot, "cli");
  return join(cli, "plugins", "data", "zbot@zcode-plugins-official");
}
export async function openLocalUrl(url: string, signal?: AbortSignal) {
  const options = { timeout: 15000, signal };
  if (process.platform === "darwin")
    await run("open", url.startsWith("openzwork:") ? ["-g", url] : [url], options);
  else if (process.platform === "win32")
    await run("rundll32.exe", ["url.dll,FileProtocolHandler", url], options);
  else await run("xdg-open", [url], options);
}
export async function connectAssistant(
  root: string,
  kind: EndpointKind = "assistant",
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const address = await readRuntimeAddress(root, kind);
  const challenge = newSecret();
  const proof = await request(address, "/identify", { challenge }, false, 3000, signal);
  if (
    typeof proof.proof !== "string" ||
    !sameSecret(proof.proof, identityProof(address.secret, challenge))
  )
    throw new Error("Zbot 运行时身份不匹配");
  return {
    action: async (method: string, args: Record<string, unknown> = {}) =>
      (await request(address, "/action", { method, args }, true, 30000, signal)).result,
    webLink: async () => {
      const { ticket } = await request(address, "/ticket", {});
      if (typeof ticket !== "string" || !/^[a-f0-9]{64}$/.test(ticket))
        throw new Error("Zbot 浏览器票据无效");
      return "http://127.0.0.1:" + address.port + "/#" + ticket;
    },
    watch: async (after: number) =>
      (await request(address, "/watch", { after }, true, 25000)).revision as number,
  };
}
const starting = new Map<string, { launch: Promise<void>; waiters: number }>();
/** 唤起只负责启动已安装的应用；业务请求仍走本机收件人和权限检查。 */
export async function connectOrWake(
  root: string,
  kind: EndpointKind,
  wake?: () => Promise<void>,
  timeout = 30000,
  signal?: AbortSignal,
) {
  try {
    return await connectAssistant(root, kind, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (!wake) throw error;
  }
  const id = kind + ":" + root;
  let attempt = starting.get(id);
  if (!attempt) {
    attempt = { launch: wake(), waiters: 0 };
    starting.set(id, attempt);
  }
  attempt.waiters++;
  try {
    await attempt.launch;
    const deadline = Date.now() + timeout;
    do {
      try {
        return await connectAssistant(root, kind, signal);
      } catch {
        signal?.throwIfAborted();
        await delay(250, undefined, { signal });
      }
    } while (Date.now() < deadline);
    throw new Error("OpenZWork 未就绪，请核对桌面是否已安装、Zbot 是否启用及私聊是否已配对。");
  } finally {
    if (--attempt.waiters === 0) starting.delete(id);
  }
}
async function request(
  address: LocalRuntimeAddress,
  path: string,
  body: unknown,
  auth = true,
  timeout = 30000,
  signal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(timeout);
  const res = await fetch("http://127.0.0.1:" + address.port + path, {
    method: "POST",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: {
      "content-type": "application/json",
      ...(auth ? { authorization: "Bearer " + address.secret } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, any>;
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "Zbot 请求失败");
  return data;
}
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
  root: (enabledOnly?: boolean) => Promise<string>;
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
        "print-link": { type: "boolean" },
        name: { type: "string" },
        role: { type: "string" },
        memory: { type: "string" },
        answers: { type: "string" },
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
      "models",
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
    const expected = ["send", "model", "reports", "daemon"].includes(command)
      ? 1
      : command === "answer"
        ? values.answers !== undefined
          ? 1
          : 2
        : 0;
    if (args.length !== expected)
      throw new Error("命令参数不正确。运行 zcode zbot --help 查看用法。");
    if (
      (command !== "profile" &&
        [values.name, values.role, values.memory].some((v) => v !== undefined)) ||
      (command !== "answer" && values.answers !== undefined) ||
      (command !== "web" && values["print-link"])
    )
      throw new Error("选项与命令不匹配。");
    if (command === "reports" && !["on", "off"].includes(args[0]!))
      throw new Error("使用 reports on 或 reports off。");
    const root = await options.root(),
      open = options.open ?? openLocalUrl;
    if (command === "daemon") {
      await runGateway(
        root,
        args[0]!,
        async () => (await options.root(true)) === root,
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
    else if (command === "tasks" || command === "models") {
      const state = await snapshot();
      write(command === "tasks" ? state.items : state.models);
    } else if (command === "send") write(await client.action("send", { text: args[0] }));
    else if (command === "retry") write(await client.action("retry"));
    else if (command === "answer")
      write(
        await client.action("answer", {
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
