// GameRoom: one Durable Object per room code, and the single source of truth for that game.
// The room keeps the players, the timer, everyone's answers and the scores; browsers only send what they do
// ("here are my answers", "start", "next round"). So a host whose phone locks doesn't end the game (the host
// role passes on), nobody can see or forge other players' answers, and every player sees the same scores.
// Uses WebSocket hibernation and alarms, so a room costs nothing while nobody is typing.
import { DurableObject } from "cloudflare:workers";
import { scoreRound, packQuestion, MAX_ANS, clean, norm, key, match, rarity, RT } from "../public/core.js";
import { getStats, bumpStats, asset, getDaily, dailySubmit, getPack, today, recordMisses, duelQuestions, rankedResult } from "./stats.js";

const TIMES = [20, 30, 45, 60, 90];
const HOST_GRACE = 20e3;       // a host who drops keeps the role this long before it passes on
const IDLE_CLEAR = 30 * 60e3;  // a room with nobody connected is cleared after this long
const LATE = 1500;             // answers sent this soon after the buzzer still count (network delay)
const QID = /^[a-z0-9-]{1,48}$/;
// Hot potato: players take turns naming answers to one question. Whoever can't answer before their turn timer
// runs out loses a life, and a new question starts. Each answer's points fill the answerer's bar; a full bar
// is an extra life.
const POT = { lives: 3, maxLives: 5, bar: 250, turns: [8, 10, 15], boom: 3500 };
// Duel (1v1, ranked or with a friend): best of 5 rallies. In a rally the two take turns naming answers to one
// question; whoever runs out of time loses the rally. A rarer answer gives the other player less time:
// seconds for the next turn by the tier of the answer just given (Casual .. Elite).
const DUEL = { win: 3, turn: [12, 11, 9, 7, 6], read: 4, pause: 3500, noShow: 30e3, forfeit: 45e3 };

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.qs = new Map();   // question files, loaded on demand
    this.ans = new Map();  // cid -> {r, l: [answers], lock}
    this.hostQs = new Map();
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get("s")) || null;
      for (const [k, v] of await ctx.storage.list({ prefix: "a:" })) this.ans.set(k.slice(2), v);
      this.st = (await ctx.storage.get("st")) || null;
    });
  }

  /* ---------- connections ---------- */
  async fetch(req) {
    const u = new URL(req.url), cid = u.searchParams.get("cid") || "";
    if (!/^[a-z0-9]{10,16}$/.test(cid)) return new Response("bad client id", { status: 400 });
    // TV mode: a screen that watches a party game (it isn't a player and sends nothing but nothing).
    if (u.searchParams.get("tv") === "1") {
      if (!this.s || this.s.mode !== "party") return new Response("no such room", { status: 404 });
      const [c2, s2] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(s2); s2.serializeAttachment({ id: "tv" + cid, tv: true });
      this.sendTo(s2, this.view());
      if (this.s.g.q && this.s.g.ph === "answer") this.sendTo(s2, await this.roundMsg());
      return new Response(null, { status: 101, webSocket: c2 });
    }
    const create = u.searchParams.get("create") === "1";
    if (!this.s) {
      if (!create) return new Response("no such room", { status: 404 });
      const mode = ["party", "solo", "daily", "duel"].includes(u.searchParams.get("mode")) ? u.searchParams.get("mode") : "party";
      this.s = { code: u.searchParams.get("code") || "", mode, host: null, players: {}, n: 0, order: [], origin: u.origin,
        g: { ph: "lobby", r: 0, R: 5, T: 30, tp: [], pack: null } };
      await this.save();
    }
    const live = this.ctx.getWebSockets();
    if (live.length >= 40 && !live.some((w) => this.idOf(w) === cid)) return new Response("room full", { status: 429 });
    if (this.s.mode === "duel") {
      // Ranked: only the two matched players. With a friend: the first two to arrive.
      if (this.s.allowed ? !this.s.allowed.includes(cid) : Object.keys(this.s.players).length >= 2 && !this.s.players[cid]) return new Response("duel full", { status: 403 });
    } else if (this.s.mode !== "party" && Object.keys(this.s.players).length && !this.s.players[cid]) return new Response("private room", { status: 403 });
    for (const w of live) if (this.idOf(w) === cid) { try { w.close(4000, "replaced"); } catch { /* gone */ } }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: cid });
    this.sendTo(server, this.view());
    if (this.s.g.q && this.s.g.ph === "answer") this.sendTo(server, await this.roundMsg());
    const mine = this.ans.get(cid);
    if (mine && mine.r === this.s.g.r) this.sendTo(server, { t: "mine", r: mine.r, l: mine.l, x: mine.x || [], lock: mine.lock });
    return new Response(null, { status: 101, webSocket: client });
  }
  idOf(ws) { return (ws.deserializeAttachment() || {}).id; }
  liveIds() { const out = new Set(); for (const w of this.ctx.getWebSockets()) if (w.readyState === 1 && !(w.deserializeAttachment() || {}).tv) out.add(this.idOf(w)); if (this.s?.bot) out.add("bot"); return out; }
  sendTo(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch { /* closed */ } }
  broadcast(msg) { const s = JSON.stringify(msg); for (const w of this.ctx.getWebSockets()) { try { w.send(s); } catch { /* closed */ } } }
  async save() { await this.ctx.storage.put("s", this.s); }

  // What every browser sees. Other players' answers are only included after the round closes.
  view() {
    const s = this.s, g = s.g, live = this.liveIds();
    const players = Object.entries(s.players).sort((a, b) => a[1].j - b[1].j).map(([id, p]) => {
      const a = this.ans.get(id);
      return { id, nick: p.nick, host: id === s.host, on: live.has(id), score: p.score || 0, done: !!(a && a.r === g.r && a.lock), n: a && a.r === g.r ? a.l.length : 0 };
    });
    return { t: "state", now: Date.now(), mode: s.mode, code: s.code, g, players };
  }
  async roundMsg() {
    const g = this.s.g, P = await this.getQ(g.q);
    return { t: "round", r: g.r, id: g.q, st: this.st || null, qp: g.q.startsWith("pk-") && P ? P : null };
  }
  async push() { await this.save(); this.broadcast(this.view()); }

  /* ---------- messages ---------- */
  async webSocketMessage(ws, m) {
    if (typeof m !== "string" || m.length > 600000) return;
    let d; try { d = JSON.parse(m); } catch { return; }
    const cid = this.idOf(ws), s = this.s;
    if (!cid || !s || !d || typeof d !== "object" || (ws.deserializeAttachment() || {}).tv) return;
    const g = s.g, isHost = cid === s.host, P = s.players[cid];
    switch (d.t) {
      case "hello": {
        const nick = clean(d.nick).trim().slice(0, 16) || "player";
        if (P) { P.nick = nick; } else s.players[cid] = { nick, score: 0, j: ++s.n };
        if (!s.host || !s.players[s.host]) s.host = cid;
        if (s.host === cid) s.hostGone = null;
        s.idleSince = null;
        s.forfeitAt = null; // a duel player who comes back in time plays on
        await this.push();
        if (s.mode === "daily" && g.ph === "lobby" && !this.starting) await this.startDaily();
        if (s.mode === "duel" && g.ph === "lobby" && !this.starting) await this.duelMaybeStart();
        break;
      }
      case "set": {
        if (!isHost || g.ph !== "lobby") return;
        if (Number.isInteger(d.R) && d.R >= 1 && d.R <= 15) g.R = d.R;
        if (TIMES.includes(d.T)) g.T = d.T;
        if (Array.isArray(d.tp)) g.tp = d.tp.slice(0, 80).map((x) => String(x).slice(0, 60));
        if (d.pack === null || (d.pack && /^[a-z0-9]{6}$/.test(d.pack.id || ""))) g.pack = d.pack ? { id: d.pack.id, name: clean(d.pack.name).slice(0, 60) } : null;
        if (d.game === "potato" || d.game === "classic") g.game = d.game;
        if (POT.turns.includes(d.tt)) g.tt = d.tt;
        await this.push();
        break;
      }
      case "q": { // the host's copy of a question file, used only if the server can't read its own copy
        if (isHost && d.q && QID.test(d.q.id || "") && Array.isArray(d.q.answers) && this.hostQs.size < 20) this.hostQs.set(d.q.id, d.q);
        break;
      }
      case "start": {
        if (!isHost || g.ph !== "lobby" || this.starting) return;
        const ids = (Array.isArray(d.ids) ? d.ids : []).filter((x) => typeof x === "string" && QID.test(x)).slice(0, 15);
        await this.start(ids);
        break;
      }
      case "ans": {
        if (g.ph !== "answer" || d.r !== g.r || !P) return;
        if (Date.now() > g.end + LATE) return;
        const l = (Array.isArray(d.l) ? d.l : []).slice(0, MAX_ANS).map((x) => clean(x).trim().slice(0, 40)).filter(Boolean);
        const x = (Array.isArray(d.x) ? d.x : []).slice(0, 50).map((v) => clean(v).trim().slice(0, 40)).filter(Boolean);
        const prev = this.ans.get(cid), lock = !!d.lock, a = { r: g.r, l, x, lock };
        this.ans.set(cid, a);
        await this.ctx.storage.put("a:" + cid, a);
        if (!prev || prev.r !== g.r || prev.lock !== lock || prev.l.length !== l.length) this.broadcast(this.view());
        await this.maybeClose();
        break;
      }
      case "next": {
        if (!isHost || g.ph !== "reveal") return;
        if (g.r >= g.R) { g.ph = "final"; await this.push(); } else await this.nextRound();
        break;
      }
      // Emoji reactions during the reveal: passed to everyone (TV shows them big). About one a second each.
      case "react": {
        const e = ["😂", "🔥", "🧠", "😱", "👏", "💀"].includes(d.e) ? d.e : null, now = Date.now();
        if (!e || !P || (this.reactAt = this.reactAt || {})[cid] > now - 800) return;
        this.reactAt[cid] = now;
        this.broadcast({ t: "react", id: cid, nick: P.nick, e });
        return;
      }
      case "guess": {
        const text = clean(d.text).trim().slice(0, 40);
        if (g.ph === "duel" && g.duel && g.duel.turn === cid) { await this.duelGuess(ws, cid, text); break; }
        if (g.ph !== "pot" || !g.pot || g.pot.turn !== cid) return;
        await this.potGuess(ws, cid, text);
        break;
      }
      case "again": {
        if (s.mode === "duel") { // a rematch with a friend: either player can ask
          if (s.allowed || !["final", "cancelled"].includes(g.ph) || !P) return;
          Object.assign(g, { ph: "lobby", duel: null, q: null });
          await this.push(); await this.duelMaybeStart();
          return;
        }
        if (!isHost || g.ph !== "final") return;
        Object.assign(g, { ph: "lobby", r: 0, q: null, res: [], best: [], miss: null, end: 0, pot: null });
        for (const p of Object.values(s.players)) p.score = 0;
        await this.push();
        break;
      }
      case "report": { // "this should have counted": one of my own answers that wasn't on the list, after the round
        if (!P || !["reveal", "final"].includes(g.ph) || d.r !== g.r || !g.q || g.q.startsWith("pk-")) return;
        const text = clean(d.text).trim().slice(0, 40), mine = (g.res || []).find((r) => r.id === cid);
        if (!text || !mine || !mine.it.some((x) => x[3] === "x" && x[0] === text)) return;
        this.reports = this.reports && this.reports.r === g.r ? this.reports : { r: g.r, by: new Map() };
        const k = this.reports.by.get(cid) || 0;
        if (k >= 5) return;
        this.reports.by.set(cid, k + 1);
        this.ctx.waitUntil(recordMisses(this.env, g.q, [{ k: norm(text), text, n: 1, report: 1 }]).catch(() => {}));
        this.sendTo(ws, { t: "reported", text });
        break;
      }
      case "leave": {
        // Leaving a ranked duel mid-match is a loss.
        if (s.mode === "duel" && g.duel && ["duel", "rally"].includes(g.ph) && g.duel.order.includes(cid)) await this.duelEnd(g.duel.order.find((x) => x !== cid), "left");
        delete s.players[cid];
        this.ans.delete(cid); await this.ctx.storage.delete("a:" + cid);
        if (s.host === cid) this.passHost();
        try { ws.close(1000, "left"); } catch { /* gone */ }
        await this.push();
        await this.maybeClose();
        break;
      }
    }
  }
  passHost() {
    const s = this.s, live = this.liveIds();
    const next = Object.entries(s.players).filter(([id]) => live.has(id)).sort((a, b) => a[1].j - b[1].j)[0];
    s.host = next ? next[0] : (Object.keys(s.players)[0] || null);
    s.hostGone = null;
  }

  /* ---------- the game ---------- */
  async getQ(id) {
    if (!id) return null;
    if (this.qs.has(id)) return this.qs.get(id);
    let P = null;
    if (id.startsWith("pk-")) {
      const [, pid, n] = id.split("-");
      const pack = await getPack(this.env, pid).catch(() => null);
      if (pack && pack.questions[+n]) P = packQuestion(id, pack.questions[+n]);
    } else {
      P = await asset(this.env, "/data/q/" + id + ".json", this.s.origin);
      if (!P) P = this.hostQs.get(id) || null;
    }
    if (P) this.qs.set(id, P);
    return P;
  }
  async start(ids) {
    const s = this.s, g = s.g;
    this.starting = true;
    try {
      const ok = [], missing = [];
      for (const id of ids) (await this.getQ(id)) ? ok.push(id) : missing.push(id);
      // If the room can't read some question files itself, ask the host's browser for its copies once.
      if (missing.length && !this.askedHost) {
        this.askedHost = true;
        for (const w of this.ctx.getWebSockets()) if (this.idOf(w) === s.host) this.sendTo(w, { t: "need", ids: missing });
        return;
      }
      this.askedHost = false;
      if (!ok.length) { this.broadcast({ t: "error", msg: "Couldn't load the questions. Try again." }); return; }
      s.order = ok; g.R = ok.length; g.r = 0;
      for (const p of Object.values(s.players)) p.score = 0;
      if (g.game === "potato" && s.mode !== "daily") await this.potStart();
      else await this.nextRound();
    } finally { this.starting = false; }
  }
  async startDaily() {
    const g = this.s.g;
    this.starting = true;
    try {
      const d = await getDaily(this.env, this.s.origin);
      g.daily = { date: d.date, n: d.n };
      g.T = 60;
      this.starting = false;
      await this.start([d.id]);
    } catch (e) {
      this.broadcast({ t: "error", msg: "Couldn't load today's question. Try again in a minute." });
    } finally { this.starting = false; }
  }
  async nextRound() {
    const s = this.s, g = s.g, id = s.order[g.r];
    const P = await this.getQ(id);
    if (!P) { g.ph = "final"; await this.push(); return; }
    this.st = (await getStats(this.env, [id]))[id] || null;
    await this.ctx.storage.put("st", this.st);
    this.ans.clear();
    const old = [...(await this.ctx.storage.list({ prefix: "a:" })).keys()];
    if (old.length) await this.ctx.storage.delete(old);
    Object.assign(g, { r: g.r + 1, q: id, p: P.text, note: P.note || "", ph: "answer", end: Date.now() + g.T * 1000, res: [], best: [], miss: null });
    await this.save();
    this.broadcast(this.view());
    this.broadcast(await this.roundMsg());
    await this.schedule();
  }
  // Close the round early once everyone still connected has pressed "I'm done".
  async maybeClose() {
    const s = this.s, g = s.g;
    if (g.ph !== "answer") return;
    const live = this.liveIds(), here = Object.keys(s.players).filter((id) => live.has(id));
    if (here.length && here.every((id) => { const a = this.ans.get(id); return a && a.r === g.r && a.lock; })) await this.close();
  }
  async close() {
    const s = this.s, g = s.g;
    if (g.ph !== "answer") return;
    g.ph = "scoring";
    const P = await this.getQ(g.q);
    const subs = Object.entries(s.players).map(([id, p]) => { const a = this.ans.get(id); return { id, nick: p.nick, list: a && a.r === g.r ? a.l.concat(a.x || []) : [] }; })
      .filter((x) => x.list.length || this.liveIds().has(x.id));
    const out = scoreRound(P || { answers: [] }, this.st, subs);
    for (const r of out.res) if (s.players[r.id]) s.players[r.id].score = (s.players[r.id].score || 0) + r.pts;
    Object.assign(g, { ph: "reveal", end: 0, res: out.res, best: out.best, miss: out.miss });
    if (s.mode === "daily" && g.daily) {
      const me = out.res[0];
      try { g.daily = { ...g.daily, ...(await dailySubmit(this.env, g.daily.date || today(), me ? me.pts : 0)) }; } catch { /* leaderboard is optional */ }
    }
    await this.push();
    if (out.bump.length) this.ctx.waitUntil(bumpStats(this.env, g.q, out.bump).catch(() => {}));
    // Answers that weren't on the list: counted per player, so the build can check the common ones and add them.
    const missed = new Map();
    for (const r of out.res) for (const x of new Map(r.it.filter((i) => i[3] === "x").map((i) => [norm(i[0]), i[0]])).entries()) {
      if (!x[0] || x[0].length < 2) continue;
      const m = missed.get(x[0]) || { text: x[1], n: 0 }; m.n++; missed.set(x[0], m);
    }
    if (missed.size && !g.q.startsWith("pk-")) this.ctx.waitUntil(recordMisses(this.env, g.q, [...missed].slice(0, 200).map(([k, v]) => ({ k, text: v.text, n: v.n }))).catch(() => {}));
    await this.schedule();
  }

  /* ---------- hot potato ---------- */
  alive() { const p = this.s.g.pot; return p.order.filter((id) => p.lives[id] > 0 && this.s.players[id]); }
  nextAlive(from) {
    const p = this.s.g.pot, al = this.alive();
    if (!al.length) return null;
    const i = p.order.indexOf(from);
    for (let k = 1; k <= p.order.length; k++) { const id = p.order[(i + k) % p.order.length]; if (al.includes(id)) return id; }
    return al[0];
  }
  async potStart() {
    const s = this.s, g = s.g, live = this.liveIds();
    const order = Object.entries(s.players).filter(([id]) => live.has(id)).sort((a, b) => a[1].j - b[1].j).map(([id]) => id);
    if (!order.length) { g.ph = "lobby"; await this.push(); return; }
    g.tt = POT.turns.includes(g.tt) ? g.tt : 10;
    g.pot = { order, lives: Object.fromEntries(order.map((id) => [id, POT.lives])), bar: Object.fromEntries(order.map((id) => [id, 0])), barMax: POT.bar, used: [], turn: order[Math.floor(Math.random() * order.length)], end: 0, last: null, boom: null, qn: 0 };
    g.r = 0;
    await this.potQuestion(g.pot.turn);
  }
  async potQuestion(first) {
    const s = this.s, g = s.g, p = g.pot;
    if (g.r >= s.order.length) { g.r = 0; }
    const id = s.order[g.r++];
    const P = await this.getQ(id);
    if (!P) { g.ph = "final"; await this.push(); return; }
    this.st = (await getStats(this.env, [id]))[id] || null;
    await this.ctx.storage.put("st", this.st);
    Object.assign(g, { q: id, p: P.text, note: P.note || "", ph: "pot" });
    Object.assign(p, { used: [], turn: first, end: Date.now() + (g.tt + 4) * 1000, last: null, boom: null, qn: p.qn + 1 });
    await this.save();
    this.broadcast(this.view());
    this.broadcast(await this.roundMsg());
    await this.schedule();
  }
  async potGuess(ws, cid, text) {
    const s = this.s, g = s.g, p = g.pot;
    if (!text) return;
    const P = await this.getQ(g.q), m = P && match(P, text);
    if (!m) { this.sendTo(ws, { t: "nope", text, why: "not" }); return; }
    if (p.used.some((u) => u[0] === key(m.name))) { this.sendTo(ws, { t: "nope", text, why: "used", name: m.name }); return; }
    const tier = rarity(m, this.st, P), pts = RT[tier].p;
    p.used.push([key(m.name), m.name, tier, cid]);
    if (p.used.length > 400) p.used.shift();
    let bar = (p.bar[cid] || 0) + pts, gained = 0;
    while (bar >= POT.bar) { bar -= POT.bar; if (p.lives[cid] < POT.maxLives) { p.lives[cid]++; gained++; } }
    p.bar[cid] = bar;
    if (s.players[cid]) s.players[cid].score = (s.players[cid].score || 0) + pts;
    p.last = { id: cid, name: m.name, tier, pts, life: gained };
    p.turn = this.nextAlive(cid);
    p.end = Date.now() + g.tt * 1000;
    await this.save();
    this.broadcast(this.view());
    await this.schedule();
  }
  async potBoom() {
    const s = this.s, g = s.g, p = g.pot, who = p.turn;
    p.lives[who] = Math.max(0, (p.lives[who] || 0) - 1);
    p.bar[who] = 0;
    const P = await this.getQ(g.q), said = new Set(p.used.map((u) => u[0]));
    const left = (P?.answers || []).filter((a) => !said.has(key(a.name))).map((a) => [a.name, rarity(a, this.st, P)]).sort((a, b) => a[1] - b[1]).slice(0, 5);
    p.boom = { id: who, out: p.lives[who] === 0, left };
    if (p.boom.out) (p.outs = p.outs || []).push(who);
    // Alone, you play until your lives run out; with others, until one player is left.
    const al = this.alive();
    if (p.order.length === 1 ? !al.length : al.length <= 1) {
      p.winner = al[0] || who;
      if (p.order.length > 1 && s.players[p.winner]) s.players[p.winner].score = (s.players[p.winner].score || 0) + 500;
      g.ph = "final"; p.end = 0;
      await this.push(); await this.schedule(); return;
    }
    g.ph = "boom"; p.end = Date.now() + POT.boom;
    await this.push(); await this.schedule();
  }
  async potNextQuestion() {
    const p = this.s.g.pot, from = p.boom?.id;
    const first = p.lives[from] > 0 ? from : this.nextAlive(from);
    await this.potQuestion(first);
  }

  /* ---------- duel ---------- */
  // Set up by the matchmaker (an RPC call, not reachable from a browser).
  async initDuel(code, pids, ranked, origin, extra = {}) {
    if (this.s) return;
    this.s = { code, mode: "duel", host: null, players: {}, n: 0, order: [], origin, allowed: pids, ranked: !!ranked, noShowAt: Date.now() + DUEL.noShow,
      g: { ph: "lobby", r: 0, R: 5, T: 30, tp: [], pack: null, game: "duel", ranked: !!ranked, rk: extra.ratings || null, bot: !!extra.bot } };
    if (extra.bot) { this.s.bot = extra.bot; this.s.players.bot = { nick: extra.bot.nick, score: 0, j: 0 }; }
    await this.save(); await this.schedule();
  }
  async duelMaybeStart() {
    const s = this.s, g = s.g, live = this.liveIds();
    const here = Object.keys(s.players).filter((id) => live.has(id));
    if (here.length < 2 || this.starting) return;
    this.starting = true;
    try {
      const ids = await duelQuestions(this.env, s.origin, 7);
      const ok = [];
      for (const id of ids) if (await this.getQ(id)) ok.push(id);
      if (ok.length < 3) { this.broadcast({ t: "error", msg: "Couldn't load questions. Try again." }); return; }
      const order = here.slice(0, 2).sort(() => Math.random() - 0.5);
      s.order = ok; s.noShowAt = null; g.r = 0;
      for (const p of Object.values(s.players)) p.score = 0;
      g.duel = { order, score: { [order[0]]: 0, [order[1]]: 0 }, first: order[0], turn: order[0], end: 0, used: [], last: null, rally: 0, out: null, winner: null, why: "", delta: null, tt: DUEL.turn[0] };
      await this.duelRally();
    } finally { this.starting = false; }
  }
  async duelRally() {
    const s = this.s, g = s.g, d = g.duel;
    if (g.r >= s.order.length) g.r = 0;
    const id = s.order[g.r++], P = await this.getQ(id);
    if (!P) { await this.duelEnd(d.order[0], "error"); return; }
    this.st = (await getStats(this.env, [id]))[id] || null;
    await this.ctx.storage.put("st", this.st);
    d.rally++;
    // First turn alternates each rally, with a few extra seconds to read the question.
    const first = d.rally === 1 ? d.first : d.order.find((x) => x !== d.lastFirst);
    Object.assign(d, { used: [], last: null, out: null, turn: first, lastFirst: first, tt: DUEL.turn[0], end: Date.now() + (DUEL.turn[0] + DUEL.read) * 1000 });
    Object.assign(g, { q: id, p: P.text, note: P.note || "", ph: "duel" });
    this.botPlan();
    await this.save();
    this.broadcast(this.view());
    this.broadcast(await this.roundMsg());
    await this.schedule();
  }
  async duelGuess(ws, cid, text) {
    const s = this.s, g = s.g, d = g.duel;
    if (!text || Date.now() > d.end + 300) return;
    const P = await this.getQ(g.q), m = P && match(P, text);
    if (!m) { if (ws) this.sendTo(ws, { t: "nope", text, why: "not" }); return; }
    if (d.used.some((u) => u[0] === key(m.name))) { if (ws) this.sendTo(ws, { t: "nope", text, why: "used", name: m.name }); return; }
    const tier = rarity(m, this.st, P), pts = RT[tier].p;
    d.used.push([key(m.name), m.name, tier, cid]);
    if (d.used.length > 400) d.used.shift();
    if (s.players[cid]) s.players[cid].score = (s.players[cid].score || 0) + pts;
    d.tt = DUEL.turn[tier];
    d.last = { id: cid, name: m.name, tier, pts, tt: d.tt };
    d.turn = d.order.find((x) => x !== cid);
    d.end = Date.now() + d.tt * 1000;
    this.botPlan();
    await this.save();
    this.broadcast(this.view());
    await this.schedule();
  }
  // The bot's turn: it answers after a "thinking" pause, or (more often the longer a rally runs, less often the
  // better the bot) runs out of time. Better bots pick rarer answers more often.
  botPlan() {
    const s = this.s, d = s.g.duel;
    if (!s.bot || !d || d.turn !== "bot") { if (s.bot) s.botAt = null; return; }
    // Rarely stumped early in a rally, more often as it runs long; better bots hold out longer.
    const k = s.bot.skill, fail = Math.min(0.6, 0.03 + 0.025 * d.used.length * (1.3 - k));
    const think = 1400 + Math.random() * Math.max(800, (Math.min(d.tt, 12) - 3) * 1000 * (1 - 0.4 * k));
    s.botAt = Math.random() < fail ? null : Date.now() + Math.min(think, d.tt * 1000 - 600);
  }
  async botMove() {
    const s = this.s, g = s.g, d = g.duel;
    s.botAt = null;
    if (!d || g.ph !== "duel" || d.turn !== "bot") return;
    const P = await this.getQ(g.q); if (!P) return;
    const used = new Set(d.used.map((u) => u[0]));
    const left = P.answers.filter((a) => !used.has(key(a.name))).sort((a, b) => (a.r ?? 0.5) - (b.r ?? 0.5));
    if (!left.length) return;
    const rare = Math.random() < 0.12 + 0.35 * s.bot.skill;
    const pool = rare ? left.slice(Math.floor(left.length / 2)) : left.slice(0, Math.max(5, Math.ceil(left.length * 0.3)));
    await this.duelGuess(null, "bot", pool[Math.floor(Math.random() * pool.length)].name);
  }
  async duelTimeout() {
    const g = this.s.g, d = g.duel, lost = d.turn, won = d.order.find((x) => x !== lost);
    d.score[won]++;
    d.out = { id: lost, won };
    if (d.score[won] >= DUEL.win) { await this.duelEnd(won, "rallies"); return; }
    g.ph = "rally"; d.end = Date.now() + DUEL.pause;
    await this.push(); await this.schedule();
  }
  async duelEnd(won, why) {
    const s = this.s, g = s.g, d = g.duel;
    if (!d || g.ph === "final") return;
    Object.assign(d, { winner: won, why, end: 0 });
    g.ph = "final";
    await this.push(); await this.schedule();
    if (s.ranked && why !== "error") {
      const lost = d.order.find((x) => x !== won), nick = (id) => s.players[id]?.nick || "player";
      const who = (id) => (id === "bot" ? { pid: "bot", bot: true, r: s.bot.r, nick: s.bot.nick } : { pid: id, nick: nick(id) });
      try { d.delta = await rankedResult(this.env, s.code, who(won), who(lost)); } catch { /* rating is best effort */ }
      await this.push();
    }
  }

  /* ---------- time ---------- */
  async schedule() {
    const s = this.s, g = s.g, t = [];
    if (g.ph === "answer" && g.end) t.push(g.end + LATE);
    if ((g.ph === "pot" || g.ph === "boom") && g.pot?.end) t.push(g.pot.end + (g.ph === "pot" ? 400 : 0));
    if ((g.ph === "duel" || g.ph === "rally") && g.duel?.end) t.push(g.duel.end + (g.ph === "duel" ? 400 : 0));
    if (s.noShowAt) t.push(s.noShowAt);
    if (s.botAt) t.push(s.botAt);
    if (s.forfeitAt) t.push(s.forfeitAt);
    if (s.hostGone) t.push(s.hostGone + HOST_GRACE);
    if (s.idleSince) t.push(s.idleSince + IDLE_CLEAR);
    if (t.length) await this.ctx.storage.setAlarm(Math.min(...t));
    else await this.ctx.storage.deleteAlarm();
  }
  async alarm() {
    const s = this.s, now = Date.now();
    if (!s) return;
    if (s.idleSince && now >= s.idleSince + IDLE_CLEAR && !this.liveIds().size) { await this.ctx.storage.deleteAll(); this.s = null; return; }
    if (s.hostGone && now >= s.hostGone + HOST_GRACE && !this.liveIds().has(s.host)) { this.passHost(); await this.push(); }
    if (s.g.ph === "answer" && now >= s.g.end + LATE - 50) await this.close();
    if (s.noShowAt && now >= s.noShowAt - 50 && s.g.ph === "lobby") { s.noShowAt = null; s.g.ph = "cancelled"; await this.push(); }
    if (s.forfeitAt && now >= s.forfeitAt - 50) {
      // A duel player gone this long (closed the app) loses the match.
      s.forfeitAt = null;
      const d = s.g.duel, live = this.liveIds();
      if (d && ["duel", "rally"].includes(s.g.ph)) { const gone = d.order.filter((id) => !live.has(id)); if (gone.length === 1) await this.duelEnd(d.order.find((x) => x !== gone[0]), "left"); }
    }
    if (s.botAt && now >= s.botAt - 30) await this.botMove();
    if (s.g.ph === "duel" && s.g.duel && now >= s.g.duel.end + 350) await this.duelTimeout();
    else if (s.g.ph === "rally" && s.g.duel && now >= s.g.duel.end - 50) await this.duelRally();
    if (s.g.ph === "pot" && s.g.pot && now >= s.g.pot.end + 350) await this.potBoom();
    else if (s.g.ph === "boom" && s.g.pot && now >= s.g.pot.end - 50) await this.potNextQuestion();
    await this.schedule();
  }
  async gone(ws) {
    const s = this.s, id = this.idOf(ws);
    if (!s || !id || (ws.deserializeAttachment() || {}).tv) return;
    const live = new Set();
    for (const w of this.ctx.getWebSockets()) if (w !== ws && w.readyState === 1) live.add(this.idOf(w));
    if (live.has(id)) return;
    if (id === s.host) s.hostGone = Date.now();
    if (s.mode === "duel" && s.g.duel && ["duel", "rally"].includes(s.g.ph) && !s.forfeitAt) s.forfeitAt = Date.now() + DUEL.forfeit;
    if (![...live].length) s.idleSince = Date.now();
    await this.save();
    this.broadcast(this.view());
    await this.maybeClose();
    await this.schedule();
  }
  async webSocketClose(ws) { try { ws.close(); } catch { /* closed */ } await this.gone(ws); }
  async webSocketError(ws) { await this.gone(ws); }
}
