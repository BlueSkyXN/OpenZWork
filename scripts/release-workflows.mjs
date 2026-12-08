export const RELEASE_WORKFLOWS = [
  ["core", "CI", "ci.yml", "release-ci.yml"],
  ["extended", "Extended checks (non-blocking)", "extended-checks.yml", "release-extended.yml"],
  ["installers", "Installers", "installers.yml", "release-installers.yml"],
];

export const cliRuntimeTargets = {
  "macos-arm64": "darwin-arm64",
  "linux-amd64": "linux-x64",
  "windows-amd64": "win32-x64",
};

export function cliReleaseAssets({ version, openzworkRelease }) {
  if (openzworkRelease?.cliArchives !== true) return [];
  return Object.keys(cliRuntimeTargets).map((platform) => ({
    platform,
    name: `OpenZWork-CLI-${version}-${platform}.tar.gz`,
  }));
}

export function matchesReleaseWorkflow(run, name, tag, { tagOnly = false } = {}) {
  const definition = RELEASE_WORKFLOWS.find(([, expected]) => expected === name);
  if (!definition) return false;
  const [, , originalFile, tagFile] = definition;
  const tagEntry = run.path === `.github/workflows/${tagFile}`;
  if (tagEntry) {
    if (run.event !== "push" || run.head_branch !== tag) return false;
  } else {
    // 原入口仍用于已推送的历史 tag 和按运行 ID 手动恢复。
    if (tagOnly || run.path !== `.github/workflows/${originalFile}`) return false;
    if (run.name === name) return true;
  }
  // tag 的 run-name 会进入 GitHub API 的 name 字段；固定路径才是工作流身份。
  const title = `Release ${tag} / ${name}`;
  return (
    Boolean(tag) &&
    run.display_title === title &&
    (run.name === title || (tagEntry && run.name === `Tag / ${name}`))
  );
}
