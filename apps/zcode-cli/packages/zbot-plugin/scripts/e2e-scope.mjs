import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

const readYaml = path => parse(readFileSync(path, "utf8"));
const feature = readYaml("docs/openzwork/ledger.yaml").entries.find(entry => entry.id === "OZ-F015");
const modules = readYaml("architecture-policy.yaml").modules;
const roots = feature.modules.flatMap(id => {
  const module = modules.find(item => item.id === id);
  if (!module) throw new Error("缺少 Zbot 架构模块 " + id);
  return module.roots;
});
const paths = [...roots, ...feature.paths, ...feature.hooks, ...feature.tests, feature.spec, ".github/workflows/ci.yml"];
const diff = spawnSync("git", ["diff", "--quiet", process.argv[2], "--", ...paths], { stdio: "inherit" });
if (diff.error) throw diff.error;
if (diff.status !== 0 && diff.status !== 1) process.exit(diff.status ?? 2);
console.log("changed=" + (diff.status === 1));
