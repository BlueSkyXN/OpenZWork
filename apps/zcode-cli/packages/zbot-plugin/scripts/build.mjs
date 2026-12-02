import { build } from "esbuild";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const root = new URL("../", import.meta.url);
await mkdir(new URL("dist/", root), { recursive: true });
await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["src/extension.ts", "src/workspace-hook.ts"],
  outdir: "dist",
  bundle: true,
  platform: "node",
  target: "node22.16",
  format: "esm",
});
// 增量构建也会被整目录打包，清理 0.2.1 已退役的入口。
await rm(new URL("dist/profile-hook.js", root), { force: true });
const [page, controls, inputs] = await Promise.all([
  readFile(new URL("view/home.html", root), "utf8"),
  readFile(new URL("view/task-controls.js", root), "utf8"),
  readFile(new URL("view/input-controls.js", root), "utf8"),
]);
await Promise.all([
  writeFile(
    new URL("dist/view.html", root),
    page
      .replace("/* bundled input controls */", () => inputs)
      .replace("/* bundled task controls */", () => controls),
  ),
  copyFile(new URL("view/web-client.js", root), new URL("dist/web-client.js", root)),
]);
