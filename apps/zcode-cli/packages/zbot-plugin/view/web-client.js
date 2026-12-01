(() => {
  "use strict";
  const storageKey = "openzwork.zbot.session";
  let token = sessionStorage.getItem(storageKey) || "";
  let revision = -1,
    watching = false,
    request,
    timer,
    listener = () => {};
  async function post(path, args, signal) {
    const response = await fetch(path, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(args),
    });
    const data = await response.json();
    if (!response.ok) {
      if (response.status === 401) {
        watching = false;
        token = "";
        sessionStorage.removeItem(storageKey);
      }
      throw new Error(data.error || "Zbot 连接失败");
    }
    return data;
  }
  const ready = (async () => {
    const ticket = location.hash.slice(1);
    if (ticket) {
      history.replaceState(null, "", location.pathname);
      token = (await post("/login", { ticket })).token;
      sessionStorage.setItem(storageKey, token);
    }
    if (!token) throw new Error("请在本机运行 zcode zbot web 打开助理。");
  })();
  void ready.catch(() => {});
  function cancelWatch() {
    clearTimeout(timer);
    request?.abort();
  }
  async function watch() {
    if (!watching || document.hidden || request) return;
    const current = new AbortController();
    request = current;
    let delay = 0;
    try {
      const next = await post("/watch", { after: revision }, current.signal);
      if (next.revision !== revision) {
        revision = next.revision;
        listener();
      }
    } catch {
      if (!watching && !current.signal.aborted) listener();
      delay = 1500;
    } finally {
      if (request === current) request = undefined;
      if (watching && !document.hidden) timer = setTimeout(watch, delay);
    }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancelWatch();
    else void watch();
  });
  window.addEventListener("pagehide", () => {
    watching = false;
    cancelWatch();
  });
  window.addEventListener("pageshow", () => {
    if (token && revision !== -1) {
      watching = true;
      void watch();
    }
  });
  document.body.classList.add("standalone");
  window.zcode = {
    ready: () => ready,
    locale: navigator.language,
    subscribe: () => {},
    hostContext: {},
    onResourceUpdated(fn) {
      listener = fn;
    },
    listResources: async () => ({ resources: [{ uri: "ui://zbot/state" }] }),
    subscribeResource: async () => {
      watching = true;
      void watch();
    },
    async callTool(method, args) {
      await ready;
      try {
        return { structuredContent: (await post("/action", { method, args })).result };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error.message }] };
      }
    },
  };
})();
