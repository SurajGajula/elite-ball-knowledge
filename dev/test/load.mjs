// Load test: many rooms with several players each play a short game at once.
// node dev/test/load.mjs [rooms] [players]   (BASE=ws://host to point it elsewhere)
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const WebSocket = require((process.env.NODE_TOOLS || "/opt/npm-tools/node_modules") + "/ws");
const BASE = process.env.BASE || "ws://localhost:8787", HTTP = BASE.replace(/^ws/, "http");
const ROOMS = +(process.argv[2] || 50), PLAYERS = +(process.argv[3] || 4), ROUNDS = 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rid = () => Math.random().toString(36).slice(2, 14).padEnd(12, "0");
const idx = await (await fetch(HTTP + "/data/index.json")).json();
const pool = idx.questions.filter((q) => q.n >= 40).map((q) => q.id);
const files = new Map();
async function answersFor(id) { if (!files.has(id)) files.set(id, (await (await fetch(HTTP + "/data/q/" + id + ".json")).json()).answers.map((a) => a.name)); return files.get(id); }
function player(code, create) {
  return new Promise((res, rej) => {
    const cid = rid(), ws = new WebSocket(`${BASE}/api/room/${code}?cid=${cid}${create ? "&create=1&mode=party&code=" + code.toUpperCase() : ""}`);
    const p = { cid, ws, st: null, lat: [], send: (m) => ws.send(JSON.stringify(m)) };
    ws.on("message", (d) => { const m = JSON.parse(d); if (m.t === "state") { p.st = m; if (p.t0) { p.lat.push(Date.now() - p.t0); p.t0 = 0; } } });
    ws.on("open", () => { p.send({ t: "hello", nick: "bot" }); res(p); });
    ws.on("error", rej);
  });
}
const waitFor = async (p, f, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { if (p.st && f(p.st)) return; await sleep(25); } throw new Error("timeout"); };
const t0 = Date.now(); let done = 0, failed = 0; const lats = [];
await Promise.all(Array.from({ length: ROOMS }, async (_, r) => {
  try {
    const code = Array.from({ length: 4 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 26)]).join("") ;
    const host = await player(code, true), ps = [host];
    for (let i = 1; i < PLAYERS; i++) ps.push(await player(code));
    await waitFor(host, (s) => s.players.length === PLAYERS);
    const ids = Array.from({ length: ROUNDS }, () => pool[Math.floor(Math.random() * pool.length)]);
    host.send({ t: "set", R: ROUNDS, T: 20 }); host.send({ t: "start", ids });
    for (let k = 1; k <= ROUNDS; k++) {
      await Promise.all(ps.map((p) => waitFor(p, (s) => s.g.ph === "answer" && s.g.r === k)));
      const A = await answersFor(host.st.g.q);
      for (const p of ps) {
        const l = []; for (let j = 0; j < 8; j++) { l.push(A[Math.floor(Math.random() * A.length)]); p.t0 = Date.now(); p.send({ t: "ans", r: k, l: l.slice(), lock: false }); await sleep(40 + Math.random() * 60); }
        p.send({ t: "ans", r: k, l, lock: true });
      }
      await Promise.all(ps.map((p) => waitFor(p, (s) => s.g.ph === "reveal" && s.g.r === k)));
      if (k < ROUNDS) host.send({ t: "next" });
    }
    host.send({ t: "next" }); await waitFor(host, (s) => s.g.ph === "final");
    ps.forEach((p) => { lats.push(...p.lat); p.ws.close(); });
    done++;
  } catch (e) { failed++; console.log("room failed:", e.message); }
}));
lats.sort((a, b) => a - b);
const pc = (q) => lats[Math.floor(lats.length * q)] || 0;
console.log(`${done}/${ROOMS} rooms finished (${ROOMS * PLAYERS} players) in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${failed} failed`);
console.log(`answer -> update latency: median ${pc(0.5)}ms, p95 ${pc(0.95)}ms, max ${lats[lats.length - 1] || 0}ms over ${lats.length} updates`);
process.exit(failed ? 1 : 0);
