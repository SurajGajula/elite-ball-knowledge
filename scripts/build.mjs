// Build every question from content/topics.json into static files the game serves from Cloudflare's CDN:
//   public/data/index.json      small list of topics and questions (what the lobby loads)
//   public/data/q/<id>.json     one question with its ranked answers (fetched only when a game uses it)
//   public/data/build-log.json  what was built, skipped or failed, and why
// Runs in GitHub Actions. Incremental: a question is rebuilt only if its definition changed or it is older
// than REFRESH_DAYS (so popularity stays current). Run locally with: node scripts/build.mjs
import fs from "node:fs";
import path from "node:path";
import {
  MIN_ANSWERS, hash, slug, nkey, manualAnswers, applyOverrides, buildWikidata, buildFandom, buildYC, addShortNames, fandomCategories, planTopic, buildTopicQuestion,
  rawStats,
} from "../src/build-lib.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = path.join(ROOT, "public", "data");
const QDIR = path.join(OUT, "q");
const REFRESH_DAYS = +(process.env.REFRESH_DAYS || 30);
const MIN_QUESTIONS = 20; // a topic shows in the lobby once it has this many playable questions
const CONCURRENCY = +(process.env.CONCURRENCY || 3); // Wikidata allows a few parallel queries per client
const FORCE = process.env.FORCE === "1";
const ONLY = (process.env.ONLY || "").split(",").filter(Boolean); // rebuild just these topic ids
// PHASE=fast builds only hand-made and Fandom questions (minutes) and keeps Wikidata ones as they are,
// so quick edits go live without waiting for the slow Wikidata build.
const FAST = process.env.PHASE === "fast";
const env = { AI_API_KEY: process.env.AI_API_KEY, AI_BASE_URL: process.env.AI_BASE_URL, AI_MODEL: process.env.AI_MODEL };

const content = JSON.parse(fs.readFileSync(path.join(ROOT, "content", "topics.json"), "utf8"));
fs.mkdirSync(QDIR, { recursive: true });
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const PLANS = path.join(ROOT, "build", "plans.json"); // topic plans: build-time only, not served
const prev = readJSON(path.join(OUT, "index.json"), { questions: [] });
const prevQ = new Map(prev.questions.map((q) => [q.id, q]));
const prevSkip = new Map((prev.skipped || []).map((q) => [q.id, q])); // questions dropped last time, and why
const prevFail = new Map((prev.failed || []).map((q) => [q.id, q])); // questions that failed last time (not a busy service)
const prevPlans = readJSON(PLANS, {});
const now = Date.now(), fresh = (at) => !FORCE && at && now - Date.parse(at) < REFRESH_DAYS * 864e5;
const today = new Date().toISOString().slice(0, 10);

const log = [];
const note = (topic, id, status, msg) => { log.push({ topic, id, status, msg }); console.log(`[${status}] ${topic} / ${id}${msg ? " - " + msg : ""}`); };

// Time budget: stop starting new work after BUDGET_MIN so results are saved before the job limit; the next run continues.
const START = Date.now(), BUDGET = (+process.env.BUDGET_MIN || 80) * 6e4;
let deferred = 0;
const overBudget = () => Date.now() - START > BUDGET;
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}

// Keep the per-question file small: name, aliases, popularity rank (r), tier hint, Wikidata id.
const slim = (answers) => answers.map((a) => {
  const o = { name: a.name };
  if (a.aliases && a.aliases.length) o.aliases = a.aliases;
  if (typeof a.r === "number") o.r = a.r;
  if (a.tier) o.tier = a.tier;
  if (a.qid) o.qid = a.qid;
  return o;
});

// REINDEX=1: rebuild index.json from the question files (used after merging two builds' results).
if (process.env.REINDEX === "1") {
  const ids = new Set(), topicIds = new Set((content.topics || []).map((t) => t.id));
  const questions = [];
  for (const f of fs.readdirSync(QDIR)) {
    if (!f.endsWith(".json")) continue;
    const q = readJSON(path.join(QDIR, f), null);
    if (!q || !topicIds.has(q.topicId)) continue;
    const m = q.meta || { ...(prevQ.get(q.id) || {}), id: q.id, text: q.text, topic: q.topic, topicId: q.topicId, n: (q.answers || []).length };
    if (q.fam) m.fam = q.fam;
    if (q.note) m.note = q.note;
    ids.add(q.id); questions.push(m);
  }
  questions.sort((a, b) => a.topicId.localeCompare(b.topicId) || a.text.localeCompare(b.text));
  const topics = (content.topics || []).map((t) => { const n = questions.filter((q) => q.topicId === t.id && q.n >= MIN_ANSWERS).length; return { id: t.id, name: t.name, questions: n, playable: n >= MIN_QUESTIONS }; });
  const out = { ...prev, v: today, built: new Date().toISOString(), minAnswers: MIN_ANSWERS, minQuestions: MIN_QUESTIONS, topics, questions, skipped: (prev.skipped || []).filter((s) => !ids.has(s.id)) };
  fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify(out));
  console.log(`Reindexed: ${questions.length} questions, ${topics.filter((t) => t.playable).length}/${topics.length} topics playable.`);
  process.exit(0);
}

const index = { v: today, built: new Date().toISOString(), minAnswers: MIN_ANSWERS, minQuestions: MIN_QUESTIONS, topics: [], questions: [], skipped: [], failed: [] };
const plans = {};
const keep = new Set();
const considered = new Set(); // every question/topic id in the current content, for the log

// Generated questions that read badly or are too vague to play, dropped for every topic.
const JUNK_FAM = new Set(["inverse", "has", "membership"]);
// Hand-picked generated questions to leave out: "text" anywhere, or "text|Topic name" for one topic.
const DROPPED = new Set(JSON.parse(fs.readFileSync(new URL("../content/dropped-questions.json", import.meta.url), "utf8")).texts);
const isDropped = (text, topic) => DROPPED.has(text) || DROPPED.has(text + "|" + topic);
// Wording fixes for generated questions ("Name a drama film movie" -> "Name a drama movie").
const fixText = (t) => String(t)
  .replace(/ (?:film|television series) (movie|musical|horror movie|TV show)$/, " $1")
  .replace(/ painting painter$/, " painter").replace(/ Series series$/, " series").replace(/\bthe The\b/, "The")
  .replace(/ made with (\w+(?: \w+)?) as food$/, " made with $1");
const JUNK_TEXT = /\b(conflation|trademark|comune of italy|municipality|unitary state|group of humans|macrolanguage|intractable|symptom or sign|served as professor|made with (canvas|oil paint|panel|paper|wood)|politician before the emergence|in sporting activities|a business$)\b|Name an? (pop music|pop rock|rock music|western|hip hop music|jazz|country music) (actor|actress)|actor signed to|(football|basketball|soccer) player from the (Democratic|Republican) Party|actor from the (Democratic|Republican) Party|\b\w+ performer$|^Name an? adaptation of|^Name someone who served as (president|director|chairperson|rector|cardinal)$|who was also an? (artist|ruler|sovereign)$|^Name an? (film|animated film|television film|short film)$|from the (Democratic|Republican) Party$(?<!politician from the (Democratic|Republican) Party)(?<!famous person from the (Democratic|Republican) Party)|from the Communist Party of the Soviet Union$(?<!politician from the Communist Party of the Soviet Union)/i;
// Every question shows a hint: hand-written notes win, otherwise two of its best-known answers as examples.
function exampleNote(q) {
  const A = (q.answers || []).slice().sort((a, b) => (a.r ?? 0.5) - (b.r ?? 0.5)).map((a) => a.name).filter((n) => n.length <= 28);
  return A.length >= 2 ? `e.g. ${A[0]}, ${A[1]}` : A.length ? `e.g. ${A[0]}` : "";
}
// Answers learned from players' misses (scripts/learn.mjs) survive rebuilds.
const LEARNED = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "build", "learned.json"), "utf8")).accepted || {}; } catch { return {}; } })();
function save(meta, q) {
  if (!q.note) { q.note = exampleNote(q); meta.note = q.note; }
  for (const a of LEARNED[meta.id] || []) {
    if (!q.answers.some((x) => [x.name, ...(x.aliases || [])].some((y) => nkey(y) === nkey(a.name)))) q.answers.push({ name: a.name, aliases: a.aliases || [], qid: a.qid, r: a.r ?? 0.75 });
  }
  meta.n = q.answers.length;
  // The question file carries its own index entry, so index.json can be rebuilt from the files alone (REINDEX).
  fs.writeFileSync(path.join(QDIR, meta.id + ".json"), JSON.stringify({ ...q, meta }));
  keep.add(meta.id);
  index.questions.push(meta);
}
// Remember a dropped question (too few answers, duplicate) so unchanged ones aren't rebuilt every run.
function skip(topic, id, h, msg) { index.skipped.push({ id, h, at: today, msg }); note(topic, id, "skipped", msg); }
function reuseSkip(topic, id, h) {
  const s = prevSkip.get(id);
  if (!s || s.h !== h || !fresh(s.at)) return false;
  index.skipped.push(s); note(topic, id, "skipped", s.msg + " (cached)"); return true;
}
// A hand-made or extra question moved to another topic keeps its answers; only its topic changes.
const qTopic = new Map();
for (const t of content.topics || []) for (const q of t.questions || []) qTopic.set(q.id, t);
function reuse(old) {
  const f = old && path.join(QDIR, old.id + ".json");
  if (!old || !fs.existsSync(f)) return false;
  const t = qTopic.get(old.id);
  if (t && (old.topicId !== t.id || old.topic !== t.name)) {
    old = { ...old, topic: t.name, topicId: t.id };
    const d = readJSON(f, null);
    if (d) fs.writeFileSync(f, JSON.stringify({ ...d, topic: t.name, topicId: t.id, ...(d.meta ? { meta: { ...d.meta, topic: t.name, topicId: t.id } } : {}) }));
  }
  keep.add(old.id);
  index.questions.push(old);
  return true;
}

const fandomLog = [];
// A question that fails on a busy query service (429, 5xx, network) is tried once more at the end of the run,
// more slowly. If it still fails, the last good version stays live instead of the question disappearing.
const retryLater = [];
// One question may take at most 4 minutes; past that it counts as a timeout (a day's rest), so a few heavy
// questions can't use up a whole run.
const deadline = (p, ms = 240e3) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("timeout: lookup took over " + ms / 60e3 + " min")), ms).unref())]);
// A real failure (no class found, too few answers) is remembered with the question's hash, so an unchanged
// question isn't retried every run: those slow lookups were eating whole runs before anything else got built.
function failed(topic, id, e, old, again, h) {
  const m = String(e.message || e);
  // Rate limits and server errors get one more try at the end of the run. A query that timed out on both
  // engines is too heavy right now: it goes straight to a day's rest below instead of costing more time.
  if (again && /\b(429|50\d)\b|fetch failed/i.test(m) && !/timeout/i.test(m)) { console.log(`[busy] ${topic} / ${id} - ${m.slice(0, 160)}`); retryLater.push(again); return; }
  // A question whose lookup still times out on its second try is usually too heavy, not unlucky: rest it a day.
  if (h) index.failed.push({ id, h, at: today, ts: Date.now(), msg: m, ...(/\b(429|50\d)\b|fetch failed|timeout|aborted/i.test(m) ? { soft: 1 } : {}) });
  note(topic, id, "failed", m + (reuse(old) ? " (kept the last good version)" : ""));
}
function reuseFail(topic, id, h, old) {
  const f = prevFail.get(id);
  if (!f || f.h !== h || !fresh(f.at) || (f.soft && Date.now() - (f.ts || 0) > 864e5)) return false;
  index.failed.push(f); note(topic, id, "failed", f.msg + " (cached" + (reuse(old) ? ", kept the last good version)" : ")")); return true;
}
// Topics with nothing live yet go first, so a new topic doesn't wait behind several budget-limited runs.
const hasLive = new Set(prev.questions.map((q) => q.topicId));
const buildOrder = [...(content.topics || [])].sort((a, b) => hasLive.has(a.id) - hasLive.has(b.id));
for (const t of buildOrder) {
  const skipTopic = ONLY.length && !ONLY.includes(t.id);
  const jobs = [];
  // Extra questions: hand-made or single Wikidata lists.
  considered.add("topic:" + t.id);
  for (const q0 of t.questions || []) {
    // Topic-wide nicknames ("Whitebeard" for Edward Newgate) apply to every question in the topic.
    let q = t.aliases ? { ...q0, aliases: { ...t.aliases, ...(q0.aliases || {}) } } : q0;
    if (t.people && q.people === undefined && q.wikidata) q = { ...q, people: true };
    considered.add(q.id);
    // RANK_V: bump when the way answers are ranked changes, so those questions rebuild.
    const h = String(hash(JSON.stringify(q) + (q.fandom ? "|rank:links4" : "") + (q.yc ? "|yc:famous1" : "") + (q.wp || (JSON.stringify(q).match(/P106/g) || []).length >= 2 ? "|wp2" : "") + (q.wikidata ? "|all3" : ""))), old = prevQ.get(q.id);
    if (skipTopic || (FAST && !q.answers && !q.fandom && !q.yc)) { reuse(old) || (prevSkip.has(q.id) && index.skipped.push(prevSkip.get(q.id))); if (prevFail.has(q.id)) index.failed.push(prevFail.get(q.id)); continue; }
    if (old && old.h === h && (q.answers || fresh(old.at)) && reuse(old)) continue;
    if (!q.answers && (reuseSkip(t.name, q.id, h) || reuseFail(t.name, q.id, h, old))) continue;
    const run = async (last) => {
      if (overBudget()) { reuse(old); deferred++; return; }
      try {
        let built;
        if (q.answers) {
          built = { answers: applyOverrides(q.people ? addShortNames(manualAnswers(q)) : manualAnswers(q), q), report: { at: today, total: 0 }, source: null };
        } else if (q.yc) {
          built = await buildYC(env, q);
        } else if (q.fandom) {
          built = await buildFandom(env, q);
          fandomLog.push({ id: q.id, text: q.text, cats: built.report.cats, notes: built.report.notes, n: built.answers.length });
        } else {
          built = await deadline(buildWikidata(env, q));
        }
        const n = built.answers.length;
        if (n < MIN_ANSWERS) { skip(t.name, q.id, h, `only ${n} answers (needs ${MIN_ANSWERS})`); return; }
        const nt = q.note ? { note: String(q.note).slice(0, 140) } : {};
        save({ id: q.id, text: q.text, ...nt, topic: t.name, topicId: t.id, n, h, at: today, origin: "extra" },
          { id: q.id, text: q.text, ...nt, topic: t.name, topicId: t.id, answers: slim(built.answers), source: built.source, report: built.report });
        note(t.name, q.id, "built", `${n} answers`);
      } catch (e) { failed(t.name, q.id, e, old, last ? null : () => run(true), h); }
    };
    jobs.push(() => run(false));
  }
  // Generated questions from the topic's Wikidata subject.
  if (t.wikidata) {
    const { questions, ...def } = t;
    const ph = String(hash(JSON.stringify(def)));
    let plan = prevPlans[t.id];
    if (!skipTopic && !FAST && !overBudget() && (!plan || plan.h !== ph || !fresh(plan.at))) {
      try {
        const p = await planTopic(t);
        plan = { h: ph, at: today, anchor: p.anchor, specs: p.specs };
        note(t.name, "topic:" + t.id, "planned", `${p.specs.length} questions from ${p.anchor.label} (${p.anchor.id}, ${p.anchor.rel}, ${p.anchor.n} items)`);
      } catch (e) {
        note(t.name, "topic:" + t.id, "failed", String(e.message || e));
        // Keep the last good plan, if any; either way don't plan this unchanged topic again until it's stale.
        plan = prevPlans[t.id] ? { ...prevPlans[t.id], h: ph, at: today } : { h: ph, at: today, anchor: null, specs: [] };
      }
    }
    if (plan) {
      plans[t.id] = plan;
      const seen = new Set();
      // skipGenerated: generated question keys (prefixes) a topic leaves out, e.g. "p186-water".
      const skipG = (t.skipGenerated || []).map(String);
      for (const sp of plan.specs) {
        if (skipG.some((k) => slug(sp.key).startsWith(k) || sp.key.startsWith(k))) continue;
        sp.text = fixText(sp.text || "");
        if (JUNK_FAM.has(sp.fam) || JUNK_TEXT.test(sp.text) || isDropped(sp.text, t.name)) continue;
        const id = (t.id + "-" + slug(sp.key)).slice(0, 48).replace(/-$/, "");
        if (seen.has(id)) continue;
        seen.add(id);
        considered.add(id);
        const spec = { ...sp, ...(t.people ? { people: true } : {}), ...(t.remove ? { remove: t.remove } : {}), topicId: t.id, topicName: t.name, cls: plan.anchor.id, clsLabel: plan.anchor.label, clsDesc: plan.anchor.desc, rel: plan.anchor.rel };
        const h = String(hash(JSON.stringify(spec) + ((JSON.stringify(spec).match(/P106/g) || []).length >= 2 ? "|wp2" : "") + "|all3" + (sp.fam === "characters" ? "|fc2" : "") + (sp.fam === "letter" ? "|lt2" : ""))), old = prevQ.get(id);
        if (skipTopic || FAST) { reuse(old) || (prevSkip.has(id) && index.skipped.push(prevSkip.get(id))); if (prevFail.has(id)) index.failed.push(prevFail.get(id)); continue; }
        if (old && old.h === h && fresh(old.at) && reuse(old)) continue;
        if (reuseSkip(t.name, id, h) || reuseFail(t.name, id, h, old)) continue;
        const run = async (last) => {
          if (overBudget()) { reuse(old); deferred++; return; }
          try {
            const built = await deadline(buildTopicQuestion(env, spec));
            if (built.skipped) { skip(t.name, id, h, `"${sp.text}": ${built.skipped}`); return; }
            const n = built.answers.length;
            const nt = (t.notes || {})[sp.text] || sp.note ? { note: String((t.notes || {})[sp.text] || sp.note).slice(0, 140) } : {};
            save({ id, text: sp.text, ...nt, topic: t.name, topicId: t.id, fam: sp.fam || "other", n, h, at: today, origin: "generated" },
              { id, text: sp.text, ...nt, topic: t.name, topicId: t.id, fam: sp.fam || "other", answers: slim(built.answers), source: built.source, report: built.report });
            note(t.name, id, "built", `${n} answers`);
          } catch (e) { failed(t.name, id, e, old, last ? null : () => run(true), h); }
        };
        jobs.push(() => run(false));
      }
    }
  }
  await pool(jobs, CONCURRENCY, (job) => job());
}
if (retryLater.length) {
  // Over budget, each retry just keeps its last good version and counts as deferred for the next run.
  console.log(`Retrying ${retryLater.length} questions that hit a busy query service…`);
  if (!overBudget()) await new Promise((ok) => setTimeout(ok, 60000)); // let the rate limit reset
  await pool(retryLater, 2, (job) => job());
}

// Drop near-duplicate generated questions within a topic (answer lists > 85% the same).
const ans = new Map();
for (const q of index.questions) {
  const f = readJSON(path.join(QDIR, q.id + ".json"), null);
  ans.set(q.id, new Set((f?.answers || []).map((a) => nkey(a.name))));
}
const dropped = new Set();
for (const t of content.topics || []) {
  const qs = index.questions.filter((q) => q.topicId === t.id).sort((a, b) => (a.origin === "extra" ? -1 : 0) - (b.origin === "extra" ? -1 : 0) || b.n - a.n);
  for (let i = 0; i < qs.length; i++) {
    if (dropped.has(qs[i].id) || qs[i].origin !== "generated") continue;
    for (let j = 0; j < i; j++) {
      if (dropped.has(qs[j].id)) continue;
      const A = ans.get(qs[i].id), B = ans.get(qs[j].id);
      let both = 0; for (const k of A) if (B.has(k)) both++;
      if (both / Math.max(1, A.size + B.size - both) > 0.85) { dropped.add(qs[i].id); skip(t.name, qs[i].id, qs[i].h, `"${qs[i].text}": same answers as "${qs[j].text}"`); break; }
    }
  }
}
index.questions = index.questions.filter((q) => !dropped.has(q.id));
for (const id of dropped) keep.delete(id);

// Topics: only playable ones show in the lobby.
for (const t of content.topics || []) {
  const n = index.questions.filter((q) => q.topicId === t.id && q.n >= MIN_ANSWERS).length;
  index.topics.push({ id: t.id, name: t.name, questions: n, playable: n >= MIN_QUESTIONS });
  if (n < MIN_QUESTIONS) note(t.name, "topic:" + t.id, "hidden", `${n} questions (needs ${MIN_QUESTIONS})`);
}
index.questions.sort((a, b) => a.topicId.localeCompare(b.topicId) || a.text.localeCompare(b.text));

// Remove files for questions that no longer exist.
for (const f of fs.readdirSync(QDIR)) if (f.endsWith(".json") && !keep.has(f.slice(0, -5))) fs.unlinkSync(path.join(QDIR, f));

// Questions kept from earlier builds get their example hint too.
for (const m of index.questions) {
  if (m.note) continue;
  const f = path.join(QDIR, m.id + ".json"), q = readJSON(f, null);
  if (!q) continue;
  q.note = q.note || exampleNote(q);
  if (!q.note) continue;
  m.note = q.note; if (q.meta) q.meta.note = q.note;
  fs.writeFileSync(f, JSON.stringify(q));
}
fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify(index));
fs.mkdirSync(path.dirname(PLANS), { recursive: true });
fs.writeFileSync(PLANS, JSON.stringify(plans));
const prevLog = readJSON(path.join(OUT, "build-log.json"), { entries: [] });
// Keep the latest reason for anything not rebuilt this time.
const latest = new Map(prevLog.entries.map((e) => [e.id, e]));
for (const e of log) latest.set(e.id, { ...e, at: today });
const hidden = index.topics.filter((t) => !t.playable).map((t) => ({ topic: t.name, id: "topic:" + t.id, status: "hidden", msg: `${t.questions} questions (needs ${MIN_QUESTIONS})`, at: today }));
const entries = [...latest.values()].filter((e) => considered.has(e.id) && e.status !== "built" && e.status !== "hidden" && !keep.has(e.id)).concat(hidden);
fs.writeFileSync(path.join(OUT, "build-log.json"), JSON.stringify({ built: index.built, entries }, null, 1));
// Fandom: which category each question used, and every big category per wiki (to check question ideas against).
const wikis = new Set((content.topics || []).flatMap((t) => (t.questions || []).filter((q) => q.fandom).map((q) => q.fandom.wiki)));
if (wikis.size) {
  const FD = path.join(path.dirname(PLANS), "fandom");
  fs.mkdirSync(FD, { recursive: true });
  const prevF = readJSON(path.join(FD, "questions.json"), []);
  const fl = new Map(prevF.map((x) => [x.id, x])); for (const x of fandomLog) fl.set(x.id, x);
  fs.writeFileSync(path.join(FD, "questions.json"), JSON.stringify([...fl.values()].filter((x) => considered.has(x.id)), null, 1));
  for (const w of wikis) {
    const f = path.join(FD, w + ".json");
    if (fs.existsSync(f) && Date.now() - fs.statSync(f).mtimeMs < 6 * 864e5 && !FORCE) continue;
    try { fs.writeFileSync(f, JSON.stringify(await fandomCategories(w)).replace(/\],\[/g, "],\n[")); } catch (e) { console.log("categories for " + w + ": " + e.message); }
  }
}
const playable = index.topics.filter((t) => t.playable).length;
if (deferred) { console.log(`Out of time: ${deferred} questions left for the next run.`); if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `more=${deferred}\n`); }
console.log(`\nDone: ${index.questions.length} questions, ${playable}/${index.topics.length} topics playable.`);
console.log(`Lookup cache: ${rawStats.hit} reused, ${rawStats.miss} fetched.`);
