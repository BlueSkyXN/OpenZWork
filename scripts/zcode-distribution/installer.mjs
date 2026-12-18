import { readFile } from "node:fs/promises";

// OpenZWork(OZ-C001)：将安装逻辑随脚本一起发布，用户只需下载一个可独立运行的 install.sh。
const installer = await readFile(new URL("./install-runtime-openzwork.mjs", import.meta.url), "utf8");

export function installScriptSource(baseUrl) {
  const quoted = "'" + baseUrl.replaceAll("'", "'\\''") + "'";
  return `#!/usr/bin/env sh
set -eu

DEFAULT_URL=${quoted}
BASE_URL="\${ZCODE_DIST_BASE_URL:-$DEFAULT_URL}"
INSTALL_DIR="\${OPENZWORK_DIST_HOME:-\${ZCODE_DIST_HOME:-$HOME/.openzwork/runtime}}"
BIN_DIR="\${OPENZWORK_DIST_BIN_DIR:-\${ZCODE_DIST_BIN_DIR:-$HOME/.local/bin}}"

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "OpenZWork install requires $1" >&2
    exit 1
  fi
}

need_cmd node
need_cmd curl
need_cmd tar

node --input-type=module - "$BASE_URL" "$INSTALL_DIR" "$BIN_DIR" <<'NODE'
${installer}
await installRuntime(...process.argv.slice(2)).catch(error => {
  console.error("OpenZWork install failed. " + error.message);
  process.exitCode = 1;
});
NODE
`;
}
