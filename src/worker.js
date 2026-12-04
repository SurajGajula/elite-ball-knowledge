// Elite Ball Knowledge on Cloudflare. Questions are static files under /data (built by GitHub Actions and served from the CDN),
// so this Worker's work doesn't grow with the size of the question library. It only handles what must be live:
// game rooms, pick counts (which shift answer rarity over time) and the answer-suggestion queue.
import { DurableObject } from "cloudflare:workers";

const J = (b, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const str = (v, n) => (v == null ? null : String(v).slice(0, n));
const QID = /^[a-z0-9-]{1,48}$/;

function isEditor(req, env) {
  const k = req.headers.get("x-editor-key") || "";
  const s = env.EDITOR_KEY || "";
  if (!k || !s || k.length !== s.length) return false;
  let d = 0;
  for (let i = 0; i < s.length; i++) d |= k.charCodeAt(i) ^ s.charCodeAt(i);
  return d === 0;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (!p.startsWith("/api/")) return env.ASSETS.fetch(req); // the site and /data/* question files

    // Live game rooms: one Durable Object per 4-letter code.
    if (p.startsWith("/api/room/")) {
      const code = p.split("/")[3] || "";
      if (!/^[a-z]{4}$/.test(code)) return J({ error: "bad room code" }, 400);
      if (req.headers.get("Upgrade") !== "websocket") return J({ error: "expected websocket" }, 426);
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
    }

    const store = env.STORE.get(env.STORE.idFromName("main"));
    try {
      // Pick counts for the questions in a game (?ids=a,b,c), or one question.
      if (p === "/api/stats" && req.method === "GET") {
        const ids = (url.searchParams.get("ids") || "").split(",").filter((x) => QID.test(x)).slice(0, 50);
        return J(await store.stats(ids));
      }
      if (p === "/api/suggestions" && req.method === "GET") return J(await store.suggestions());
      if (p === "/api/suggestions" && req.method === "POST") return J(await store.addSuggestion(await req.json()));
      if (p === "/api/bump" && req.method === "POST") {
        const b = await req.json();
        await store.bump(String(b.pid || ""), Array.isArray(b.keys) ? b.keys : []);
        return J({ ok: 1 });
      }
      if (p === "/api/whoami") return J({ editor: isEditor(req, env), configured: !!env.EDITOR_KEY });
      if (p.startsWith("/api/suggestions/") && req.method === "DELETE") {
        if (!isEditor(req, env)) return J({ error: "editors only" }, 403);
        return J(await store.delSuggestion(decodeURIComponent(p.slice(17))));
      }
      return J({ error: "not found" }, 404);
    } catch (e) {
      return J({ error: String((e && e.message) || e) }, 500);
    }
  },
};

/* ---------------- Store: pick counts and suggestion queue (SQLite) ---------------- */
export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stats(pid TEXT PRIMARY KEY, counts TEXT NOT NULL DEFAULT '{}', total INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS suggestions(id TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER);`);
    // The old in-Worker question builder kept prompts here; questions are static files now.
    try { this.sql.exec("DROP TABLE IF EXISTS prompts"); this.sql.exec("DROP TABLE IF EXISTS builds"); } catch { /* fine */ }
  }
  stats(ids) {
    const out = {};
    for (const id of ids) {
      const r = this.sql.exec("SELECT counts,total FROM stats WHERE pid=?", id).toArray()[0];
      if (r) out[id] = { counts: JSON.parse(r.counts), total: r.total };
    }
    return out;
  }
  suggestions() {
    return this.sql.exec("SELECT id,data,ts FROM suggestions ORDER BY ts DESC LIMIT 200").toArray().map((r) => ({ id: r.id, ts: r.ts, ...JSON.parse(r.data) }));
  }
  delSuggestion(id) { this.sql.exec("DELETE FROM suggestions WHERE id=?", id); return { ok: 1 }; }
  addSuggestion(b) {
    const n = this.sql.exec("SELECT COUNT(*) AS n FROM suggestions").toArray()[0].n;
    if (n >= 2000) throw new Error("review queue is full");
    const kind = b.kind === "prompt" ? "prompt" : "answer";
    const text = String(b.text || "").trim().slice(0, 120);
    if (!text) throw new Error("text required");
    const src = ["lobby", "player", "lab", "wikidata", "ai"].includes(b.src) ? b.src : "lab";
    const url = typeof b.url === "string" && /^https:\/\//.test(b.url) ? b.url.slice(0, 500) : null;
    const data = {
      kind, text, src, url, pid: str(b.pid, 48), ptext: str(b.ptext, 120), answers: str(b.answers, 400),
      yes: Number.isFinite(+b.yes) ? +b.yes : null, no: Number.isFinite(+b.no) ? +b.no : null,
      qid: /^Q\d+$/.test(b.qid || "") ? b.qid : null,
    };
    this.sql.exec("INSERT INTO suggestions(id,data,ts) VALUES(?,?,?)", crypto.randomUUID(), JSON.stringify(data), Date.now());
    return { ok: 1 };
  }
  bump(pid, keys) {
    if (!QID.test(pid) || !keys.length || keys.length > 50) return;
    const row = this.sql.exec("SELECT counts,total FROM stats WHERE pid=?", pid).toArray()[0];
    const counts = row ? JSON.parse(row.counts) : {};
    let total = row ? row.total : 0;
    for (const k of keys) if (typeof k === "string" && /^[a-z0-9]{1,60}$/.test(k)) { counts[k] = (counts[k] || 0) + 1; total++; }
    // Cap distinct keys so a junk-spamming client can't grow a row forever.
    if (Object.keys(counts).length > 2000) return;
    this.sql.exec("INSERT INTO stats(pid,counts,total) VALUES(?,?,?) ON CONFLICT(pid) DO UPDATE SET counts=excluded.counts,total=excluded.total", pid, JSON.stringify(counts), total);
  }
}

/* ---------------- GameRoom: live presence for one room code ---------------- */
// Each player keeps one presence object (name, answer, votes; the host's also holds the game state).
// The room relays changes to everyone. Hibernation keeps idle rooms free; presence is saved to storage.
export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pres = new Map();
    ctx.blockConcurrencyWhile(async () => {
      const live = new Set(ctx.getWebSockets().map((w) => (w.deserializeAttachment() || {}).id));
      const saved = await ctx.storage.list({ prefix: "p:" });
      for (const [k, v] of saved) {
        const id = k.slice(2);
        if (live.has(id)) this.pres.set(id, v);
        else await ctx.storage.delete(k);
      }
    });
  }
  async fetch(req) {
    const cid = new URL(req.url).searchParams.get("cid") || "";
    if (!/^[a-z0-9]{10,16}$/.test(cid)) return new Response("bad client id", { status: 400 });
    if (this.ctx.getWebSockets().length >= 40) return new Response("room full", { status: 429 });
    // A reconnect from the same tab replaces its old socket and keeps its seat.
    for (const w of this.ctx.getWebSockets()) {
      if ((w.deserializeAttachment() || {}).id === cid) { try { w.close(4000, "replaced"); } catch {} }
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: cid });
    const peers = [...this.pres].map(([peer, presence]) => ({ peer, presence }));
    server.send(JSON.stringify({ t: "hello", id: cid, peers }));
    return new Response(null, { status: 101, webSocket: client });
  }
  send(msg, except) {
    const s = JSON.stringify(msg);
    for (const w of this.ctx.getWebSockets()) {
      if (w === except) continue;
      try { w.send(s); } catch {}
    }
  }
  async webSocketMessage(ws, m) {
    if (typeof m !== "string" || m.length > 256000) return;
    let d;
    try { d = JSON.parse(m); } catch { return; }
    const id = (ws.deserializeAttachment() || {}).id;
    if (!id || d.t !== "p" || !d.p || typeof d.p !== "object" || Array.isArray(d.p)) return;
    this.pres.set(id, d.p);
    await this.ctx.storage.put("p:" + id, d.p);
    this.send({ t: "peer", peer: id, presence: d.p });
  }
  async gone(ws) {
    const id = (ws.deserializeAttachment() || {}).id;
    if (!id) return;
    const still = this.ctx.getWebSockets().some((w) => w !== ws && (w.deserializeAttachment() || {}).id === id && w.readyState === 1);
    if (still) return;
    this.pres.delete(id);
    await this.ctx.storage.delete("p:" + id);
    this.send({ t: "left", peer: id }, ws);
  }
  async webSocketClose(ws) { try { ws.close(); } catch {} await this.gone(ws); }
  async webSocketError(ws) { await this.gone(ws); }
}
