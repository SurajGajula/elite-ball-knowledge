// Deep Cut on Cloudflare: one Worker serves the site, the API, live game rooms and free AI.
import { DurableObject } from "cloudflare:workers";
import CONTENT from "../content/topics.json";

const J = (b, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// Same normalisation as the game page.
const key = (s) =>
  String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "").replace(/(.)\1{2,}/g, "$1$1");
const str = (v, n) => (v == null ? null : String(v).slice(0, n));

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
    if (!p.startsWith("/api/")) return env.ASSETS.fetch(req);

    // Live game rooms: one Durable Object per 4-letter code.
    if (p.startsWith("/api/room/")) {
      const code = p.split("/")[3] || "";
      if (!/^[a-z]{4}$/.test(code)) return J({ error: "bad room code" }, 400);
      if (req.headers.get("Upgrade") !== "websocket") return J({ error: "expected websocket" }, 426);
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
    }

    const store = env.STORE.get(env.STORE.idFromName("main"));
    const ed = isEditor(req, env);
    try {
      if (p === "/api/data" && req.method === "GET") return J(await store.all());
      if (p === "/api/version" && req.method === "GET") return J({ v: await store.version() });
      if (p === "/api/whoami") return J({ editor: ed, configured: !!env.EDITOR_KEY });
      if (p === "/api/suggestions" && req.method === "POST") return J(await store.addSuggestion(await req.json()));
      if (p === "/api/bump" && req.method === "POST") {
        const b = await req.json();
        await store.bump(String(b.pid || ""), Array.isArray(b.keys) ? b.keys : []);
        return J({ ok: 1 });
      }
      // Everything below is editors only.
      if (!ed) return J({ error: "editors only" }, 403);
      if (p === "/api/prompts" && req.method === "PUT") return J(await store.putPrompt(await req.json()));
      if (p.startsWith("/api/prompts/") && req.method === "DELETE")
        return J(await store.del("prompts", decodeURIComponent(p.slice(13))));
      if (p.startsWith("/api/suggestions/") && req.method === "DELETE")
        return J(await store.del("suggestions", decodeURIComponent(p.slice(17))));
      if (p === "/api/playtest" && req.method === "POST") return J(await playtest(env, (await req.json()).prompt));
      if (p === "/api/draft" && req.method === "POST") return J(await draft(env, store, await req.json()));
      return J({ error: "not found" }, 404);
    } catch (e) {
      return J({ error: String((e && e.message) || e) }, 500);
    }
  },
};

/* ---------------- Store: prompts, pick counts, suggestion queue (SQLite) ---------------- */
export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS prompts(id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER);
      CREATE TABLE IF NOT EXISTS stats(pid TEXT PRIMARY KEY, counts TEXT NOT NULL DEFAULT '{}', total INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS suggestions(id TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER);
      CREATE TABLE IF NOT EXISTS builds(id TEXT PRIMARY KEY, hash TEXT, status TEXT, error TEXT, attempts INTEGER DEFAULT 0, at INTEGER);`);
    try { this.sql.exec("ALTER TABLE builds ADD COLUMN spec TEXT"); } catch { /* already there */ }
  }
  queue(id, h, spec) {
    this.sql.exec("INSERT INTO builds(id,hash,status,error,attempts,at,spec) VALUES(?,?,'pending',NULL,0,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,status='pending',error=NULL,attempts=0,at=excluded.at,spec=excluded.spec", id, h, Date.now(), spec ? JSON.stringify(spec) : null);
  }
  // Compare content/topics.json (bundled at deploy) with what has been built; queue anything new or changed.
  async ensureSync() {
    const all = hash(JSON.stringify(CONTENT));
    const cur = this.sql.exec("SELECT v FROM meta WHERE k='content'").toArray()[0];
    if (!cur || cur.v !== all) {
      const ok = (x) => x && /^[a-z0-9-]{1,40}$/.test(x.id || "");
      const cats = allQuestions().filter(ok), topics = (CONTENT.topics || []).filter((t) => ok(t) && t.wikidata);
      const ids = new Set(cats.map((c) => c.id)), tids = new Set(topics.map((t) => t.id));
      for (const r of this.sql.exec("SELECT id,data FROM prompts").toArray()) {
        const d = JSON.parse(r.data);
        if ((d.origin === "repo" && !ids.has(r.id)) || (d.origin === "topic" && !tids.has(d.topicId))) { this.sql.exec("DELETE FROM prompts WHERE id=?", r.id); this.sql.exec("DELETE FROM builds WHERE id=?", r.id); }
      }
      for (const c of cats) {
        const h = String(hash(JSON.stringify(c)));
        const b = this.sql.exec("SELECT hash FROM builds WHERE id=?", c.id).toArray()[0];
        if (b && b.hash === h) continue;
        if (c.wikidata) this.queue(c.id, h, null);
        else {
          this.savePrompt(c.id, { text: c.text, pack: "custom", topic: c.topic, topicId: c.topicId, active: c.active !== false, answers: applyOverrides(manualAnswers(c), c), source: null, report: { at: today(), total: 0 }, origin: "repo" });
          this.sql.exec("INSERT INTO builds(id,hash,status,error,attempts,at) VALUES(?,?,'done',NULL,0,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,status='done',error=NULL,at=excluded.at", c.id, h, Date.now());
        }
      }
      for (const t of topics) {
        const { questions, ...plan } = t; // extra questions don't change the generated plan
        const h = String(hash(JSON.stringify(plan)));
        const b = this.sql.exec("SELECT hash FROM builds WHERE id=?", "topic:" + t.id).toArray()[0];
        if (!b || b.hash !== h) this.queue("topic:" + t.id, h, null);
      }
      this.sql.exec("INSERT INTO meta(k,v) VALUES('content',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", all);
      this.touch();
    }
    if (this.sql.exec("SELECT 1 FROM builds WHERE status='pending' LIMIT 1").toArray().length && !(await this.ctx.storage.getAlarm())) {
      await this.ctx.storage.setAlarm(Date.now() + 500);
    }
  }
  savePrompt(id, obj) {
    const data = JSON.stringify(obj);
    this.sql.exec("INSERT INTO prompts(id,data,updated) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated=excluded.updated", id, data, Date.now());
  }
  // One job per alarm run (keeps each run well under the free plan's per-run fetch limit).
  async alarm() {
    const job = this.sql.exec("SELECT id,attempts,hash,spec FROM builds WHERE status='pending' ORDER BY at LIMIT 1").toArray()[0];
    if (!job) return;
    this.sql.exec("UPDATE builds SET status='building', at=? WHERE id=?", Date.now(), job.id);
    try {
      if (job.id.startsWith("topic:")) {
        // Plan a topic: decide its questions, then queue each one as its own job.
        const t = (CONTENT.topics || []).find((x) => "topic:" + x.id === job.id);
        if (!t) { this.sql.exec("DELETE FROM builds WHERE id=?", job.id); }
        else {
          const plan = await planTopic(t);
          const keep = new Set();
          for (const sp of plan.specs) {
            const qid = (t.id + "-" + slug(sp.key)).slice(0, 48).replace(/-$/, "");
            if (keep.has(qid)) continue;
            keep.add(qid);
            this.queue(qid, job.hash, { ...sp, topicId: t.id, topicName: t.name, cls: plan.anchor.id, clsLabel: plan.anchor.label, clsDesc: plan.anchor.desc, rel: plan.anchor.rel });
          }
          for (const r of this.sql.exec("SELECT id,data FROM prompts").toArray()) {
            const d = JSON.parse(r.data);
            if (d.origin === "topic" && d.topicId === t.id && !keep.has(r.id)) this.sql.exec("DELETE FROM prompts WHERE id=?", r.id); // keep the topic's extra questions
          }
          this.sql.exec("UPDATE builds SET status='done', error=?, at=? WHERE id=?", `${plan.specs.length} questions planned from ${plan.anchor.label} (${plan.anchor.id}, ${plan.anchor.rel}, ${plan.anchor.n} items)`, Date.now(), job.id);
        }
      } else if (job.spec) {
        // A topic question.
        const sp = JSON.parse(job.spec);
        const built = await buildTopicQuestion(this.env, sp);
        if (built.skipped) {
          this.sql.exec("DELETE FROM prompts WHERE id=?", job.id);
          this.sql.exec("UPDATE builds SET status='skipped', error=?, at=? WHERE id=?", `"${sp.text}": ${built.skipped}`, Date.now(), job.id);
        } else {
          // Skip a question whose answers are nearly the same as one this topic already has.
          const mine = new Set(built.answers.map((x) => nkey(x.name)));
          let dup = null;
          for (const r of this.sql.exec("SELECT id,data FROM prompts WHERE id != ?", job.id).toArray()) {
            const d = JSON.parse(r.data);
            if (d.topicId !== sp.topicId) continue;
            const other = new Set((d.answers || []).map((x) => nkey(x.name)));
            let both = 0; for (const k of mine) if (other.has(k)) both++;
            if (both / Math.max(1, mine.size + other.size - both) > 0.85) { dup = d.text; break; } // near-identical lists only; a smaller slice is fine
          }
          if (dup) {
            this.sql.exec("DELETE FROM prompts WHERE id=?", job.id);
            this.sql.exec("UPDATE builds SET status='skipped', error=?, at=? WHERE id=?", `"${sp.text}": same answers as "${dup}"`, Date.now(), job.id);
          } else {
            this.savePrompt(job.id, { text: sp.text, pack: "topic", topic: sp.topicName, topicId: sp.topicId, fam: sp.fam || "other", active: true, ...built, origin: "topic" });
            this.sql.exec("UPDATE builds SET status='done', error=NULL, at=? WHERE id=?", Date.now(), job.id);
          }
        }
      } else {
        const c = allQuestions().find((x) => x.id === job.id);
        if (!c) this.sql.exec("DELETE FROM builds WHERE id=?", job.id);
        else {
          const built = await buildWikidata(this.env, c);
          this.savePrompt(c.id, { text: c.text, pack: "custom", topic: c.topic, topicId: c.topicId, active: c.active !== false, ...built, origin: "repo" });
          this.sql.exec("UPDATE builds SET status='done', error=NULL, at=? WHERE id=?", Date.now(), c.id);
        }
      }
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/\((429|502|503|504)\)/.test(msg)) {
        // Wikidata is busy or rate-limiting us: wait and retry without counting it as a failed attempt.
        this.sql.exec("UPDATE builds SET status='pending', error=?, at=? WHERE id=?", "waiting for Wikidata: " + msg.slice(0, 200), Date.now(), job.id);
        this.touch();
        await this.ctx.storage.setAlarm(Date.now() + 30000);
        return;
      }
      const n = (job.attempts || 0) + 1;
      this.sql.exec("UPDATE builds SET status=?, error=?, attempts=?, at=? WHERE id=?", n >= 3 ? "failed" : "pending", String((e && e.message) || e).slice(0, 300), n, Date.now(), job.id);
    }
    this.touch();
    if (this.sql.exec("SELECT 1 FROM builds WHERE status='pending' LIMIT 1").toArray().length) await this.ctx.storage.setAlarm(Date.now() + 1500);
  }
  async version() {
    await this.ensureSync();
    const r = this.sql.exec("SELECT v FROM meta WHERE k='v'").toArray()[0];
    return r ? r.v : 0;
  }
  touch() {
    this.sql.exec("INSERT INTO meta(k,v) VALUES('v',1) ON CONFLICT(k) DO UPDATE SET v=v+1");
  }
  async all() {
    await this.ensureSync();
    const prompts = this.sql.exec("SELECT id,data FROM prompts").toArray().map((r) => ({ id: r.id, ...JSON.parse(r.data) }));
    const stats = {};
    for (const r of this.sql.exec("SELECT pid,counts,total FROM stats")) stats[r.pid] = { counts: JSON.parse(r.counts), total: r.total };
    const suggestions = this.sql.exec("SELECT id,data,ts FROM suggestions ORDER BY ts DESC LIMIT 200").toArray()
      .map((r) => ({ id: r.id, ts: r.ts, ...JSON.parse(r.data) }));
    const builds = this.sql.exec("SELECT id,status,error,attempts FROM builds WHERE status!='done' OR id LIKE 'topic:%'").toArray();
    return { v: this.sql.exec("SELECT v FROM meta WHERE k='v'").toArray()[0]?.v || 0, prompts, stats, suggestions, builds };
  }
  putPrompt(b) {
    const id = String(b.id || "");
    if (!/^[a-z0-9-]{1,48}$/.test(id)) throw new Error("bad prompt id");
    const text = String(b.text || "").trim().slice(0, 120);
    if (!text) throw new Error("prompt text required");
    const data = JSON.stringify({
      text, pack: str(b.pack, 40) || "custom", active: b.active !== false,
      answers: Array.isArray(b.answers) ? b.answers.slice(0, 600) : [],
      source: b.source && typeof b.source === "object" ? b.source : null,
      report: b.report && typeof b.report === "object" ? b.report : null,
    });
    if (data.length > 1_500_000) throw new Error("prompt too large");
    this.sql.exec("INSERT INTO prompts(id,data,updated) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated=excluded.updated", id, data, Date.now());
    this.touch();
    return { ok: 1 };
  }
  del(table, id) {
    if (table === "prompts") { this.sql.exec("DELETE FROM prompts WHERE id=?", id); this.sql.exec("DELETE FROM stats WHERE pid=?", id); }
    else this.sql.exec("DELETE FROM suggestions WHERE id=?", id);
    this.touch();
    return { ok: 1 };
  }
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
    this.touch();
    return { ok: 1 };
  }
  bump(pid, keys) {
    if (!pid || !keys.length || keys.length > 20) return;
    if (!this.sql.exec("SELECT 1 FROM prompts WHERE id=?", pid).toArray().length) return;
    const row = this.sql.exec("SELECT counts,total FROM stats WHERE pid=?", pid).toArray()[0];
    const counts = row ? JSON.parse(row.counts) : {};
    let total = row ? row.total : 0;
    for (const k of keys) if (typeof k === "string" && /^[a-z0-9]{1,60}$/.test(k)) { counts[k] = (counts[k] || 0) + 1; total++; }
    this.sql.exec("INSERT INTO stats(pid,counts,total) VALUES(?,?,?) ON CONFLICT(pid) DO UPDATE SET counts=excluded.counts,total=excluded.total", pid, JSON.stringify(counts), total);
    this.touch();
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

/* ---------------- Free AI (Workers AI, or any OpenAI-compatible free tier) ---------------- */
async function chatJSON(env, system, user) {
  if (env.AI_API_KEY) {
    // Optional: a free external provider such as Groq. Set AI_API_KEY (secret), AI_BASE_URL, AI_MODEL.
    const base = env.AI_BASE_URL || "https://api.groq.com/openai/v1";
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.AI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: env.AI_MODEL || "llama-3.3-70b-versatile", temperature: 1, response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
    });
    if (!r.ok) throw new Error("AI provider error " + r.status);
    const d = await r.json();
    return parseJSON(d.choices?.[0]?.message?.content);
  }
  const out = await env.AI.run(env.WORKERS_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    max_tokens: 900, temperature: 1,
  });
  return parseJSON(typeof out?.response === "string" ? out.response : JSON.stringify(out?.response ?? out));
}
function parseJSON(t) {
  const m = String(t || "").match(/\{[\s\S]*\}/);
  try { return m ? JSON.parse(m[0]) : {}; } catch { return {}; }
}

const PERSONAS = [
  "a 13-year-old who lives on TikTok", "a 70-year-old grandparent", "a hardcore superfan of this topic",
  "a casual person who barely knows the topic", "a college student", "a trivia night regular", "a busy parent",
  "someone who learned English as a second language", "a 9-year-old kid", "a Reddit power user",
  "a sports fan", "a gamer", "an anime fan", "a music nerd", "a teacher", "a nurse on a night shift",
  "a retired engineer", "a fashion-obsessed 20-something", "a farmer", "a hipster who avoids anything mainstream",
  "someone from the UK", "someone from Australia", "someone from India", "a Gen X office worker",
  "a millennial podcaster", "a chef", "a history buff", "a scientist", "a stand-up comedian", "a truck driver",
  "a 16-year-old on Discord", "a librarian", "a personal trainer", "a nervous first-time player",
  "a competitive player trying to be unique", "someone half paying attention", "a meme lord", "a film critic",
  "a theatre kid", "a software developer",
];

async function playtest(env, prompt) {
  prompt = String(prompt || "").slice(0, 120);
  if (!prompt) throw new Error("prompt required");
  const groups = [0, 1, 2, 3].map((i) => PERSONAS.slice(i * 10, i * 10 + 10));
  const sys = "You simulate party-game players. Reply with a JSON object only.";
  const results = await Promise.allSettled(groups.map((g, i) => chatJSON(env, sys,
    `Party game prompt: "${prompt}".
For each persona, give the FIRST answer that would pop into their head in 10 seconds — realistic, not clever. Each must be a real, valid answer.
Personas:
${g.map((x, j) => `${j + 1}. ${x}`).join("\n")}
${i === 0 ? 'Also give 6 "decoys": answers that SOUND right for this prompt but are wrong (wrong category, fictional or misremembered).' : ""}
Return {"answers":["one per persona, in order"]${i === 0 ? ',"decoys":["..."]' : ""}}`)));
  const answers = [];
  let decoys = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const a of r.value.answers || []) if (typeof a === "string" && a.trim()) answers.push(a.trim().slice(0, 60));
    if (Array.isArray(r.value.decoys)) decoys = r.value.decoys.map((x) => String(x).slice(0, 60));
  }
  if (!answers.length) throw new Error("the AI returned no answers (daily free limit reached?)");
  return { answers, decoys };
}

// Free drafting: AI brainstorms, then only answers with a real (non-disambiguation) Wikipedia page survive.
async function draft(env, store, b) {
  const prompt = String(b.prompt || "").slice(0, 120);
  const pid = String(b.pid || "");
  if (!prompt || !pid) throw new Error("prompt and pid required");
  const have = new Set((Array.isArray(b.existing) ? b.existing : []).map(key));
  const out = await chatJSON(env, "You research answers for a party game. Reply with a JSON object only.",
    `Prompt: "${prompt}". List 40 real, valid answers: a mix of obvious ones and genuine deep cuts.
Use each answer's exact English Wikipedia article title where one exists.
Skip these: ${[...have].slice(0, 120).join(", ") || "(none)"}.
Return {"answers":["..."]}`);
  const cands = [...new Set((out.answers || []).map((x) => String(x).trim().slice(0, 80)).filter(Boolean))]
    .filter((x) => !have.has(key(x))).slice(0, 40);
  if (!cands.length) return { added: 0, dropped: 0 };
  const api = "https://en.wikipedia.org/w/api.php?action=query&format=json&redirects=1&prop=pageprops|description&ppprop=disambiguation&titles="
    + encodeURIComponent(cands.map((c) => c.replace(/[|#<>[\]{}]/g, "")).join("|"));
  const r = await fetch(api, { headers: { "User-Agent": "DeepCutGame/1.0 (party game; contact via site)" } });
  const q = (await r.json()).query || {};
  const nm = new Map((q.normalized || []).map((x) => [x.from, x.to]));
  const rd = new Map((q.redirects || []).map((x) => [x.from, x.to]));
  const pages = new Map(Object.values(q.pages || {}).map((pg) => [pg.title, pg]));
  let added = 0, dropped = 0;
  for (const c of cands) {
    let t = nm.get(c) || c;
    t = rd.get(t) || t;
    const pg = pages.get(t);
    if (!pg || "missing" in pg || "invalid" in pg || (pg.pageprops && "disambiguation" in pg.pageprops)) { dropped++; continue; }
    await store.addSuggestion({
      kind: "answer", pid, ptext: prompt, src: "ai",
      text: (pg.description ? `${c} (${pg.description})` : c).slice(0, 120),
      url: "https://en.wikipedia.org/wiki/" + encodeURIComponent(t.replace(/ /g, "_")),
    });
    added++;
  }
  return { added, dropped };
}

/* ---------------- Building prompts from content/categories.json ---------------- */
const UA = "DeepCutGame/1.0 (party game; https://github.com/SurajGajula/elite-ball-knowledge)";
function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const today = () => new Date().toISOString().slice(0, 10);
const norm = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/(.)\1{2,}/g, "$1$1").trim().replace(/^(the|a|an) /, "");
const nkey = (s) => norm(s).replace(/ /g, "");
function lev(a, b) { if (Math.abs(a.length - b.length) > 2) return 9; const d = Array.from({ length: b.length + 1 }, (_, i) => i); for (let i = 1; i <= a.length; i++) { let p = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t; } } return d[b.length]; }
function match(answers, text) {
  const k = nkey(text);
  if (!k) { const raw = String(text || "").trim(); return raw ? answers.find((a) => [a.name, ...(a.aliases || [])].includes(raw)) || null : null; } // emoji answers
  for (const a of answers) if ([a.name, ...(a.aliases || [])].map(nkey).includes(k)) return a;
  const dg = (z) => z.replace(/\D/g, ""); // sequel numbers must match exactly (Steins;Gate 0 is not Steins;Gate)
  for (const a of answers) for (const x of [a.name, ...(a.aliases || [])].map(nkey)) { const tol = x.length >= 9 ? 2 : x.length >= 5 ? 1 : 0; if (tol && dg(x) === dg(k) && lev(k, x) <= tol) return a; }
  return null;
}
// Hand-made answer tiers: 1 Common, 2 Uncommon, 3 Rare, 4 Epic, 5 Legendary (the game re-ranks within each question).
const R_OF_TIER = { 1: 0.05, 2: 0.2, 3: 0.45, 4: 0.72, 5: 0.92 };
// Every question in content/topics.json, tagged with its topic.
const allQuestions = () => (CONTENT.topics || []).flatMap((t) => (t.questions || []).map((q) => ({ ...q, topic: t.name, topicId: t.id })));
const parseEntry = (s, tier) => { const [name, ...aliases] = String(s).split("|").map((x) => x.trim()).filter(Boolean); return { name: name.slice(0, 60), aliases: aliases.slice(0, 12), tier, r: R_OF_TIER[tier] }; };
function manualAnswers(c) {
  const out = [];
  if (Array.isArray(c.answers)) { // ordered list, best known first: rank sets the tier
    const n = c.answers.length;
    return c.answers.map((s, i) => ({ ...parseEntry(s, 3), r: n > 1 ? +(i / (n - 1)).toFixed(3) : 0 }));
  }
  for (const t of [1, 2, 3, 4, 5]) for (const s of (c.answers && c.answers[String(t)]) || []) out.push(parseEntry(s, t));
  return out;
}
function applyOverrides(list, c) {
  let A = list;
  if (Array.isArray(c.remove) && c.remove.length) { const rm = new Set(c.remove.map(nkey)); A = A.filter((a) => !rm.has(nkey(a.name))); }
  for (const [s, t] of Array.isArray(c.add) ? c.add : []) {
    const e = parseEntry(s, [1, 2, 3, 4, 5].includes(+t) ? +t : 3), ex = A.find((a) => nkey(a.name) === nkey(e.name));
    if (ex) { ex.tier = e.tier; ex.r = e.r; ex.aliases = [...new Set([...(ex.aliases || []), ...e.aliases])]; } else A.push(e);
  }
  if (c.tiers && typeof c.tiers === "object") for (const [n, t] of Object.entries(c.tiers)) { const ex = A.find((a) => nkey(a.name) === nkey(n)); if (ex && [1, 2, 3, 4, 5].includes(+t)) { ex.tier = +t; ex.r = R_OF_TIER[+t]; } }
  if (c.aliases && typeof c.aliases === "object") for (const [n, al] of Object.entries(c.aliases)) { const ex = A.find((a) => nkey(a.name) === nkey(n)); if (ex) ex.aliases = [...new Set([...(ex.aliases || []), ...[].concat(al).map(String)])]; }
  return A;
}
async function wdSearch(term) {
  if (/^Q\d+$/.test(term)) return [{ id: term, label: term, desc: "" }];
  const r = await fetch("https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&uselang=en&type=item&limit=3&search=" + encodeURIComponent(term), { headers: { "User-Agent": UA } });
  const j = await r.json();
  return (j.search || []).map((x) => ({ id: x.id, label: x.label || x.id, desc: x.description || "" }));
}
async function sparql(q) {
  const r = await fetch("https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(q), { headers: { Accept: "application/sparql-results+json", "User-Agent": UA } });
  if (!r.ok) throw new Error("Wikidata query failed (" + r.status + ")");
  return (await r.json()).results.bindings;
}
const MIN_ANSWERS = 20; // every question needs at least this many valid answers
const PATHS = { instance: "wdt:P31", genre: "wdt:P136", subclass: "wdt:P279", "instance+sub": "wdt:P31/wdt:P279*", occupation: "wdt:P106", "occupation+sub": "wdt:P106/wdt:P279*", position: "wdt:P39", canonized: "wdt:P411", religion: "wdt:P140", taxon: "wdt:P171+", "subclass+": "wdt:P279+", any: "(wdt:P31|wdt:P279)+" };
const qidOf = (u) => String(u).split("/").pop();

// Fetch candidate answers for a SPARQL pattern that binds ?item (best known first).
async function patternRows(inner, min, max) {
  return sparql(`SELECT ?item ?label ?links (GROUP_CONCAT(DISTINCT ?alias; separator="|") AS ?aliases) (SAMPLE(?t) AS ?title) WHERE {
 { SELECT DISTINCT ?item ?links WHERE { ${inner} ?item wikibase:sitelinks ?links . FILTER(?links >= ${min}) } ORDER BY DESC(?links) LIMIT ${max} }
 ?item rdfs:label ?label . FILTER(LANG(?label)="en")
 OPTIONAL { ?item skos:altLabel ?alias . FILTER(LANG(?alias)="en") }
 OPTIONAL { ?art schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> ; schema:name ?t }
} GROUP BY ?item ?label ?links ORDER BY DESC(?links)`);
}

// Turn rows into ranked answers: pageviews + (optional) bot playtest -> tiers.
async function finishBuild(env, rows, text, playtestOn, report) {
  const seen = new Set(), A = [];
  for (const r of rows) {
    const name = String(r.label.value).slice(0, 60), k = nkey(name);
    if (!k || seen.has(k) || /^Q\d+$/.test(name)) continue;
    seen.add(k);
    const aliases = String(r.aliases ? r.aliases.value : "").split("|").map((x) => x.trim()).filter((a) => a && a.length <= 40 && nkey(a).length >= 2 && nkey(a) !== k).slice(0, 8);
    const a = { name, aliases, tier: 2, qid: qidOf(r.item.value), links: +r.links.value };
    if (r.title) a.title = String(r.title.value);
    A.push(a);
  }
  const withT = A.filter((a) => a.title);
  for (let i = 0; i < withT.length; i += 50) {
    const b = withT.slice(i, i + 50);
    try {
      const r = await fetch("https://en.wikipedia.org/w/api.php?action=query&format=json&prop=pageviews&pvipdays=60&titles=" + encodeURIComponent(b.map((a) => a.title).join("|")), { headers: { "User-Agent": UA } });
      const q = (await r.json()).query || {};
      const nmap = new Map((q.normalized || []).map((x) => [x.from, x.to]));
      const pv = new Map(Object.values(q.pages || {}).map((p) => [p.title, Object.values(p.pageviews || {}).reduce((s, v) => s + (v || 0), 0)]));
      for (const a of b) a.pv = pv.get(nmap.get(a.title) || a.title) || 0;
    } catch { /* keep going without views */ }
  }
  Object.assign(report, { at: today(), total: A.length, wiki: withT.length });
  if (playtestOn) {
    try {
      const d = await playtest(env, text);
      const cnt = {}, miss = {};
      let hit = 0;
      for (const t of d.answers) { const m = match(A, t); if (m) { hit++; cnt[nkey(m.name)] = (cnt[nkey(m.name)] || 0) + 1; } else { const k = norm(t); if (k) miss[k] = (miss[k] || 0) + 1; } }
      for (const a of A) a.bot = cnt[nkey(a.name)] || 0;
      Object.assign(report, {
        bots: d.answers.length, coverage: d.answers.length ? Math.round((100 * hit) / d.answers.length) : 0,
        distinct: Object.keys(cnt).length + Object.keys(miss).length,
        missing: Object.entries(miss).sort((x, y) => y[1] - x[1]).slice(0, 12).map((x) => x[0]),
        junk: (d.decoys || []).filter((t) => match(A, t)).slice(0, 10),
      });
    } catch { report.botError = 1; }
  }
  const mP = Math.max(0, ...A.map((a) => a.pv || 0)), mL = Math.max(0, ...A.map((a) => a.links || 0)), mB = Math.max(0, ...A.map((a) => a.bot || 0));
  const score = (a) => {
    const s = [a.title && mP > 0 ? Math.log10((a.pv || 0) + 1) / Math.log10(mP + 1) : (mL > 0 ? 0.6 * Math.log10((a.links || 0) + 1) / Math.log10(mL + 1) : 0)];
    if (report.bots && mB > 0) s.push(Math.sqrt((a.bot || 0) / mB));
    return s.reduce((x, y) => x + y) / s.length;
  };
  const ranked = A.map((a) => [a, score(a)]).sort((x, y) => y[1] - x[1]), n = ranked.length;
  // r = popularity percentile (0 = best known); the game maps it to Common/Uncommon/Rare/Epic/Legendary.
  ranked.forEach(([a], i) => { a.tier = i < Math.max(1, Math.round(n * 0.15)) ? 1 : i < Math.round(n * 0.5) ? 2 : 3; a.r = n > 1 ? +(i / (n - 1)).toFixed(3) : 0; });
  report.ranked = n;
  return A;
}

// Single categories from content/categories.json.
async function buildWikidata(env, c) {
  const w = c.wikidata || {};
  const max = Math.min(500, Math.max(10, +(c.max || w.max) || 200)), min = Math.max(0, +(c.min ?? w.min ?? 3));
  let extra = "";
  for (const f of Array.isArray(w.filters) ? w.filters : []) {
    const [prop, val] = f;
    if (!/^P\d+$/.test(prop || "")) throw new Error("bad filter property " + prop);
    const hit = (await wdSearch(String(val)))[0];
    if (!hit) throw new Error("could not find filter value " + val);
    extra += ` ?item wdt:${prop} wd:${hit.id} .`;
  }
  if (w.pattern) {
    // A hand-written pattern binding ?item, e.g. "?item wdt:P144 ?v . ?v wdt:P136 {{visual novel}} ."
    let inner = String(w.pattern), first = null;
    for (const m of [...inner.matchAll(/\{\{([^}]+)\}\}/g)]) {
      const hit = (await wdSearch(m[1].trim()))[0];
      if (!hit) throw new Error("could not find " + m[1]);
      first = first || hit;
      inner = inner.replace(m[0], "wd:" + hit.id);
    }
    const rows = await patternRows(inner, min, max);
    const report = { cls: first?.id, clsLabel: first?.label, clsDesc: first?.desc, rel: "pattern" };
    const answers = applyOverrides(await finishBuild(env, rows, c.text, c.playtest !== false, report), c);
    report.total = answers.length;
    if (answers.length < MIN_ANSWERS) throw new Error(`only ${answers.length} answers for "${c.text}" (needs ${MIN_ANSWERS})`);
    return { answers, report, source: { type: "wikidata", cls: first?.id || "Q5", label: first?.label || "", rel: "pattern", vpattern: inner } };
  }
  const cands = (await wdSearch(String(w.class || w.cls || ""))).slice(0, w.cls ? 1 : 3);
  if (!cands.length) throw new Error("could not find a Wikidata class for " + (w.class || w.cls));
  const rels = w.rel ? [w.rel] : ["instance", "subclass", "instance+sub"];
  let rows = [], used = null, rel = null, inner = "";
  outer: for (const cand of cands) for (const r of rels) {
    if (!PATHS[r]) throw new Error("unknown rel " + r);
    inner = `${extra} ?item ${PATHS[r]} wd:${cand.id} .`;
    rows = await patternRows(inner, min, max);
    if (rows.length >= MIN_ANSWERS || (w.rel && rows.length)) { used = cand; rel = r; break outer; }
  }
  if (!used) throw new Error(`no answers found for "${w.class || w.cls}" (tried ${cands.map((x) => x.label + " " + x.id).join(", ")})`);
  const report = { cls: used.id, clsLabel: used.label, clsDesc: used.desc, rel };
  const A = await finishBuild(env, rows, c.text, c.playtest !== false, report);
  const answers = applyOverrides(A, c);
  report.total = answers.length;
  if (answers.length < MIN_ANSWERS) throw new Error(`only ${answers.length} answers for "${c.text}" (needs ${MIN_ANSWERS})`);
  return { answers, report, source: { type: "wikidata", cls: used.id, label: used.label, rel, sub: rel === "instance+sub", extra, vpattern: inner } };
}

/* ---------------- Topics: one subject -> many questions ---------------- */
const an = (s) => (/^[aeiou]/i.test(s) ? "an " : "a ") + s;
// Things linked from the topic's items that make good "Name a ..." questions.
const ROLES = {
  P178: (c) => `Name ${an(c)} developer`, P123: (c) => `Name ${an(c)} publisher`,
  P725: (c) => `Name a voice actor from ${an(c)}`, P86: (c) => `Name a composer who wrote music for ${an(c)}`,
  P57: (c) => `Name ${an(c)} director`, P58: (c) => `Name ${an(c)} writer`, P50: (c) => `Name ${an(c)} author`,
  P110: (c) => `Name ${an(c)} illustrator`, P162: (c) => `Name ${an(c)} producer`, P170: (c) => `Name ${an(c)} creator`,
  P179: (c) => `Name ${an(c)} series`, P4969: (c) => `Name an adaptation of ${an(c)}`, P175: (c) => `Name ${an(c)} performer`,
  P161: (c) => `Name an actor from ${an(c)}`, P272: (c) => `Name ${an(c)} production company`, P176: (c) => `Name ${an(c)} manufacturer`,
  P287: (c) => `Name ${an(c)} designer`,
  P112: (c) => `Name someone who founded ${an(c)}`, P169: (c) => `Name a CEO of ${an(c)}`,
  P2176: (c) => `Name a drug used to treat ${an(c)}`, P780: (c) => `Name a symptom of ${an(c)}`, P1995: (c) => `Name a medical specialty that treats ${an(c)}`,
};
// Slices of a topic's main list: property -> [question text, family].
const SLICES = {
  P136: [null, "genre"],
  P178: [(c, l) => `Name ${an(c)} by ${l}`, "maker"], P123: [(c, l) => `Name ${an(c)} published by ${l}`, "maker"],
  P50: [(c, l) => `Name ${an(c)} by ${l}`, "maker"], P57: [(c, l) => `Name ${an(c)} directed by ${l}`, "maker"],
  P272: [(c, l) => `Name ${an(c)} from ${l}`, "maker"], P176: [(c, l) => `Name ${an(c)} made by ${l}`, "maker"],
  P264: [(c, l) => `Name ${an(c)} signed to ${l}`, "maker"],
  P179: [(c, l) => `Name ${an(c)} in the ${l} series`, "series"], P1441: [(c, l) => `Name ${an(c)} from ${l}`, "series"],
  P1080: [(c, l) => `Name ${an(c)} from the ${l}`, "series"],
  P400: [(c, l) => `Name ${an(c)} on ${l}`, "platform"], P449: [(c, l) => `Name ${an(c)} that aired on ${l}`, "platform"],
  P495: [(c, l, tl) => `Name ${an(c)} from ${tl}`, "country"], P27: [(c, l, tl) => `Name ${an(c)} from ${tl}`, "country"],
  P17: [(c, l, tl) => `Name ${an(c)} in ${tl}`, "country"],
  P102: [(c, l) => `Name ${an(c)} from the ${l}`, "party"], P39: [(c, l) => `Name someone who served as ${l}`, "office"],
  P166: [(c, l, tl, ppl) => `Name ${an(c)} ${ppl ? "who" : "that"} won the ${l}`, "award"],
  P135: [(c, l) => `Name ${an(c)} associated with ${l}`, "movement"],
  P31: [(c, l) => `Name ${an(l.toLowerCase())}`, "type"],
  // people
  P19: [(c, l) => `Name ${an(c)} born in ${l}`, "birthplace"], P69: [(c, l) => `Name ${an(c)} who studied at ${l}`, "school"],
  P106: [(c, l) => `Name ${an(c)} who was also ${an(l.toLowerCase())}`, "also"],
  // works
  P161: [(c, l) => `Name ${an(c)} starring ${l}`, "cast"], P86: [(c, l) => `Name ${an(c)} with music by ${l}`, "music"],
  P840: [(c, l) => `Name ${an(c)} set in ${l}`, "setting"], P921: [(c, l) => `Name ${an(c)} about ${l}`, "subject"],
  // places
  P131: [(c, l) => `Name ${an(c)} in ${l}`, "region"], P30: [(c, l) => `Name ${an(c)} in ${l}`, "continent"],
  // wars, government, medicine
  P710: [(c, l, tl) => `Name ${an(c)} involving ${tl}`, "participant"], P1142: [(c, l) => `Name ${an(c)} associated with ${l}`, "ideology"],
  P780: [(c, l) => `Name ${an(c)} that causes ${l.toLowerCase()}`, "symptom"], P1995: [(c, l) => `Name ${an(c)} treated in ${l.toLowerCase()}`, "specialty"],
  // art, business, countries, tech, travel
  P276: [(c, l) => `Name ${an(c)} in ${l}`, "location"], P195: [(c, l) => `Name ${an(c)} in the collection of ${l}`, "location"],
  P452: [(c, l) => `Name ${an(c)} in ${l.toLowerCase()}`, "industry"], P159: [(c, l) => `Name ${an(c)} headquartered in ${l}`, "location"],
  P37: [(c, l) => `Name ${an(c)} where ${l} is an official language`, "language"], P38: [(c, l) => `Name ${an(c)} that uses the ${l}`, "currency"],
  P463: [(c, l, tl) => `Name ${an(c)} that's a member of ${tl}`, "membership"], P122: [(c, l) => `Name ${an(c)} that's ${an(l.toLowerCase())}`, "government"],
  P3966: [(c, l) => `Name ${an(c)} that supports ${l.toLowerCase()}`, "paradigm"], P114: [(c, l) => `Name ${an(c)} in ${l}`, "alliance"],
  P170: [(c, l) => `Name ${an(c)} by ${l}`, "maker"],
  // food
  P2012: [(c, l) => `Name ${an(c)} from ${l}`, "cuisine"], P527: [(c, l) => `Name ${an(c)} made with ${l.toLowerCase()}`, "ingredient"],
  P186: [(c, l) => `Name ${an(c)} made with ${l.toLowerCase()}`, "ingredient"],
  P118: [(c, l) => `Name ${an(c)} in the ${l}`, "league"], P54: [(c, l) => `Name ${an(c)} who played for ${l}`, "team"],
};
const ADULT = /eroge|hentai|porn|adult|nukige|erotic|sexual/i;
const cleanGenre = (g) => String(g).replace(/\s*\(.*?\)\s*/g, " ").replace(/\b(video game|computer game|game|fiction)\b/gi, "").replace(/\s+/g, " ").trim();
const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30);

// Decide which questions a topic gets. Cheap: a handful of Wikidata queries, no AI.
async function planTopic(t) {
  const w = t.wikidata || {};
  const cands = (await wdSearch(String(w.class || w.cls || t.name))).slice(0, w.cls ? 1 : 3);
  if (!cands.length) throw new Error("could not find a Wikidata class for " + (w.class || t.name));
  let best = null;
  const minL = Math.max(1, +t.minLinks || 1); // big topics: only items with this many Wikipedia language editions
  // Topic filters narrow the subject, e.g. Horror = films whose genre is horror film: [["P136", "horror film"]].
  let tf = "";
  for (const f of Array.isArray(w.filters) ? w.filters : []) {
    const [prop, val] = f;
    if (!/^P\d+$/.test(prop || "")) throw new Error("bad topic filter property " + prop);
    const hit = /^Q\d+$/.test(val) ? { id: val } : (await wdSearch(String(val)))[0];
    if (!hit) throw new Error("could not find topic filter value " + val);
    tf += ` ?VAR wdt:${prop} wd:${hit.id} .`;
  }
  const tfv = (v) => tf.replace(/\?VAR/g, "?" + v);
  const rels = w.rel ? [w.rel] : ["instance", "genre", "subclass"];
  for (const cand of cands) for (const r of rels) {
    try {
      const n = +((await sparql(`SELECT (COUNT(DISTINCT ?item) AS ?n) WHERE { ?item ${PATHS[r]} wd:${cand.id} .${tfv("item")} ?item wikibase:sitelinks ?l . FILTER(?l >= ${minL}) }`))[0]?.n?.value || 0);
      if (!best || n > best.n) best = { cand, r, n };
    } catch { /* try the next */ }
  }
  if (!best || best.n < MIN_ANSWERS) throw new Error(`not enough Wikidata items for "${w.class || t.name}" (best: ${best ? best.cand.label + " " + best.cand.id + " " + best.r + " = " + best.n : "none"})`);
  const cls = best.cand.id, c = t.noun ? String(t.noun) : String(best.cand.label).toLowerCase(), path = PATHS[best.r];
  const people = /^(occupation|position|canonized|religion)/.test(best.r) || t.people === true;
  const anchor = (v) => `?${v} ${path} wd:${cls} .` + tfv(v) + (minL > 1 ? ` ?${v} wikibase:sitelinks ?sl_${v} . FILTER(?sl_${v} >= ${minL})` : "");
  // Keep adult content out (common in some topics, e.g. visual novels).
  let bad = [];
  if (t.safe !== false) {
    try {
      bad = (await sparql(`SELECT DISTINCT ?g WHERE { ${anchor("item")} ?item wdt:P136 ?g . ?g rdfs:label ?gl . FILTER(LANG(?gl)="en" && REGEX(?gl, "eroge|hentai|porn|adult|nukige|erotic", "i")) }`)).map((r) => qidOf(r.g.value));
    } catch { /* no filter */ }
  }
  const safe = (v) => (bad.length ? ` FILTER NOT EXISTS { ?${v} wdt:P136 ?bad . VALUES ?bad { ${bad.map((b) => "wd:" + b).join(" ")} } }` : "");
  const specs = [{ key: "main", fam: "main", text: `Name ${an(c)}`, inner: `${anchor("item")}${safe("item")}`, need: MIN_ANSWERS, playtest: true }];
  const A = anchor("item") + safe("item");
  // Related things (developers, characters, voice actors...).
  try {
    const rows = await sparql(`SELECT ?p (COUNT(DISTINCT ?v) AS ?n) WHERE { VALUES ?p { ${Object.keys(ROLES).map((p) => "wdt:" + p).join(" ")} } ${anchor("x")} ?x ?p ?v . ?v wikibase:sitelinks ?vl . FILTER(?vl >= 1) } GROUP BY ?p`);
    for (const r of rows.map((r) => ({ p: qidOf(r.p.value), n: +r.n.value })).filter((r) => r.n >= MIN_ANSWERS && ROLES[r.p]).sort((a, b) => b.n - a.n)) {
      specs.push({ key: r.p.toLowerCase(), fam: "role", text: ROLES[r.p](c), inner: `${anchor("x")}${safe("x")} ?x wdt:${r.p} ?item .`, need: MIN_ANSWERS });
    }
  } catch { /* fewer questions */ }
  // Characters, linked either way (character "present in work", or work lists its "characters").
  const CH = (w) => `{ ?item wdt:P1441 ${w} } UNION { ${w} wdt:P674 ?item }`;
  try {
    const n = +((await sparql(`SELECT (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("w")}${safe("w")} ${CH("?w")} }`))[0]?.n?.value || 0);
    if (n >= MIN_ANSWERS) specs.push({ key: "characters", fam: "characters", text: `Name ${an(c)} character`, inner: `${anchor("w")}${safe("w")} ${CH("?w")}`, need: MIN_ANSWERS });
    // Per series ("Name a character from the Danganronpa series") and per work ("Name a character from Clannad").
    const ser = await sparql(`SELECT ?s (SAMPLE(?sl) AS ?sLabel) (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("w")}${safe("w")} ?w wdt:P179 ?s . ${CH("?w")} ?s rdfs:label ?sl . FILTER(LANG(?sl)="en") } GROUP BY ?s HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 8`);
    for (const r of ser) { const sid = qidOf(r.s.value), sl = String(r.sLabel?.value || ""); if (sl) specs.push({ key: "chars-series-" + slug(sl), fam: "characters", text: `Name a character from the ${sl} series`, inner: `?w wdt:P179 wd:${sid} . ${CH("?w")}`, need: MIN_ANSWERS }); }
    const works = await sparql(`SELECT ?w (SAMPLE(?wl) AS ?wLabel) (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("w")}${safe("w")} ${CH("?w")} ?w rdfs:label ?wl . FILTER(LANG(?wl)="en") } GROUP BY ?w HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 8`);
    for (const r of works) { const wid = qidOf(r.w.value), wl = String(r.wLabel?.value || ""); if (wl) specs.push({ key: "chars-" + slug(wl), fam: "characters", text: `Name a character from ${wl}`, inner: CH("wd:" + wid), need: MIN_ANSWERS }); }
  } catch { /* fewer questions */ }
  // Things adapted from / based on the topic (anime of a visual novel, films of a book...).
  try {
    const n = +((await sparql(`SELECT (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("x")} ?item wdt:P144 ?x . }`))[0]?.n?.value || 0);
    if (n >= MIN_ANSWERS) specs.push({ key: "based-on", fam: "inverse", text: `Name something adapted from ${an(c)}`, inner: `${anchor("x")}${safe("x")} ?item wdt:P144 ?x .`, need: MIN_ANSWERS });
  } catch { /* skip */ }
  // Slices of the main list: genre, maker, publisher, series, platform, country.
  const THE = /^(United States|United Kingdom|Netherlands|Philippines|Czech Republic|People's Republic of China|Republic of China)/;
  try {
    const rows = await sparql(`SELECT ?p ?v (SAMPLE(?vl) AS ?vLabel) (COUNT(DISTINCT ?item) AS ?n) WHERE { VALUES ?p { ${Object.keys(SLICES).map((p) => "wdt:" + p).join(" ")} } ${anchor("item")} ?item ?p ?v . ?v rdfs:label ?vl . FILTER(LANG(?vl)="en") } GROUP BY ?p ?v HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 150`);
    for (const r of rows) {
      const p = qidOf(r.p.value), v = qidOf(r.v.value), label = String(r.vLabel?.value || "");
      if (!label || v === cls || bad.includes(v) || ADULT.test(label)) continue;
      let text, fam;
      if (p === "P136") { const g = cleanGenre(label); if (!g || g.toLowerCase().includes(c) || c.includes(g.toLowerCase())) continue; text = `Name ${an(g.toLowerCase() + " " + c)}`; fam = "genre"; }
      else { const sl = SLICES[p]; if (!sl || (p === "P31" && /^(human|taxon|Wikimedia)/i.test(label)) || (p === "P106" && (v === cls || label.toLowerCase() === c))) continue; text = sl[0](c, label, (THE.test(label) ? "the " : "") + label, people); fam = sl[1]; }
      specs.push({ key: slug(p + "-" + label), fam, text, inner: `${anchor("item")} ?item wdt:${p} wd:${v} .${safe("item")}`, need: MIN_ANSWERS });
    }
  } catch { /* fewer questions */ }
  // Slices by decade: born in (people), released (works) or founded/formed (groups, clubs, companies).
  const DATES = people ? [["P569", "born in the"]] : [["P577", "from the"], ["P580", "that started in the"], ["P571", "founded in the"]];
  for (const [dp, phrase] of DATES) {
    try {
      const rows = await sparql(`SELECT ?dec (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("item")} ?item wdt:${dp} ?d . BIND(FLOOR(YEAR(?d) / 10) * 10 AS ?dec) } GROUP BY ?dec HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 8`);
      for (const r of rows) {
        const d = +r.dec.value;
        if (!(d >= 1000 && d <= 2030)) continue;
        specs.push({ key: "decade-" + dp.toLowerCase() + "-" + d, fam: "decade", text: `Name ${an(c)} ${phrase} ${d}s`, inner: `${A} ?item wdt:${dp} ?d0 . FILTER(YEAR(?d0) >= ${d} && YEAR(?d0) < ${d + 10})`, need: MIN_ANSWERS });
      }
      if (rows.length) break; // one kind of date per topic
    } catch { /* try the next date kind */ }
  }
  // Women in people topics ("Name a female scientist").
  if (people) {
    try {
      const n = +((await sparql(`SELECT (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("item")} ?item wdt:P21 wd:Q6581072 . }`))[0]?.n?.value || 0);
      if (n >= MIN_ANSWERS) specs.push({ key: "female", fam: "gender", text: `Name a female ${c}`, inner: `${A} ?item wdt:P21 wd:Q6581072 .`, need: MIN_ANSWERS });
    } catch { /* skip */ }
  }
  // "Got a sequel", "part of a series", "got an adaptation".
  const HAS = { P156: `that got a sequel`, P179: `that's part of a series`, P4969: `that got an adaptation` };
  try {
    const rows = await sparql(`SELECT ?p (COUNT(DISTINCT ?item) AS ?n) WHERE { VALUES ?p { wdt:P156 wdt:P179 wdt:P4969 } ${anchor("item")} ?item ?p ?x . } GROUP BY ?p`);
    for (const r of rows) {
      const p = qidOf(r.p.value);
      if (+r.n.value >= MIN_ANSWERS && HAS[p]) specs.push({ key: "has-" + p.toLowerCase(), fam: "has", text: `Name ${an(c)} ${HAS[p]}`, inner: `${A} FILTER EXISTS { ?item wdt:${p} ?any }`, need: MIN_ANSWERS });
    }
  } catch { /* skip */ }
  // First-letter questions: cheap, endless variety ("Name a visual novel that starts with S").
  try {
    const rows = await sparql(`SELECT ?l (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("item")} ?item rdfs:label ?lab . FILTER(LANG(?lab)="en") BIND(UCASE(SUBSTR(STR(?lab), 1, 1)) AS ?l) } GROUP BY ?l HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 12`);
    for (const r of rows) {
      const L = String(r.l.value);
      if (!/^[A-Z0-9]$/.test(L)) continue;
      specs.push({ key: "letter-" + L.toLowerCase(), fam: "letter", text: /\d/.test(L) ? `Name ${an(c)} whose title starts with a number` : `Name ${an(c)} that starts with ${L}`, inner: /\d/.test(L) ? `${A} ?item rdfs:label ?lb . FILTER(LANG(?lb)="en" && REGEX(STR(?lb), "^[0-9]"))` : `${A} ?item rdfs:label ?lb . FILTER(LANG(?lb)="en" && UCASE(SUBSTR(STR(?lb), 1, 1)) = "${L}")`, need: MIN_ANSWERS });
    }
  } catch { /* skip */ }
  // Interleave families so a cap keeps variety, then drop duplicates.
  const byFam = new Map();
  for (const sp of specs) { if (!byFam.has(sp.fam)) byFam.set(sp.fam, []); byFam.get(sp.fam).push(sp); }
  const mixed = [];
  for (let k = 0; mixed.length < specs.length; k++) for (const list of byFam.values()) if (list[k]) mixed.push(list[k]);
  const seenText = new Set();
  const out = mixed.filter((s) => !seenText.has(s.text) && seenText.add(s.text)).slice(0, +t.maxQuestions || 40);
  return { anchor: { id: cls, label: best.cand.label, desc: best.cand.desc, rel: best.r, n: best.n }, specs: out };
}

// One topic question: fetch answers for its pattern, rank them, and check it has enough.
async function buildTopicQuestion(env, spec) {
  const rows = await patternRows(spec.inner, 1, Math.min(300, spec.max || 250));
  const report = { cls: spec.cls, clsLabel: spec.clsLabel, clsDesc: spec.clsDesc, rel: spec.rel, topic: spec.topicName };
  const answers = await finishBuild(env, rows, spec.text, !!spec.playtest, report);
  if (answers.length < spec.need) return { skipped: `only ${answers.length} answers (needs ${spec.need})` };
  return { answers, report, source: { type: "wikidata", cls: spec.cls, label: spec.clsLabel, rel: spec.rel, sub: spec.rel === "instance+sub", vpattern: spec.inner } };
}
