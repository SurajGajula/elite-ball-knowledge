// Elite Ball Knowledge, the browser side. The game itself runs on the room server (src/room.js);
// this file shows it, scores your own answers instantly with the same rules (core.js), and sends what you do.
import { norm, key, clean, RT, tiersOf, rarity, match, near, MAX_ANS, packQuestion } from "/core.js";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const LS = { get(k) { try { return localStorage.getItem(k) || ""; } catch { return ""; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }, del(k) { try { localStorage.removeItem(k); } catch { /* fine */ } } };
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
let toastT;
function toast(m) { const t = $("#toast"); t.textContent = m; t.classList.add("on"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), 2800); }
const ANS_T = 30, TIMES = [20, 30, 45, 60, 90], ROUNDS = [3, 5, 8, 10, 15], MIN_A = 20, MIN_Q = 20;
const SITE = location.host || "eliteballknowledge.party";

/* ---------- library ---------- */
let prompts = [], topicsIdx = [], qcache = new Map(), stats = {}, buildLog = null, sugg = [], dbReady = false, online = false;
const topicOf = (p) => p.topic || "Other";
const playable = () => prompts.filter((p) => (p.n ?? 0) >= MIN_A);
function topicList() { return topicsIdx.filter((t) => t.questions >= MIN_Q).map((t) => [t.name, t.questions]).sort((a, b) => b[1] - a[1]); }
function smallTopics() { return topicsIdx.filter((t) => t.questions < MIN_Q).map((t) => [t.name, t.questions]); }
async function loadQ(id) {
  if (qcache.has(id)) return qcache.get(id);
  const r = await fetch("/data/q/" + encodeURIComponent(id) + ".json");
  if (!r.ok) throw new Error("question " + r.status);
  const P = await r.json(); qcache.set(id, P); return P;
}
async function loadStats(ids) {
  try { const r = await fetch("/api/stats?ids=" + ids.map(encodeURIComponent).join(",")); if (r.ok) Object.assign(stats, await r.json()); } catch { /* optional */ }
}

/* ---------- connection to a room ---------- */
// S = the room's latest state; C = the live connection.
let C = null, S = null, off = 0;
let nick = LS.get("dc-nick");
let myAns = [], myLock = false, ansR = -1, justAdded = -1, showAll = false, pickTopics = null, hostPack = null, gameTiers = [], lastRevealR = -1;
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]).join("");
const lastGame = () => { try { const v = JSON.parse(LS.get("ebk-last") || "null"); return v && Date.now() - v.at < 3 * 3600e3 ? v : null; } catch { return null; } };
const me = () => S && S.players.find((p) => p.id === C?.cid);
const amHost = () => !!me()?.host;
const G = () => S && S.g;
const left = () => { const g = G(); return g && g.ph === "answer" ? Math.max(0, Math.ceil((g.end - (Date.now() + off)) / 1000)) : 0; };

function connect(code, opts = {}) {
  return new Promise((res, rej) => {
    const prev = lastGame();
    const cid = opts.cid || (prev && prev.code === code ? prev.cid : newId());
    let ws = null, opened = false, settled = false, closed = false, retry = 0;
    const q = `cid=${cid}` + (opts.create ? `&create=1&mode=${opts.mode || "party"}&code=${encodeURIComponent(opts.label || code.toUpperCase())}` : "");
    const url = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/api/room/" + code + "?" + q;
    const conn = { code, cid, mode: opts.mode || "party",
      send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); },
      close() { closed = true; try { ws.close(); } catch { /* gone */ } } };
    const open = () => {
      ws = new WebSocket(url);
      ws.onopen = () => { opened = true; retry = 0; conn.send({ t: "hello", nick: clean(nick).slice(0, 16) || "player" }); };
      ws.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m.t === "state") { onState(m); if (!settled) { settled = true; res(conn); } }
        else if (m.t === "round") onRound(m);
        else if (m.t === "mine") { if (m.r === G()?.r) { myAns = m.l.slice(); myLock = !!m.lock; ansR = m.r; render(); } }
        else if (m.t === "need") sendHostCopies(m.ids);
        else if (m.t === "error") toast(m.msg);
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
  if (g.ph === "answer" && g.r !== ansR) { ansR = g.r; myAns = []; myLock = false; justAdded = -1; showAll = false; }
  if (g.ph === "lobby" && before && before.ph !== "lobby") gameTiers = [];
  if (g.ph === "reveal" && g.r !== lastRevealR) {
    lastRevealR = g.r;
    const mine = (g.res || []).find((r) => r.id === C?.cid);
    gameTiers.push(...(mine ? mine.it.filter((x) => x[2] > 0).map((x) => +x[3][0]) : []));
  }
  if (C) LS.set("ebk-last", JSON.stringify({ code: C.code, cid: C.cid, mode: C.mode, at: Date.now() }));
  if (g.q && !qcache.has(g.q) && !g.q.startsWith("pk-")) loadQ(g.q).then(() => render()).catch(() => {});
  render();
}
function onRound(m) {
  if (m.st) stats[m.id] = m.st; else delete stats[m.id];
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
    S = null; ansR = -1; myAns = []; myLock = false; lastRevealR = -1; gameTiers = []; showAll = false; render();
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
function sendSettings() { if (!C || !amHost()) return; C.send({ t: "set", R: prefR(), T: prefT(), tp: pickTopics ? [...pickTopics] : [], pack: hostPack ? { id: hostPack.id, name: hostPack.name } : null }); }
async function startGame(btn) {
  let ids;
  if (hostPack) ids = shuffle(hostPack.questions.map((_, i) => "pk-" + hostPack.id + "-" + i)).slice(0, prefR());
  else {
    const sel = pickTopics && pickTopics.size ? pickTopics : null;
    const pool = playable().filter((p) => !sel || sel.has(topicOf(p)));
    if (!pool.length) { toast(sel ? "No questions in those topics yet." : "Still loading questions…"); return; }
    ids = pickRounds(pool, prefR()).map((p) => p.id);
  }
  btn.disabled = true;
  sendSettings();
  pendingStart = ids;
  C.send({ t: "start", ids });
  setTimeout(() => { btn.disabled = false; }, 3000);
}
async function loadPack(id) {
  const r = await fetch("/api/packs/" + encodeURIComponent(id));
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
  // tier 0 Common .. 4 Legendary; -1 = not on the list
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
function render() { if (view !== "play") return; const s = screen(); if (s.sig !== sig) { sig = s.sig; $("#stage").innerHTML = s.html; bindStage(); } dyn(); }

function screen() {
  if (!C) return home();
  const g = G();
  if (!S) return { sig: "wait", html: `<div class="hero"><h2>Joining…</h2></div>` };
  const host = amHost(), solo = S.mode !== "party";
  if (g.ph === "lobby") {
    if (S.mode === "daily") return { sig: "dl", html: `<div class="hero"><h2>Today's question</h2><p class="note">Loading…</p></div>` };
    return { sig: "lobby" + host + (host ? (hostPack ? hostPack.id : "") : JSON.stringify([g.tp, g.pack])), html: `<div class="hero">${solo ? `<h2>Solo practice</h2><p class="note">Play the question bank on your own. After each round you'll see the answers you missed.</p>` : `<p class="note" style="margin:0 0 6px">Game code</p><div class="code" aria-label="Game code ${esc(S.code)}">${[...S.code].map((c) => `<span class="tile">${esc(c)}</span>`).join("")}</div><p class="note" style="margin:0">Friends open ${esc(SITE)} and enter the code.</p>`}</div>
 <div class="card">${solo ? "" : `<p class="label" style="margin-top:0">Players</p><div class="who-list" style="justify-content:flex-start" data-dyn="players"></div>`}
 ${host ? lobbySettings(solo) : (g.pack ? `<p class="label">Question pack</p><div class="chips"><span class="chip on">${esc(g.pack.name)}</span></div>` : g.tp && g.tp.length ? `<p class="label">Topics</p><div class="chips">${g.tp.map((t) => `<span class="chip on">${esc(t)}</span>`).join("")}</div>` : '<p class="label">Topics</p><p class="note" style="margin:0">Everything</p>')}</div>
 <div class="stack2">${host ? '<button data-act="start">Start game</button>' : '<p class="note center" style="margin:0 0 6px">Waiting for the host to start…</p>'}<button class="ghost" data-act="leave">Leave</button></div>` };
  }
  if (g.ph === "answer") return { sig: "ans" + g.r, html: `<div class="prompt"><div class="meta"><span>${S.mode === "daily" ? "Daily #" + (g.daily?.n || "") : `Round ${g.r} of ${g.R}`}</span><span data-dyn="locks"></span><span class="timer" data-dyn="timer"></span></div><h2>${esc(g.p)}</h2>${g.note ? `<p class="qnote">${esc(g.note)}</p>` : ""}<div class="bar" data-dyn="bar"><i style="width:100%"></i></div></div>
 <form id="ansF"><div class="addrow"><input id="ans" maxlength="40" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="send" placeholder="Type an answer" aria-label="Add an answer"><button id="addB">Add</button></div>
 <p class="fb" id="fb" role="status" aria-live="polite"></p><div class="mine" data-dyn="mine"></div>
 <div class="stack2" style="margin-top:22px"><button type="button" class="ghost" id="doneB" data-act="done">I'm done</button></div>
 <p class="note center">No limit, typos are fine. Shared answers are jinxed and score half. Tap an answer to remove it.</p></form>` };
  if (g.ph === "scoring") return { sig: "scoring" + g.r, html: `<div class="prompt"><h2>${esc(g.p)}</h2><p class="note">Scoring…</p></div>` };
  if (g.ph === "reveal" && S.mode === "daily") return dailyReveal();
  if (g.ph === "reveal" || g.ph === "final") return reveal();
  return { sig: "x", html: "" };
}

function lobbySettings(solo) {
  const packHtml = hostPack
    ? `<p class="label">Question pack</p><div class="chips"><span class="chip on">${esc(hostPack.name)} <small>${hostPack.questions.length} questions</small></span><button type="button" class="chip" data-act="unpack">Use topics instead</button></div>`
    : `<p class="label">Topics</p><div class="chips" data-dyn="topics"></div>
 <details class="packpick"><summary>Use a custom question pack</summary><div class="join" style="margin-top:8px"><input id="packCode" maxlength="6" placeholder="PACK CODE" aria-label="Pack code" autocomplete="off"><button class="ghost" type="button" data-act="usepack">Use</button></div><p class="note">Make one from <a href="#make">your own questions</a>.</p></details>`;
  return `${packHtml}
 <p class="label">Rounds</p><div class="seg">${ROUNDS.map((n) => `<button type="button" data-rounds="${n}" aria-pressed="${n === prefR()}">${n}</button>`).join("")}</div>
 <p class="label">Time per round</p><div class="seg">${TIMES.map((n) => `<button type="button" data-time="${n}" aria-pressed="${n === prefT()}">${n}s</button>`).join("")}</div>`;
}

function home() {
  const last = lastGame(), dd = dailyDone();
  const rejoin = last && last.mode === "party" ? `<div class="card rejoin"><b>Game ${esc(last.code.toUpperCase())} is still going</b><button data-act="rejoin">Rejoin</button></div>` : "";
  const packCard = homePack ? `<div class="card"><p class="label" style="margin-top:0">Question pack</p><h3 style="margin-bottom:4px">${esc(homePack.name)}</h3><p class="note" style="margin:0 0 12px">${homePack.questions.length} question${homePack.questions.length === 1 ? "" : "s"}. Code ${esc(homePack.id.toUpperCase())}.</p><div class="stack2"><button data-act="hostpack">Host a game with this pack</button><button class="ghost" data-act="solopack">Practice it solo</button></div></div>` : "";
  return { sig: "home" + (last ? last.code : "") + (homePack ? homePack.id : "") + (dailyInfo ? dailyInfo.n : "") + (dd ? "d" : ""), html: `<div class="hero home">${logo()}<p class="lede">Prove your ball knowledge. Name the answers nobody else thinks of: the rarer the answer, the more it scores.</p>
 ${rejoin}${packCard}
 <div class="stack2"><label style="margin:0;text-align:left">Your name<input id="nick" maxlength="16" value="${esc(nick)}" placeholder="What should we call you?" autocomplete="nickname"></label>
 <button data-act="create">Host a game</button>
 <div class="join"><input id="code" maxlength="4" placeholder="CODE" aria-label="Game code" autocomplete="off"><button class="ghost" data-act="join">Join</button></div>
 <div class="or">or play on your own</div>
 <button class="daily" data-act="daily">${dd ? `Daily #${dailyInfo.n} done · ${dd.pts} pts <small>See your result</small>` : `Daily challenge${dailyInfo ? " #" + dailyInfo.n : ""} <small>One question, same for everyone today</small>`}</button>
 <button class="ghost" data-act="solo">Practice solo</button>
 <a class="note center" href="#make">Make your own question pack</a></div>
 <p class="note" data-dyn="roomnote"></p><p class="note" data-dyn="hometopics" style="max-width:40ch;margin:18px auto 0"></p></div>` };
}

function achip(x, k) {
  const [t, c, pts, code] = x, bad = code === "x", ti = bad ? -1 : +code[0], sk = code.match(/s(\d+)/), n = sk ? +sk[1] : 1;
  const tags = [bad ? "Not on the list" : RT[ti].n]; if (n > 1) tags.push(`jinxed by ${n - 1}, halved${n > 2 ? " " + (n - 1) + " times" : ""}`);
  return `<span class="ach ${bad ? "x" : RT[ti].c}" style="--i:${k || 0}"><span class="nm">${esc(c || t)}</span>${c && key(c) !== key(t) ? `<small>you said ${esc(t)}</small>` : ""}<small><span class="pv">+${pts}</span> ${esc(tags.join(", "))}</small></span>`;
}
function missedCard(g) {
  const m = g.miss; if (!m || (!m.top.length && !m.deep.length)) return "";
  const chip = ([n, t]) => `<span class="mchip ${RT[t].c}">${esc(n)}</span>`;
  return `<div class="card missed"><h3>Answers nobody got</h3>${m.top.length ? `<p class="label" style="margin-top:0">Well known</p><div class="mchips">${m.top.map(chip).join("")}</div>` : ""}${m.deep.length ? `<p class="label">Deep cuts</p><div class="mchips">${m.deep.map(chip).join("")}</div>` : ""}</div>`;
}
function podium(best) {
  const order = [1, 0, 2].filter((i) => best[i]);
  return best.length ? `<div class="podium" role="list" aria-label="Best picks this round">${order.map((i) => { const b = best[i], t = +b[3] || 0; return `<div class="pod p${i + 1}" role="listitem" style="--d:${[2, 1, 0][i] * 0.8}s"><div class="pod-card r${t}"><span class="pod-name">${esc(b[0])}</span><span class="pod-pts">+${b[2]}</span><span class="pod-tier">${RT[t].n}</span></div><div class="pod-who">${esc(b[1].join(", "))}</div><div class="pod-step">${i + 1}</div></div>`; }).join("")}</div>` : '<p class="note center" style="margin:24px 0">Nobody scored this round.</p>';
}
function reveal() {
  const g = G(), meId = C.cid, fin = g.ph === "final", host = amHost(), solo = S.mode !== "party";
  const sc = S.players.slice().sort((a, b) => b.score - a.score);
  const board = solo ? "" : `<div class="card"><h3>${fin ? "Final scores" : "Scores"}</h3><ol class="board">${sc.map((p, i) => `<li class="${p.id === meId ? "me" : ""}"><span class="n">${i + 1}</span><span>${esc(p.nick)}${p.on ? "" : ' <small class="note">(away)</small>'}</span><b>${p.score}</b></li>`).join("")}</ol></div>`;
  const acts = `<div class="stack2">${host ? (fin ? '<button data-act="again">Play again</button>' : `<button data-act="next">${g.r >= g.R ? (solo ? "See your total" : "See final scores") : "Next round"}</button>`) : '<p class="note center" style="margin:0 0 6px">Waiting for the host…</p>'}${fin ? '<button class="ghost" data-act="share">Share result</button>' : ""}<button class="ghost" data-act="leave">Leave</button></div>`;
  if (fin) {
    const mine = me(), place = sc.findIndex((p) => p.id === meId) + 1;
    return { sig: "final" + g.r + sc.length, html: `<div class="hero">${logo()}<h2 class="big">${solo ? (mine?.score || 0) + " points" : esc(sc[0]?.nick || "Nobody") + " wins"}</h2><p class="note">${solo ? `over ${g.R} rounds` : mine ? `You came ${ordinal(place)} with ${mine.score} points` : ""}</p>${gameTiers.length ? `<p class="emoji">${tierLine(gameTiers, 30)}</p>` : ""}</div>${board}${acts}` };
  }
  let k = 0; const res = g.res || [], mineR = res.filter((r) => r.id === meId), rest = res.filter((r) => r.id !== meId), myPts = mineR[0]?.pts;
  return { sig: "rev" + g.r + res.length + host, html: `<div class="prompt" style="padding-bottom:6px"><div class="meta"><span>Round ${g.r} of ${g.R}</span><span>Best picks</span></div><h2>${esc(g.p)}</h2>${g.note ? `<p class="qnote">${esc(g.note)}</p>` : ""}</div>
  ${solo ? "" : podium(g.best || [])}
  ${myPts != null ? `<p class="center you-got${solo ? " now" : ""}">You scored <b>+${myPts}</b> this round</p>` : ""}
  ${solo && mineR[0] ? `<div class="achs" style="margin:14px 0">${mineR[0].it.map((x) => achip(x, k++)).join("")}</div>` : ""}
  ${missedCard(g)}
  ${solo ? "" : `<div class="stack2" style="margin:14px 0 18px"><button class="ghost" data-act="all" aria-expanded="${showAll}">${showAll ? "Hide everyone's picks" : "See everyone's picks"}</button></div>
  <div id="allPicks" class="${showAll ? "" : "hide"}"><div class="legend">${RT.map((r) => `<span class="${r.c}">${r.n} ${r.p}</span>`).join("")}</div>
  ${mineR.concat(rest).map((r) => `<div class="res"><div class="res-h"><div><b>${esc(r.nick)}${r.id === meId ? " (you)" : ""}</b><br><span>${r.it.length ? `${r.it.filter((x) => x[2] > 0).length} of ${r.it.length} scored` : "No answers"}</span></div><span class="pts">+${r.pts}</span></div>
  <div class="achs">${r.it.map((x) => achip(x, k++)).join("")}</div></div>`).join("")}</div>`}
  ${board}${acts}` };
}
const ordinal = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");
const tierLine = (tiers, max) => tiers.slice().sort((a, b) => b - a).slice(0, max).map((t) => RT[t].e).join("");

function dailyReveal() {
  const g = G(), r = (g.res || [])[0], pts = r ? r.pts : 0, tiers = r ? r.it.filter((x) => x[2] > 0).map((x) => +x[3][0]) : [];
  const d = g.daily || {};
  LS.set("ebk-daily", JSON.stringify({ date: d.date, n: d.n, pts, tiers, text: g.p, beat: d.beat ?? null, players: d.players ?? null }));
  let k = 0;
  return { sig: "dr" + d.n + (d.players || 0), html: `<div class="prompt" style="padding-bottom:6px"><div class="meta"><span>Daily #${d.n || ""}</span><span>${esc(d.date || "")}</span></div><h2>${esc(g.p)}</h2></div>
  <div class="hero" style="padding-top:4px"><h2 class="big">${pts}</h2><p class="note" style="margin-top:0">${d.beat != null ? `You beat ${d.beat}% of ${d.players} players today` : d.players ? `${d.players} player${d.players === 1 ? "" : "s"} so far today` : ""}</p>${tiers.length ? `<p class="emoji">${tierLine(tiers, 30)}</p>` : ""}</div>
  ${r ? `<div class="achs" style="margin:6px 0 16px">${r.it.map((x) => achip(x, k++)).join("")}</div>` : ""}
  ${missedCard(g)}
  <div class="stack2"><button data-act="sharedaily">Share</button><button class="ghost" data-act="leave">Back home</button></div><p class="note center">A new question every day at midnight UTC.</p>` };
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
    const ht = $("[data-dyn=hometopics]"); if (ht) { const tl = topicList(); ht.textContent = !tl.length ? "" : tl.length + " topics, including " + tl.slice(0, 4).map(([n]) => n).join(", ") + "."; }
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
    const html = tl.length ? tl.map(([n, c]) => `<button type="button" class="chip ${pickTopics && pickTopics.has(n) ? "on" : ""}" data-topic="${esc(n)}" aria-pressed="${!!(pickTopics && pickTopics.has(n))}">${esc(n)} <small>${c}</small></button>`).join("") + `<span class="note" style="width:100%;margin:2px 0 0">${pickTopics && pickTopics.size ? pickTopics.size + " picked" : "Pick none to mix every topic"}</span>` : '<span class="note">Loading topics…</span>';
    if (tc.innerHTML !== html) tc.innerHTML = html;
  }
  const t = $("[data-dyn=timer]"), lf = left();
  if (t) t.textContent = lf > 0 ? Math.floor(lf / 60) + ":" + String(lf % 60).padStart(2, "0") : "";
  const bar = $("[data-dyn=bar]");
  if (bar) { const tot = g.T || ANS_T, w = Math.max(0, Math.min(1, lf / tot)); bar.firstElementChild.style.width = w * 100 + "%"; bar.classList.toggle("low", lf > 0 && lf <= Math.min(10, Math.round(tot / 3))); }
  const lk = $("[data-dyn=locks]"); if (lk) { const on = ps.filter((p) => p.on); lk.textContent = on.length > 1 ? on.filter((p) => p.done).length + " of " + on.length + " done" : ""; }
  if (g.ph === "answer") {
    const i = $("#ans"), b = $("#addB"), d = $("#doneB");
    if (i && b && d) { i.disabled = myLock || myAns.length >= MAX_ANS || lf <= 0; b.disabled = i.disabled; d.textContent = myLock ? "Wait, add more" : "I'm done"; }
    const mn = $("[data-dyn=mine]");
    if (mn) {
      const P = qcache.get(g.q), st = stats[g.q]; let tot = 0;
      const html = myAns.length ? myAns.map((tx, k) => { const m = P && match(P, tx); if (!m) return `<button type="button" class="mt" data-rm="${k}" aria-label="Remove ${esc(tx)}">${esc(tx)}<small>${P ? "not on the list" : "checking…"}</small></button>`;
        const ti = rarity(m, st, P); tot += RT[ti].p; return `<button type="button" class="mt ${RT[ti].c}${k === justAdded ? " new" : ""}" data-rm="${k}" aria-label="Remove ${esc(m.name)}, ${RT[ti].n}, ${RT[ti].p} points">${esc(m.name)}<small>+${RT[ti].p} ${RT[ti].n}</small></button>`; }).join("") + `<span class="count">${myAns.length} answer${myAns.length === 1 ? "" : "s"}${tot ? `, up to <b>+${tot}</b>` : ""}</span>` : "";
      if (mn.innerHTML !== html) mn.innerHTML = html;
    }
  }
}
setInterval(() => { if (G()?.ph === "answer") dyn(); }, 250);

let sendT = null;
const sendAns = () => { clearTimeout(sendT); sendT = setTimeout(() => C && C.send({ t: "ans", r: G().r, l: myAns.slice(), lock: myLock }), 120); };
function fb(msg, kind) { const e = $("#fb"); if (!e) return; e.textContent = msg; e.className = "fb " + (kind || ""); if (kind === "bad") { const i = $("#ans"); i.classList.remove("shake"); void i.offsetWidth; i.classList.add("shake"); } }
function podiumSound() { const g = G(); if (!g || !g.best) return; [2, 1, 0].forEach((i, n) => { const b = g.best[i]; if (b) SND.play(+b[3] || 0, n * 0.8 + 0.3); }); }
let soundedRound = "";
function bindStage() {
  const g = G();
  if (g && g.ph === "reveal" && S.mode === "party" && soundedRound !== g.r + "|" + (g.res || []).length) { soundedRound = g.r + "|" + (g.res || []).length; podiumSound(); }
  const f = $("#ansF");
  if (f) {
    const i = $("#ans"); if (!myLock) i.focus();
    f.onsubmit = (e) => {
      e.preventDefault();
      const t = clean(i.value).trim().slice(0, 40); if (!t || myLock || left() <= 0) return;
      const P = qcache.get(G().q), m = P ? match(P, t) : null;
      const same = (x) => { const y = P && match(P, x); return m && y ? y === m : (norm(x) || x) === (norm(t) || t); };
      if (P && !m) { if (near(P, t)) { fb(`Close! Check the spelling of “${t}”`, "near"); i.select(); return; } fb(`“${t}” isn't on the list`, "bad"); SND.play(-1); i.select(); return; }
      if (myAns.some(same)) { fb(m ? `You already have ${m.name}` : "Already added", "dup"); i.select(); return; }
      if (myAns.length >= MAX_ANS) { toast("That's enough for one round!"); return; }
      myAns = [...myAns, t]; i.value = ""; justAdded = myAns.length - 1;
      if (m) { const ti = rarity(m, stats[P.id], P); SND.play(ti); fb(ti >= 2 ? `${["", "", "Rare", "Epic", "Legendary"][ti]} find, +${RT[ti].p}` : "", ti >= 2 ? "t" + ti : ""); } else fb("");
      sendAns(); dyn(); i.focus();
    };
  }
}

/* ---------- clicks ---------- */
$("#stage").addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const g = G();
  if (b.dataset.rounds) { LS.set("dc-rounds", b.dataset.rounds); document.querySelectorAll("[data-rounds]").forEach((x) => x.setAttribute("aria-pressed", x === b)); sendSettings(); return; }
  if (b.dataset.time) { LS.set("dc-time", b.dataset.time); document.querySelectorAll("[data-time]").forEach((x) => x.setAttribute("aria-pressed", x === b)); sendSettings(); return; }
  if (b.dataset.act === "all") { showAll = !showAll; $("#allPicks").classList.toggle("hide", !showAll); b.setAttribute("aria-expanded", showAll); b.textContent = showAll ? "Hide everyone's picks" : "See everyone's picks"; if (showAll) $("#allPicks").scrollIntoView({ behavior: "smooth", block: "start" }); return; }
  if (b.dataset.topic) { pickTopics = pickTopics || new Set(); const n = b.dataset.topic; pickTopics.has(n) ? pickTopics.delete(n) : pickTopics.add(n); sendSettings(); dyn(); return; }
  if (b.dataset.rm != null && g && g.ph === "answer" && !myLock) { myAns = myAns.filter((_, k) => k !== +b.dataset.rm); sendAns(); dyn(); return; }
  const a = b.dataset.act; if (!a) return;
  if (["create", "solo", "join", "daily", "hostpack", "solopack", "rejoin"].includes(a)) {
    const el = $("#nick"), n = ((el && el.value) || nick || "").trim();
    if (!n && a !== "daily" && a !== "solo" && a !== "solopack") { toast("Pick a name first"); el && el.focus(); return; }
    nick = (n || "player").slice(0, 16); if (n) LS.set("dc-nick", nick);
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
  } else if (a === "sharedaily") { const d = dailyDone(); if (d) share(dailyText(d)); }
});

/* ---------- make a question pack ---------- */
function makeView() {
  const q = (i) => `<div class="card mq" data-i="${i}"><label>Question ${i + 1}<input class="mqText" maxlength="100" placeholder="Name a bone in the human body"></label>
 <label>Answers, one per line, best known first<textarea class="mqAns" rows="7" placeholder="femur&#10;tibia&#10;humerus | upper arm bone&#10;…"></textarea></label><p class="note" style="margin-top:-6px">Order sets rarity: the first answers are Common, the last are Legendary. Add other spellings after a | sign.</p></div>`;
  $("#makeView").innerHTML = `<div class="hero" style="padding-bottom:0"><h2>Make a question pack</h2><p class="note">Great for study groups and classes: write the questions, share the code, play.</p></div>
 <form id="makeF"><div class="card"><label>Pack name<input id="mkName" maxlength="60" placeholder="Bio 101 midterm"></label></div>
 <div id="mqs">${q(0)}</div>
 <div class="stack2"><button type="button" class="ghost" id="mkAdd">Add another question</button><button>Create pack</button><a class="note center" href="#play">Back to the game</a></div></form>
 <div id="mkDone"></div>`;
  let n = 1;
  $("#mkAdd").onclick = () => { if (n >= 50) { toast("Up to 50 questions per pack"); return; } $("#mqs").insertAdjacentHTML("beforeend", q(n++)); $("#mqs").lastElementChild.querySelector("input").focus(); };
  $("#makeF").onsubmit = async (e) => {
    e.preventDefault();
    const questions = [...document.querySelectorAll(".mq")].map((d) => ({ text: d.querySelector(".mqText").value.trim(), answers: d.querySelector(".mqAns").value.split("\n").map((x) => x.trim()).filter(Boolean) })).filter((x) => x.text || x.answers.length);
    const bad = questions.find((x) => !x.text || x.answers.length < 5);
    if (!questions.length || bad) { toast(bad && !bad.text ? "Every question needs its text" : "Each question needs at least 5 answers"); return; }
    const btn = e.submitter; if (btn) btn.disabled = true;
    try {
      const r = await fetch("/api/packs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: $("#mkName").value, questions }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || "Couldn't save the pack");
      const link = location.origin + "/#pack=" + j.id;
      $("#makeF").classList.add("hide");
      $("#mkDone").innerHTML = `<div class="card center"><p class="label" style="margin-top:0">Pack code</p><div class="code">${[...j.id.toUpperCase()].map((c) => `<span class="tile">${esc(c)}</span>`).join("")}</div>
   <p class="note">${j.questions} question${j.questions === 1 ? "" : "s"}. Anyone with the code or link can play it.</p><div class="stack2"><button id="mkShare">Share link</button><a class="btn ghost" href="#pack=${esc(j.id)}">Play it now</a></div></div>`;
      $("#mkShare").onclick = () => share(`Play my question pack “${j.name}” on Elite Ball Knowledge: ${link}`);
    } catch (err) { toast(err.message); if (btn) btn.disabled = false; }
  };
}

/* ---------- lab (read-only library) ---------- */
let sel = null, headSig = "", labTopic = "";
function srcLine(P) {
  const s = P.source || {};
  if (s.type === "yc") return '<p class="note" style="margin:0 0 8px">Source: <a href="https://www.ycombinator.com/companies" target="_blank" rel="noopener">Y Combinator company directory</a> via yc-oss. Ranked by YC top-company status, then team size.</p>';
  if (s.type === "fandom" && /^[a-z0-9-]+$/.test(s.wiki || "")) return `<p class="note" style="margin:0 0 8px">Source: <a href="https://${s.wiki}.fandom.com/wiki/${encodeURIComponent((s.cats || [])[0] || "")}" target="_blank" rel="noopener">${esc(s.wiki)}.fandom.com</a> (CC BY-SA).</p>`;
  if (s.type === "wikidata" && /^Q\d+$/.test(s.cls || "")) return `<p class="note" style="margin:0 0 8px">Source: <a href="https://www.wikidata.org/wiki/${s.cls}" target="_blank" rel="noopener">Wikidata · ${esc(s.label || s.cls)}</a>.</p>`;
  return '<p class="note" style="margin:0 0 8px">Hand-made list.</p>';
}
function permText() { return !dbReady ? "Loading…" : !prompts.length ? "The question library couldn't be loaded." : `${prompts.length} questions in ${topicsIdx.length} topic${topicsIdx.length === 1 ? "" : "s"}, ${topicList().length} playable${buildLog && buildLog.built ? ". Updated " + esc(new Date(buildLog.built).toLocaleDateString()) : ""}`; }
function renderLab() {
  $("#labPerm").textContent = permText();
  const tsel = $("#pTopic"), opts = '<option value="">All topics</option>' + topicsIdx.map((t) => `<option value="${esc(t.name)}">${esc(t.name)} (${t.questions})</option>`).join("");
  if (tsel.dataset.v !== opts) { tsel.innerHTML = opts; tsel.dataset.v = opts; tsel.value = labTopic; }
  const q = norm($("#pSearch").value); const list = prompts.filter((p) => (!labTopic || topicOf(p) === labTopic) && (!q || norm(p.text).includes(q))).slice(0, 300);
  $("#pList").innerHTML = list.length ? list.map((p) => `<button data-p="${esc(p.id)}" aria-current="${p.id === sel}">${esc(p.text)}<small>${esc(topicOf(p))} · ${p.n} answers</small></button>`).join("") : `<p class="note">${dbReady ? "No matching questions." : "Loading…"}</p>`;
  const P = sel && qcache.get(sel); $("#addAns").classList.toggle("hide", !P || !online);
  const hs = P ? P.id : "none"; if (hs !== headSig) { headSig = hs; $("#pHead").innerHTML = !P ? `<p class="note">${sel ? "Loading…" : "Pick a question to see its answers."}</p>` : `<h3>${esc(P.text)}</h3>${srcLine(P)}`; }
  if (P) {
    const st = stats[P.id]?.counts || {}, TM = tiersOf(P, stats[P.id]);
    const A = (P.answers || []).map((a, i) => ({ ...a, c: st[key(a.name)] || 0, t: TM.get(P.answers[i]) })).sort((a, b) => a.t - b.t || b.c - a.c);
    $("#ansT").innerHTML = `<table class="stack"><thead><tr><th>Answer</th><th>Tier</th><th style="text-align:right">Picks</th><th>Worth</th></tr></thead><tbody>${A.map((a) => `<tr><td><b>${esc(a.name)}</b>${/^Q\d+$/.test(a.qid || "") ? ` <a class="note" href="https://www.wikidata.org/wiki/${a.qid}" target="_blank" rel="noopener">wd</a>` : ""}${(a.aliases || []).length ? `<br><small class="note">${esc(a.aliases.join(", "))}</small>` : ""}</td><td><span class="chip ${RT[a.t].c}">${RT[a.t].n}</span></td><td class="n">${a.c}</td><td class="n">${RT[a.t].p}</td></tr>`).join("")}</tbody></table>`;
  } else $("#ansT").innerHTML = "";
  $("#queue").innerHTML = sugg.length ? sugg.map((s) => `<div class="q"><small class="note">${s.kind === "prompt" ? "New question" : esc(s.ptext || "")}${s.src === "player" ? " · player appeal" : ""}</small><div><b>${esc(s.text)}</b>${s.kind === "prompt" && s.answers ? `<br><small>${esc(s.answers)}</small>` : ""}</div></div>`).join("") + '<p class="note">Tell Claude which ones to add to content/topics.json.</p>' : '<p class="note">Nothing waiting.</p>';
}
function renderBuilds() {
  const sm = smallTopics(), bad = (buildLog?.entries || []).filter((e) => e.status === "failed" || e.status === "skipped");
  $("#buildCard").classList.toggle("hide", !sm.length && !bad.length);
  $("#builds").innerHTML = (sm.length ? `<p class="note" style="margin-top:0"><b>Hidden from the lobby</b> (fewer than ${MIN_Q} questions with ${MIN_A}+ answers): ${sm.map(([n, c]) => esc(n) + " (" + c + ")").join(", ")}</p>` : "") +
    (bad.length ? `<details><summary>${bad.filter((e) => e.status === "failed").length} failed · ${bad.filter((e) => e.status === "skipped").length} skipped</summary>${bad.slice(0, 400).map((e) => `<div class="q"><b>${esc(e.topic)}</b> · ${esc(e.status)}<br><small>${esc(e.id)}: ${esc(e.msg || "")}</small></div>`).join("")}</details>` : "");
}
async function addSuggestion(row) {
  try { const r = await fetch("/api/suggestions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(row) }); if (!r.ok) throw new Error(); loadSugg(); return true; } catch { toast("Couldn't send that, try again"); return false; }
}
$("#pSearch").oninput = renderLab; $("#pTopic").onchange = (e) => { labTopic = e.target.value; renderLab(); };
$("#labView").addEventListener("click", async (e) => { const b = e.target.closest("button[data-p]"); if (!b) return; sel = b.dataset.p; renderLab();
  try { await Promise.all([loadQ(sel), loadStats([sel])]); } catch { /* shown as loading */ } renderLab(); if (innerWidth < 760) $("#pDetail").scrollIntoView({ behavior: "smooth" }); });
$("#addAns").onsubmit = (e) => { e.preventDefault(); const P = qcache.get(sel); const n = $("#aaName").value.trim(); if (!P || !n) return;
  const ali = $("#aaAli").value.split(",").map((x) => x.trim()).filter(Boolean);
  addSuggestion({ kind: "answer", pid: P.id, ptext: P.text, text: n + (ali.length ? " (" + ali.join(", ") + ")" : ""), src: "lab" }).then((ok) => ok && toast("Suggested. Thanks!"));
  $("#aaName").value = ""; $("#aaAli").value = ""; };
$("#newP").onsubmit = (e) => { e.preventDefault(); const t = $("#npText").value.trim(), ans = $("#npAns").value.trim(); if (!t) return;
  addSuggestion({ kind: "prompt", text: t, answers: ans, src: "lab" }).then((ok) => ok && toast("Suggested. Thanks!"));
  $("#npText").value = ""; $("#npAns").value = ""; };

/* ---------- tabs and links ---------- */
function show(v) {
  view = v;
  document.querySelector("main").classList.toggle("wide", v === "lab");
  $("#play").classList.toggle("hide", v !== "play"); $("#labView").classList.toggle("hide", v !== "lab"); $("#makeView").classList.toggle("hide", v !== "make");
  $("#tabPlay").setAttribute("aria-pressed", v !== "lab"); $("#tabLab").setAttribute("aria-pressed", v === "lab");
  if (v === "lab") renderLab();
  if (v === "make") makeView();
  if (v === "play") { sig = ""; render(); }
}
async function route() {
  const h = location.hash;
  if (h === "#lab") show("lab");
  else if (h === "#make") show("make");
  else {
    const pm = h.match(/^#pack=([a-z0-9]{6})$/i);
    if (pm) { try { homePack = await loadPack(pm[1].toLowerCase()); } catch (e) { toast(e.message); homePack = null; } }
    show("play");
  }
}
window.addEventListener("hashchange", route);
$("#tabPlay").onclick = () => { location.hash = "#play"; }; $("#tabLab").onclick = () => { location.hash = "#lab"; }; $("#helpB").onclick = () => $("#help").showModal();
const sndB = $("#sndB"); const setSnd = () => { sndB.setAttribute("aria-pressed", SND.on); sndB.setAttribute("aria-label", SND.on ? "Sound on" : "Sound off"); }; setSnd();
sndB.onclick = () => { SND.on = !SND.on; LS.set("ebk-sound", SND.on ? "1" : "0"); setSnd(); if (SND.on) SND.play(1); };

/* ---------- boot ---------- */
async function loadIndex() { const r = await fetch("/data/index.json", { cache: "no-cache" }); if (!r.ok) throw new Error("index " + r.status); const d = await r.json(); topicsIdx = d.topics || []; prompts = (d.questions || []).slice(); dbReady = true; }
async function loadSugg() { try { const r = await fetch("/api/suggestions"); if (r.ok) sugg = await r.json(); } catch { /* optional */ } if (view === "lab") renderLab(); }
async function loadLog() { try { const r = await fetch("/data/build-log.json", { cache: "no-cache" }); if (r.ok) buildLog = await r.json(); } catch { /* optional */ } renderBuilds(); if (view === "lab") renderLab(); }
(async () => {
  route();
  try { await loadIndex(); } catch { dbReady = true; }
  try { const r = await fetch("/api/whoami"); online = r.ok; } catch { online = false; }
  try { const r = await fetch("/api/daily"); if (r.ok) dailyInfo = await r.json(); } catch { /* optional */ }
  render(); loadLog(); loadSugg();
  const l = lastGame(); if (l && l.mode === "party" && !C && /[?&]rejoin=1/.test(location.search)) enter(l.code, { cid: l.cid });
})();
window.__ebk = { get S() { return S; }, get C() { return C; } }; // for tests
