// Shared server helpers: pick counts (one Store shard per question), the daily question, custom packs,
// and reading question files. Used by the Worker routes and by game rooms.

const QID = /^[a-z0-9-]{1,48}$/;
export const shard = (env, pid) => env.STORE.get(env.STORE.idFromName("q:" + pid));
export const mainStore = (env) => env.STORE.get(env.STORE.idFromName("main"));
const dailyStore = (env) => env.STORE.get(env.STORE.idFromName("daily"));
const packStore = (env) => env.STORE.get(env.STORE.idFromName("packs"));

// Pick counts for a few questions, read from their shards in parallel.
export async function getStats(env, ids) {
  const out = {};
  await Promise.all(ids.filter((id) => QID.test(id) && !id.startsWith("pk-")).map(async (id) => {
    try { const r = await shard(env, id).statsFor(id); if (r) out[id] = r; } catch { /* stats are optional */ }
  }));
  return out;
}
export async function bumpStats(env, pid, keys) {
  if (!QID.test(pid) || pid.startsWith("pk-") || !keys.length) return;
  for (let i = 0; i < keys.length; i += 50) await shard(env, pid).bumpShard(pid, keys.slice(i, i + 50));
}

// Static files (question library) from the Worker's assets.
// The question library (index.json, q/<id>.json, build-log.json) lives in a Store instance, uploaded by the
// GitHub build. Files still in the static assets are the fallback while the library fills.
export const rankedStore = (env) => env.STORE.get(env.STORE.idFromName("ranked"));
export const rankedResult = (env, code, win, lose) => rankedStore(env).rkResult(code, win, lose);
// Duel questions: hand-picked ("extra") questions with plenty of answers, five topics apart, so a rally can
// run long and neither player gets a niche topic.
export async function duelQuestions(env, origin, n = 5) {
  const idx = await asset(env, "/data/index.json", origin);
  if (!idx) throw new Error("question library unavailable");
  const playable = new Set((idx.topics || []).filter((t) => t.playable).map((t) => t.id));
  const pool = (idx.questions || []).filter((q) => playable.has(q.topicId) && q.origin === "extra" && q.n >= 60 && !/^yc-/.test(q.id));
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const out = [], seen = new Set();
  for (const q of pool) { if (seen.has(q.topicId)) continue; seen.add(q.topicId); out.push(q.id); if (out.length >= n) break; }
  return out;
}
export const libStore = (env) => env.STORE.get(env.STORE.idFromName("lib"));
export async function libFile(env, p) {
  const m = /^\/data\/(index|build-log|q\/[a-z0-9-]{1,60})\.json$/.exec(p);
  if (!m) return null;
  try { return await libStore(env).libGet(m[1]); } catch { return null; }
}
export async function asset(env, path, origin) {
  const lib = await libFile(env, path);
  if (lib) { try { return JSON.parse(lib); } catch { /* fall through */ } }
  try {
    const r = await env.ASSETS.fetch(new Request("https://assets.local" + path));
    if (r.ok) return await r.json();
  } catch { /* fall through */ }
  if (origin) {
    try { const r = await fetch(origin + path); if (r.ok) return await r.json(); } catch { /* fall through */ }
  }
  return null;
}

// The daily question: one well-known, hand-picked-topic question per UTC day, the same for everyone.
const DAY0 = Date.UTC(2026, 11, 4);
export const today = () => new Date().toISOString().slice(0, 10);
export const dayNumber = (d) => Math.floor((Date.parse(d + "T00:00:00Z") - DAY0) / 864e5) + 1;
export async function getDaily(env, origin, date = today()) {
  const st = dailyStore(env);
  const have = await st.dailyGet(date);
  if (have) return { date, n: dayNumber(date), ...have };
  const idx = await asset(env, "/data/index.json", origin);
  if (!idx) throw new Error("question library unavailable");
  const playable = new Set((idx.topics || []).filter((t) => t.playable).map((t) => t.id));
  const pool = (idx.questions || []).filter((q) => playable.has(q.topicId) && q.n >= 40 && q.origin === "extra" && !/^yc-/.test(q.id));
  const recent = new Set(await st.dailyRecent(60));
  const fresh = pool.filter((q) => !recent.has(q.id));
  const list = (fresh.length ? fresh : pool).sort((a, b) => (a.id < b.id ? -1 : 1));
  let h = 2166136261; for (const c of date) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  // Skip questions whose answers are long to type (official airport names and the like).
  let q = list[h % list.length];
  for (let i = 0; i < 12; i++) {
    const c = list[(h + i * 7919) % list.length], P = await asset(env, "/data/q/" + c.id + ".json", origin);
    const L = (P?.answers || []).slice(0, 40).map((a) => Math.min(a.name.length, ...(a.aliases || []).map((x) => x.length))).sort((x, y) => x - y);
    if (L.length && L[L.length >> 1] <= 14) { q = c; break; }
  }
  const pick = await st.dailySet(date, { id: q.id, text: q.text, topic: q.topic });
  return { date, n: dayNumber(date), ...pick };
}
export const dailySubmit = (env, date, score) => dailyStore(env).dailySubmit(date, score);

export const createPack = (env, body) => packStore(env).packCreate(body);
export const getPack = (env, id) => packStore(env).packGet(id);

// Answers players typed that weren't on a question's list (one Store, "misses"). The question build reads the
// common ones back (/api/misses), checks them against Wikidata, and adds the ones that really fit.
const missStore = (env) => env.STORE.get(env.STORE.idFromName("misses"));
export const recordMisses = (env, pid, rows) => (QID.test(pid) ? missStore(env).missAdd(pid, rows) : null);
export const listMisses = (env, min) => missStore(env).missList(min);
