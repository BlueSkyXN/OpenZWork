import type { Directory, EnterpriseSyncState } from "./contract.js";

// 与 scripts/openzwork-version.mjs 保持一致。浏览器包不能引用 node:assert。
function versionParts(value: string) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+openzwork\.([1-9]\d*))?$/.exec(
    value,
  );
  return match?.slice(1).map((part) => BigInt(part ?? "0"));
}

function compareVersions(a: string, b: string) {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left || !right) return 0;
  for (const [i, component] of left.entries()) {
    const other = right[i] ?? 0n;
    if (component !== other) return component > other ? 1 : -1;
  }
  return 0;
}

type Setting = NonNullable<Directory["settings"]>["items"][number];

export function isUpdateChannel(item: Setting): item is Setting & { value: string } {
  return item.id === "updates.channel" && typeof item.value === "string" && !!item.value.trim();
}

function matchingPackages(state: EnterpriseSyncState, resources: Directory) {
  const channel = resources.settings?.items.find(isUpdateChannel)?.value ?? "stable";
  return (resources.updates?.items ?? []).filter(
    (item) =>
      item.platform === state.osPlatform &&
      item.arch === state.osArch &&
      (item.channel ?? "stable") === channel,
  );
}

// Host 只提供当前桌面版本。其他产品没有可比较的本机版本，按目录顺序保留下载入口。
export function availableUpdates(state: EnterpriseSyncState, resources: Directory) {
  return matchingPackages(state, resources)
    .filter(
      (item) => item.product === "desktop" && compareVersions(item.version, state.appVersion) > 0,
    )
    .sort((left, right) => compareVersions(right.version, left.version));
}

export function otherProductDownloads(state: EnterpriseSyncState, resources: Directory) {
  return matchingPackages(state, resources).filter((item) => item.product !== "desktop");
}
