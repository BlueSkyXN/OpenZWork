import { build } from "esbuild";
import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const root = new URL("../", import.meta.url);
// 清理旧版本留下的扩展、视图与网页入口，整目录打包时不再带上。
await rm(new URL("dist/", root), { recursive: true, force: true });
await mkdir(new URL("dist/", root), { recursive: true });
await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["src/workspace-hook.ts"],
  outdir: "dist",
  bundle: true,
  platform: "node",
  target: "node22.16",
  format: "esm",
});
