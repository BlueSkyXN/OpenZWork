import { stat } from "node:fs/promises";
import type { WatchedEntry, WatchedEntryOptions, WatchedLoad } from "./contract.js";
import { createWatchedEntry } from "./watched-source.js";

export type EnterpriseEntry<L extends WatchedLoad> = WatchedEntry<L> & {
  checkEnterprise?(waitForLatest: boolean): Promise<void>;
};

// OpenZWork(OZ-F017): macOS 上原生 watcher 在 ready 后仍可能漏掉第一次创建目录的事件。
// Host 以原子替换发布 current.json。只在业务访问时核对该文件，不写目录、不设轮询定时器。
export async function createEnterpriseEntry<L extends WatchedLoad>(
  file: string | undefined,
  options: WatchedEntryOptions<L>,
): Promise<EnterpriseEntry<L>> {
  if (!file) return createWatchedEntry(options);
  async function version(path: string) {
    const info = await stat(path).catch(() => undefined);
    return info && [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
  }
  const versions = new WeakMap<L, string | undefined>();
  const entry = await createWatchedEntry({
    ...options,
    async load() {
      // 先记身份再读取。加载中发生替换时，下一次会再核对，不会将旧内容标为新版本。
      const observed = await version(file);
      const loaded = await options.load();
      versions.set(loaded, observed);
      return loaded;
    },
  });

  let checking: Promise<void> | undefined;
  async function verify(path: string) {
    const observed = await version(path);
    if (versions.get(entry.current()) !== observed) await entry.flush();
  }
  return {
    ...entry,
    async checkEnterprise(waitForLatest) {
      // 同步读只触发合并检查。操作前的检查须覆盖该调用开始时已经发布的版本。
      if (waitForLatest && checking) await checking;
      checking ??= verify(file).finally(() => {
        checking = undefined;
      });
      return checking;
    },
  };
}
