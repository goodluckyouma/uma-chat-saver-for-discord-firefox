(() => {
  if (window.__dceHook) return;
  window.__dceHook = true;
  document.documentElement.setAttribute("data-dce-hook", "1");

  const ORIGIN = window.location.origin;
  const nativeFetch = window.fetch;
  const DISCORD_API = /^(?:https:\/\/discord\.com)?\/api\/v\d+\//;
  const MESSAGES_PATH = /^\/api\/v\d+\/channels\/\d+\/messages(?:\?[\w=&%.\-]*)?$/;

  let token = null;

  const announce = () => window.postMessage({ source: "dce-hook", type: "token-ready" }, ORIGIN);

  const remember = (value) => {
    if (typeof value !== "string") return;
    const v = value.trim();
    if (v.length < 20 || v.length > 400 || v === token) return;
    token = v;
    announce();
  };

  const fromHeaders = (h) => {
    if (!h) return;
    if (typeof Headers !== "undefined" && h instanceof Headers) return remember(h.get("authorization"));
    if (Array.isArray(h)) {
      for (const pair of h) if (pair && String(pair[0]).toLowerCase() === "authorization") remember(pair[1]);
      return;
    }
    if (typeof h === "object") {
      for (const k of Object.keys(h)) if (k.toLowerCase() === "authorization") remember(h[k]);
    }
  };

  const xhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__dceUrl = String(url);
    return xhrOpen.apply(this, arguments);
  };
  const xhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    try {
      if (String(name).toLowerCase() === "authorization" && DISCORD_API.test(this.__dceUrl || "")) remember(value);
    } catch {}
    return xhrSetHeader.apply(this, arguments);
  };

  window.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : (input && input.url) || String(input);
      if (DISCORD_API.test(url)) {
        fromHeaders(init && init.headers);
        if (input && typeof input === "object" && input.headers) fromHeaders(input.headers);
      }
    } catch {}
    return nativeFetch.apply(this, arguments);
  };

  window.addEventListener("message", async (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d.source !== "dce-rpc") return;

    if (d.type === "probe") {
      if (token) announce();
      return;
    }
    if (typeof d.id !== "number") return;

    const reply = (payload) =>
      window.postMessage({ source: "dce-rpc-result", id: d.id, ...payload }, ORIGIN);

    if (!token) return reply({ error: "no-token" });
    if (typeof d.path !== "string" || !MESSAGES_PATH.test(d.path)) return reply({ error: "bad-path" });

    try {
      const r = await nativeFetch(d.path, {
        method: "GET",
        headers: { accept: "*/*", authorization: token },
      });
      const text = await r.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {}
      reply({
        status: r.status,
        body,
        retryAfter: r.headers.get("retry-after"),
        remaining: r.headers.get("x-ratelimit-remaining"),
        resetAfter: r.headers.get("x-ratelimit-reset-after"),
      });
    } catch (e) {
      reply({ error: "network", message: String((e && e.message) || e) });
    }
  });
})();
