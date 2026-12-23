// The static document an extension's frame loads, and its bootstrap script. The extension's code
// arrives in the `wks/init` message over the MessagePort and runs as a function taking `wks`. The
// shell is identical for every extension. Only the CSP header differs, by the admin's domain grant.

export const FRAME_SHELL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}</style>
</head><body><div id="root"></div><script src="boot.js"></script></body></html>
`

// The frame side of the port protocol. Plain ES2020 with no dependencies. Part of the trust
// boundary, so keep it short:
//   - it accepts exactly one port, from the first window message that carries one. Every later window
//     message is ignored (the host never talks on `window` after that, and neither does this script).
//   - `wks/init` runs the code once. A second init is ignored.
//   - its height goes out as `ui/notifications/size-changed`, the only number the host reads back.
export const FRAME_BOOT_JS = `(() => {
  "use strict";
  let port = null, started = false, seq = 0;
  const pending = new Map(), handlers = Object.create(null);
  const send = (m) => { if (port) port.postMessage(m); };
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params: params || {} });
  });
  const notify = (method, params) => send({ jsonrpc: "2.0", method, params: params || {} });
  window.addEventListener("message", (ev) => {
    if (port || !ev.data || ev.data.type !== "wks-port" || !ev.ports || ev.ports.length !== 1) return;
    port = ev.ports[0];
    port.onmessage = onPort;
  });
  async function onPort(ev) {
    const m = ev.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.method === undefined) {
      const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
      if (m.error) p.reject(new Error(String(m.error.message))); else p.resolve(m.result);
      return;
    }
    if (m.method === "wks/init") return init(m.params || {});
    const h = handlers[m.method];
    if (!h) { if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } }); return; }
    try { const r = await h(m.params || {}); if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: r === undefined ? null : r }); }
    catch (e) { if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: String(e && e.message || e) } }); }
  }
  function init(p) {
    if (started || typeof p.code !== "string") return;
    started = true;
    const root = document.getElementById("root");
    let last = -1;
    const report = () => {
      const h = Math.ceil(document.documentElement.scrollHeight);
      if (h !== last) { last = h; notify("ui/notifications/size-changed", { height: Math.min(h, 20000) }); }
    };
    new ResizeObserver(report).observe(document.body);
    const wks = Object.freeze({
      root, mode: p.mode, source: p.source, theme: p.theme, file: p.file,
      request, notify, on: (method, fn) => { handlers[method] = fn; },
    });
    request("ui/initialize", {}).catch(() => {});
    try { Promise.resolve(new Function("wks", p.code)(wks)).then(report, () => notify("wks/exit", { error: "extension failed" })); }
    catch (e) { notify("wks/exit", { error: "extension failed" }); }
  }
})();
`
