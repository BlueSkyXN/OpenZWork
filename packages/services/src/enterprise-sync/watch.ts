import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

/**
 * 独立命令没有桌面广播通道，监听目录才能观察另一个进程的原子替换。
 * 首次接入前从已有父目录开始，不为观察者创建文件或轮询计时器。
 */
export function watchSnapshot(file: string, changed: () => void) {
  let watcher: FSWatcher | undefined;
  let closed = false;

  function attach() {
    if (closed) return;
    watcher?.close();
    watcher = undefined;
    for (let target = file; target !== dirname(target); target = dirname(target)) {
      const child = target;
      try {
        const next = watch(dirname(child), { persistent: false }, (_event, name) => {
          if (closed || watcher !== next || (name && name !== basename(child))) return;
          if (child !== file) attach();
          changed();
        });
        watcher = next;
        next.on("error", () => {
          next.close();
          if (watcher === next) watcher = undefined;
        });
        if (child !== file) {
          // 目录可能恰好在向上查找与注册成功之间创建，补读一次以免错过第一份快照。
          void stat(child).then(
            (info) => {
              if (!closed && watcher === next && info.isDirectory()) {
                attach();
                changed();
              }
            },
            () => {},
          );
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") break;
      }
    }
  }
  attach();
  return () => {
    closed = true;
    watcher?.close();
  };
}
