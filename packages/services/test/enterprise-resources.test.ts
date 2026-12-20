import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { ZipFile } from "yazl";
import { afterAll, expect, it, vi } from "vitest";
import {
  assertEnterpriseSkillDependencies,
  readEnterpriseResources,
} from "@zcode/shared/enterprise-node";
import type { EnterpriseSkill } from "@zcode/shared/enterprise-protocol";
import { prepareEnterpriseSkill } from "../src/skills/enterpriseSkillInstaller.js";

const home = await mkdtemp(join(tmpdir(), "enterprise-resources-"));
vi.stubEnv("HOME", home);
vi.stubEnv("USERPROFILE", home);
vi.stubEnv("ZCODE_DATA_BASE_DIR", home);
const root = join(home, ".openzwork", "v2");
const current = join(root, "enterprise", "current.json");
const binding = {
  id: "org",
  name: "Org",
  revision: "1",
  url: "https://test.invalid/manifest",
  connectionId: randomUUID(),
};
const { createSkillsService } = await import("../src/skills/skillsService.js");
const { createNodeSkillAdapter } =
  await import("../../../apps/zcode-cli/packages/adapters/src/skills/index.js");
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});
async function publish(resources: object, installedSkills: string[] = []) {
  await mkdir(join(root, "enterprise"), { recursive: true });
  await writeFile(
    current,
    JSON.stringify({ ...binding, generation: randomUUID(), resources, installedSkills }),
  );
}
function markdown(value: string) {
  return "---\nname: demo\ndescription: A demo\n---\n" + value;
}
async function makeSkill(version: string, file = "SKILL.md", inner = markdown(version)) {
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(inner), file);
  zip.end();
  const bytes = await buffer(zip.outputStream);
  const skill: EnterpriseSkill = {
    id: "demo",
    name: "Demo",
    version,
    downloadUrl: "./demo.zip",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  return { bytes, skill, root };
}

it("设置和 Agent 共用已安装快照，支持同名、升级、回滚与退出", async () => {
  expect(await readEnterpriseResources(root)).toBeUndefined();
  const user = join(home, ".openzwork", "skills", "demo");
  await mkdir(user, { recursive: true });
  await writeFile(join(user, "SKILL.md"), markdown("personal"));
  const service = createSkillsService({ isDesktopRuntime: true });
  const agent = createNodeSkillAdapter({ homeDirectory: home });
  const load = async (name: string) => agent.loadSkill({ name, workingDirectory: home });
  const list = async () => (await service.list({ workspacePath: home })).skills;
  const first = await makeSkill("v1");
  const second = await makeSkill("v2", "demo/SKILL.md");
  for (const pack of [first, second]) await prepareEnterpriseSkill(pack);
  await publish({ skills: { items: [first.skill] } });
  expect((await list()).map((item) => item.name)).toEqual(["demo"]);
  for (const pack of [first, second, first]) {
    await publish({ skills: { items: [pack.skill] } }, ["demo"]);
    expect((await list()).map((item) => item.name)).toEqual(["demo", "enterprise-demo/demo"]);
    expect((await load("enterprise-demo/demo")).content.trim()).toBe(pack.skill.version);
    expect((await load("demo")).content.trim()).toBe("personal");
  }
  await rm(current);
  await expect(load("enterprise-demo/demo")).rejects.toThrow();
  expect((await list()).map((item) => item.name)).toEqual(["demo"]);
  expect(await readFile(join(user, "SKILL.md"), "utf8")).toContain("personal");
});

it("摘要损坏、越界、缺少入口和依赖异常不会得到可发布版本", async () => {
  const valid = await makeSkill("ok");
  await expect(prepareEnterpriseSkill({ ...valid, bytes: Buffer.from("bad") })).rejects.toThrow();
  await expect(prepareEnterpriseSkill(await makeSkill("invalid", "file.txt"))).rejects.toThrow();
  await expect(
    prepareEnterpriseSkill(await makeSkill("invalid", "SKILL.md", "---\nname: missing\n---")),
  ).rejects.toThrow();
  const bad = await makeSkill("invalid", "aa/SKILL.md");
  bad.bytes = Buffer.from(
    bad.bytes.toString("latin1").replaceAll("aa/SKILL.md", "../SKILL.md"),
    "latin1",
  );
  bad.skill.sha256 = createHash("sha256").update(bad.bytes).digest("hex");
  await expect(prepareEnterpriseSkill(bad)).rejects.toThrow();
  for (const dep of ["missing", "demo"]) {
    expect(() =>
      assertEnterpriseSkillDependencies([{ ...valid.skill, dependencies: [dep] }], ["demo"]),
    ).toThrow();
  }
});
