// End-to-end check of the room engine over real WebSockets against the dev server.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const WebSocket = require((process.env.NODE_TOOLS || "/opt/npm-tools/node_modules") + "/ws");
const BASE = process.env.BASE || "ws://localhost:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.log("FAIL", m); } else console.log("ok  ", m); };
function client(code, cid, nick, q = "") {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${BASE}/api/room/${code}?cid=${cid}${q}`);
    const c = { ws, cid, st: null, msgs: [], send: (m) => ws.send(JSON.stringify(m)), wait: async (f, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (c.st && f(c.st)) return c.st; await sleep(30); } throw new Error("timeout waiting: " + f); } };
    ws.on("message", (d) => { const m = JSON.parse(d); c.msgs.push(m); if (m.t === "state") c.st = m; });
    ws.on("open", () => { c.send({ t: "hello", nick }); res(c); });
    ws.on("error", rej);
    ws.on("unexpected-response", (_, r) => rej(new Error("status " + r.statusCode)));
  });
}
const code = "t" + "est".slice(0, 3); // 4 letters
const room = "abcd".split("").sort(() => Math.random() - 0.5).join("");
try { await client(room, "nobodyhere01", "x"); ok(false, "joining a missing room is refused"); } catch (e) { ok(/404/.test(e.message), "joining a missing room is refused"); }
const h = await client(room, "hostcid00001", "Hana", "&create=1&mode=party&code=" + room.toUpperCase());
await h.wait((s) => s.players.length === 1);
ok(h.st.players[0].host, "creator is host");
const a = await client(room, "playera00001", "Ari");
const b = await client(room, "playerb00001", "Bo");
await h.wait((s) => s.players.length === 3);
ok(true, "three players joined");
b.send({ t: "start", ids: ["desserts"] });
await sleep(200);
ok(h.st.g.ph === "lobby", "non-host can't start");
h.send({ t: "set", R: 2, T: 20, tp: ["Food"] });
await h.wait((s) => s.g.T === 20);
h.send({ t: "start", ids: ["desserts", "cheeses"] });
await a.wait((s) => s.g.ph === "answer" && s.g.r === 1);
ok(a.msgs.some((m) => m.t === "round" && m.id === "desserts"), "round message sent");
ok(a.st.g.end > Date.now(), "deadline set");
h.send({ t: "ans", r: 1, l: ["ice cream", "tiramisu", "cheesecake", "notadessert"], lock: true });
a.send({ t: "ans", r: 1, l: ["ice cream", "baklava", "sopaipilla"], lock: true });
await sleep(150);
ok(!JSON.stringify(b.st).includes("baklava"), "other players' answers hidden during the round");
// Bo disconnects; the round should close because everyone still here is done.
b.ws.close();
await h.wait((s) => s.g.ph === "reveal");
const res = h.st.g.res, hr = res.find((r) => r.id === "hostcid00001"), ar = res.find((r) => r.id === "playera00001");
ok(hr && ar, "results for both answering players");
const ice = hr.it.find((x) => x[0] === "ice cream");
ok(ice && /s2/.test(ice[3]) && ice[2] === 5, "shared answer is jinxed and halved (10 -> 5): " + JSON.stringify(ice));
ok(hr.it.find((x) => x[0] === "notadessert")[3] === "x", "non-answer scores nothing");
ok(h.st.g.best.length === 3, "best picks");
ok(h.st.g.miss && h.st.g.miss.top.length > 0, "missed answers listed: " + JSON.stringify(h.st.g.miss));
ok(h.st.players.find((p) => p.id === "hostcid00001").score === hr.pts, "score recorded");
// Bo rejoins with the same id and keeps the seat.
const b2 = await client(room, "playerb00001", "Bo");
await b2.wait((s) => s.players.find((p) => p.id === "playerb00001").on);
ok(b2.st.players.length === 3, "rejoin keeps the seat");
// Host drops: role passes on after the grace period (shortened check: just verify it's still host first).
h.ws.close();
await sleep(300);
ok(a.st.players.find((p) => p.id === "hostcid00001").host, "host keeps the role briefly after dropping");
console.log("waiting for host hand-off…");
await a.wait((s) => s.players.find((p) => p.id === "playera00001").host, 25000);
ok(true, "host role passed to the next player");
a.send({ t: "next" });
await a.wait((s) => s.g.ph === "answer" && s.g.r === 2);
ok(true, "new host started round 2");
// Timer: nobody locks; wait for the alarm (T=20s).
console.log("waiting for the round timer…");
await a.wait((s) => s.g.ph === "reveal", 25000);
ok(true, "round closed by the timer");
a.send({ t: "next" });
await a.wait((s) => s.g.ph === "final");
ok(true, "final scores");
// Solo + daily
const d = await client("s" + Math.random().toString(36).slice(2, 13).padEnd(11, "x"), "dailyplayer1", "Dee", "&create=1&mode=daily");
await d.wait((s) => s.g.ph === "answer", 6000);
ok(d.st.g.daily && d.st.g.T === 60, "daily room starts by itself with 60s");
d.send({ t: "ans", r: 1, l: ["x"], lock: true });
await d.wait((s) => s.g.ph === "reveal");
ok(d.st.g.daily.players >= 1, "daily score recorded: " + JSON.stringify(d.st.g.daily));
// Pack game
const pk = await (await fetch(BASE.replace("ws", "http") + "/api/packs", { method: "POST", body: JSON.stringify({ name: "Bio", questions: [{ text: "Name an organelle", answers: "nucleus\nmitochondria|mitochondrion\nribosome\ngolgi apparatus|golgi\nlysosome\nvacuole" }] }) })).json();
const sp = await client("s" + Math.random().toString(36).slice(2, 13).padEnd(11, "x"), "packplayer01", "Pia", "&create=1&mode=solo");
await sp.wait((s) => s.players.length === 1);
sp.send({ t: "start", ids: ["pk-" + pk.id + "-0"] });
await sp.wait((s) => s.g.ph === "answer");
ok(sp.msgs.some((m) => m.t === "round" && m.qp && m.qp.answers.length === 6), "pack question delivered with its answers");
sp.send({ t: "ans", r: 1, l: ["mitochondrion", "golgi"], lock: true });
await sp.wait((s) => s.g.ph === "reveal");
ok(sp.st.g.res[0].it.filter((x) => x[2] > 0).length === 2, "pack answers score (aliases work)");
console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
