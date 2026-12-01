/** 一次写入持有一个状态快照。并发调用共享下一批写入的结果，业务操作可等待自己的持久化屏障。 */
export function createCheckpointWriter(write: () => Promise<void>) {
  let next: PromiseWithResolvers<void> | undefined;
  let running: Promise<void> | undefined;
  async function drain() {
    try {
      while (next) {
        const batch = next;
        next = undefined;
        try {
          await write();
          batch.resolve();
        } catch (error) {
          batch.reject(error);
        }
      }
    } finally {
      running = undefined;
    }
  }
  return {
    save() {
      next ??= Promise.withResolvers<void>();
      const result = next.promise;
      running ??= Promise.resolve().then(drain);
      return result;
    },
    async idle() {
      await running;
    },
  };
}
