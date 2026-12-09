// Hot potato over WebSockets: turns, used answers, life bar, booms and the winner.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const WebSocket = require((process.env.NODE_TOOLS || "/opt/npm-tools/node_modules") + "/ws");
const BASE = process.env.BASE || "ws://localhost:8787", HTTP = BASE.replace(/^ws/, "http");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log(c ? "ok  " : "FAIL", m); if (!c) fails++; };
function client(code, cid, nick, q = "") {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${BASE}/api/room/${code}?cid=${cid}${q}`);
    const c = { ws, cid, st: null, msgs: [], send: (m) => ws.send(JSON.stringify(m)), wait: async (f, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (c.st && f(c.st)) return c.st; await sleep(30); } throw new Error("timeout " + f); } };
    ws.on("message", (d) => { const m = JSON.parse(d); c.msgs.push(m); if (m.t === "state") c.st = m; });
    ws.on("open", () => { c.send({ t: "hello", nick }); res(c); }); ws.on("error", rej);
  });
}
// Solo: plays alone until out of lives (8s turns, so three misses ≈ 40s).
{
  const code = "s" + Math.random().toString(36).slice(2, 13).padEnd(11, "x");
  const s1 = await client(code, "potatosolo01", "Sol", "&create=1&mode=solo&code=" + code);
  s1.send({ t: "set", game: "potato", tt: 8 });
  await s1.wait((s) => s.g.game === "potato");
  s1.send({ t: "start", ids: ["desserts", "cheeses", "breads"] });
  await s1.wait((s) => s.g.ph === "pot");
  ok(s1.st.g.pot.turn === s1.cid, "solo hot potato starts on your turn");
  await s1.wait((s) => s.g.ph === "final", 60000);
  ok(s1.st.g.pot.lives[s1.cid] === 0 && s1.st.g.pot.qn === 3, "solo ends when your lives run out");
  s1.ws.close();
}
const room = "pqrs".split("").sort(() => Math.random() - 0.5).join("");
const a = await client(room, "potatohost01", "Ann", "&create=1&mode=party&code=" + room.toUpperCase());
const b = await client(room, "potatoguest1", "Ben");
await a.wait((s) => s.players.length === 2);
a.send({ t: "set", game: "potato", tt: 8 });
await a.wait((s) => s.g.game === "potato");
a.send({ t: "start", ids: ["desserts", "cheeses", "breads"] });
await a.wait((s) => s.g.ph === "pot");
const P = await (await fetch(HTTP + "/data/q/" + a.st.g.q + ".json")).json();
const names = P.answers.slice().sort((x, y) => (x.r ?? .5) - (y.r ?? .5)).map((x) => x.name);
const by = (id) => (id === a.cid ? a : b), other = (id) => (id === a.cid ? b : a);
let p = a.st.g.pot;
ok(p.lives[a.cid] === 3 && p.lives[b.cid] === 3, "everyone starts with 3 lives");
other(p.turn).send({ t: "guess", text: names[0] }); await sleep(200);
ok(a.st.g.pot.used.length === 0, "only the player whose turn it is can answer");
const first = p.turn;
by(first).send({ t: "guess", text: "definitely not a thing" }); await sleep(200);
ok(by(first).msgs.some((m) => m.t === "nope" && m.why === "not"), "wrong answer is rejected, turn stays");
by(first).send({ t: "guess", text: names[0] });
await a.wait((s) => s.g.pot.used.length === 1);
ok(a.st.g.pot.turn !== first, "turn passes after a good answer");
const second = a.st.g.pot.turn;
by(second).send({ t: "guess", text: names[0] }); await sleep(200);
ok(by(second).msgs.some((m) => m.t === "nope" && m.why === "used"), "an answer can't be used twice");
// fill a bar: rare answers from the end of the list
let turnId = second, gained = false;
for (let i = names.length - 1; i > names.length - 12 && !gained; i--) {
  by(turnId).send({ t: "guess", text: names[i] });
  await a.wait((s) => s.g.pot.used.some((u) => u[1] === names[i]) || false, 3000).catch(() => {});
  if (a.st.g.pot.last?.life) gained = true;
  turnId = a.st.g.pot.turn;
}
ok(gained, "a full bar gives an extra life: " + JSON.stringify([a.st.g.pot.lives, a.st.g.pot.bar, a.st.g.pot.used.map((u) => u[1] + ":" + u[2])]));
// let the clock run out
const loser = a.st.g.pot.turn, before = a.st.g.pot.lives[loser];
console.log("waiting for the fuse…");
await a.wait((s) => s.g.ph === "boom", 12000);
ok(a.st.g.pot.lives[loser] === before - 1, "the player whose turn ran out loses a life");
ok(a.st.g.pot.boom.left.length > 0, "booms show answers still out there");
await a.wait((s) => s.g.ph === "pot" && s.g.pot.qn === 2, 6000);
ok(a.st.g.pot.turn === loser && a.st.g.pot.used.length === 0, "new question starts with the loser");
// run the loser out of lives
console.log("running out the clock…");
await a.wait((s) => s.g.ph === "final", 120000);
ok(a.st.g.pot.winner === other(loser).cid, "last player standing wins");
console.log(fails ? fails + " FAILED" : "all passed"); process.exit(fails ? 1 : 0);
