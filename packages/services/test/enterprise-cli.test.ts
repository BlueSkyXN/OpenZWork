import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { afterAll, expect, it, vi } from "vitest";
import { ZipFile } from "yazl";
import { readEnterpriseSkillRoots } from "@zcode/shared/enterprise-node";

const home = await mkdtemp(join(tmpdir(), "oz-enterprise-cli-"));
const root = join(home, ".openzwork", "v2");
const current = join(root, "enterprise/current.json");
for (const key of ["HOME", "USERPROFILE", "ZCODE_DESKTOP_HOME_DIR", "ZCODE_DATA_BASE_DIR"])
  vi.stubEnv(key, home);
vi.stubEnv("ZCODE_CREDENTIALS_FILE", undefined);
vi.stubEnv("ZCODE_CREDENTIAL_SECRET_FILE", undefined);
vi.stubEnv("ZCODE_CREDENTIAL_SECRET", randomBytes(32).toString("hex"));
const { runEnterpriseCli } = await import("../src/enterprise-sync/cli.js");
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});
async function command(args: string[], input = "") {
  let out = "",
    err = "";
  const code = await runEnterpriseCli(args, {
    stdin: Readable.from([Buffer.from(input)]),
    stdout: {
      write: (s: string) => {
        out += s;
      },
    },
    stderr: {
      write: (s: string) => {
        err += s;
      },
    },
  });
  return { code, out, err };
}

it("缺少清单、明文令牌参数、未知选项或未连接时均不生成活动快照", async () => {
  const secret = "fixture-private-value";
  for (const args of [
    ["connect"],
    ["connect", "https://org.example/test", "--token", secret],
    ["connect", "https://org.example/test", "--token-stdin"],
    ["sync"],
    ["install"],
    ["disconnect"],
    ["disconnect", "--force"],
  ]) {
    const result = await command(args);
    expect(result.code).not.toBe(0);
    expect(result.out + result.err).not.toContain(secret);
  }
  expect(JSON.parse((await command(["status"])).out).enabled).toBe(false);
  await expect(readFile(current)).rejects.toMatchObject({ code: "ENOENT" });
});

it("无桌面进程时通过管道接入，复用加密令牌手动同步、列出并安装技能，退出撤销", async () => {
  const token = randomBytes(24).toString("hex");
  const zip = new ZipFile();
  zip.addBuffer(
    Buffer.from("---\nname: demo\ndescription: A demo\n---\nprivate-content"),
    "SKILL.md",
  );
  zip.end();
  const bytes = await buffer(zip.outputStream);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
    if (req.url === "/demo.zip") return res.end(bytes);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        req.url === "/manifest"
          ? {
              schemaVersion: 1,
              id: "demo",
              name: "Demo",
              revision: "one",
              resources: { skills: { url: "skills", revision: "1" } },
            }
          : {
              schemaVersion: 1,
              items: [
                {
                  id: "demo",
                  name: "Demo",
                  version: "1",
                  downloadUrl: "demo.zip",
                  installMode: "optional",
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                },
              ],
            },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("loopback");
    const url = `http://127.0.0.1:${addr.port}/manifest`;
    const connect = await command(["connect", url, "--token-stdin"], token + "\n");
    expect(connect.code, connect.err).toBe(0);
    expect(
      connect.out +
        connect.err +
        (await readFile(current, "utf8")) +
        (await readFile(join(root, "credentials.json"), "utf8")),
    ).not.toContain(token);
    const updated = await command(["sync"]);
    expect(updated.code).toBe(0);
    const initial = JSON.parse(connect.out).current;
    const refreshed = JSON.parse(updated.out).current;
    expect(initial.connectionId).toBeTruthy();
    expect(refreshed.connectionId).toBe(initial.connectionId);
    expect(refreshed.generation).not.toBe(initial.generation);
    const list = await command(["list"]);
    expect(list.out).toContain('"id":"demo"');
    expect(list.out).not.toMatch(/demo\.zip|private-content/);
    expect((await command(["install", "missing"])).code).not.toBe(0);
    expect((await command(["install", "demo"])).code).toBe(0);
    const [installed] = await readEnterpriseSkillRoots(root);
    expect(installed).toBeDefined();
    await rm(join(installed!.path, "SKILL.md"));
    expect((await command(["sync"])).code).toBe(0);
    expect(await readEnterpriseSkillRoots(root)).toHaveLength(1);
    await rm(installed!.path, { recursive: true });
    expect((await command(["install", "demo"])).code).toBe(0);
    expect(await readEnterpriseSkillRoots(root)).toHaveLength(1);
    expect(requests).toEqual([
      "/manifest",
      "/skills",
      "/manifest",
      "/demo.zip",
      "/manifest",
      "/demo.zip",
      "/demo.zip",
    ]);
    expect((await command(["disconnect"])).code).toBe(0);
    expect(await readEnterpriseSkillRoots(root)).toEqual([]);
    expect(await readFile(join(root, "credentials.json"), "utf8")).not.toContain(
      "openzwork:host-private:enterprise:",
    );
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
