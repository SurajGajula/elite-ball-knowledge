// Elite Ball Knowledge on Cloudflare. Questions are static files under /data (built by GitHub Actions and served from the CDN),
// so this Worker's work doesn't grow with the size of the question library. It only handles what must be live:
// game rooms (src/room.js), pick counts (which shift answer rarity over time), the daily question, custom packs
// and the answer-suggestion queue.
import { DurableObject } from "cloudflare:workers";
import { getStats, getDaily, createPack, getPack, mainStore, listMisses, libStore, libFile, rankedStore } from "./stats.js";
import { clean } from "../public/core.js";
import { fromBuild } from "./oidc.js";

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

export { GameRoom } from "./room.js";
const RK = { start: 1000 };
const season = () => new Date().toISOString().slice(0, 7); // monthly seasons, "2026-12"
const rkTier = (r) => (r < 900 ? 0 : r < 1100 ? 1 : r < 1300 ? 2 : r < 1500 ? 3 : 4);
const BOTS = ["Rookie Bot", "Starter Bot", "All-Star Bot", "MVP Bot", "GOAT Bot"];

// Room codes: 4 letters for party games, "s" + 11 characters for private solo and daily games.
// "d" + 11 characters for 1v1 duels.
const ROOM = /^([a-z]{4}|[sd][a-z0-9]{11})$/;
const PID = /^[a-z0-9]{10,16}$/;

// The game also runs on OpenGame (another origin), so the public API and question library answer any origin.
// Nothing here uses cookies or origin-based trust (ranked uploads are signed tokens), so this opens nothing new.
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" };
export default {
  async fetch(req, env, ctx) {
    const p0 = new URL(req.url).pathname, open = p0.startsWith("/api/") || p0.startsWith("/data/");
    if (open && req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const res = await route(req, env, ctx);
    if (!open || res.status === 101 || res.webSocket) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
    return out;
  },
};
async function route(req, env, ctx) {
  {
    const url = new URL(req.url);
    const p = url.pathname;
    // Question library: from the Store (edge-cached briefly), else the static copy while it fills.
    if (p.startsWith("/data/") && req.method === "GET") {
      const cache = caches.default, ck = new Request(url.origin + p), fresh = url.searchParams.has("fresh");
      const hit = fresh ? null : await cache.match(ck).catch(() => null);
      if (hit) return hit;
      const body = await libFile(env, p);
      if (body == null) return env.ASSETS.fetch(req);
      const res = new Response(body, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${p.startsWith("/data/q/") ? 300 : 60}` } });
      if (!fresh) ctx.waitUntil(cache.put(ck, res.clone()).catch(() => {}));
      return res;
    }
    if (!p.startsWith("/api/")) return env.ASSETS.fetch(req); // the site

    // Live game rooms: one Durable Object per code.
    if (p.startsWith("/api/room/")) {
      const code = p.split("/")[3] || "";
      if (!ROOM.test(code)) return J({ error: "bad room code" }, 400);
      if (req.headers.get("Upgrade") !== "websocket") return J({ error: "expected websocket" }, 426);
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
    }

    try {
      // Pick counts for the questions in a game (?ids=a,b,c). Briefly cached at the edge: they change slowly.
      if (p === "/api/stats" && req.method === "GET") {
        const ids = (url.searchParams.get("ids") || "").split(",").filter((x) => QID.test(x)).slice(0, 50);
        const cache = caches.default, ck = new Request(url.origin + "/api/stats?ids=" + ids.join(","));
        const hit = await cache.match(ck).catch(() => null);
        if (hit) return hit;
        const res = new Response(JSON.stringify(await getStats(env, ids)), { headers: { "content-type": "application/json", "cache-control": "public, max-age=30" } });
        ctx.waitUntil(cache.put(ck, res.clone()).catch(() => {}));
        return res;
      }
      // Library uploads from the GitHub build, signed with its GitHub Actions identity token (no shared secret).
      // The body goes to the Store unparsed: this Worker only checks who sent it.
      if ((p === "/api/lib/put" || p === "/api/lib/commit") && req.method === "POST") {
        if (!(await fromBuild(req))) return J({ error: "builds only" }, 403);
        const lib = libStore(env), text = await req.text();
        return J(p.endsWith("put") ? await lib.libPut(text) : await lib.libCommit(text));
      }
      if (p === "/api/lib/list" && req.method === "GET") return J(await libStore(env).libList());
      if (p === "/api/misses" && req.method === "GET") return J(await listMisses(env, Math.max(2, +url.searchParams.get("min") || 3)));
      // Ranked 1v1: the queue (polled while waiting), my rating, the leaderboard.
      if (p === "/api/ranked/queue" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        if (!PID.test(b.pid || "")) return J({ error: "bad player id" }, 400);
        const rk = rankedStore(env), out = await rk.rkQueue(b.pid, clean(b.nick || "").trim().slice(0, 16) || "player");
        if (out.make) {
          await env.ROOMS.get(env.ROOMS.idFromName(out.code)).initDuel(out.code, [b.pid, out.oppPid], true, url.origin, { ratings: { [b.pid]: out.myR, [out.oppPid]: out.oppR } });
          await rk.rkReady(out.oppPid);
        }
        return J({ wait: out.wait, n: out.n, code: out.code, opp: out.opp });
      }
      // Nobody in the queue: a bot near your rating. Counts half.
      if (p === "/api/ranked/bot" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        if (!PID.test(b.pid || "")) return J({ error: "bad player id" }, 400);
        const rk = rankedStore(env); await rk.rkLeave(b.pid);
        const me = await rk.rkMe(b.pid), t = rkTier(me.r);
        const code = "d" + Array.from(crypto.getRandomValues(new Uint8Array(11)), (x) => "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]).join("");
        await env.ROOMS.get(env.ROOMS.idFromName(code)).initDuel(code, [b.pid, "bot"], true, url.origin,
          { ratings: { [b.pid]: me.r, bot: me.r }, bot: { nick: BOTS[t], r: me.r, skill: Math.max(0, Math.min(1, (me.r - 700) / 1000)) } });
        return J({ code });
      }
      if (p === "/api/ranked/leave" && req.method === "POST") { const b = await req.json().catch(() => ({})); if (PID.test(b.pid || "")) await rankedStore(env).rkLeave(b.pid); return J({ ok: 1 }); }
      if (p === "/api/ranked/me" && req.method === "GET") { const pid = url.searchParams.get("pid") || ""; return J(PID.test(pid) ? await rankedStore(env).rkMe(pid) : { error: "bad player id" }, PID.test(pid) ? 200 : 400); }
      if (p === "/api/ranked/top" && req.method === "GET") return J(await rankedStore(env).rkTop(50));
      if (p === "/api/daily" && req.method === "GET") return J(await getDaily(env, url.origin));
      if (p === "/api/packs" && req.method === "POST") return J(await createPack(env, await req.json()));
      if (p.startsWith("/api/packs/") && req.method === "GET") {
        const id = p.slice(11);
        if (!/^[a-z0-9]{6}$/.test(id)) return J({ error: "bad pack code" }, 400);
        const pack = await getPack(env, id);
        return pack ? J({ id, ...pack }) : J({ error: "no such pack" }, 404);
      }
      const store = mainStore(env);
      if (p === "/api/suggestions" && req.method === "GET") return J(await store.suggestions());
      if (p === "/api/suggestions" && req.method === "POST") return J(await store.addSuggestion(await req.json()));
      if (p === "/api/bump" && req.method === "POST") return J({ ok: 1 }); // rooms record picks themselves now
      if (p === "/api/whoami") return J({ editor: isEditor(req, env), configured: !!env.EDITOR_KEY });
      if (p.startsWith("/api/suggestions/") && req.method === "DELETE") {
        if (!isEditor(req, env)) return J({ error: "editors only" }, 403);
        return J(await store.delSuggestion(decodeURIComponent(p.slice(17))));
      }
      return J({ error: "not found" }, 404);
    } catch (e) {
      return J({ error: String((e && e.message) || e) }, e && e.status ? e.status : 500);
    }
  }
}

/* ---------------- Store: pick counts and suggestion queue (SQLite) ---------------- */
export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stats(pid TEXT PRIMARY KEY, counts TEXT NOT NULL DEFAULT '{}', total INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS suggestions(id TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS daily(date TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS daily_scores(date TEXT NOT NULL, score INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(date, score));
      CREATE TABLE IF NOT EXISTS packs(id TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER);
      CREATE TABLE IF NOT EXISTS misses(pid TEXT NOT NULL, k TEXT NOT NULL, text TEXT, n INTEGER NOT NULL, rooms INTEGER NOT NULL, ts INTEGER, PRIMARY KEY(pid, k));`);
    try { this.sql.exec("ALTER TABLE misses ADD COLUMN reports INTEGER NOT NULL DEFAULT 0"); } catch { /* already there */ }
    // The old in-Worker question builder kept prompts here; questions are static files now.
    try { this.sql.exec("DROP TABLE IF EXISTS prompts"); this.sql.exec("DROP TABLE IF EXISTS builds"); } catch { /* fine */ }
  }
  /* Ranked 1v1 ("ranked" instance): ratings, the matchmaking queue, and results. */
  rkInit() {
    if (this.rkTables) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ratings(pid TEXT PRIMARY KEY, nick TEXT, r REAL NOT NULL, g INTEGER NOT NULL, w INTEGER NOT NULL, ts INTEGER);
      CREATE TABLE IF NOT EXISTS queue(pid TEXT PRIMARY KEY, nick TEXT, r REAL, since INTEGER, seen INTEGER, code TEXT, opp TEXT, ready INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS matches(code TEXT PRIMARY KEY, ts INTEGER)`);
    // Added later: win streaks and monthly seasons.
    for (const c of ["streak INTEGER DEFAULT 0", "best INTEGER DEFAULT 0", "season TEXT", "sg INTEGER DEFAULT 0", "sw INTEGER DEFAULT 0", "badges TEXT"]) {
      try { this.sql.exec("ALTER TABLE ratings ADD COLUMN " + c); } catch { /* already there */ }
    }
    this.rkTables = true;
  }
  // A row brought into the current season: a new month moves the rating halfway back to the start and keeps a
  // badge of the best tier reached last season.
  rkRow(pid) {
    this.rkInit();
    const row = this.sql.exec("SELECT * FROM ratings WHERE pid=?", pid).toArray()[0] || null, cur = season();
    if (row && row.season !== cur) {
      const badges = JSON.parse(row.badges || "{}");
      if (row.season && row.sg > 0) badges[row.season] = rkTier(row.r);
      row.r = RK.start + (row.r - RK.start) / 2; row.sg = 0; row.sw = 0; row.season = cur; row.badges = JSON.stringify(badges);
      this.sql.exec("UPDATE ratings SET r=?, sg=0, sw=0, season=?, badges=? WHERE pid=?", row.r, cur, row.badges, pid);
    }
    return row;
  }
  rkMe(pid) {
    const row = this.rkRow(pid), r = row ? row.r : RK.start, cur = season();
    const rank = row && row.sg ? this.sql.exec("SELECT COUNT(*) AS n FROM ratings WHERE r>? AND sg>0 AND season=?", r, cur).toArray()[0].n + 1 : null;
    return { r: Math.round(r), g: row ? row.g : 0, w: row ? row.w : 0, sg: row ? row.sg : 0, sw: row ? row.sw : 0, streak: row ? row.streak || 0 : 0, best: row ? row.best || 0 : 0,
      badges: row ? JSON.parse(row.badges || "{}") : {}, season: cur, rank, players: this.sql.exec("SELECT COUNT(*) AS n FROM ratings WHERE sg>0 AND season=?", cur).toArray()[0].n };
  }
  rkTop(n = 50) {
    this.rkInit();
    return this.sql.exec("SELECT nick, r, sg, sw, streak FROM ratings WHERE sg>0 AND season=? ORDER BY r DESC LIMIT ?", season(), n).toArray().map((x) => ({ nick: x.nick, r: Math.round(x.r), g: x.sg, w: x.sw, streak: x.streak || 0 }));
  }
  // Called every ~2s by a waiting player. Pairs the two closest ratings, widening the window the longer either
  // has waited. Returns { wait } or { code, opp, make } (make: this caller's request should set the room up).
  rkQueue(pid, nick) {
    this.rkInit();
    const now = Date.now();
    this.sql.exec("DELETE FROM queue WHERE seen < ? AND code IS NULL", now - 8000);
    this.sql.exec("DELETE FROM queue WHERE seen < ?", now - 60000);
    const mine = this.sql.exec("SELECT * FROM queue WHERE pid=?", pid).toArray()[0];
    if (mine && mine.code) {
      if (!mine.ready) { this.sql.exec("UPDATE queue SET seen=? WHERE pid=?", now, pid); return { wait: 1 }; }
      this.sql.exec("DELETE FROM queue WHERE pid=?", pid);
      return { code: mine.code, opp: mine.opp };
    }
    const r = this.rkRow(pid)?.r ?? RK.start, since = mine ? mine.since : now;
    this.sql.exec("INSERT INTO queue(pid,nick,r,since,seen) VALUES(?,?,?,?,?) ON CONFLICT(pid) DO UPDATE SET nick=excluded.nick, seen=excluded.seen", pid, nick, r, since, now);
    let best = null;
    for (const o of this.sql.exec("SELECT * FROM queue WHERE pid<>? AND code IS NULL", pid).toArray()) {
      const waited = (now - Math.min(since, o.since)) / 1000, gap = Math.abs(o.r - r);
      if (gap <= 100 + 25 * waited && (!best || gap < Math.abs(best.r - r))) best = o;
    }
    const waiting = this.sql.exec("SELECT COUNT(*) AS n FROM queue WHERE code IS NULL").toArray()[0].n;
    if (!best) return { wait: 1, n: waiting };
    const code = "d" + Array.from(crypto.getRandomValues(new Uint8Array(11)), (x) => "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]).join("");
    this.sql.exec("UPDATE queue SET code=?, opp=?, ready=0 WHERE pid=?", code, nick, best.pid);
    this.sql.exec("DELETE FROM queue WHERE pid=?", pid);
    return { code, opp: best.nick, oppPid: best.pid, make: 1, myR: Math.round(r), oppR: Math.round(best.r) };
  }
  rkReady(pid) { this.rkInit(); this.sql.exec("UPDATE queue SET ready=1 WHERE pid=?", pid); }
  rkLeave(pid) { this.rkInit(); this.sql.exec("DELETE FROM queue WHERE pid=? AND code IS NULL", pid); }
  // Elo, K 40 for a player's first 10 games then 24. Once per match code. A bot match (the bot isn't stored)
  // moves the player's rating half as much.
  rkResult(code, win, lose) {
    this.rkInit();
    if (this.sql.exec("SELECT code FROM matches WHERE code=?", code).toArray().length) return null;
    this.sql.exec("INSERT INTO matches(code,ts) VALUES(?,?)", code, Date.now());
    const blank = { r: RK.start, g: 0, w: 0, streak: 0, best: 0, sg: 0, sw: 0, badges: "{}" };
    const W = (win.bot ? { ...blank, r: win.r } : this.rkRow(win.pid)) || blank, L = (lose.bot ? { ...blank, r: lose.r } : this.rkRow(lose.pid)) || blank;
    const half = win.bot || lose.bot ? 0.5 : 1, e = 1 / (1 + 10 ** ((L.r - W.r) / 400));
    const kw = (W.g < 10 ? 40 : 24) * half, kl = (L.g < 10 ? 40 : 24) * half;
    const dw = Math.max(1, Math.round(kw * (1 - e))), dl = -Math.max(1, Math.round(kl * (1 - e)));
    const out = {};
    const up = (who, row, d, won) => {
      if (who.bot) return;
      const r = Math.max(100, row.r + d), streak = won ? Math.max(0, row.streak || 0) + 1 : 0, best = Math.max(row.best || 0, streak);
      this.sql.exec(`INSERT INTO ratings(pid,nick,r,g,w,ts,streak,best,season,sg,sw,badges) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(pid) DO UPDATE SET nick=excluded.nick, r=excluded.r, g=excluded.g, w=excluded.w, ts=excluded.ts, streak=excluded.streak, best=excluded.best, season=excluded.season, sg=excluded.sg, sw=excluded.sw`,
        who.pid, who.nick, r, row.g + 1, row.w + (won ? 1 : 0), Date.now(), streak, best, season(), (row.sg || 0) + 1, (row.sw || 0) + (won ? 1 : 0), row.badges || "{}");
      out[who.pid] = { d, r: Math.round(r), streak };
    };
    up(win, W, dw, true); up(lose, L, dl, false);
    return out;
  }

  /* Question library ("lib" instance): one row per served file. */
  libInit() {
    if (this.libReady) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS lib(path TEXT PRIMARY KEY, body TEXT NOT NULL, h TEXT, meta TEXT, ts INTEGER)`);
    this.libReady = true;
  }
  libGet(path) {
    this.libInit();
    const r = this.sql.exec("SELECT body FROM lib WHERE path=?", path).toArray()[0];
    return r ? r.body : null;
  }
  // Path -> content hash, so a build uploads only what changed.
  libList() {
    this.libInit();
    const out = {};
    for (const r of this.sql.exec("SELECT path,h FROM lib").toArray()) out[r.path] = r.h;
    return out;
  }
  // { files: [{ path: "q/<id>", body: "<json>", h }] }
  libPut(text) {
    this.libInit();
    const { files } = JSON.parse(text), now = Date.now();
    let n = 0;
    for (const f of files || []) {
      if (!/^q\/[a-z0-9-]{1,60}$/.test(f.path) || typeof f.body !== "string" || f.body.length > 1.9e6) continue;
      let meta = null;
      try { const d = JSON.parse(f.body); meta = d.meta || { id: d.id, text: d.text, topic: d.topic, topicId: d.topicId, n: (d.answers || []).length, ...(d.note ? { note: d.note } : {}) }; } catch { continue; }
      this.sql.exec("INSERT INTO lib(path,body,h,meta,ts) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET body=excluded.body,h=excluded.h,meta=excluded.meta,ts=excluded.ts", f.path, f.body, String(f.h || ""), JSON.stringify(meta), now);
      n++;
    }
    return { ok: 1, n };
  }
  // { index, log, started }: drop questions this build no longer has (unless uploaded since it started, by a
  // build running alongside), then rebuild index.json from every stored question.
  libCommit(text) {
    this.libInit();
    const { index, log, started } = JSON.parse(text);
    const keep = new Set((index.questions || []).map((q) => "q/" + q.id));
    let dropped = 0;
    for (const r of this.sql.exec("SELECT path,ts FROM lib WHERE path LIKE 'q/%'").toArray()) {
      if (!keep.has(r.path) && r.ts < +started) { this.sql.exec("DELETE FROM lib WHERE path=?", r.path); dropped++; }
    }
    const topicIds = new Set((index.topics || []).map((t) => t.id));
    const questions = [];
    for (const r of this.sql.exec("SELECT meta FROM lib WHERE path LIKE 'q/%'").toArray()) {
      const m = JSON.parse(r.meta || "null");
      if (m && topicIds.has(m.topicId)) questions.push(m);
    }
    questions.sort((a, b) => a.topicId.localeCompare(b.topicId) || a.text.localeCompare(b.text));
    const minA = index.minAnswers || 20, minQ = index.minQuestions || 20, ids = new Set(questions.map((q) => q.id));
    const topics = (index.topics || []).map((t) => { const n = questions.filter((q) => q.topicId === t.id && q.n >= minA).length; return { ...t, questions: n, playable: n >= minQ }; });
    const out = { ...index, built: new Date().toISOString(), topics, questions, skipped: (index.skipped || []).filter((s) => !ids.has(s.id)) };
    const now = Date.now();
    this.sql.exec("INSERT INTO lib(path,body,ts) VALUES('index',?,?) ON CONFLICT(path) DO UPDATE SET body=excluded.body,ts=excluded.ts", JSON.stringify(out), now);
    if (log) this.sql.exec("INSERT INTO lib(path,body,ts) VALUES('build-log',?,?) ON CONFLICT(path) DO UPDATE SET body=excluded.body,ts=excluded.ts", JSON.stringify(log), now);
    return { ok: 1, questions: questions.length, dropped, playable: topics.filter((t) => t.playable).length };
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
  // Shards: each question's counts live in their own Store ("q:<id>"). Counts recorded before sharding
  // stay in "main"; a shard copies them over the first time it's asked.
  async seedFromMain(pid) {
    if (this.sql.exec("SELECT 1 FROM stats WHERE pid=?", pid).toArray().length) return;
    if (this.sql.exec("SELECT 1 FROM meta WHERE k=?", "seeded:" + pid).toArray().length) return;
    let r = null;
    try { r = (await this.env.STORE.get(this.env.STORE.idFromName("main")).stats([pid]))[pid]; } catch { return; }
    if (r && !this.sql.exec("SELECT 1 FROM stats WHERE pid=?", pid).toArray().length)
      this.sql.exec("INSERT INTO stats(pid,counts,total) VALUES(?,?,?)", pid, JSON.stringify(r.counts), r.total);
    this.sql.exec("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)", "seeded:" + pid, "1");
  }
  async statsFor(pid) { await this.seedFromMain(pid); return this.stats([pid])[pid] || null; }
  async bumpShard(pid, keys) { await this.seedFromMain(pid); this.bump(pid, keys); return { ok: 1 }; }

  // Missed answers (in the "misses" Store). n = players who typed it, rooms = rounds it came up in.
  missAdd(pid, rows) {
    const now = Date.now();
    for (const r of rows.slice(0, 200)) {
      const k = String(r.k || "").slice(0, 60), text = String(r.text || "").slice(0, 40), n = Math.max(1, Math.min(40, +r.n || 1));
      if (!k) continue;
      if (r.report) { this.sql.exec("INSERT INTO misses(pid,k,text,n,rooms,ts,reports) VALUES(?,?,?,0,0,?,1) ON CONFLICT(pid,k) DO UPDATE SET reports=reports+1, ts=excluded.ts", pid, k, text, now); continue; }
      this.sql.exec("INSERT INTO misses(pid,k,text,n,rooms,ts) VALUES(?,?,?,?,1,?) ON CONFLICT(pid,k) DO UPDATE SET n=n+excluded.n, rooms=rooms+1, ts=excluded.ts", pid, k, text, n, now);
    }
    return { ok: 1 };
  }
  missList(min) {
    // Reported answers (a player said "this should count") are always listed; others once several players typed them.
    return this.sql.exec("SELECT pid,k,text,n,rooms,reports FROM misses WHERE (n>=? AND rooms>=2) OR reports>=1 ORDER BY reports DESC, n DESC LIMIT 2000", min).toArray();
  }

  // Daily question and its scores (in the "daily" Store).
  dailyGet(date) { const r = this.sql.exec("SELECT data FROM daily WHERE date=?", date).toArray()[0]; return r ? JSON.parse(r.data) : null; }
  dailyRecent(n) { return this.sql.exec("SELECT data FROM daily ORDER BY date DESC LIMIT ?", n).toArray().map((r) => JSON.parse(r.data).id); }
  dailySet(date, pick) { const have = this.dailyGet(date); if (have) return have; this.sql.exec("INSERT INTO daily(date,data) VALUES(?,?)", date, JSON.stringify(pick)); return pick; }
  dailySubmit(date, score) {
    score = Math.max(0, Math.min(1e6, Math.floor(+score || 0)));
    this.sql.exec("INSERT INTO daily_scores(date,score,n) VALUES(?,?,1) ON CONFLICT(date,score) DO UPDATE SET n=n+1", date, score);
    const below = this.sql.exec("SELECT COALESCE(SUM(n),0) AS c FROM daily_scores WHERE date=? AND score<?", date, score).toArray()[0].c;
    const all = this.sql.exec("SELECT COALESCE(SUM(n),0) AS c FROM daily_scores WHERE date=?", date).toArray()[0].c;
    return { players: all, beat: all > 1 ? Math.round((100 * below) / (all - 1)) : null };
  }

  // Custom question packs (in the "packs" Store): made by players, shared by a 6-character code.
  packCreate(b) {
    const name = String(b && b.name || "").trim().slice(0, 60) || "Custom pack";
    const qs = (Array.isArray(b && b.questions) ? b.questions : []).slice(0, 50).map((q) => ({
      text: String(q && q.text || "").trim().slice(0, 100),
      note: String(q && q.note || "").trim().slice(0, 140),
      answers: (Array.isArray(q && q.answers) ? q.answers : String(q && q.answers || "").split("\n")).map((x) => String(x).trim().slice(0, 120)).filter(Boolean).slice(0, 1000),
    })).filter((q) => q.text && q.answers.length >= 5);
    if (!qs.length) throw Object.assign(new Error("Add at least one question with 5 or more answers"), { status: 400 });
    const data = JSON.stringify({ name, questions: qs });
    if (data.length > 400000) throw Object.assign(new Error("That pack is too big (keep it under about 400 KB)"), { status: 400 });
    if (this.sql.exec("SELECT COUNT(*) AS n FROM packs").toArray()[0].n >= 200000) throw new Error("pack storage is full");
    const A = "abcdefghjkmnpqrstuvwxyz23456789";
    for (let i = 0; i < 20; i++) {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => A[x % A.length]).join("");
      if (this.sql.exec("SELECT 1 FROM packs WHERE id=?", id).toArray().length) continue;
      this.sql.exec("INSERT INTO packs(id,data,ts) VALUES(?,?,?)", id, data, Date.now());
      return { id, name, questions: qs.length };
    }
    throw new Error("try again");
  }
  packGet(id) { const r = this.sql.exec("SELECT data FROM packs WHERE id=?", id).toArray()[0]; return r ? JSON.parse(r.data) : null; }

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
