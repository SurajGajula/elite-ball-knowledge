// Local dev server: runs the real Worker code (src/worker.js, src/room.js) with small stand-ins for
// Durable Objects, WebSocket hibernation, alarms, SQLite storage and static assets.
// Usage: node dev/server.mjs [port]   (needs esbuild and ws; see dev/README.md)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const NM = process.env.NODE_TOOLS || "/opt/npm-tools/node_modules";
const esbuild = require(NM + "/esbuild");
const { WebSocketServer } = require(NM + "/ws");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = +(process.argv[2] || process.env.PORT || 8787);

// Bundle the worker with the cloudflare:workers shim.
const out = path.join(ROOT, "dev/.build/worker.mjs");
await esbuild.build({ entryPoints: [path.join(ROOT, "src/worker.js")], bundle: true, format: "esm", platform: "neutral", outfile: out,
  plugins: [{ name: "cf", setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: path.join(ROOT, "dev/cf-shim.js") })); } }], logLevel: "error" });

// Responses with status 101 (WebSocket upgrades) aren't allowed by Node's Response.
const OrigResponse = globalThis.Response;
globalThis.Response = class extends OrigResponse {
  constructor(body, init) { if (init && init.status === 101) { super(null, { status: 200 }); this.webSocket = init.webSocket; this.upgrade = true; } else super(body, init); }
};
const cacheStore = new Map();
globalThis.caches = { default: { async match(r) { const e = cacheStore.get(r.url); return e && e.exp > Date.now() ? e.res.clone() : undefined; }, async put(r, res) { cacheStore.set(r.url, { res: res.clone(), exp: Date.now() + 30000 }); } } };

// One end of a WebSocketPair: the server side is held by the Durable Object, the client side by our ws bridge.
class FakeSocket {
  constructor() { this.readyState = 1; this.att = null; this.peer = null; this.real = null; }
  serializeAttachment(v) { this.att = JSON.parse(JSON.stringify(v)); }
  deserializeAttachment() { return this.att; }
  send(s) { if (this.readyState !== 1) throw new Error("closed"); if (this.real && this.real.readyState === 1) this.real.send(s); }
  close(code, reason) { if (this.readyState >= 2) return; this.readyState = 3; if (this.real) try { this.real.close(code || 1000, reason); } catch {} }
}
globalThis.WebSocketPair = function () { const a = new FakeSocket(), b = new FakeSocket(); a.peer = b; b.peer = a; return { 0: a, 1: b }; };

const mod = await import(out + "?t=" + Date.now());
const dbDir = path.join(ROOT, "dev/.state"); fs.mkdirSync(dbDir, { recursive: true });

function makeStorage(name) {
  const kv = new Map();
  const db = new DatabaseSync(":memory:");
  let alarm = null, timer = null, owner = null;
  const st = {
    async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : undefined; },
    async put(k, v) { kv.set(k, structuredClone(v)); },
    async delete(k) { if (Array.isArray(k)) { k.forEach((x) => kv.delete(x)); return k.length; } return kv.delete(k); },
    async list({ prefix = "" } = {}) { return new Map([...kv].filter(([k]) => k.startsWith(prefix)).sort().map(([k, v]) => [k, structuredClone(v)])); },
    async deleteAll() { kv.clear(); },
    async setAlarm(t) { alarm = t; clearTimeout(timer); timer = setTimeout(async () => { alarm = null; try { await owner.alarm(); } catch (e) { console.error("alarm", e); } }, Math.max(0, t - Date.now())); },
    async getAlarm() { return alarm; },
    async deleteAlarm() { alarm = null; clearTimeout(timer); },
    sql: { exec(q, ...args) {
      const parts = q.split(";").map((x) => x.trim()).filter(Boolean);
      if (parts.length > 1) { for (const p of parts) db.exec(p); return { toArray: () => [] }; }
      const stmt = db.prepare(q);
      if (/^\s*(select|with)/i.test(q)) { const rows = stmt.all(...args); return { toArray: () => rows }; }
      stmt.run(...args); return { toArray: () => [] };
    } },
  };
  return { st, setOwner(o) { owner = o; } };
}
function namespace(Cls, env, name) {
  const objs = new Map();
  return {
    idFromName: (n) => n,
    get(id) {
      if (!objs.has(id)) {
        const sockets = new Set();
        const { st, setOwner } = makeStorage(id);
        let ready = Promise.resolve();
        const ctx = { storage: st, id,
          blockConcurrencyWhile(fn) { ready = fn(); return ready; },
          acceptWebSocket(ws) { sockets.add(ws); ws.owner = obj; },
          getWebSockets() { return [...sockets].filter((w) => w.readyState < 3 || w.closing); },
          waitUntil(p) { Promise.resolve(p).catch(() => {}); },
          _sockets: sockets };
        const obj = new Cls(ctx, env);
        setOwner(obj);
        obj._ready = () => ready;
        objs.set(id, obj);
      }
      const obj = objs.get(id);
      // RPC-style stub: every method call waits for the constructor's blockConcurrencyWhile.
      return new Proxy({}, { get(_, m) { return async (...a) => { await obj._ready(); const r = await obj[m](...a); return r === undefined ? r : structuredClone(r instanceof Response ? null : r) ?? r; }; } });
    },
    _objs: objs,
  };
}
const env = {
  ASSETS: { async fetch(req) {
    const u = new URL(typeof req === "string" ? req : req.url);
    let p = decodeURIComponent(u.pathname); if (p.endsWith("/")) p += "index.html";
    const f = path.join(ROOT, "public", path.normalize(p).replace(/^(\.\.[/\\])+/, ""));
    if (!f.startsWith(path.join(ROOT, "public")) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return new OrigResponse("not found", { status: 404 });
    const type = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css" }[path.extname(f)] || "application/octet-stream";
    return new OrigResponse(fs.readFileSync(f), { headers: { "content-type": type } });
  } },
};
// NO_ROOM_ASSETS=1: rooms can't read static files themselves (tests the fallbacks).
const roomEnv = process.env.NO_ROOM_ASSETS ? new Proxy(env, { get: (t, k) => (k === "ASSETS" ? { fetch: async () => { throw new Error("no assets"); } } : t[k]) }) : env;
env.ROOMS = namespace(mod.GameRoom, roomEnv, "ROOMS");
env.STORE = namespace(mod.Store, env, "STORE");
// The room's fetch returns a Response; the namespace stub above clones results, so rooms get a raw-call path.
const roomFetch = async (code, req) => { const st = env.ROOMS; st.get(code); const obj = st._objs.get(code); await obj._ready(); return obj.fetch(req); };

const wss = new WebSocketServer({ noServer: true });
const server = http.createServer(async (req, res) => {
  const body = await new Promise((ok) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => ok(Buffer.concat(c))); });
  const r = new Request("http://localhost:" + PORT + req.url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body });
  try {
    const out = await mod.default.fetch(r, env, { waitUntil() {} });
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  } catch (e) { console.error(e); res.writeHead(500); res.end(String(e)); }
});
server.on("upgrade", async (req, sock, head) => {
  const u = new URL("http://localhost" + req.url), code = u.pathname.split("/")[3];
  const r = new Request("http://localhost:" + PORT + req.url, { headers: { Upgrade: "websocket" } });
  // Validate through the Worker first (status codes), then hand the socket to the room.
  const front = await mod.default.fetch(new Request(r.url, { headers: { Upgrade: "nope" } }), env, { waitUntil() {} }).catch(() => null);
  if (front && front.status === 400) { sock.destroy(); return; }
  const out = await roomFetch(code, r);
  if (!out.upgrade) { sock.write(`HTTP/1.1 ${out.status} X\r\n\r\n`); sock.destroy(); return; }
  const client = out.webSocket, serverSide = client.peer, obj = serverSide.owner;
  wss.handleUpgrade(req, sock, head, (ws) => {
    serverSide.real = ws;
    ws.on("message", async (data) => { try { await obj.webSocketMessage(serverSide, data.toString()); } catch (e) { console.error("msg", e); } });
    ws.on("close", async () => { serverSide.closing = true; serverSide.readyState = 2; try { await obj.webSocketClose(serverSide, 1000, "", true); } catch (e) { console.error("close", e); } serverSide.readyState = 3; serverSide.closing = false; obj.ctx._sockets.delete(serverSide); });
  });
});
server.listen(PORT, () => console.log("dev server on http://localhost:" + PORT));
