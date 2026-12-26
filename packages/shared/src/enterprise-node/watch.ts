import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

/**
 * 独立命令没有桌面广播通道，监听目录才能观察另一个进程的原子替换。
 * 首次接入前从已有父目录开始，不为观察者创建文件或轮询计时器。
 */
export function watchSnapshot(file: string, changed: () => void) {
  const directory = dirname(file);
  let parent: FSWatcher | undefined;
  let contents: FSWatcher | undefined;
  let closed = false;

  function bindContents() {
    contents?.close();
    contents = undefined;
    try {
      const next = watch(directory, { persistent: false }, (_event, name) => {
        if (closed || contents !== next || (name && name !== basename(file))) return;
        changed();
      });
      contents = next;
      next.on("error", () => {
        next.close();
        if (closed || contents !== next) return;
        contents = undefined;
        changed();
      });
    } catch {
      // 目录尚不存在时由父目录监听接管。
    }
  }

  function bindParent() {
    parent?.close();
    parent = undefined;
    for (let target = directory; target !== dirname(target); target = dirname(target)) {
      const child = target;
      try {
        const next = watch(dirname(child), { persistent: false }, (_event, name) => {
          if (closed || parent !== next) return;
          const moved = !name || name === basename(dirname(child));
          if (!moved && name !== basename(child)) return;
          // macOS 重建 watcher 后可能漏掉紧随其后的创建事件。目录删除和重建期间保持直接父目录监听。
          if (moved || child !== directory) bindParent();
          bindContents();
          changed();
        });
        parent = next;
        next.on("error", () => {
          next.close();
          if (parent === next) parent = undefined;
        });
        if (child !== directory) {
          // 目录可能恰好在向上查找与注册成功之间创建，补读一次以免错过第一份快照。
          void stat(child).then(
            (info) => {
              if (!closed && parent === next && info.isDirectory()) {
                bindParent();
                bindContents();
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

  bindParent();
  bindContents();
  return () => {
    closed = true;
    parent?.close();
    contents?.close();
  };
}
