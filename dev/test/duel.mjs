// Duel (1v1): a friendly duel over WebSockets, then a ranked match through the matchmaking queue.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const WebSocket = require((process.env.NODE_TOOLS || "/opt/npm-tools/node_modules") + "/ws");
const BASE = process.env.BASE || "ws://localhost:8787", HTTP = BASE.replace(/^ws/, "http");
const DATA = new URL("../../public/data/q/", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log(c ? "ok  " : "FAIL", m); if (!c) fails++; };
function client(code, cid, nick, q = "") {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${BASE}/api/room/${code}?cid=${cid}${q}`);
    const c = { ws, cid, st: null, msgs: [], send: (m) => ws.send(JSON.stringify(m)), wait: async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (c.st && f(c.st)) return c.st; await sleep(30); } throw new Error("timeout " + f); } };
    ws.on("message", (d) => { const m = JSON.parse(d); c.msgs.push(m); if (m.t === "state") c.st = m; });
    ws.on("open", () => { c.send({ t: "hello", nick }); res(c); }); ws.on("error", rej);
    ws.on("unexpected-response", (_, r) => rej(new Error("http " + r.statusCode)));
  });
}
const post = (p, b) => fetch(HTTP + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
const rid = () => Math.random().toString(36).slice(2, 13).padEnd(11, "x");
const answersOf = (q) => JSON.parse(fs.readFileSync(DATA + q + ".json", "utf8")).answers;

// Friendly duel
{
  const code = "d" + rid();
  const a = await client(code, "duelaaaa0001", "Ann", "&create=1&mode=duel&code=" + code);
  await a.wait((s) => s.g.ph === "lobby");
  ok(a.st.mode === "duel" && !a.st.g.duel, "friendly duel waits for a second player");
  const b = await client(code, "duelbbbb0001", "Bob");
  let third = null; try { await client(code, "duelcccc0001", "Cat"); } catch (e) { third = e.message; }
  ok(third === "http 403", "a third player can't join a duel");
  await a.wait((s) => s.g.ph === "duel", 10000);
  const d = a.st.g.duel, by = { [a.cid]: a, [b.cid]: b };
  ok(d.order.length === 2 && d.rally === 1 && d.score[a.cid] === 0, "duel starts with rally 1 when both are here");
  const A = answersOf(a.st.g.q), first = by[d.turn], other = by[d.order.find((x) => x !== d.turn)];
  other.send({ t: "guess", text: A[0].name });
  await sleep(300);
  ok(a.st.g.duel.used.length === 0, "only the player whose turn it is can answer");
  first.send({ t: "guess", text: "zzqx not an answer" });
  await sleep(300);
  ok(first.msgs.some((m) => m.t === "nope"), "a wrong answer is refused and the turn stays");
  first.send({ t: "guess", text: A[0].name });
  await a.wait((s) => s.g.duel.used.length === 1);
  const last = a.st.g.duel.last;
  ok(a.st.g.duel.turn === other.cid && [12, 11, 9, 7, 6].includes(last.tt), `turn passes; next turn ${last.tt}s for a ${["Casual", "Fan", "Die-hard", "Ball Knower", "Elite"][last.tier]} answer`);
  other.send({ t: "guess", text: A[0].name });
  await sleep(300);
  ok(other.msgs.some((m) => m.t === "nope" && m.why === "used"), "an answer already said doesn't count");
  // let the other player run out of time
  await a.wait((s) => s.g.ph === "rally", 20000);
  ok(a.st.g.duel.out.id === other.cid && a.st.g.duel.score[first.cid] === 1, "running out of time loses the rally");
  await a.wait((s) => s.g.ph === "duel" && s.g.duel.rally === 2, 8000);
  ok(a.st.g.duel.turn !== d.turn, "first turn alternates each rally");
  // first player leaves: friendly duel just ends
  first.send({ t: "leave" });
  await other.wait((s) => s.g.ph === "final");
  ok(other.st.g.duel.winner === other.cid && other.st.g.duel.why === "left", "leaving mid-duel loses it");
  a.ws.close(); b.ws.close();
}

// Ranked: two players in the queue get matched into the same room; the match result moves ratings.
{
  const p1 = "rank" + rid().slice(0, 8), p2 = "rank" + rid().slice(0, 8);
  const r1 = await post("/api/ranked/queue", { pid: p1, nick: "Rae" });
  ok(r1.wait && !r1.code, "first in the queue waits");
  const r2 = await post("/api/ranked/queue", { pid: p2, nick: "Sam" });
  ok(!!r2.code && r2.opp === "Rae", "second in the queue is matched with the first");
  const r1b = await post("/api/ranked/queue", { pid: p1, nick: "Rae" });
  ok(r1b.code === r2.code && r1b.opp === "Sam", "the first player gets the same room on their next poll");
  let stranger = null; try { await client(r2.code, "strangerx001", "X"); } catch (e) { stranger = e.message; }
  ok(stranger === "http 403", "only the two matched players can enter a ranked duel");
  const a = await client(r2.code, p1, "Rae"), b = await client(r2.code, p2, "Sam");
  await a.wait((s) => s.g.ph === "duel", 10000);
  ok(a.st.g.ranked === true && a.st.g.rk && a.st.g.rk[p1] === 1000 && a.st.g.rk[p2] === 1000, "the duel is ranked and shows both ratings");
  const loser = a.st.g.duel.turn === p1 ? a : b, winner = loser === a ? b : a;
  loser.send({ t: "leave" });
  await winner.wait((s) => s.g.ph === "final" && s.g.duel.delta, 8000);
  const dl = winner.st.g.duel.delta;
  ok(dl[winner.cid].d > 0 && dl[loser.cid].d < 0 && dl[winner.cid].r === 1000 + dl[winner.cid].d, `ratings move: winner +${dl[winner.cid].d}, loser ${dl[loser.cid].d}`);
  const me = await fetch(HTTP + "/api/ranked/me?pid=" + winner.cid).then((r) => r.json());
  ok(me.g === 1 && me.w === 1 && me.sg === 1 && me.streak === 1 && me.rank >= 1 && /^\d{4}-\d{2}$/.test(me.season), "the winner's record, season and streak are saved");
  const top = await fetch(HTTP + "/api/ranked/top").then((r) => r.json());
  ok(top.some((x) => x.nick === (winner === a ? "Rae" : "Sam")), "the leaderboard lists them");
  a.ws.close(); b.ws.close();
}
// Bot match: answers on its own turns; counts half; win streak tracked
{
  const pid = "botp" + rid().slice(0, 8);
  const r = await post("/api/ranked/bot", { pid, nick: "Lee" });
  ok(/^d[a-z0-9]{11}$/.test(r.code || ""), "a bot game is set up on request");
  const a = await client(r.code, pid, "Lee");
  await a.wait((s) => s.g.ph === "duel", 10000);
  ok(a.st.g.bot && a.st.players.some((p) => p.id === "bot" && /Bot$/.test(p.nick)) && a.st.g.rk[pid] === 1000, "the bot joins, named for your level, ratings shown");
  // play until the bot has answered at least once (or a rally ends), answering on our turns
  const A = answersOf(a.st.g.q); let i = 0, botAnswered = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 40000 && !botAnswered) {
    const d = a.st.g.duel;
    if (a.st.g.ph === "duel" && d.turn === pid && d.used.length === i * 2 - (d.first === "bot" ? -1 : 0)) {}
    if (a.st.g.ph === "duel" && d.turn === pid) { const used = new Set(d.used.map((u) => u[1])); const x = A.find((y) => !used.has(y.name)); a.send({ t: "guess", text: x.name }); await sleep(400); }
    botAnswered = a.st.g.duel.used.some((u) => u[3] === "bot");
    await sleep(200);
  }
  ok(botAnswered, "the bot answers on its turn");
  a.send({ t: "leave" });
  await a.wait((s) => s.g.ph === "final" && s.g.duel.delta, 8000).catch(() => null);
  const dl = a.st.g.duel.delta && a.st.g.duel.delta[pid];
  ok(dl && dl.d < 0 && dl.d >= -10, `losing to a bot counts half (${dl && dl.d})`);
  a.ws.close();
}
// Ranked no-show is cancelled with no rating change (30 s)
{
  const p1 = "show" + rid().slice(0, 8), p2 = "show" + rid().slice(0, 8);
  await post("/api/ranked/queue", { pid: p1, nick: "Ivy" });
  const r = await post("/api/ranked/queue", { pid: p2, nick: "Jon" });
  const a = await client(r.code, p2, "Jon");
  await a.wait((s) => s.g.ph === "cancelled", 40000);
  const me = await fetch(HTTP + "/api/ranked/me?pid=" + p2).then((x) => x.json());
  ok(me.g === 0, "an opponent who never shows: match cancelled, nothing counts");
  a.ws.close();
}
console.log(fails ? fails + " failed" : "all passed"); process.exit(fails ? 1 : 0);
