import type { Readable } from "node:stream";
import { withDataDirectoryUse } from "@zcode/shared/data-directory";
import { createCredentialService } from "#src/credential/credentialService.js";
import { getAppConfigDir, getZCodeDataRootDir } from "#src/paths.js";
import { createHostApiNetworkTransport } from "#src/providers/api/nodeApiNetwork.js";
import { createSettingService } from "#src/setting/settingService.js";
import { prepareEnterpriseSkill } from "#src/skills/enterpriseSkillInstaller.js";
import type { EnterpriseSyncState } from "./contract.js";
import { createEnterpriseSyncService } from "./node.js";
import { address, EnterpriseError, safeError } from "./transport.js";

const help = `OpenZWork 企业资源

  openzwork enterprise status
  openzwork enterprise list
  openzwork enterprise connect <URL> [--token-stdin] [--report]
  openzwork enterprise sync
  openzwork enterprise install <skill-id>
  openzwork enterprise disconnect

连接地址使用 HTTPS。需要认证时，用 --token-stdin 从管道读取一行访问令牌。
--report 开启资源结果回报。重新连接时省略令牌将使用匿名访问。
`;

interface CliIo {
  stdin: Readable & { isTTY?: boolean };
  stdout: { write(value: string): unknown };
  stderr: { write(value: string): unknown };
}

async function readToken(input: CliIo["stdin"]): Promise<string> {
  if (input.isTTY) throw new EnterpriseError("credentials");
  let text = "";
  input.setEncoding("utf8");
  for await (const chunk of input) {
    text += chunk;
    if (text.length > 8194) throw new EnterpriseError("credentials");
  }
  const token = text.replace(/\r?\n$/u, "");
  if (!/^[\x21-\x7e]{1,8192}$/u.test(token)) throw new EnterpriseError("credentials");
  return token;
}

function summary(state: EnterpriseSyncState, showItems: boolean) {
  const { current, ...status } = state;
  if (!current) return status;
  const resources = Object.fromEntries(
    Object.entries(current.resources).map(([kind, group]) => [
      kind,
      {
        revision: group.revision,
        count: group.items.length,
        items: showItems
          ? group.items.map((item) => ({
              id: item.id,
              name: "name" in item ? item.name : undefined,
              version: "version" in item ? item.version : undefined,
              enabled: "enabled" in item ? item.enabled : undefined,
              installed: kind === "skills" ? current.installedSkills.includes(item.id) : undefined,
            }))
          : undefined,
      },
    ]),
  );
  return { ...status, current: { ...current, resources } };
}

/** 仅由本机发行启动器调用。复用 Host 的连接和凭据，单次运行不接管桌面定时器。 */
export async function runEnterpriseCli(
  argv: readonly string[],
  io: CliIo = process,
): Promise<number> {
  const [command, target, ...flags] = argv;
  if (!argv.length || (argv.length === 1 && (command === "--help" || command === "-h"))) {
    io.stdout.write(help);
    return 0;
  }
  if (
    !command ||
    !(command === "connect"
      ? target &&
        !target.startsWith("-") &&
        flags.every((flag) => flag === "--token-stdin" || flag === "--report") &&
        new Set(flags).size === flags.length
      : command === "install"
        ? argv.length === 2 && !!target && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(target)
        : argv.length === 1 && ["status", "list", "sync", "disconnect"].includes(command))
  ) {
    io.stderr.write("参数有误，请按以下用法重试。\n" + help);
    return 2;
  }
  try {
    const url = command === "connect" ? address(target!) : undefined;
    const token = flags.includes("--token-stdin") ? await readToken(io.stdin) : undefined;
    return await withDataDirectoryUse(getZCodeDataRootDir(), async () => {
      const network = createHostApiNetworkTransport(async () => {
        const settings = await createSettingService().get();
        return {
          httpProxy: settings.httpProxy,
          noProxy: settings.httpProxyNoProxy,
          caCertPath: settings.httpProxyCaCertPath,
        };
      });
      const owner = createEnterpriseSyncService({
        root: getAppConfigDir(),
        credentials: createCredentialService(),
        fetch: network.fetch,
        automatic: false,
        prepareSkill: prepareEnterpriseSkill,
        onApplied: async () => {},
      });
      const { service } = owner;
      try {
        let state: EnterpriseSyncState;
        switch (command) {
          case "connect":
            state = await service.connect({
              url: url!,
              token,
              reportEnabled: flags.includes("--report"),
            });
            break;
          case "sync":
            state = await service.sync();
            break;
          case "install": {
            const current = (await service.getState()).current;
            if (!current) throw new EnterpriseError("disconnected");
            state = await service.install("skills", target!, current.generation);
            break;
          }
          case "disconnect": {
            const current = (await service.getState()).current;
            if (!current) throw new EnterpriseError("disconnected");
            state = await service.disconnect(current.connectionId);
            break;
          }
          default:
            state = await service.getState();
        }
        io.stdout.write(JSON.stringify(summary(state, command === "list")) + "\n");
        return (command === "sync" || command === "connect") &&
          (state.lastError || state.reportError)
          ? 1
          : 0;
      } finally {
        owner.dispose();
        await network.disposeAndWait();
      }
    });
  } catch (error) {
    const code = safeError(error).message;
    const hint =
      code === "enterprise.disconnected"
        ? "请先使用 openzwork enterprise connect 连接企业。"
        : code === "enterprise.credentials"
          ? "请检查标准输入中的单行令牌和本机凭据库。"
          : code === "enterprise.unsupported"
            ? "请用 openzwork enterprise list 查看可安装的技能 ID。"
            : "请核对企业地址、授权和本机配置后重试。";
    io.stderr.write(code + " " + hint + "\n");
    return 1;
  }
}
