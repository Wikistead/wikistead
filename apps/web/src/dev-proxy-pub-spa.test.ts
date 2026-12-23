// The Vite dev server serves the SPA for /pub navigations instead of proxying them to the API,
// which has no /pub route in dev (it needs PUBLIC_SHELL_INDEX). Boots Vite against a stub upstream.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, type ViteDevServer } from "vite";

const WEB_ROOT = new URL("..", import.meta.url).pathname;

let upstream: Server;
let vite: ViteDevServer;
let base = "";
const upstreamHits: string[] = [];

beforeAll(async () => {
  upstream = createHttpServer((req, res) => {
    upstreamHits.push(req.url ?? "");
    res.writeHead(404, { "content-type": "application/json" }).end('{"statusCode":404}');
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const savedTarget = process.env.API_PROXY_TARGET;
  process.env.API_PROXY_TARGET = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  try {
    vite = await createServer({
      root: WEB_ROOT,
      configFile: `${WEB_ROOT}vite.config.ts`,
      logLevel: "silent",
      server: { port: 0, host: "127.0.0.1", strictPort: false, hmr: false, watch: null },
    });
    await vite.listen();
  } finally {
    if (savedTarget === undefined) delete process.env.API_PROXY_TARGET;
    else process.env.API_PROXY_TARGET = savedTarget;
  }
  const addr = vite.httpServer?.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
}, 60_000);

afterAll(async () => {
  await vite?.close();
  await new Promise<void>((r) => (upstream ? upstream.close(() => r()) : r()));
});

describe("serves the SPA for /pub in the dev proxy", () => {
  it("proxies server routes to the stub upstream", async () => {
    const before = upstreamHits.length;
    const res = await fetch(`${base}/robots.txt`);
    expect(res.status).toBe(404);
    expect(upstreamHits.slice(before)).toEqual(["/robots.txt"]);
  });

  for (const path of ["/pub/8e9752f7-4554-41ce-8018-97ed03c21454", "/pub/space/demo_space"]) {
    it(`${path} serves index.html without proxying`, async () => {
      const before = upstreamHits.length;
      const res = await fetch(`${base}${path}`, { headers: { accept: "text/html" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/html");
      expect(await res.text()).toContain('<div id="root"></div>');
      expect(upstreamHits.slice(before), "/pub navigation was proxied to the API").toEqual([]);
    });
  }
});
