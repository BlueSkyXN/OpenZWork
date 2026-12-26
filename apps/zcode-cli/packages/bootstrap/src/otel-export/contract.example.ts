import type { OtelObserver } from "./contract.js";

export async function detachObserver(observer: OtelObserver, unsubscribe: () => void) {
  unsubscribe();
  await observer.close();
}
