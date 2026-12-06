import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const toList = (value) => (Array.isArray(value) ? value : value ? [value] : []);

export function resolveZbotE2ePaths(feature, modules) {
  if (!feature) throw new Error("缺少 OZ-F015 台账条目");
  const roots = toList(feature.modules).flatMap((id) => {
    const module = modules.find((item) => item.id === id);
    if (!module) throw new Error("缺少 Zbot 架构模块 " + id);
    return toList(module.roots);
  });
  return [
    ...new Set([
      ...roots,
      ...toList(feature.paths),
      ...toList(feature.hooks),
      ...toList(feature.tests),
      ...toList(feature.spec),
      ".github/workflows/ci.yml",
    ]),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const readYaml = (path) => parse(readFileSync(path, "utf8"));
  const feature = readYaml("docs/openzwork/ledger.yaml").entries.find(
    (entry) => entry.id === "OZ-F015",
  );
  const modules = readYaml("architecture-policy.yaml").modules;
  const paths = resolveZbotE2ePaths(feature, modules);
  const diff = spawnSync("git", ["diff", "--quiet", process.argv[2], "--", ...paths], {
    stdio: "inherit",
  });
  if (diff.error) throw diff.error;
  if (diff.status !== 0 && diff.status !== 1) process.exit(diff.status ?? 2);
  console.log("changed=" + (diff.status === 1));
}
