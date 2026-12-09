// Library storage: upload, index rebuild, removal rules (Store methods, without the GitHub sign-in).
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
const ROOT = new URL("../..", import.meta.url).pathname;
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const mod = await import(ROOT + "dev/.build/worker.mjs?t=" + Date.now());
const db = new DatabaseSync(":memory:");
const sql = { exec(q, ...a) { const ps = q.split(";").map((x) => x.trim()).filter(Boolean); if (ps.length > 1) { ps.forEach((p) => db.exec(p)); return { toArray: () => [] }; } const s = db.prepare(q); if (/^\s*select/i.test(q)) { const r = s.all(...a); return { toArray: () => r }; } s.run(...a); return { toArray: () => [] }; } };
const S = new mod.Store({ storage: { sql }, blockConcurrencyWhile: (f) => f() }, {});
let fails = 0; const ok = (c, m) => { console.log((c ? "ok " : "FAIL ") + m); if (!c) fails++; };
const q = (id, topicId, n = 25) => ({ path: "q/" + id, h: id + n, body: JSON.stringify({ id, text: "Name " + id, topic: topicId, topicId, answers: Array.from({ length: n }, (_, i) => ({ name: "a" + i })), meta: { id, text: "Name " + id, topic: topicId, topicId, n } }) });
const topics = [{ id: "t1", name: "T1" }, { id: "t2", name: "T2" }];
const t0 = Date.now();
ok(S.libPut(JSON.stringify({ files: [q("a", "t1"), q("b", "t1"), q("c", "t2", 5), { path: "../x", body: "{}" }] })).n === 3, "uploads valid files only");
let r = S.libCommit(JSON.stringify({ index: { topics, minAnswers: 20, minQuestions: 2, questions: [{ id: "a" }, { id: "b" }, { id: "c" }] }, log: { x: 1 }, started: t0 }));
ok(r.questions === 3 && r.playable === 1, "index rebuilt from stored questions (t1 playable, t2 not)");
const idx = JSON.parse(S.libGet("index"));
ok(idx.topics.find((t) => t.id === "t1").questions === 2 && idx.questions.length === 3, "index topic counts");
ok(JSON.parse(S.libGet("q/a")).id === "a" && S.libList()["q/a"] === "a25", "file and hash stored");
// a build that started earlier doesn't remove what another build uploaded after it started
await new Promise((ok) => setTimeout(ok, 5));
r = S.libCommit(JSON.stringify({ index: { topics, questions: [{ id: "a" }] }, started: t0 - 1000 }));
ok(r.dropped === 0, "keeps files uploaded after this build started");
r = S.libCommit(JSON.stringify({ index: { topics, questions: [{ id: "a" }] }, started: Date.now() + 1 }));
ok(r.dropped === 2 && !S.libGet("q/b") && r.questions === 1, "removes files the build dropped");
console.log(fails ? fails + " failed" : "all passed"); process.exit(fails ? 1 : 0);
