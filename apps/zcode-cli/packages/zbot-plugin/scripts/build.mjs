import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const root = new URL("../", import.meta.url);
await mkdir(new URL("dist/", root), { recursive: true });
await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["src/extension.ts", "src/profile-hook.ts"],
  outdir: "dist",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
});
await Promise.all([
  copyFile(new URL("view/home.html", root), new URL("dist/view.html", root)),
  copyFile(new URL("view/web-client.js", root), new URL("dist/web-client.js", root)),
]);
