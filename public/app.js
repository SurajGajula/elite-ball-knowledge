// Elite Ball Knowledge, the browser side. The game itself runs on the room server (src/room.js);
// this file shows it, scores your own answers instantly with the same rules (core.js), and sends what you do.
import { qrSvg } from "./qr.js";
import { norm, key, clean, RT, tiersOf, rarity, match, near, MAX_ANS, packQuestion } from "/core.js";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const LS = { get(k) { try { return localStorage.getItem(k) || ""; } catch { return ""; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }, del(k) { try { localStorage.removeItem(k); } catch { /* fine */ } },
  json(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } }, setJson(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } } };
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
let toastT;
function toast(m) { const t = $("#toast"); t.textContent = m; t.classList.add("on"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), 2800); }
const ANS_T = 30, TIMES = [20, 30, 45, 60, 90], ROUNDS = [3, 5, 8, 10, 15], MIN_A = 20, MIN_Q = 20;
// Served from somewhere else (OpenGame), the game talks to its own server by full address, and links people
// share point at the site, which plays the same rooms.
const HOME = "https://eliteballknowledge.party";
const API = window.EBK_API ?? (/(^|\.)eliteballknowledge\.party$|^localhost$|^127\.0\.0\.1$/.test(location.hostname) ? "" : HOME); // EBK_API: tests
const ORIGIN = API || location.origin;
const SITE = API ? "eliteballknowledge.party" : location.host || "eliteballknowledge.party";

/* ---------- library ---------- */
let prompts = [], topicsIdx = [], qcache = new Map(), stats = {}, dbReady = false, online = false;
const topicOf = (p) => p.topic || "Other";
const playable = () => prompts.filter((p) => (p.n ?? 0) >= MIN_A);
function topicList() { return topicsIdx.filter((t) => t.questions >= MIN_Q).map((t) => [t.name, t.questions]).sort((a, b) => b[1] - a[1]); }
async function loadQ(id) {
  if (qcache.has(id)) return qcache.get(id);
  const r = await fetch(API + "/data/q/" + encodeURIComponent(id) + ".json");
  if (!r.ok) throw new Error("question " + r.status);
  const P = await r.json(); qcache.set(id, P); return P;
}
async function loadStats(ids) {
  try { const r = await fetch(API + "/api/stats?ids=" + ids.map(encodeURIComponent).join(",")); if (r.ok) Object.assign(stats, await r.json()); } catch { /* optional */ }
}

/* ---------- connection to a room ---------- */
// S = the room's latest state; C = the live connection.
let C = null, S = null, off = 0;
let nick = LS.get("dc-nick");
let reported = new Set(), revTab = "", potSeen = {};
let myMiss = [];
// Topic groups for the lobby picker (any topic not listed shows under "More").
const TOPIC_GROUPS = [
  ["Sports", ["Sports", "Basketball", "Soccer Players", "NFL", "MMA", "Formula 1"]],
  ["Screen & music", ["Movies", "TV Shows", "Sitcoms", "Actors", "Musicals", "Disney Channel", "Horror & Halloween", "Music", "Singers", "Rappers", "Taylor Swift", "K-pop"]],
  ["Anime & games", ["Anime", "Video Games", "Video Game Characters", "Game Rosters", "Pokémon", "Minecraft", "One Piece", "Naruto", "Bleach", "Hunter x Hunter", "Jujutsu Kaisen", "Visual Novels", "Comics & Superheroes", "Harry Potter", "Brainrot"]],
  ["Study", ["Science", "Space & Astronomy", "Computer Science", "Math & Numbers", "The Human Body", "Health & Medicine", "Psychology", "History", "Ancient World", "Middle Ages", "War & Military", "Monarchs", "Explorers", "Politicians", "Government", "Law", "Philosophers", "Theology", "Religion & Belief", "Saints", "Mythology & Legend", "Books & Literature", "Writers", "Words & Language", "Painters", "Art & Architecture"]],
  ["Everyday", ["Food", "Drinks", "Animals", "Nature", "Geography", "Countries of the World", "Travel & Transport", "Cars", "Brands & Business", "Fashion & Style", "Famous People", "Tech & Internet", "Startups", "Big Tech"]],
];
let topicQ = "", hintN = 0, lastTick = 0;
let myAns = [], myLock = false, ansR = -1, justAdded = -1, showAll = false, pickTopics = null, hostPack = null, gameTiers = [], lastRevealR = -1;
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]).join("");
// A lasting player id for ranked duels (the rating is kept under it). Per-game ids stay separate.
const PID = LS.get("ebk-pid") || (() => { const v = newId(); LS.set("ebk-pid", v); return v; })();
let rk = null; // ranked menu / queue state while not in a room
let prof = null, confirmBox = 0; // profile page state ({ me } from the server) while not in a room
const RK_T = (r) => (r < 900 ? 0 : r < 1100 ? 1 : r < 1300 ? 2 : r < 1500 ? 3 : 4); // rating -> tier name and colour
const duelLeft = () => { const g = G(); return g && g.duel && g.ph === "duel" ? Math.max(0, (g.duel.end - (Date.now() + off)) / 1000) : 0; };
// Vibration on phones that support it (off with "reduce motion" or in settings).
const buzz = (pat) => { try { if (LS.get("ebk-haptics") !== "off" && navigator.vibrate) navigator.vibrate(pat); } catch { /* unsupported */ } };
const lastGame = () => { try { const v = JSON.parse(LS.get("ebk-last") || "null"); return v && Date.now() - v.at < 3 * 3600e3 ? v : null; } catch { return null; } };
const me = () => S && S.players.find((p) => p.id === C?.cid);
const amHost = () => !!me()?.host;
const G = () => S && S.g;
const left = () => { const g = G(); return g && g.ph === "answer" ? Math.max(0, Math.ceil((g.end - (Date.now() + off)) / 1000)) : 0; };
const potLeft = () => { const g = G(); return g && g.pot && g.ph === "pot" ? Math.max(0, (g.pot.end - (Date.now() + off)) / 1000) : 0; };

function connect(code, opts = {}) {
  return new Promise((res, rej) => {
    const prev = lastGame();
    const cid = opts.cid || (prev && prev.code === code ? prev.cid : newId());
    let ws = null, opened = false, settled = false, closed = false, retry = 0;
    const q = `cid=${cid}` + (opts.tv ? "&tv=1" : "") + (opts.create ? `&create=1&mode=${opts.mode || "party"}&code=${encodeURIComponent(opts.label || code.toUpperCase())}` : "");
    const url = (API ? API.replace(/^https/, "wss") : (location.protocol === "https:" ? "wss://" : "ws://") + location.host) + "/api/room/" + code + "?" + q;
    const conn = { code, cid, mode: opts.mode || "party", tv: !!opts.tv,
      send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); },
      close() { closed = true; try { ws.close(); } catch { /* gone */ } } };
    const open = () => {
      ws = new WebSocket(url);
      ws.onopen = () => { opened = true; retry = 0; if (!opts.tv) conn.send({ t: "hello", nick: clean(nick).slice(0, 16) || "player" }); };
      ws.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m.t === "state") { onState(m); if (!settled) { settled = true; res(conn); } }
        else if (m.t === "round") onRound(m);
        else if (m.t === "react") floatReact(m);
        else if (m.t === "mine") { if (m.r === G()?.r) { myAns = m.l.slice(); myMiss = (m.x || []).slice(); myLock = !!m.lock; ansR = m.r; render(); } }
        else if (m.t === "need") sendHostCopies(m.ids);
        else if (m.t === "error") toast(m.msg);
        else if (m.t === "nope") { buzz(35); fb(m.why === "used" ? `${m.name} was already said` : `“${m.text}” isn't on the list`, m.why === "used" ? "dup" : "bad"); if (m.why !== "used") SND.play(-1); const i = $("#ans"); if (i) i.select(); }
        else if (m.t === "reported") { reported.add(G().r + "|" + m.text); sig = ""; render(); }
      };
      ws.onclose = (e) => {
        if (closed || C !== conn && settled) return;
        if (!settled) { settled = true; rej(new Error(opened ? "closed" : "missing")); return; }
        if (e.code === 4000) { toast("This game is open in another tab"); goHome(); return; }
        if (retry > 12) { toast("Lost the connection to the game"); goHome(); return; }
        setTimeout(() => { if (!closed && C === conn) open(); }, Math.min(5000, 300 * 2 ** retry++));
      };
    };
    conn.reconnectNow = () => { if (!closed && ws && ws.readyState > 1) { retry = 0; open(); } };
    open();
    setTimeout(() => { if (!settled) { settled = true; closed = true; try { ws.close(); } catch { /* gone */ } rej(new Error("timeout")); } }, 10000);
  });
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && C && C.reconnectNow) C.reconnectNow(); });

function onState(m) {
  const before = G();
  S = m; off = m.now - Date.now();
  const g = m.g;
  if (g.ph === "answer" && g.r !== ansR) { ansR = g.r; myAns = []; myMiss = []; myLock = false; justAdded = -1; showAll = false; }
  if (g.ph === "lobby" && before && before.ph !== "lobby") gameTiers = [];
  if (g.ph === "final" && before && before.ph !== "final") { revTab = ""; profileNote({ game: 1 }); }
  if (g.ph === "reveal" && g.r !== lastRevealR) {
    lastRevealR = g.r; revTab = "";
    const mine = (g.res || []).find((r) => r.id === C?.cid);
    gameTiers.push(...(mine ? mine.it.filter((x) => x[2] > 0).map((x) => +x[3][0]) : []));
  }
  if (g.pot) {
    const lk = g.pot.last ? g.pot.qn + "|" + g.pot.used.length : "", bk = g.ph === "boom" || (g.ph === "final" && g.pot.boom) ? "b" + g.pot.qn + g.pot.boom?.id : "";
    if (lk && lk !== potSeen.last) { potSeen.last = lk; SND.play(g.pot.last.tier); }
    if (bk && bk !== potSeen.boom) { potSeen.boom = bk; SND.play(-1); }
  }
  if (g.duel) {
    const d = g.duel, lk = d.last ? d.rally + "|" + d.used.length : "", ok = d.out ? "o" + d.rally : "";
    if (lk && lk !== potSeen.dlast) { potSeen.dlast = lk; SND.play(d.last.tier); }
    if (ok && ok !== potSeen.dout) { potSeen.dout = ok; SND.play(d.out.id === C?.cid ? -1 : 4); if (d.out.id === C?.cid) buzz([60, 40, 60]); }
  }
  if (C) LS.set("ebk-last", JSON.stringify({ code: C.code, cid: C.cid, mode: C.mode, at: Date.now() }));
  if (g.q && !qcache.has(g.q) && !g.q.startsWith("pk-")) loadQ(g.q).then(() => render()).catch(() => {});
  render();
}
function onRound(m) {
  if (m.st) stats[m.id] = m.st; else delete stats[m.id];
  if (!potSeen["q" + m.id + S?.code]) { potSeen["q" + m.id + S?.code] = 1; const meta = prompts.find((x) => x.id === m.id); if (meta) profileNote({ topic: topicOf(meta) }); }
  if (m.qp) qcache.set(m.id, m.qp);
  else if (!qcache.has(m.id)) loadQ(m.id).then(() => render()).catch(() => {});
  render();
}
async function sendHostCopies(ids) {
  for (const id of ids || []) { try { const P = id.startsWith("pk-") ? qcache.get(id) : await loadQ(id); if (P) C.send({ t: "q", q: P }); } catch { /* skip */ } }
  if (C && pendingStart) C.send({ t: "start", ids: pendingStart });
}
let pendingStart = null;

async function enter(code, opts) {
  try {
    if (C) { C.close(); C = null; }
    S = null; ansR = -1; myAns = []; myMiss = []; myLock = false; lastRevealR = -1; gameTiers = []; showAll = false; render();
    C = await connect(code, opts);
    render();
  } catch (e) {
    C = null; S = null;
    toast(e.message === "missing" ? "No game with that code. Check it and try again." : "Couldn't reach the game. Try again.");
    LS.del("ebk-last");
    render();
  }
}
function goHome() { if (C) C.close(); C = null; S = null; myAns = []; render(); }
function leaveGame() { if (C) C.send({ t: "leave" }); LS.del("ebk-last"); setTimeout(goHome, 50); }
const privateCode = () => "s" + newId().slice(0, 11);

/* ---------- host actions ---------- */
function pickRounds(pool, n) {
  const played = new Set((LS.get("dc-played") || "").split(",").filter(Boolean)), fam = (p) => p.fam || p.id;
  const leftQ = shuffle(pool.slice()), out = [], used = new Map();
  while (out.length < n && leftQ.length) {
    let best = 0, bc = Infinity; const last = out.length ? fam(out[out.length - 1]) : null;
    for (let i = 0; i < leftQ.length; i++) { const f = fam(leftQ[i]), c = (used.get(f) || 0) * 10 + (f === last ? 100 : 0) + (played.has(leftQ[i].id) ? 15 : 0); if (c < bc) { bc = c; best = i; if (c === 0) break; } }
    const p = leftQ.splice(best, 1)[0]; out.push(p); used.set(fam(p), (used.get(fam(p)) || 0) + 1);
  }
  LS.set("dc-played", [...out.map((p) => p.id), ...[...played].filter((id) => !out.some((p) => p.id === id))].slice(0, 500).join(","));
  return out;
}
const prefR = () => (ROUNDS.includes(+LS.get("dc-rounds")) ? +LS.get("dc-rounds") : 5);
const prefT = () => (TIMES.includes(+LS.get("dc-time")) ? +LS.get("dc-time") : ANS_T);
const POT_T = [8, 10, 15];
const prefGame = () => (LS.get("ebk-game") === "potato" ? "potato" : "classic");
const prefTT = () => (POT_T.includes(+LS.get("ebk-tt")) ? +LS.get("ebk-tt") : 10);
function sendSettings() { if (!C || !amHost()) return; C.send({ t: "set", R: prefR(), T: prefT(), tp: pickTopics ? [...pickTopics] : [], pack: hostPack ? { id: hostPack.id, name: hostPack.name } : null, game: S && S.mode !== "daily" ? prefGame() : "classic", tt: prefTT() }); }
async function startGame(btn) {
  let ids;
  if (hostPack) ids = shuffle(hostPack.questions.map((_, i) => "pk-" + hostPack.id + "-" + i)).slice(0, S.mode !== "daily" && prefGame() === "potato" ? 15 : prefR());
  else {
    const sel = pickTopics && pickTopics.size ? pickTopics : null;
    if (sel) LS.setJson("ebk-recent", [...sel, ...(LS.json("ebk-recent") || []).filter((n) => !sel.has(n))].slice(0, 12));
    const pool = playable().filter((p) => !sel || sel.has(topicOf(p)));
    if (!pool.length) { toast(sel ? "No questions in those topics yet." : "Still loading questions…"); return; }
    ids = pickRounds(pool, S.mode !== "daily" && prefGame() === "potato" ? 15 : prefR()).map((p) => p.id);
  }
  btn.disabled = true;
  sendSettings();
  pendingStart = ids;
  C.send({ t: "start", ids });
  setTimeout(() => { btn.disabled = false; }, 3000);
}
async function loadPack(id) {
  const r = await fetch(API + "/api/packs/" + encodeURIComponent(id));
  if (!r.ok) throw new Error(r.status === 404 ? "No pack with that code" : "Couldn't load that pack");
  const p = await r.json();
  p.questions.forEach((q, i) => qcache.set("pk-" + id + "-" + i, packQuestion("pk-" + id + "-" + i, q)));
  return p;
}

/* ---------- sound ---------- */
const SND = { on: LS.get("ebk-sound") !== "0", ctx: null,
  ac() { if (!this.ctx) { const Ctx = window.AudioContext || window.webkitAudioContext; if (!Ctx) return null; this.ctx = new Ctx(); } if (this.ctx.state === "suspended") this.ctx.resume(); return this.ctx; },
  note(f, t0, dur, vol, type = "sine") { const c = this.ac(); if (!c) return; const o = c.createOscillator(), g = c.createGain(); o.type = type; o.frequency.value = f;
    g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol, t0 + 0.008); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur); o.connect(g).connect(c.destination); o.start(t0); o.stop(t0 + dur + 0.02); },
  // tier 0 Casual .. 4 Elite; -1 = not on the list
  play(tier, delay = 0) { if (!this.on) return; const c = this.ac(); if (!c) return; const t = c.currentTime + 0.01 + delay;
    if (tier < 0) { this.note(196, t, 0.18, 0.05, "triangle"); this.note(147, t + 0.07, 0.22, 0.04, "triangle"); return; }
    const Sx = [[659], [659, 880], [587, 784, 988], [523, 659, 784, 1047], [523, 659, 784, 1047, 1319]][tier], step = [0, 0.07, 0.07, 0.075, 0.08][tier];
    Sx.forEach((f, i) => { this.note(f, t + i * step, 0.5 + tier * 0.12, 0.06 - 0.004 * i, "sine"); if (tier >= 2) this.note(f * 2, t + i * step, 0.3, 0.012, "triangle"); });
    if (tier === 4) [2093, 2637, 3136].forEach((f, i) => this.note(f, t + 0.34 + i * 0.05, 0.9, 0.008, "sine")); } };

/* ---------- screens ---------- */
const LOGO = [["ELITE", 4], ["BALL", 3], ["KNOWLEDGE", 2]];
const logo = () => { let n = 0; return `<div class="tiles" role="img" aria-label="Elite Ball Knowledge">${LOGO.map(([w, t]) => `<div class="trow">${[...w].map((c) => `<span class="tile r${t}" style="--i:${n++}" aria-hidden="true">${c}</span>`).join("")}</div>`).join("")}</div>`; };
const AVC = ["#2b67d1", "#23874a", "#8240cc", "#c2333a", "#b9750a", "#0e7c86", "#5b5bd6", "#a23d84"];
const avc = (id) => AVC[[...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % AVC.length];
let view = "play", homePack = null, dailyInfo = null;
const dailyDone = () => { try { const d = JSON.parse(LS.get("ebk-daily") || "null"); return d && dailyInfo && d.date === dailyInfo.date ? d : null; } catch { return null; } };

let sig = "";
function render() { if (view !== "play") return; const s = screen(); if (s.sig !== sig) {
  // Hot potato redraws every turn: keep what's typed and the keyboard up across redraws of the same question.
  const o = $("#potF #ans"), keep = o && sig.startsWith("pot") && s.sig.split("|")[0] === sig.split("|")[0] ? o.value : null, foc = o && document.activeElement === o;
  sig = s.sig; $("#stage").innerHTML = s.html;
  const n = $("#potF #ans"); if (n && keep != null) { n.value = keep; if (foc) n.focus(); }
  bindStage(); } dyn(); }

function screen() {
  if (!C) return prof ? profileScreen() : rk ? rankedScreen() : home();
  const g = G();
  if (!S) return { sig: "wait", html: `<div class="scr mid center"><h2>Joining…</h2></div>` };
  const host = amHost(), solo = S.mode !== "party";
  if (C.tv) return tvScreen();
  if (S.mode === "duel") return duelScreen();
  if (g.ph === "lobby") {
    if (S.mode === "daily") return { sig: "dl", html: `<div class="scr mid center"><h2>Today's question</h2></div>` };
    const topics = host ? "" : (g.game === "potato" ? '<p class="label" style="margin:0 0 6px">Hot potato</p>' : "") + (g.pack ? `<div class="chips"><span class="chip on">${esc(g.pack.name)}</span></div>` : `<div class="chips">${(g.tp && g.tp.length ? g.tp : ["All topics"]).map((t) => `<span class="chip on">${esc(t)}</span>`).join("")}</div>`);
    return { sig: "lobby" + host + (host ? (hostPack ? hostPack.id : "") + prefGame() : JSON.stringify([g.tp, g.pack, g.game])), html: `<div class="scr two"><div class="main">
 ${solo ? `<h2 class="center">Solo practice</h2>` : `<div class="center"><div class="code" aria-label="Game code ${esc(S.code)}">${[...S.code].map((c) => `<span class="tile">${esc(c)}</span>`).join("")}</div><p class="note" style="margin:0">Join at ${esc(SITE)}</p></div>
 <div class="who-list" data-dyn="players"></div>`}
 ${host ? lobbySettings() : ""}
 ${host && !solo ? '<button class="ghost sm" type="button" data-act="tvmode">Show on a TV or laptop</button>' : ""}
 ${host && !hostPack ? `<div class="join"><input id="packCode" maxlength="6" placeholder="PACK CODE" aria-label="Pack code" autocomplete="off"><button class="ghost" type="button" data-act="usepack">Use pack</button></div>` : ""}
 <div class="foot">${host ? '<button data-act="start">Start</button>' : '<p class="note center" style="align-self:center;margin:0">Waiting for the host…</p>'}<button class="ghost sm" data-act="leave">Leave</button></div></div>
 <div class="side"><div class="scroll">${host ? (hostPack ? `<div class="chips"><span class="chip on">${esc(hostPack.name)} <small>${hostPack.questions.length}</small></span><button type="button" class="chip" data-act="unpack">Use topics</button></div>` : `<input id="topicQ" class="tsearch" type="search" placeholder="Search topics" aria-label="Search topics" autocomplete="off" value="${esc(topicQ)}"><div data-dyn="topics"></div>`) : topics}</div></div></div>` };
  }
  if (g.ph === "answer") return { sig: "ans" + g.r, html: `<form id="ansF" class="scr two"><div class="main"><div class="prompt"><div class="meta"><span>${S.mode === "daily" ? "Daily #" + (g.daily?.n || "") : `${g.r}/${g.R}`}</span><span data-dyn="locks"></span><span class="timer" data-dyn="timer"></span></div><h2>${esc(g.p)}</h2>${g.note ? `<p class="qnote">${esc(g.note)}</p>` : ""}<div class="bar" data-dyn="bar"><i style="width:100%"></i></div></div>
 <div><div class="addrow"><input id="ans" maxlength="40" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="send" placeholder="Type an answer" aria-label="Add an answer"><button id="addB">Add</button></div>
 <p class="fb" id="fb" role="status" aria-live="polite"></p></div>
 <div class="foot"><button type="button" class="ghost" id="doneB" data-act="done">I'm done</button>${S.mode === "solo" ? '<button type="button" class="ghost sm" data-act="hint" data-dyn="hintb" hidden>Hint</button>' : ""}</div></div>
 <div class="side"><div class="scroll"><div class="mine" data-dyn="mine"></div></div></div></form>` };
  if (g.ph === "scoring") return { sig: "scoring" + g.r, html: `<div class="scr mid center"><h2>${esc(g.p)}</h2><p class="note">Scoring…</p></div>` };
  if (g.pot && (g.ph === "pot" || g.ph === "boom" || g.ph === "final")) return potScreen();
  if (g.ph === "reveal" && S.mode === "daily") return dailyReveal();
  if (g.ph === "reveal" || g.ph === "final") return reveal();
  return { sig: "x", html: "" };
}

function lobbySettings() {
  const canPot = S.mode !== "daily", pot = canPot && prefGame() === "potato";
  const mode = canPot ? `<div class="seg" aria-label="Game mode"><button type="button" data-game="classic" aria-pressed="${!pot}">Classic</button><button type="button" data-game="potato" aria-pressed="${pot}">Hot potato</button></div>` : "";
  if (pot) return mode + `<div class="seg" aria-label="Seconds per turn">${POT_T.map((n) => `<button type="button" data-tt="${n}" aria-pressed="${n === prefTT()}">${n}s turns</button>`).join("")}</div>`;
  return mode + `<div class="seg" aria-label="Rounds">${ROUNDS.map((n) => `<button type="button" data-rounds="${n}" aria-pressed="${n === prefR()}">${n} rds</button>`).join("")}</div>
 <div class="seg" aria-label="Time per round">${TIMES.map((n) => `<button type="button" data-time="${n}" aria-pressed="${n === prefT()}">${n}s</button>`).join("")}</div>`;
}

// Daily streak, kept in this browser (and in your profile).
function dailyStreak() {
  const h = LS.json("ebk-dailyhist") || {}, n = dailyInfo ? dailyInfo.n : 0; let k = 0;
  for (let i = h[n] ? n : n - 1; i > 0 && h[i]; i--) k++;
  return k;
}
const streakTxt = () => { const k = dailyStreak(); return k >= 2 ? ` · ${k}-day streak` : ""; };
// Records things for your profile page (kept in this browser; see profile()).
function profileNote(ev) {
  const p = LS.json("ebk-profile") || { games: 0, best: [], topics: {}, rating: [] };
  if (ev.pick && ev.pick.tier >= 3) { p.best = [ev.pick, ...p.best.filter((x) => x.name !== ev.pick.name)].sort((a, b) => b.tier - a.tier).slice(0, 12); }
  if (ev.topic) p.topics[ev.topic] = (p.topics[ev.topic] || 0) + 1;
  if (ev.game) p.games++;
  if (ev.rating) { p.rating.push([Date.now(), ev.rating]); p.rating = p.rating.slice(-60); }
  LS.setJson("ebk-profile", p);
}
function home() {
  const last = lastGame(), dd = dailyDone();
  const rejoin = last && last.mode === "party" ? `<div class="card rejoin"><b>Game ${esc(last.code.toUpperCase())}</b><button data-act="rejoin">Rejoin</button></div>` : "";
  const packCard = homePack ? `<div class="card rejoin"><b>${esc(homePack.name)}</b><button data-act="hostpack">Host</button><button class="ghost" data-act="solopack">Solo</button></div>` : "";
  return { sig: "home" + (last ? last.code : "") + (homePack ? homePack.id : "") + (dailyInfo ? dailyInfo.n : "") + (dd ? "d" : ""), html: `<div class="scr mid home">${logo()}
 <p class="lede">Name the answers nobody else thinks of.</p>${rejoin}${packCard}
 <div class="stack2"><input id="nick" maxlength="16" value="${esc(nick)}" placeholder="Your name" aria-label="Your name" autocomplete="nickname">
 <p class="grp">With friends</p>
 <button data-act="create">Host a game</button><div class="join"><input id="code" maxlength="4" placeholder="CODE" aria-label="Game code" autocomplete="off"><button class="ghost" data-act="join">Join</button></div>
 <p class="grp">On your own</p>
 <div class="row3"><button class="duelb" data-act="ranked">Ranked 1v1</button>
 <button class="daily" data-act="daily">${dd ? `Daily #${dailyInfo.n}<small>${dd.pts} pts${streakTxt()}</small>` : `Daily${dailyInfo ? " #" + dailyInfo.n : ""}${streakTxt() ? `<small>${streakTxt().slice(3)}</small>` : ""}`}</button>
 <button class="ghost" data-act="solo">Practice</button></div>
 <button class="linkb" data-act="profile">Your profile</button></div>
 <p class="note center" data-dyn="roomnote"></p></div>` };
}

function achip(x, k) {
  const [t, c, pts, code] = x, bad = code === "x", ti = bad ? -1 : +code[0], sk = code.match(/s(\d+)/), n = sk ? +sk[1] : 1;
  const tags = [bad ? "Not on the list" : RT[ti].n]; if (n > 1) tags.push(`jinxed ×${n}`);
  return `<span class="ach ${bad ? "x" : RT[ti].c}" style="--i:${k || 0}"><span class="nm">${esc(c || t)}</span><small><span class="pv">+${pts}</span> ${esc(tags.join(", "))}</small></span>`;
}
// Your answers that didn't count, each with "Should count?" (checked automatically in the next build).
function notCounted(g) {
  const mine = (g.res || []).find((r) => r.id === C?.cid);
  const bad = mine ? mine.it.filter((x) => x[3] === "x").slice(0, 12) : [];
  if (!bad.length || (g.q || "").startsWith("pk-")) return "";
  return `<div class="ncl">${bad.map((x) => { const done = reported.has(g.r + "|" + x[0]); return `<div class="nc"><span>${esc(x[0])}</span>${done ? '<small class="note">Sent</small>' : `<button type="button" class="chip" data-report="${esc(x[0])}">Should count?</button>`}</div>`; }).join("")}</div>`;
}
function podium(best) {
  const order = [1, 0, 2].filter((i) => best[i]);
  return best.length ? `<div class="podium" role="list" aria-label="Best picks">${order.map((i) => { const b = best[i], t = +b[3] || 0; return `<div class="pod p${i + 1}" role="listitem" style="--d:${[2, 1, 0][i] * 0.8}s"><div class="pod-card r${t}"><span class="pod-name">${esc(b[0])}</span><span class="pod-pts">+${b[2]}</span><span class="pod-tier">${RT[t].n}</span></div><div class="pod-who">${esc(b[1].join(", "))}</div><div class="pod-step">${i + 1}</div></div>`; }).join("")}</div>` : '<p class="note center">Nobody scored.</p>';
}
// Results panels behind tabs, so the screen never scrolls; only the open panel does.
function tabbed(tabs) {
  tabs = tabs.filter((t) => t[2]);
  if (!tabs.some((t) => t[0] === revTab)) revTab = tabs[0] ? tabs[0][0] : "";
  return `<div class="side"><div class="tabs" role="tablist">${tabs.map(([id, label]) => `<button type="button" role="tab" data-tab="${id}" aria-pressed="${id === revTab}">${label}</button>`).join("")}</div>
  <div class="scroll">${tabs.map(([id, , html]) => `<div data-panel="${id}" class="${id === revTab ? "" : "hide"}">${html}</div>`).join("")}</div></div>`;
}
function board(sc, meId) {
  return `<ol class="board">${sc.map((p, i) => `<li class="${p.id === meId ? "me" : ""}"><span class="n">${i + 1}</span><span>${esc(p.nick)}${p.on ? "" : ' <small class="note">(away)</small>'}</span><b>${p.score}</b></li>`).join("")}</ol>`;
}
function reveal() {
  const g = G(), meId = C.cid, fin = g.ph === "final", host = amHost(), solo = S.mode !== "party";
  const sc = S.players.slice().sort((a, b) => b.score - a.score);
  const foot = (solo ? "" : reactBar()) + `<div class="foot">${host ? (fin ? '<button data-act="again">Play again</button>' : `<button data-act="next">${g.r >= g.R ? "Final scores" : "Next round"}</button>`) : `<p class="note center" style="align-self:center;margin:0">Waiting for the host…</p>`}${fin ? '<button class="ghost" data-act="share">Share</button>' : ""}<button class="ghost sm" data-act="leave">Leave</button></div>`;
  if (fin) {
    const mine = me(), place = sc.findIndex((p) => p.id === meId) + 1;
    return { sig: "final" + g.r + sc.length, html: `<div class="scr two"><div class="main mid"><div class="center"><h2 class="big">${solo ? (mine?.score || 0) + " pts" : esc(sc[0]?.nick || "Nobody") + " wins"}</h2>${solo ? "" : mine ? `<p class="note" style="margin:0">You came ${ordinal(place)} · ${mine.score} pts</p>` : ""}${gameTiers.length ? `<p class="emoji">${tierLine(gameTiers, 12)}</p>` : ""}</div>${foot}</div>
   <div class="side">${solo ? "" : `<div class="scroll">${board(sc, meId)}</div>`}</div></div>` };
  }
  let k = 0; const res = g.res || [], mineR = res.find((r) => r.id === meId), others = res.filter((r) => r.id !== meId);
  const picks = (mineR ? [mineR] : []).concat(others).map((r) => `<div class="res"><div class="res-h"><b>${esc(r.nick)}${r.id === meId ? " (you)" : ""}</b><span class="pts">+${r.pts}</span></div><div class="achs">${r.it.filter((x) => x[3] !== "x").map((x) => achip(x, k++)).join("") || '<span class="note">Nothing scored</span>'}</div></div>`).join("");
  const nc = notCounted(g);
  const tabs = solo
    ? [["mine", "Yours", mineR ? `<div class="achs">${mineR.it.filter((x) => x[3] !== "x").map((x) => achip(x, k++)).join("") || '<span class="note">Nothing scored</span>'}</div>` : ""], ["nc", "Didn't count", nc]]
    : [["scores", "Scores", board(sc, meId)], ["picks", "Picks", picks], ["nc", "Didn't count", nc]];
  return { sig: "rev" + g.r + res.length + host + reported.size + revTab, html: `<div class="scr two"><div class="main"><div class="prompt sm"><div class="meta"><span>${g.r}/${g.R}</span>${mineR ? `<span>You +${mineR.pts}</span>` : "<span></span>"}</div><h2>${esc(g.p)}</h2></div>
  ${solo ? "" : podium(g.best || [])}${foot}</div>${tabbed(tabs)}</div>` };
}
// Hot potato: one question, players take turns; whoever can't answer in time loses a life.
function hearts(n) { return "♥".repeat(Math.max(0, n)) || "✕"; }
function potPlayers(g) {
  const p = g.pot;
  return `<div class="potps">${p.order.map((id) => { const pl = S.players.find((x) => x.id === id); if (!pl) return ""; const out = !(p.lives[id] > 0);
    return `<div class="potp${id === p.turn && g.ph === "pot" ? " turn" : ""}${out ? " out" : ""}${id === C.cid ? " me" : ""}"><b>${esc(pl.nick)}</b><span class="hearts" aria-label="${p.lives[id]} lives">${hearts(p.lives[id])}</span><span class="pbar" aria-label="extra life bar"><i style="width:${Math.min(100, (100 * (p.bar[id] || 0)) / p.barMax)}%"></i></span></div>`; }).join("")}</div>`;
}
function potScreen() {
  const g = G(), p = g.pot, mine = p.turn === C.cid && g.ph === "pot", who = (id) => esc(S.players.find((x) => x.id === id)?.nick || "?");
  const used = p.used.slice().reverse().map((u, i) => `<span class="mchip ${RT[u[2]].c}${i === 0 ? " new" : ""}">${esc(u[1])}</span>`).join("");
  if (g.ph === "final") {
    // Winner first, then in reverse order of being knocked out.
    const outs = p.outs || [], rank = [p.winner, ...outs.slice().reverse().filter((id) => id !== p.winner), ...p.order.filter((id) => id !== p.winner && !outs.includes(id))];
    return { sig: "potf" + p.winner, html: `<div class="scr two"><div class="main mid"><div class="center"><p class="label" style="margin:0">${esc(g.p)}</p><h2 class="big">${p.order.length === 1 ? `${p.qn} question${p.qn === 1 ? "" : "s"} · ${S.players[0]?.score || 0} pts` : who(p.winner) + " wins"}</h2></div>${potPlayers(g)}
     <div class="foot">${amHost() ? '<button data-act="again">Play again</button>' : '<p class="note center" style="align-self:center;margin:0">Waiting for the host…</p>'}<button class="ghost sm" data-act="leave">Leave</button></div></div>
     <div class="side"><div class="scroll"><ol class="board">${rank.map((id, i) => `<li class="${id === C.cid ? "me" : ""}"><span class="n">${i + 1}</span><span>${who(id)}</span><b>${S.players.find((x) => x.id === id)?.score || 0}</b></li>`).join("")}</ol></div></div></div>` };
  }
  if (g.ph === "boom") {
    const b = p.boom;
    return { sig: "boom" + p.qn, html: `<div class="scr mid"><div class="center boomhead"><div class="bomb">💥</div><h2>${who(b.id)} ${b.out ? "is out" : "lost a life"}</h2><p class="note" style="margin:0">${esc(g.p)}</p></div>${potPlayers(g)}
     <div class="foot"><p class="note center" style="margin:0;align-self:center">Next question…</p><button class="ghost sm" data-act="leave">Leave</button></div></div>` };
  }
  const last = p.last ? `<p class="potlast">${who(p.last.id)}: <b>${esc(p.last.name)}</b> <span class="mchip ${RT[p.last.tier].c}">+${p.last.pts}</span>${p.last.life ? " <b>+1 ♥</b>" : ""}</p>` : '<p class="potlast note">First answer starts the clock</p>';
  return { sig: "pot" + p.qn + "|" + p.used.length + "|" + p.turn, html: `<form id="potF" class="scr two"><div class="main"><div class="prompt sm"><h2>${esc(g.p)}</h2>${g.note ? `<p class="qnote">${esc(g.note)}</p>` : ""}</div>
   ${potPlayers(g)}
   <div class="center"><div class="turnline">${mine ? "Your turn!" : who(p.turn) + "'s turn"}</div><div class="bar fuse" data-dyn="fuse"><i style="width:100%"></i></div></div>
   ${last}
   <div class="addrow"><input id="ans" maxlength="40" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="send" placeholder="${mine ? "Type an answer" : "Get one ready…"}" aria-label="Your answer"><button id="addB" ${mine ? "" : "disabled"}>Go</button></div>
   <p class="fb" id="fb" role="status" aria-live="polite"></p>
   <div class="foot"><button type="button" class="ghost sm" data-act="leave">Leave</button></div></div>
   <div class="side"><div class="scroll"><div class="mchips">${used}</div></div></div></form>` };
}
/* ---------- TV mode ---------- */
// A laptop or TV shows the game big while everyone plays on their phones: /#tv=CODE, or "Show on TV" in the lobby.
const joinLink = (code) => ORIGIN + "/#join=" + code.toUpperCase();
function tvScreen() {
  const g = G(), code = S.code, ps = S.players;
  const people = `<div class="tvpeople">${ps.map((p) => `<span class="av ${p.on ? "" : "away"}${g.ph === "answer" && p.done ? " done" : ""}"><i style="background:${avc(p.id)}">${esc([...p.nick][0] || "?").toUpperCase()}</i>${esc(p.nick)}${g.ph === "answer" ? ` <small>${p.done ? "done" : p.n || ""}</small>` : ""}</span>`).join("") || '<span class="note">Waiting for players…</span>'}</div>`;
  if (g.ph === "lobby") return { sig: "tvl" + ps.length + ps.map((p) => p.nick).join(), html: `<div class="scr tv mid center">
    <div class="tvjoin"><div class="tvqr">${qrSvg(joinLink(code), "Scan to join game " + code.toUpperCase())}</div>
    <div><p class="tvsm">Scan to join, or go to <b>${esc(SITE)}</b> and enter</p><div class="code big">${[...code.toUpperCase()].map((c) => `<span class="tile">${esc(c)}</span>`).join("")}</div></div></div>${people}</div>` };
  if (g.pot) return { sig: "tvp" + JSON.stringify([g.ph, g.pot.qn, g.pot.used.length, g.pot.turn]), html: `<div class="scr tv"><h1 class="tvq">${esc(g.p || "")}</h1>${potPlayers(g)}<div class="mchips tvchips">${g.pot.used.slice().reverse().map((u) => `<span class="mchip ${RT[u[2]].c}">${esc(u[1])}</span>`).join("")}</div></div>` };
  if (g.ph === "answer") return { sig: "tva" + g.r + JSON.stringify(ps.map((p) => [p.done, p.n, p.on])), html: `<div class="scr tv"><div class="tvmeta"><span>Round ${g.r} of ${g.R}</span><span class="tvtimer" data-dyn="timer"></span></div>
    <h1 class="tvq">${esc(g.p)}</h1>${g.note ? `<p class="tvsm center">${esc(g.note)}</p>` : ""}<div class="bar tvbar" data-dyn="tbar"><i></i></div><div data-dyn="tvpeople">${people}</div></div>` };
  if (g.ph === "reveal" || g.ph === "final") {
    const sc = ps.map((p) => ({ ...p })).sort((a, b) => b.score - a.score);
    const fin = g.ph === "final";
    return { sig: "tvr" + g.ph + g.r, html: `<div class="scr tv"><h1 class="tvq">${fin ? `${esc(sc[0]?.nick || "")} wins!` : esc(g.p)}</h1>${fin ? "" : podium(g.best || [])}<div class="tvboard">${board(sc, null)}</div></div>` };
  }
  return { sig: "tvx" + g.ph, html: `<div class="scr tv mid center"><h1 class="tvq">${esc(g.p || "")}</h1></div>` };
}
const REACTS = ["😂", "🔥", "🧠", "😱", "👏", "💀"];
const reactBar = () => `<div class="rxbar" role="group" aria-label="React">${REACTS.map((e) => `<button type="button" class="rxb" data-react="${e}" aria-label="React ${e}">${e}</button>`).join("")}</div>`;
function floatReact(m) {
  let box = $("#rx"); if (!box) { box = document.createElement("div"); box.id = "rx"; box.setAttribute("aria-hidden", "true"); document.body.appendChild(box); }
  if (box.childElementCount > 24) box.firstElementChild.remove();
  const el = document.createElement("span"); el.className = "rx" + (C && C.tv ? " big" : "");
  el.style.left = 8 + Math.random() * 80 + "%"; el.innerHTML = `${m.e}<small>${esc(m.nick)}</small>`;
  box.appendChild(el); setTimeout(() => el.remove(), 2600);
}
/* ---------- profile ---------- */
function spark(pts) {
  if (pts.length < 2) return "";
  const v = pts.map((x) => x[1]), lo = Math.min(...v) - 10, hi = Math.max(...v) + 10, W = 300, H = 60;
  const xy = v.map((y, i) => `${(i / (v.length - 1)) * W},${H - ((y - lo) / (hi - lo)) * H}`).join(" ");
  return `<svg viewBox="0 0 ${W} ${H}" class="spark" role="img" aria-label="Rating over your last ${v.length} ranked games"><polyline points="${xy}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}
const fmtCode = (pid) => pid.toUpperCase().match(/.{1,4}/g).join("-");
function profileScreen() {
  const p = LS.json("ebk-profile") || { games: 0, best: [], topics: {}, rating: [] }, m = prof.me, h = LS.json("ebk-dailyhist") || {};
  const n = dailyInfo ? dailyInfo.n : 0, week = Array.from({ length: 7 }, (_, i) => n - 6 + i).filter((x) => x > 0);
  const topTopics = Object.entries(p.topics || {}).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const rank = m ? `<div class="rkcard"><span class="mchip ${RT[RK_T(m.r)].c}">${RT[RK_T(m.r)].n}</span><span class="big">${m.r}</span>
    <small class="note" style="margin:0">${m.g ? `Ranked ${m.w}–${m.g - m.w} all time${m.best >= 2 ? `, best streak ${m.best}` : ""}` : "No ranked games yet"}</small>${spark(p.rating || [])}</div>` : '<p class="note center">Loading…</p>';
  const daily = `<p class="grp">Daily challenge</p><div class="week">${week.map((x) => `<span class="${h[x] != null ? "on" : ""}" title="Daily #${x}${h[x] != null ? ": " + h[x] + " pts" : ""}">${h[x] != null ? "✓" : ""}</span>`).join("")}</div>
    <p class="note" style="margin:4px 0 0">${dailyStreak() >= 1 ? `${dailyStreak()}-day streak` : "Play today's to start a streak"}, ${Object.keys(h).length} played</p>`;
  const best = (p.best || []).length ? `<p class="grp">Best picks</p><div class="mchips">${p.best.map((x) => `<span class="mchip ${RT[x.tier].c}" title="${esc(x.q)}">${esc(x.name)}</span>`).join("")}</div>` : "";
  const tops = topTopics.length ? `<p class="grp">Favourite topics</p><div class="chips">${topTopics.map(([t, c]) => `<span class="chip">${esc(t)} <small>${c}</small></span>`).join("")}</div>` : "";
  const move = prof.move ? `<div class="card"><p style="margin:0 0 6px"><b>Your transfer code</b></p><p class="linkbox" style="font:800 20px var(--wide);letter-spacing:.06em">${fmtCode(PID)}</p>
    <p class="note" style="margin:6px 0">Enter it on your other phone or computer (Profile, then Move to another device) to bring your rating, record and season badges. Keep it private: anyone with it plays as you.</p>
    <div class="join"><input id="xfer" placeholder="CODE FROM OTHER DEVICE" aria-label="Transfer code from another device" autocomplete="off"><button class="ghost" data-act="xferuse">Use</button></div></div>` : '<button class="linkb" data-act="xfer">Move to another device</button>';
  return { sig: "prof" + JSON.stringify([m, prof.move, p.games, (p.best || []).length]), html: `<div class="scr two"><div class="main">
    <h2 class="center">${esc(nick || "Your profile")}</h2>${rank}
    <p class="note center" style="margin:0">${p.games || 0} games finished on this device</p>
    <div class="foot"><button class="ghost sm" data-act="profback">Back</button></div></div>
    <div class="side"><div class="scroll">${daily}${best}${tops}<p class="grp">Your account</p>${move}</div></div></div>` };
}
// Daily result as a square image to share (falls back to text where sharing files isn't supported).
function dailyCard(d) {
  const c = document.createElement("canvas"); c.width = c.height = 1080; const x = c.getContext("2d");
  // Resolved colours (the theme uses light-dark(), which a canvas can't read), so the card follows the theme.
  const probe = (k) => { const e = document.createElement("i"); e.style.color = `var(${k})`; document.body.appendChild(e); const c = getComputedStyle(e).color; e.remove(); return c; };
  const v = (k, f) => probe(k) || f, bs = getComputedStyle(document.body);
  x.fillStyle = bs.backgroundColor && bs.backgroundColor !== "rgba(0, 0, 0, 0)" ? bs.backgroundColor : "#fff"; x.fillRect(0, 0, 1080, 1080);
  const rows = [["ELITE", v("--t4", "#e9ad12")], ["BALL", v("--t3", "#8240cc")], ["KNOWLEDGE", v("--t2", "#2a6fd6")]], s = 84, g = 10;
  rows.forEach(([w, col], r) => { const x0 = (1080 - (w.length * s + (w.length - 1) * g)) / 2; [...w].forEach((ch, i) => { x.fillStyle = col; x.beginPath(); x.roundRect(x0 + i * (s + g), 90 + r * (s + g), s, s, 14); x.fill(); x.fillStyle = r ? "#fff" : "#1d1600"; x.font = "800 50px Archivo, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(ch, x0 + i * (s + g) + s / 2, 90 + r * (s + g) + s / 2 + 3); }); });
  x.fillStyle = bs.color; x.textAlign = "center"; x.textBaseline = "alphabetic";
  x.font = "800 64px Archivo, sans-serif"; x.fillText(`Daily #${d.n}`, 540, 520);
  x.font = "500 38px Archivo, sans-serif"; const words = `“${d.text}”`.split(" "); let line = "", y = 590;
  for (const w of words) { if (x.measureText(line + w).width > 900) { x.fillText(line.trim(), 540, y); y += 48; line = ""; } line += w + " "; } x.fillText(line.trim(), 540, y);
  x.font = "800 120px Archivo, sans-serif"; x.fillText(`${d.pts} pts`, 540, y + 160);
  const ts = (d.tiers || []).slice(0, 12), bw = 56; ts.forEach((t, i) => { x.fillStyle = v("--t" + t, "#888"); x.beginPath(); x.roundRect(540 - (ts.length * (bw + 10)) / 2 + i * (bw + 10), y + 210, bw, bw, 10); x.fill(); });
  x.fillStyle = bs.color; x.font = "600 36px Archivo, sans-serif";
  const k = dailyStreak(); x.fillText([d.beat != null ? `Beat ${d.beat}% of players` : "", k >= 2 ? `${k}-day streak` : ""].filter(Boolean).join("   "), 540, y + 340);
  x.font = "800 40px Archivo, sans-serif"; x.fillText(SITE, 540, 1020);
  return new Promise((ok) => c.toBlob(ok, "image/png"));
}
async function shareDaily(d) {
  try {
    const blob = await dailyCard(d), file = new File([blob], `elite-ball-knowledge-daily-${d.n}.png`, { type: "image/png" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], text: dailyText(d) }); return; }
  } catch (e) { if (e && e.name === "AbortError") return; }
  share(dailyText(d));
}
/* ---------- ranked 1v1 ---------- */
function rankedScreen() {
  const m = rk.me, t = m ? RK_T(m.r) : 1;
  if (rk.ph === "queue") {
    return { sig: "rkq", html: `<div class="scr mid center"><h2>Finding an opponent…</h2><p class="big" data-dyn="rkwait">0:00</p>
     <p class="note" data-dyn="rkn"></p><div class="foot"><button data-act="rkbot" data-dyn="rkbotb" hidden>Play a bot instead</button><button class="ghost" data-act="rkcancel">Cancel</button></div></div>` };
  }
  const top = rk.top ? (rk.top.length ? `<ol class="board">${rk.top.slice(0, 25).map((x, i) => `<li><span class="n">${i + 1}</span><span>${esc(x.nick)}</span><b>${x.r}</b></li>`).join("")}</ol>` : '<p class="note">No ranked games yet. Be the first.</p>') : '<p class="note">Loading…</p>';
  return { sig: "rkm" + JSON.stringify([m, rk.top && rk.top.length]), html: `<div class="scr two"><div class="main">
   <h2 class="center">Ranked 1v1</h2>
   <div class="rkcard"><span class="mchip ${RT[t].c}">${RT[t].n}</span><span class="big">${m ? m.r : "…"}</span><small class="note" style="margin:0">${m && m.sg ? `${seasonName(m.season)}: ${m.sw}–${m.sg - m.sw}${m.rank ? `, #${m.rank} of ${m.players}` : ""}` : m && m.g ? `New season: ${seasonName(m.season)}` : "Unranked: your first 10 games move your rating faster"}</small>
   ${m && m.streak >= 2 ? `<small style="font-weight:700">🔥 ${m.streak} wins in a row</small>` : ""}
   ${m && Object.keys(m.badges || {}).length ? `<div class="chips" style="justify-content:center">${Object.entries(m.badges).sort().slice(-4).map(([k, t]) => `<span class="mchip ${RT[t].c}" title="Best tier, ${seasonName(k)}">${seasonName(k).split(" ")[0].slice(0, 3)} · ${RT[t].n}</span>`).join("")}</div>` : ""}</div>
   <p class="note center" style="margin:0">Take turns naming answers. Run out of time and you lose the rally. First to 3. The rarer your answer, the less time they get.</p>
   <div class="foot"><button data-act="rkfind">Find a match</button><button class="ghost" data-act="rkfriend">Challenge a friend</button><button class="ghost sm" data-act="rkback">Back</button></div></div>
   <div class="side"><p class="label" style="margin:0 0 6px">Leaderboard</p><div class="scroll">${top}</div></div></div>` };
}
const seasonName = (k) => { const [y, mo] = String(k || "").split("-"); return mo ? new Date(Date.UTC(+y, +mo - 1, 15)).toLocaleString(undefined, { month: "long", year: "numeric", timeZone: "UTC" }) : ""; };
async function rkLoad() {
  try { const [a, b] = await Promise.all([fetch(API + "/api/ranked/me?pid=" + PID).then((r) => r.json()), fetch(API + "/api/ranked/top").then((r) => r.json())]); if (rk) { rk.me = a; rk.top = b; render(); } } catch { if (rk) { rk.top = []; render(); } }
}
async function rkQueue() {
  rk = { ...(rk || {}), ph: "queue", since: Date.now() }; render();
  while (rk && rk.ph === "queue") {
    try {
      const r = await fetch(API + "/api/ranked/queue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pid: PID, nick }) }).then((x) => x.json());
      if (!rk || rk.ph !== "queue") break;
      if (r.code) { rk = null; SND.play(4); await enter(r.code, { cid: PID, mode: "duel" }); return; }
      rk.n = r.n || 1;
    } catch { /* keep trying */ }
    await new Promise((ok) => setTimeout(ok, 2000));
  }
}
function rkCancel() { if (rk) rk.ph = "menu"; fetch(API + "/api/ranked/leave", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pid: PID }) }).catch(() => {}); render(); }
const duelLink = () => ORIGIN + "/#duel=" + S.code;
function duelScreen() {
  const g = G(), d = g.duel, ranked = !!g.ranked, who = (id) => (id === C.cid ? "You" : esc(S.players.find((x) => x.id === id)?.nick || "Opponent"));
  const opp = () => S.players.find((x) => x.id !== C.cid);
  if (g.ph === "lobby") {
    if (ranked) return { sig: "dl" + !!opp(), html: `<div class="scr mid center"><h2>Opponent found</h2><p class="note">${opp() ? `${esc(opp().nick)}${g.rk && g.rk[opp().id] != null ? ` (${g.rk[opp().id]}, ${RT[RK_T(g.rk[opp().id])].n})` : ""}. Waiting for them to connect…` : "Waiting for your opponent to connect…"}</p><div class="foot"><button class="ghost sm" data-act="leave">Leave</button></div></div>` };
    return { sig: "dlf" + S.players.length, html: `<div class="scr mid center"><h2>Challenge a friend</h2><p class="note" style="margin:0">Send them this link. The duel starts when they open it. It doesn't count toward your rating.</p>
     <p class="linkbox">${esc(duelLink())}</p><div class="foot"><button data-act="duelshare">Share link</button><button class="ghost sm" data-act="leave">Cancel</button></div></div>` };
  }
  if (g.ph === "cancelled") return { sig: "dc", html: `<div class="scr mid center"><h2>Your opponent didn't show up</h2><p class="note">Nothing counted.</p><div class="foot"><button data-act="rkagain">Find another match</button><button class="ghost sm" data-act="leave">Home</button></div></div>` };
  if (!d) return { sig: "dw", html: `<div class="scr mid center"><h2>Starting…</h2></div>` };
  const pips = (id) => "●".repeat(d.score[id] || 0) + "○".repeat(Math.max(0, 3 - (d.score[id] || 0)));
  const mineFirst = d.order.includes(C.cid) ? [C.cid, d.order.find((x) => x !== C.cid)] : d.order;
  const sb = `<div class="dscore">${mineFirst.map((id, i) => (i ? '<span class="vs">vs</span>' : "") + `<div class="dp${id === d.turn && g.ph === "duel" ? " turn" : ""}"><b>${who(id)}</b>${g.rk && g.rk[id] != null ? `<small>${g.rk[id]} · ${RT[RK_T(g.rk[id])].n}</small>` : ""}<span class="pips" aria-label="${d.score[id] || 0} rallies">${pips(id)}</span></div>`).join("")}</div>`;
  if (g.ph === "final") {
    const won = d.winner === C.cid, me2 = d.delta && d.delta[C.cid], a = d.score[mineFirst[0]] || 0, b = d.score[mineFirst[1]] || 0;
    const why = d.why === "left" ? `<p class="note" style="margin:0">${won ? "Your opponent left." : "You left the match."}</p>` : "";
    if (me2 && !potSeen["rk" + S.code]) { potSeen["rk" + S.code] = 1; profileNote({ rating: me2.r }); }
    const rate = ranked ? (me2 ? `<div class="rkcard"><span class="rkd ${me2.d >= 0 ? "up" : "down"}">${me2.d >= 0 ? "+" : ""}${me2.d}</span><span class="big">${me2.r}</span><span class="mchip ${RT[RK_T(me2.r)].c}">${RT[RK_T(me2.r)].n}</span>${me2.streak >= 2 ? `<small style="font-weight:700">🔥 ${me2.streak} wins in a row</small>` : ""}${g.bot ? '<small class="note" style="margin:0">Bot match: counts half</small>' : ""}</div>` : '<p class="note">Updating ratings…</p>') : "";
    const foot = ranked ? '<button data-act="rkagain">Find another match</button><button class="ghost sm" data-act="leave">Home</button>' : '<button data-act="again">Rematch</button><button class="ghost sm" data-act="leave">Home</button>';
    return { sig: "df" + d.winner + JSON.stringify(me2 || null), html: `<div class="scr mid center"><h2 class="big">${won ? "You win" : "You lose"} ${a}–${b}</h2>${why}${sb}${rate}<div class="foot">${foot}</div></div>` };
  }
  if (g.ph === "rally") {
    const o = d.out;
    return { sig: "dr" + d.rally, html: `<div class="scr mid center"><div class="bomb">${o.won === C.cid ? "🔥" : "💥"}</div><h2>${o.id === C.cid ? "You ran out of time" : who(o.id) + " ran out of time"}</h2><p class="note" style="margin:0">${esc(g.p)}</p>${sb}<p class="note">Next question…</p><div class="foot"><button class="ghost sm" data-act="leave">${ranked ? "Forfeit" : "Leave"}</button></div></div>` };
  }
  const mine = d.turn === C.cid, used = d.used.slice().reverse().map((u, i) => `<span class="mchip ${RT[u[2]].c}${i === 0 ? " new" : ""}">${esc(u[1])}</span>`).join("");
  const last = d.last ? `<p class="potlast">${who(d.last.id)}: <b>${esc(d.last.name)}</b> <span class="mchip ${RT[d.last.tier].c}">${RT[d.last.tier].n}</span>${d.last.tt < 12 ? ` <span class="attack">→ ${d.last.id === C.cid ? "they get" : "you get"} ${d.last.tt}s</span>` : ""}</p>` : `<p class="potlast note">Rally ${d.rally} · ${d.turn === C.cid ? "you start" : who(d.turn) + " starts"}</p>`;
  return { sig: "potduel" + d.rally + "|" + d.used.length + "|" + d.turn, html: `<form id="potF" class="scr two"><div class="main">${sb}<div class="prompt sm"><h2>${esc(g.p)}</h2>${g.note ? `<p class="qnote">${esc(g.note)}</p>` : ""}</div>
   <div class="center"><div class="turnline">${mine ? "Your turn!" : who(d.turn) + "'s turn"}</div><div class="bar fuse" data-dyn="fuse"><i style="width:100%"></i></div></div>
   ${last}
   <div class="addrow"><input id="ans" maxlength="40" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="send" placeholder="${mine ? "Type an answer" : "Get one ready…"}" aria-label="Your answer"><button id="addB" ${mine ? "" : "disabled"}>Go</button></div>
   <p class="fb" id="fb" role="status" aria-live="polite"></p>
   <div class="foot"><button type="button" class="ghost sm" data-act="leave">${ranked ? "Forfeit" : "Leave"}</button></div></div>
   <div class="side"><div class="scroll"><div class="mchips">${used}</div></div></div></form>` };
}
const ordinal = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");
const tierLine = (tiers, max) => tiers.slice().sort((a, b) => b - a).slice(0, max).map((t) => RT[t].e).join("");

function dailyReveal() {
  const g = G(), r = (g.res || [])[0], pts = r ? r.pts : 0, tiers = r ? r.it.filter((x) => x[2] > 0).map((x) => +x[3][0]) : [];
  const d = g.daily || {};
  LS.set("ebk-daily", JSON.stringify({ date: d.date, n: d.n, pts, tiers, text: g.p, beat: d.beat ?? null, players: d.players ?? null }));
  if (d.n) { const h = LS.json("ebk-dailyhist") || {}; if (!h[d.n]) { h[d.n] = pts; LS.setJson("ebk-dailyhist", h); profileNote({ daily: d.n, pts }); } }
  let k = 0;
  const tabs = [["mine", "Yours", r ? `<div class="achs">${r.it.filter((x) => x[3] !== "x").map((x) => achip(x, k++)).join("") || '<span class="note">Nothing scored</span>'}</div>` : ""], ["nc", "Didn't count", notCounted(g)]];
  return { sig: "dr" + d.n + (d.players || 0) + reported.size + revTab, html: `<div class="scr two"><div class="main"><div class="prompt sm"><div class="meta"><span>Daily #${d.n || ""}</span><span>${d.beat ? `Beat ${d.beat}%` : ""}</span></div><h2>${esc(g.p)}</h2></div>
  <div class="center"><h2 class="big">${pts}</h2>${tiers.length ? `<p class="emoji">${tierLine(tiers, 12)}</p>` : ""}</div>
  <div class="foot"><button data-act="sharedaily">Share</button><button class="ghost sm" data-act="leave">Home</button></div></div>${tabbed(tabs)}</div>` };
}
function dailyText(d) {
  return `Elite Ball Knowledge · Daily #${d.n}\n“${d.text}”\n${tierLine(d.tiers || [], 20)} ${d.pts} pts${d.beat != null ? ` (beat ${d.beat}%)` : ""}\n${SITE}`;
}
async function share(text) {
  try { if (navigator.share) { await navigator.share({ text }); return; } } catch (e) { if (e && e.name === "AbortError") return; }
  try { await navigator.clipboard.writeText(text); toast("Copied. Paste it anywhere."); } catch { toast("Couldn't copy"); }
}

/* ---------- live bits (timer, players, my answers) ---------- */
function dyn() {
  if (view !== "play") return;
  if (!C) {
    const w = $("[data-dyn=rkwait]"); if (w && rk) { const t = Math.floor((Date.now() - rk.since) / 1000); w.textContent = Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0"); const n2 = $("[data-dyn=rkn]"); if (n2) n2.textContent = rk.n > 1 ? rk.n + " players looking" : t >= 15 ? "Quiet right now. A bot game counts half." : ""; const bb = $("[data-dyn=rkbotb]"); if (bb) bb.hidden = t < 15; }
    const n = $("[data-dyn=roomnote]"); if (n) n.textContent = dbReady && !online ? "Can't reach the game server right now." : "";
    return;
  }
  const g = G(); if (!g) return;
  const ps = S.players, meId = C.cid;
  const pl = $("[data-dyn=players]");
  if (pl) { const h = ps.length ? ps.map((p) => `<span class="av ${p.id === meId ? "me" : ""} ${p.on ? "" : "away"}"><i style="background:${avc(p.id)}">${esc([...p.nick][0] || "?").toUpperCase()}</i>${esc(p.nick)}${p.host ? ' <small class="note" style="margin:0">host</small>' : ""}</span>`).join("") : '<span class="note">No one here yet</span>'; if (pl.innerHTML !== h) pl.innerHTML = h; }
  const tc = $("[data-dyn=topics]");
  if (tc) {
    const tl = topicList();
    if (!pickTopics && tl.length) { pickTopics = new Set((g.tp || []).filter((t) => tl.some(([n]) => n === t))); }
    const none = !(pickTopics && pickTopics.size);
    const chip = ([n, c]) => `<button type="button" class="chip ${pickTopics && pickTopics.has(n) ? "on" : ""}" data-topic="${esc(n)}" aria-pressed="${!!(pickTopics && pickTopics.has(n))}">${esc(n)} <small>${c}</small></button>`;
    const q = norm(topicQ), have = new Map(tl.map((x) => [x[0], x]));
    let html;
    if (q) {
      const hit = tl.filter(([n]) => norm(n).split(" ").some((w) => w.startsWith(q)) || (q.length >= 4 && norm(n).includes(q)));
      html = hit.length ? `<div class="chips">${hit.map(chip).join("")}</div>` : `<p class="note">No topic matches “${esc(topicQ)}”</p>`;
    } else {
      const recent = (LS.json("ebk-recent") || []).filter((n) => have.has(n)).slice(0, 8), placed = new Set();
      const groups = [["Recent", recent], ...TOPIC_GROUPS.map(([g, ns]) => [g, ns.filter((n) => have.has(n))])];
      groups.push(["More", tl.map(([n]) => n).filter((n) => !TOPIC_GROUPS.some(([, ns]) => ns.includes(n)))]);
      html = `<div class="chips"><button type="button" class="chip ${none ? "on" : ""}" data-topic="" aria-pressed="${none}">All topics</button><button type="button" class="chip" data-act="surprise">Surprise me</button></div>` +
        groups.filter(([, ns]) => ns.length).map(([g, ns]) => `<p class="grp">${g}</p><div class="chips">${ns.map((n) => chip(have.get(n))).join("")}</div>`).join("");
    }
    html = tl.length ? html : '<span class="note">Loading topics…</span>';
    if (tc.innerHTML !== html) tc.innerHTML = html;
  }
  const fz = $("[data-dyn=fuse]");
  if (fz && g.duel) { const d = g.duel, tot = d.used.length ? d.tt : d.tt + 4, w = Math.max(0, Math.min(1, duelLeft() / tot)); fz.firstElementChild.style.width = w * 100 + "%"; fz.classList.toggle("low", duelLeft() <= 3); }
  if (fz && g.pot) { const tot = (g.pot.used.length ? g.tt : g.tt + 4) || 10, w = Math.max(0, Math.min(1, potLeft() / tot)); fz.firstElementChild.style.width = w * 100 + "%"; fz.classList.toggle("low", potLeft() <= 3); }
  const tb = $("[data-dyn=tbar]"); if (tb && g.T) tb.firstElementChild.style.width = Math.max(0, Math.min(100, (left() / g.T) * 100)) + "%";
  // A tick of vibration in the last 5 seconds of your turn or round.
  { const sec = g.ph === "answer" && !myLock ? left() : g.ph === "duel" && g.duel?.turn === C.cid ? Math.ceil(duelLeft()) : g.ph === "pot" && g.pot?.turn === C.cid ? Math.ceil(potLeft()) : 0;
    if (sec > 0 && sec <= 5 && sec !== lastTick) { lastTick = sec; buzz(12); } else if (sec > 5) lastTick = 0; }
  const t = $("[data-dyn=timer]"), lf = left();
  if (t) t.textContent = lf > 0 ? Math.floor(lf / 60) + ":" + String(lf % 60).padStart(2, "0") : "";
  const bar = $("[data-dyn=bar]");
  if (bar) { const tot = g.T || ANS_T, w = Math.max(0, Math.min(1, lf / tot)); bar.firstElementChild.style.width = w * 100 + "%"; bar.classList.toggle("low", lf > 0 && lf <= Math.min(10, Math.round(tot / 3))); }
  const lk = $("[data-dyn=locks]"); if (lk) { const on = ps.filter((p) => p.on); lk.textContent = on.length > 1 ? on.filter((p) => p.done).length + " of " + on.length + " done" : ""; }
  if (g.ph === "answer") {
    const i = $("#ans"), b = $("#addB"), d = $("#doneB");
    if (i && b && d) { i.disabled = myLock || myAns.length >= MAX_ANS; b.disabled = i.disabled;
      // At the buzzer, whatever is still in the box gets sent (the server accepts it for a moment after).
      if (lf <= 0 && buzzR !== g.r) { buzzR = g.r; if (clean(i.value).trim() && !i.disabled) { $("#ansF").requestSubmit(); } else fb("Time's up", ""); } d.textContent = myLock ? "Wait, add more" : "I'm done"; }
    const hb = $("[data-dyn=hintb]"); if (hb) hb.hidden = g.T * 1000 - (g.end - (Date.now() + off)) < 15000;
    const mn = $("[data-dyn=mine]");
    if (mn) {
      const P = qcache.get(g.q), st = stats[g.q]; let tot = 0;
      const html = myAns.length ? myAns.map((tx, k) => { const m = P && match(P, tx); if (!m) return `<button type="button" class="mt" data-rm="${k}" aria-label="Remove ${esc(tx)}">${esc(tx)}<small>${P ? "not on the list" : "checking…"}</small></button>`;
        const ti = rarity(m, st, P); tot += RT[ti].p; return `<button type="button" class="mt ${RT[ti].c}${k === justAdded ? " new" : ""}" data-rm="${k}" aria-label="Remove ${esc(m.name)}, ${RT[ti].n}, ${RT[ti].p} points">${esc(m.name)}<small>+${RT[ti].p} ${RT[ti].n}</small></button>`; }).join("") + `<span class="count">${myAns.length} answer${myAns.length === 1 ? "" : "s"}${tot ? `, up to <b>+${tot}</b>` : ""}${P ? ` · ${P.answers.length.toLocaleString()} possible` : ""}</span>` : (P ? `<span class="count">${P.answers.length.toLocaleString()} possible answers</span>` : "");
      if (mn.innerHTML !== html) mn.innerHTML = html;
    }
  }
}
setInterval(() => { const ph = G()?.ph; if (ph === "answer" || ph === "pot" || ph === "duel" || (!C && rk && rk.ph === "queue")) dyn(); }, 100);

let sendT = null, buzzR = -1;
const graceLeft = () => { const g = G(); return g && g.ph === "answer" ? g.end + 1200 - (Date.now() + off) : 0; };
const sendAns = () => { clearTimeout(sendT); const go = () => C && C.send({ t: "ans", r: G().r, l: myAns.slice(), x: myMiss.slice(), lock: myLock }); if (left() <= 0) go(); else sendT = setTimeout(go, 120); };
function fb(msg, kind) { const e = $("#fb"); if (!e) return; e.textContent = msg; e.className = "fb " + (kind || ""); if (kind === "bad") { const i = $("#ans"); i.classList.remove("shake"); void i.offsetWidth; i.classList.add("shake"); } }
function podiumSound() { const g = G(); if (!g || !g.best) return; [2, 1, 0].forEach((i, n) => { const b = g.best[i]; if (b) SND.play(+b[3] || 0, n * 0.8 + 0.3); }); }
let soundedRound = "";
function bindStage() {
  const pf = $("#potF");
  if (pf) {
    const live = () => G().duel || G().pot;
    const i = $("#ans"); if (live().turn === C.cid) i.focus();
    pf.onsubmit = (e) => { e.preventDefault(); const t = clean(i.value).trim().slice(0, 40); if (!t) return; const p = live(); if (!["pot", "duel"].includes(G().ph) || p.turn !== C.cid) { fb("Wait for your turn", ""); return; } C.send({ t: "guess", text: t }); i.value = ""; };
  }
  const g = G();
  if (g && g.ph === "reveal" && S.mode === "party" && soundedRound !== g.r + "|" + (g.res || []).length) { soundedRound = g.r + "|" + (g.res || []).length; podiumSound(); }
  const f = $("#ansF");
  if (f) {
    const i = $("#ans"); if (!myLock) i.focus();
    f.onsubmit = (e) => {
      e.preventDefault();
      const t = clean(i.value).trim().slice(0, 40); if (!t || myLock) return;
      if (graceLeft() <= 0) { fb("Time's up", ""); return; }
      const P = qcache.get(G().q), m = P ? match(P, t) : null;
      const same = (x) => { const y = P && match(P, x); return m && y ? y === m : (norm(x) || x) === (norm(t) || t); };
      if (P && !m) { fb(`“${t}” isn't on the list`, "bad"); SND.play(-1); buzz(35); i.select();
        if (!myMiss.some((x) => norm(x) === norm(t)) && myMiss.length < 50) { myMiss.push(t); sendAns(); } // shown after the round under "Didn't count"
        return; }
      if (myAns.some(same)) { fb(m ? `You already have ${m.name}` : "Already added", "dup"); i.select(); return; }
      if (myAns.length >= MAX_ANS) { toast("That's enough for one round!"); return; }
      myAns = [...myAns, t]; i.value = ""; justAdded = myAns.length - 1;
      if (m) { const ti = rarity(m, stats[P.id], P); SND.play(ti); buzz(ti >= 3 ? [20, 40, 20] : 10);
        if (ti >= 3) profileNote({ pick: { name: m.name, tier: ti, q: P.text } }); fb(ti >= 2 ? `${["", "", "Die-hard pick", "Ball Knower pick", "Elite ball knowledge"][ti]}, +${RT[ti].p}` : "", ti >= 2 ? "t" + ti : ""); } else fb("");
      sendAns(); dyn(); i.focus();
    };
  }
}

/* ---------- clicks ---------- */
$("#stage").addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const g = G();
  if (b.dataset.rounds) { LS.set("dc-rounds", b.dataset.rounds); document.querySelectorAll("[data-rounds]").forEach((x) => x.setAttribute("aria-pressed", x === b)); sendSettings(); return; }
  if (b.dataset.game) { LS.set("ebk-game", b.dataset.game); sendSettings(); sig = ""; render(); return; }
  if (b.dataset.tt) { LS.set("ebk-tt", b.dataset.tt); document.querySelectorAll("[data-tt]").forEach((x) => x.setAttribute("aria-pressed", x === b)); sendSettings(); return; }
  if (b.dataset.time) { LS.set("dc-time", b.dataset.time); document.querySelectorAll("[data-time]").forEach((x) => x.setAttribute("aria-pressed", x === b)); sendSettings(); return; }
  if (b.dataset.tab) { revTab = b.dataset.tab; document.querySelectorAll("[data-tab]").forEach((x) => x.setAttribute("aria-pressed", x === b)); document.querySelectorAll("[data-panel]").forEach((x) => x.classList.toggle("hide", x.dataset.panel !== revTab)); return; }
  if (b.dataset.topic != null) { pickTopics = pickTopics || new Set(); const n = b.dataset.topic; if (!n) pickTopics.clear(); else pickTopics.has(n) ? pickTopics.delete(n) : pickTopics.add(n); sendSettings(); dyn(); return; }
  if (b.dataset.report != null && g) { b.disabled = true; C.send({ t: "report", r: g.r, text: b.dataset.report }); return; }
  if (b.dataset.rm != null && g && g.ph === "answer" && !myLock) { myAns = myAns.filter((_, k) => k !== +b.dataset.rm); sendAns(); dyn(); return; }
  const a = b.dataset.act; if (!a) return;
  if (["create", "solo", "join", "daily", "hostpack", "solopack", "rejoin", "ranked"].includes(a)) {
    const el = $("#nick"), n = ((el && el.value) || nick || "").trim();
    if (!n && a !== "daily" && a !== "solo" && a !== "solopack" && a !== "ranked") { toast("Pick a name first"); el && el.focus(); return; }
    nick = (n || "player").slice(0, 16); if (n) LS.set("dc-nick", nick);
  }
  if (a === "ranked") { if (!online) { toast("Can't reach the game server right now"); return; } rk = { ph: "menu" }; sig = ""; render(); rkLoad(); return; }
  if (a === "rkback") { rk = null; render(); return; }
  if (a === "profile") { const n = $("#nick"); if (n && n.value.trim()) { nick = n.value.trim().slice(0, 16); LS.set("dc-nick", nick); } prof = { me: null }; sig = ""; render(); fetch(API + "/api/ranked/me?pid=" + PID).then((r) => r.json()).then((m) => { if (prof) { prof.me = m; render(); } }).catch(() => {}); return; }
  if (a === "profback") { prof = null; render(); return; }
  if (a === "xfer") { prof.move = true; render(); return; }
  if (a === "xferuse") {
    const v = ($("#xfer")?.value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!/^[a-z0-9]{10,16}$/.test(v)) { toast("That code doesn't look right"); return; }
    if (v === PID) { toast("That's this device's code"); return; }
    if (!confirmBox) { confirmBox = 1; toast("Tap Use again to switch. This device's rating will be replaced."); setTimeout(() => (confirmBox = 0), 4000); return; }
    LS.set("ebk-pid", v); toast("Done. Reloading…"); setTimeout(() => location.reload(), 600); return;
  }
  if (a === "rkfind") { if (!(nick || "").trim() || nick === "player") { toast("Pick a name first"); rk = null; render(); setTimeout(() => $("#nick")?.focus(), 50); return; } rkQueue(); return; }
  if (a === "rkcancel") { rkCancel(); return; }
  if (a === "rkbot") {
    if (rk) rk.ph = "menu";
    try { const r = await fetch(API + "/api/ranked/bot", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pid: PID, nick }) }).then((x) => x.json()); if (r.code) { rk = null; await enter(r.code, { cid: PID, mode: "duel" }); return; } } catch { /* fall through */ }
    toast("Couldn't start a bot game"); render(); return;
  }
  if (a === "rkfriend") { rk = null; await enter("d" + newId().slice(0, 11), { create: true, mode: "duel", cid: PID }); return; }
  if (a === "rkagain") { if (C) C.close(); C = null; S = null; LS.del("ebk-last"); rk = { ph: "menu" }; rkLoad(); rkQueue(); return; }
  if (a === "duelshare") { share(`Duel me on Elite Ball Knowledge: ${duelLink()}`); return; }
  if (a === "tvmode") { window.open(ORIGIN + "/#tv=" + S.code, "_blank"); return; }
  if (a === "hint") {
    // The next best-known answer you haven't given yet: its first letter and length.
    const P = qcache.get(G().q); if (!P) return;
    const given = new Set(myAns.map((t) => { const m = match(P, t); return m && m.name; }));
    const left = P.answers.slice().sort((x, y) => (x.r ?? .5) - (y.r ?? .5)).filter((x) => !given.has(x.name));
    const h = left[hintN++ % Math.max(1, Math.min(left.length, 5))]; if (!h) return;
    const w = h.name.split(/\s+/);
    fb(`Hint: starts with “${h.name[0].toUpperCase()}”, ${w.length > 1 ? w.length + " words" : h.name.length + " letters"}`, "");
    $("#ans")?.focus();
    return;
  }
  if (a === "surprise") {
    const tl = topicList(); pickTopics = new Set();
    while (pickTopics.size < Math.min(5, tl.length)) pickTopics.add(tl[Math.floor(Math.random() * tl.length)][0]);
    sendSettings(); dyn(); toast([...pickTopics].join(", ")); return;
  }
  if (a === "done") { myLock = !myLock; sendAns(); dyn(); if (!myLock) $("#ans")?.focus(); return; }
  if (a === "create" || a === "hostpack") {
    if (!online) { toast("Can't reach the game server right now"); return; }
    hostPack = a === "hostpack" ? homePack : null; pickTopics = null;
    const code = Array.from({ length: 4 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ"[Math.floor(Math.random() * 24)]).join("");
    await enter(code.toLowerCase(), { create: true, mode: "party", label: code, cid: newId() });
    sendSettings();
  } else if (a === "solo" || a === "solopack") {
    hostPack = a === "solopack" ? homePack : null; pickTopics = null;
    await enter(privateCode(), { create: true, mode: "solo", cid: newId() });
    sendSettings();
  } else if (a === "daily") {
    const dd = dailyDone();
    if (dd) { share(dailyText(dd)); return; }
    await enter(privateCode(), { create: true, mode: "daily", cid: newId() });
  } else if (a === "join") {
    const code = ($("#code").value || "").trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(code)) { toast("Codes are 4 letters"); return; }
    hostPack = null;
    await enter(code.toLowerCase(), {});
  } else if (a === "rejoin") { const l = lastGame(); if (l) await enter(l.code, { cid: l.cid }); }
  else if (a === "leave") leaveGame();
  else if (a === "start") startGame(b);
  else if (a === "next") C.send({ t: "next" });
  else if (a === "again") C.send({ t: "again" });
  else if (a === "usepack") {
    const code = ($("#packCode").value || "").trim().toLowerCase();
    if (!/^[a-z0-9]{6}$/.test(code)) { toast("Pack codes are 6 characters"); return; }
    try { hostPack = await loadPack(code); sendSettings(); sig = ""; render(); } catch (err) { toast(err.message); }
  } else if (a === "unpack") { hostPack = null; sendSettings(); sig = ""; render(); }
  else if (a === "share") {
    const sc = S.players.slice().sort((x, y) => y.score - x.score), mine = me(), place = sc.findIndex((p) => p.id === C.cid) + 1;
    const head = S.mode === "party" ? `I came ${ordinal(place)} of ${sc.length} with ${mine?.score || 0} points` : `I scored ${mine?.score || 0} points in ${G().R} rounds`;
    share(`Elite Ball Knowledge\n${head}\n${tierLine(gameTiers, 20)}\n${SITE}`);
  } else if (a === "sharedaily") { const d = dailyDone(); if (d) shareDaily(d); }
});

/* ---------- make a question pack ---------- */
function makeView() {
  const q = (i) => `<div class="mq" data-i="${i}"><input class="mqText" maxlength="100" placeholder="Question ${i + 1}, e.g. Name a bone" aria-label="Question ${i + 1}">
 <textarea class="mqAns" rows="6" aria-label="Answers for question ${i + 1}" placeholder="One answer per line, best known first&#10;femur&#10;humerus | upper arm bone"></textarea></div>`;
  $("#makeView").innerHTML = `<form id="makeF" class="scr"><h2>New question pack</h2>
 <input id="mkName" maxlength="60" placeholder="Pack name" aria-label="Pack name">
 <div class="scroll" id="mqs">${q(0)}</div>
 <p class="note" style="margin:0">First answers score least, last score most. Add spellings after |.</p>
 <div class="foot"><button type="button" class="ghost" id="mkAdd">Add question</button><button>Create</button></div></form>
 <div id="mkDone" class="scr mid center hide"></div>`;
  let n = 1;
  $("#mkAdd").onclick = () => { if (n >= 50) { toast("Up to 50 questions per pack"); return; } $("#mqs").insertAdjacentHTML("beforeend", q(n++)); const l = $("#mqs").lastElementChild; l.scrollIntoView({ block: "start" }); l.querySelector("input").focus(); };
  $("#makeF").onsubmit = async (e) => {
    e.preventDefault();
    const questions = [...document.querySelectorAll(".mq")].map((d) => ({ text: d.querySelector(".mqText").value.trim(), answers: d.querySelector(".mqAns").value.split("\n").map((x) => x.trim()).filter(Boolean) })).filter((x) => x.text || x.answers.length);
    const bad = questions.find((x) => !x.text || x.answers.length < 5);
    if (!questions.length || bad) { toast(bad && !bad.text ? "Every question needs its text" : "Each question needs at least 5 answers"); return; }
    const btn = e.submitter; if (btn) btn.disabled = true;
    try {
      const r = await fetch(API + "/api/packs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: $("#mkName").value, questions }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || "Couldn't save the pack");
      const link = ORIGIN + "/#pack=" + j.id;
      $("#makeF").classList.add("hide"); $("#mkDone").classList.remove("hide");
      $("#mkDone").innerHTML = `<div class="code">${[...j.id.toUpperCase()].map((c) => `<span class="tile">${esc(c)}</span>`).join("")}</div>
   <p class="note">${j.questions} question${j.questions === 1 ? "" : "s"}</p><div class="stack2" style="width:100%;max-width:340px;margin:0 auto"><button id="mkShare">Share link</button><a class="btn ghost" href="#pack=${esc(j.id)}">Play it</a></div>`;
      $("#mkShare").onclick = () => share(`Play my question pack “${j.name}” on Elite Ball Knowledge: ${link}`);
    } catch (err) { toast(err.message); if (btn) btn.disabled = false; }
  };
}

/* ---------- tabs and links ---------- */
function show(v) {
  view = v;
  $("#play").classList.toggle("hide", v !== "play"); $("#makeView").classList.toggle("hide", v !== "make");
  $("#tabPlay").setAttribute("aria-pressed", v === "play"); $("#tabMake").setAttribute("aria-pressed", v === "make");
  if (v === "make") makeView();
  if (v === "play") { sig = ""; render(); }
}
async function route() {
  const h = location.hash;
  if (h === "#make") show("make");
  else {
    const tm = h.match(/^#tv=([a-z]{4})$/i), jm = h.match(/^#join=([a-z]{4})$/i);
    if (tm) { history.replaceState(null, "", location.pathname + location.search); show("play"); document.documentElement.classList.add("tvmode"); await enter(tm[1].toLowerCase(), { tv: true, cid: newId() }); return; }
    if (jm) { history.replaceState(null, "", location.pathname + location.search); show("play");
      if (nick && nick !== "player") { await enter(jm[1].toLowerCase(), {}); return; }
      render(); setTimeout(() => { const c = $("#code"); if (c) c.value = jm[1].toUpperCase(); const n = $("#nick"); if (n) n.focus(); toast("Pick a name, then tap Join"); }, 50); return; }
    const dm = h.match(/^#duel=(d[a-z0-9]{11})$/i);
    if (dm) { history.replaceState(null, "", location.pathname + location.search); show("play"); if (!nick) nick = "player"; await enter(dm[1].toLowerCase(), { cid: PID, mode: "duel" }); return; }
    const pm = h.match(/^#pack=([a-z0-9]{6})$/i);
    if (pm) { try { homePack = await loadPack(pm[1].toLowerCase()); } catch (e) { toast(e.message); homePack = null; } }
    show("play");
  }
}
window.addEventListener("hashchange", route);
$("#tabPlay").onclick = () => { location.hash = "#play"; }; $("#tabMake").onclick = () => { location.hash = "#make"; }; $("#helpB").onclick = () => $("#help").showModal();
const sndB = $("#sndB"); const setSnd = () => { sndB.setAttribute("aria-pressed", SND.on); sndB.setAttribute("aria-label", SND.on ? "Sound on" : "Sound off"); }; setSnd();
// Settings in the help dialog: vibration, reduce motion (defaults to the phone's own setting), install.
{
  const calm = () => { const v = LS.get("ebk-motion"); return v ? v === "reduce" : matchMedia("(prefers-reduced-motion: reduce)").matches; };
  const apply = () => document.documentElement.classList.toggle("calm", calm());
  apply();
  const h = $("#setHaptics"), c = $("#setCalm"), ib = $("#installB");
  if (h) { h.checked = LS.get("ebk-haptics") !== "off"; h.onchange = () => { LS.set("ebk-haptics", h.checked ? "on" : "off"); if (h.checked) buzz(20); }; }
  if (c) { c.checked = calm(); c.onchange = () => { LS.set("ebk-motion", c.checked ? "reduce" : "full"); apply(); }; }
  let ask = null;
  addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); ask = e; ib?.classList.remove("hide"); });
  if (ib) ib.onclick = async () => { if (!ask) return; ask.prompt(); await ask.userChoice.catch(() => {}); ask = null; ib.classList.add("hide"); };
  if (!API && "serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("/sw.js").catch(() => {});
}
sndB.onclick = () => { SND.on = !SND.on; LS.set("ebk-sound", SND.on ? "1" : "0"); setSnd(); if (SND.on) SND.play(1); };

/* ---------- boot ---------- */
async function loadIndex() { const r = await fetch(API + "/data/index.json", { cache: "no-cache" }); if (!r.ok) throw new Error("index " + r.status); const d = await r.json(); topicsIdx = d.topics || []; prompts = (d.questions || []).slice(); dbReady = true; }
(async () => {
  route();
  try { await loadIndex(); } catch { dbReady = true; }
  try { const r = await fetch(API + "/api/whoami"); online = r.ok; } catch { online = false; }
  try { const r = await fetch(API + "/api/daily"); if (r.ok) dailyInfo = await r.json(); } catch { /* optional */ }
  render();
  const l = lastGame(); if (l && l.mode === "party" && !C && /[?&]rejoin=1/.test(location.search)) enter(l.code, { cid: l.cid });
})();
document.addEventListener("click", (e) => { const b = e.target.closest("[data-react]"); if (b && C && !C.tv) { C.send({ t: "react", e: b.dataset.react }); buzz(8); } });
document.addEventListener("input", (e) => { if (e.target.id === "topicQ") { topicQ = e.target.value; dyn(); } });
window.__ebk = { get S() { return S; }, get C() { return C; }, dailyCard }; // for tests
