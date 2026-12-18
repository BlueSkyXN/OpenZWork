// The popup only shows the connection status and holds no state; all data comes from the service worker.
const message = (key, substitutions) => chrome.i18n.getMessage(key, substitutions) || key;

for (const element of document.querySelectorAll("[data-i18n]")) {
  element.textContent = message(element.dataset.i18n);
}

function render(status) {
  const links = Array.isArray(status?.links) ? status.links : [];
  const open = links.filter((link) => link.state === "open");
  const connecting = links.some((link) => ["probing", "connecting", "awaitingWelcome"].includes(link.state));
  const names = open.map((link) => link.appName?.replace(/\s+/gu, " ").trim() || message("statusUnknown"));
  const rows = names.map((name, index) =>
    names.indexOf(name) === names.lastIndexOf(name) ? name : name + " · " + open[index].port,
  );
  const statusElement = document.getElementById("status");
  statusElement.dataset.state = open.length > 0 ? "open" : "idle";
  statusElement.textContent =
    open.length > 0
      ? [message("statusConnected"), ...rows].join("\n")
      : connecting
        ? message("statusConnecting")
        : message("statusDisconnected");
  document.getElementById("tabs").textContent = message("controlledTabs", [
    String(status?.controlledTabs ?? 0),
  ]);
}

// OpenZWork(OZ-C001)：worker 重启会销毁订阅端口。重连消息只触发桌面连接，不能恢复状态推送。
let active = true;
let statusPort;
function subscribe(canRetry = true) {
  if (!active || statusPort) return;
  try {
    statusPort = chrome.runtime.connect({ name: "zcode-bridge-status" });
  } catch {
    render();
    return;
  }
  const port = statusPort;
  port.onMessage.addListener((status) => {
    if (statusPort !== port) return;
    canRetry = true;
    render(status);
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (statusPort !== port) return;
    statusPort = undefined;
    render();
    // 新端口未收到快照就再次断开时，等用户重试，避免空转。
    if (canRetry) subscribe(false);
  });
}

document.getElementById("reconnect").addEventListener("click", async () => {
  subscribe();
  try {
    await chrome.runtime.sendMessage({ type: "zcode-bridge-reconnect" });
    subscribe(false);
  } catch {
    if (!statusPort) render();
  }
});

window.addEventListener("pagehide", () => {
  active = false;
  const port = statusPort;
  statusPort = undefined;
  render();
  port?.disconnect();
});
window.addEventListener("pageshow", () => {
  active = true;
  subscribe();
});
subscribe();
