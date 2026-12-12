// Ranked seasons: a new month moves the rating halfway back to 1000 and keeps a badge of last season's tier.
import { DatabaseSync } from "node:sqlite";
const ROOT = new URL("../..", import.meta.url).pathname;
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const mod = await import(ROOT + "dev/.build/worker.mjs?t=" + Date.now());
const db = new DatabaseSync(":memory:");
const sql = { exec(q, ...a) { const ps = q.split(";").map((x) => x.trim()).filter(Boolean); if (ps.length > 1) { ps.forEach((p) => db.exec(p)); return { toArray: () => [] }; } const s = db.prepare(q); if (/^\s*select/i.test(q)) { const r = s.all(...a); return { toArray: () => r }; } s.run(...a); return { toArray: () => [] }; } };
const S = new mod.Store({ storage: { sql }, blockConcurrencyWhile: (f) => f() }, {});
let fails = 0; const ok = (c, m) => { console.log((c ? "ok " : "FAIL ") + m); if (!c) fails++; };
S.rkInit();
db.prepare("INSERT INTO ratings(pid,nick,r,g,w,ts,streak,best,season,sg,sw,badges) VALUES('p1','Old',1400,30,20,0,3,5,'2026-11',30,20,'{}')").run();
const me = S.rkMe("p1");
ok(me.r === 1200 && me.sg === 0 && me.g === 30, `soft reset: 1400 -> ${me.r}, season record cleared, all-time kept`);
ok(me.badges["2026-11"] === 3, "last season's best tier kept as a badge (Ball Knower)");
ok(S.rkTop().length === 0, "leaderboard shows only this season's players");
console.log(fails ? fails + " failed" : "all passed"); process.exit(fails ? 1 : 0);
