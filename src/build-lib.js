// Elite Ball Knowledge question builder: turns content/topics.json into questions with ranked answers.
// Used by scripts/build.mjs (GitHub Actions). Wikidata for answers, Wikipedia pageviews for popularity,
// and an optional free AI (any OpenAI-compatible API via AI_API_KEY) for bot playtests.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";

/* ---------------- Lookup cache ---------------- */
// Raw answers from Wikidata, Wikipedia and fan wikis are kept on disk (build/raw-cache, saved between GitHub
// runs by actions/cache) for RAW_TTL_DAYS, so a rebuild after a change to ranking, aliases or wording reuses them
// instead of asking again. The weekly scheduled build runs past the TTL, so data still refreshes weekly.
const RAW_DIR = process.env.RAW_CACHE || path.join(path.dirname(new URL(import.meta.url).pathname), "..", "build", "raw-cache");
const RAW_TTL = (+process.env.RAW_TTL_DAYS || 6) * 864e5;
const rawStats = { hit: 0, miss: 0 };
async function cached(kind, key, fn) {
  if (process.env.RAW_CACHE_OFF === "1") return fn();
  const h = crypto.createHash("sha1").update(kind + "\n" + key).digest("hex");
  const f = path.join(RAW_DIR, h.slice(0, 2), h + ".json.gz");
  try {
    if (Date.now() - fs.statSync(f).mtimeMs < RAW_TTL) { const v = JSON.parse(zlib.gunzipSync(fs.readFileSync(f))); rawStats.hit++; return v; }
  } catch { /* not cached */ }
  const v = await fn();
  rawStats.miss++;
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, zlib.gzipSync(JSON.stringify(v))); } catch { /* cache is best effort */ }
  return v;
}

/* ---------------- Free AI (Workers AI, or any OpenAI-compatible free tier) ---------------- */
async function chatJSON(env, system, user) {
  if (env.AI_API_KEY) {
    // Optional: a free external provider such as Groq. Set AI_API_KEY (secret), AI_BASE_URL, AI_MODEL.
    const base = env.AI_BASE_URL || "https://api.groq.com/openai/v1";
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.AI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: env.AI_MODEL || "llama-3.3-70b-versatile", temperature: 1, response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
    });
    if (!r.ok) throw new Error("AI provider error " + r.status);
    const d = await r.json();
    return parseJSON(d.choices?.[0]?.message?.content);
  }
  if (!env.AI) throw new Error("no AI configured");
  const out = await env.AI.run(env.WORKERS_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    max_tokens: 900, temperature: 1,
  });
  return parseJSON(typeof out?.response === "string" ? out.response : JSON.stringify(out?.response ?? out));
}
function parseJSON(t) {
  const m = String(t || "").match(/\{[\s\S]*\}/);
  try { return m ? JSON.parse(m[0]) : {}; } catch { return {}; }
}

const PERSONAS = [
  "a 13-year-old who lives on TikTok", "a 70-year-old grandparent", "a hardcore superfan of this topic",
  "a casual person who barely knows the topic", "a college student", "a trivia night regular", "a busy parent",
  "someone who learned English as a second language", "a 9-year-old kid", "a Reddit power user",
  "a sports fan", "a gamer", "an anime fan", "a music nerd", "a teacher", "a nurse on a night shift",
  "a retired engineer", "a fashion-obsessed 20-something", "a farmer", "a hipster who avoids anything mainstream",
  "someone from the UK", "someone from Australia", "someone from India", "a Gen X office worker",
  "a millennial podcaster", "a chef", "a history buff", "a scientist", "a stand-up comedian", "a truck driver",
  "a 16-year-old on Discord", "a librarian", "a personal trainer", "a nervous first-time player",
  "a competitive player trying to be unique", "someone half paying attention", "a meme lord", "a film critic",
  "a theatre kid", "a software developer",
];

async function playtest(env, prompt) {
  prompt = String(prompt || "").slice(0, 120);
  if (!prompt) throw new Error("prompt required");
  const groups = [0, 1, 2, 3].map((i) => PERSONAS.slice(i * 10, i * 10 + 10));
  const sys = "You simulate party-game players. Reply with a JSON object only.";
  const results = await Promise.allSettled(groups.map((g, i) => chatJSON(env, sys,
    `Party game prompt: "${prompt}".
For each persona, give the FIRST answer that would pop into their head in 10 seconds — realistic, not clever. Each must be a real, valid answer.
Personas:
${g.map((x, j) => `${j + 1}. ${x}`).join("\n")}
${i === 0 ? 'Also give 6 "decoys": answers that SOUND right for this prompt but are wrong (wrong category, fictional or misremembered).' : ""}
Return {"answers":["one per persona, in order"]${i === 0 ? ',"decoys":["..."]' : ""}}`)));
  const answers = [];
  let decoys = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const a of r.value.answers || []) if (typeof a === "string" && a.trim()) answers.push(a.trim().slice(0, 60));
    if (Array.isArray(r.value.decoys)) decoys = r.value.decoys.map((x) => String(x).slice(0, 60));
  }
  if (!answers.length) throw new Error("the AI returned no answers (daily free limit reached?)");
  return { answers, decoys };
}

/* ---------------- Building questions from content/topics.json ---------------- */
const UA = "EliteBallKnowledge/1.0 (party game; https://github.com/SurajGajula/elite-ball-knowledge)";
function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const today = () => new Date().toISOString().slice(0, 10);
const norm = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/(.)\1{2,}/g, "$1$1").trim().replace(/^(the|a|an) /, "");
const nkey = (s) => norm(s).replace(/ /g, "");
function lev(a, b) { if (Math.abs(a.length - b.length) > 2) return 9; const d = Array.from({ length: b.length + 1 }, (_, i) => i); for (let i = 1; i <= a.length; i++) { let p = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t; } } return d[b.length]; }
// Names written in the other order ("Unohana Retsu" for Retsu Unohana) count as the same answer.
function match(answers, text) {
  const m = match1(answers, text);
  if (m) return m;
  const w = norm(text).split(" ");
  return w.length === 2 ? match1(answers, w[1] + " " + w[0]) : null;
}
function match1(answers, text) {
  const k = nkey(text);
  if (!k) { const raw = String(text || "").trim(); return raw ? answers.find((a) => [a.name, ...(a.aliases || [])].includes(raw)) || null : null; } // emoji answers
  for (const a of answers) if ([a.name, ...(a.aliases || [])].map(nkey).includes(k)) return a;
  const dg = (z) => z.replace(/\D/g, ""); // sequel numbers must match exactly (Steins;Gate 0 is not Steins;Gate)
  for (const a of answers) for (const x of [a.name, ...(a.aliases || [])].map(nkey)) { const tol = x.length >= 9 ? 2 : x.length >= 5 ? 1 : 0; if (tol && dg(x) === dg(k) && lev(k, x) <= tol) return a; }
  return null;
}
// Hand-made answer tiers: 1 Common, 2 Uncommon, 3 Rare, 4 Epic, 5 Legendary (the game re-ranks within each question).
const R_OF_TIER = { 1: 0.05, 2: 0.2, 3: 0.45, 4: 0.72, 5: 0.92 };
const parseEntry = (s, tier) => { const [name, ...aliases] = String(s).split("|").map((x) => x.trim()).filter(Boolean); return { name: name.slice(0, 60), aliases: aliases.slice(0, 12), tier, r: R_OF_TIER[tier] }; };
function manualAnswers(c) {
  const out = [];
  if (Array.isArray(c.answers)) { // ordered list, best known first: rank sets the tier
    const n = c.answers.length;
    return c.answers.map((s, i) => ({ ...parseEntry(s, 3), r: n > 1 ? +(i / (n - 1)).toFixed(3) : 0 }));
  }
  for (const t of [1, 2, 3, 4, 5]) for (const s of (c.answers && c.answers[String(t)]) || []) out.push(parseEntry(s, t));
  return out;
}
function applyOverrides(list, c) {
  let A = list;
  if (Array.isArray(c.remove) && c.remove.length) { const rm = new Set(c.remove.map(nkey)); A = A.filter((a) => !rm.has(nkey(a.name))); }
  for (const [s, t] of Array.isArray(c.add) ? c.add : []) {
    const e = parseEntry(s, [1, 2, 3, 4, 5].includes(+t) ? +t : 3), ex = A.find((a) => nkey(a.name) === nkey(e.name));
    if (ex) { ex.tier = e.tier; ex.r = e.r; ex.aliases = [...new Set([...(ex.aliases || []), ...e.aliases])]; } else A.push(e);
  }
  if (c.tiers && typeof c.tiers === "object") for (const [n, t] of Object.entries(c.tiers)) { const ex = A.find((a) => nkey(a.name) === nkey(n)); if (ex && [1, 2, 3, 4, 5].includes(+t)) { ex.tier = +t; ex.r = R_OF_TIER[+t]; } }
  if (c.aliases && typeof c.aliases === "object") for (const [n, al] of Object.entries(c.aliases)) { const ex = A.find((a) => nkey(a.name) === nkey(n)); if (ex) ex.aliases = [...new Set([...(ex.aliases || []), ...[].concat(al).map(String)])]; }
  return A;
}
async function wdSearch(term) {
  if (/^Q\d+$/.test(term)) return [{ id: term, label: term, desc: "" }];
  const j = await cached("wdsearch", term, async () => {
    const r = await fetch("https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&uselang=en&type=item&limit=3&search=" + encodeURIComponent(term), { headers: { "User-Agent": UA } });
    if (!r.ok) throw new Error("Wikidata search " + r.status);
    return r.json();
  });
  return (j.search || []).map((x) => ({ id: x.id, label: x.label || x.id, desc: x.description || "" }));
}
// SPARQL goes to QLever (a fast engine over a fresh copy of Wikidata, answers in seconds) and falls back
// to the Wikidata Query Service, which is rate-limited per address and often times out on shared CI machines.
const PREFIXES = `PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX wikibase: <http://wikiba.se/ontology#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX schema: <http://schema.org/>
`;
const ENDPOINTS = [
  { url: "https://qlever.cs.uni-freiburg.de/api/wikidata", tries: 3 },
  { url: "https://query.wikidata.org/sparql", tries: 3 },
];
async function sparql(q) {
  return cached("sparql", q, () => sparqlLive(q));
}
async function sparqlLive(q) {
  const body = "query=" + encodeURIComponent((/^\s*PREFIX/i.test(q) ? "" : PREFIXES) + q);
  let last = "";
  for (const ep of ENDPOINTS) {
    for (let attempt = 0; attempt < ep.tries; attempt++) {
      let r;
      try {
        r = await fetch(ep.url, { method: "POST", headers: { Accept: "application/sparql-results+json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA }, body, signal: AbortSignal.timeout(90000) });
      } catch (e) {
        last = String(e.message || e);
        // Timed out: the same query will time out again here, so try the other engine instead of waiting again.
        if (/timeout|aborted/i.test(last)) { last = "timeout (" + (ep.url.includes("qlever") ? "QLever" : "Wikidata") + ")"; break; }
        await new Promise((ok) => setTimeout(ok, 3000 * (attempt + 1))); continue;
      }
      if (r.ok) return (await r.json()).results.bindings;
      last = ep.url.includes("qlever") ? "QLever " + r.status : "Wikidata query failed (" + r.status + ")";
      if (r.status !== 429 && r.status < 500) break; // a bad query won't get better on retry; try the other engine
      const ra = +(r.headers.get("retry-after") || 0);
      await new Promise((ok) => setTimeout(ok, Math.min(30000, Math.max(ra * 1000, 3000 * 2 ** attempt))));
    }
  }
  throw new Error(last || "SPARQL query failed");
}
const MIN_ANSWERS = 20; // every question needs at least this many valid answers
const PATHS = { instance: "wdt:P31", genre: "wdt:P136", subclass: "wdt:P279", "instance+sub": "wdt:P31/wdt:P279*", occupation: "wdt:P106", "occupation+sub": "wdt:P106/wdt:P279*", position: "wdt:P39", canonized: "wdt:P411", religion: "wdt:P140", taxon: "wdt:P171+", "subclass+": "wdt:P279+", any: "(wdt:P31|wdt:P279)+" };
const qidOf = (u) => String(u).split("/").pop();

// Fetch candidate answers for a SPARQL pattern that binds ?item (best known first).
// Up to this many answers per question; past the best-known RANK_N, every answer is top rarity.
const ANSWER_CAP = 1500, RANK_N = 300;
async function patternRows(inner, min, max) {
  return sparql(`SELECT ?item ?label ?links (GROUP_CONCAT(DISTINCT ?alias; separator="|") AS ?aliases) (SAMPLE(?t) AS ?title) WHERE {
 { SELECT DISTINCT ?item ?links WHERE { ${inner} ?item wikibase:sitelinks ?links . FILTER(?links >= ${min}) } ORDER BY DESC(?links) LIMIT ${max} }
 OPTIONAL { ?item rdfs:label ?le . FILTER(LANG(?le)="en") } OPTIONAL { ?item rdfs:label ?lm . FILTER(LANG(?lm)="mul") }
 OPTIONAL { { ?item skos:altLabel ?alias . FILTER(LANG(?alias)="en" || LANG(?alias)="mul") } UNION { ?item wdt:P1449 ?alias . FILTER(LANG(?alias)="en" || LANG(?alias)="mul") } UNION { ?item wdt:P742 ?alias . } }
 OPTIONAL { ?art schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> ; schema:name ?t }
 BIND(COALESCE(?le, ?lm, ?t) AS ?label) FILTER(BOUND(?label))
} GROUP BY ?item ?label ?links ORDER BY DESC(?links)`);
// Labels: Wikidata now keeps many names only as a "mul" (all languages) label, with no English one
// (Kobe Bryant, Kareem Abdul-Jabbar), so English, then "mul", then the English Wikipedia title.
}

// Turn rows into ranked answers: pageviews + (optional) bot playtest -> tiers.
// People topics: a single name counts ("McGregor", "LeBron"). A name shared by up to 3 answers goes to the
// best known of them ("Jordan" is Michael Jordan); one shared by more ("Johnson") counts for nobody.
function addShortNames(A) {
  const SMALL_W = new Set(["de", "da", "do", "dos", "van", "von", "der", "la", "le", "el", "al", "bin", "jr", "sr", "ii", "iii", "the", "of"]);
  const order = [...A].sort((x, y) => (x.r ?? 0.5) - (y.r ?? 0.5));
  const words = (n) => [...new Set(String(n).replace(/\([^)]*\)/g, " ").split(/[\s.,]+/).filter((w) => nkey(w).length >= 3 && !SMALL_W.has(norm(w))))];
  const sharers = new Map();
  for (const a of order) for (const w of words(a.name)) { const k = nkey(w); if (!sharers.has(k)) sharers.set(k, []); sharers.get(k).push(a); }
  const all = new Set(A.flatMap((a) => [a.name, ...(a.aliases || [])].map(nkey)));
  for (const [k, list] of sharers) {
    if (all.has(k)) continue; // already someone's full name or alias
    const owner = list.length <= 3 ? list[0] : null; // "Jordan" -> Michael Jordan; "Johnson" (many) -> nobody
    if (owner) { const w = words(owner.name).find((x) => nkey(x) === k); owner.aliases = [...(owner.aliases || []), w].slice(0, 12); }
  }
  return A;
}
async function finishBuild(env, rows, text, playtestOn, report) {
  const seen = new Set(), A = [];
  for (const r of rows) {
    const name = String(r.label.value).replace(/\s*\([^)]*\)\s*$/, "").trim().slice(0, 60) || String(r.label.value).slice(0, 60), k = nkey(name);
    if (!k || seen.has(k) || /^Q\d+$/.test(name)) continue;
    seen.add(k);
    // Aliases, nicknames and pseudonyms, plus the English Wikipedia title (without "(film)" etc.) if different.
    const wt = r.title ? String(r.title.value).replace(/\s*\([^)]*\)\s*$/, "").trim() : "";
    const aliases = [...new Set(String(r.aliases ? r.aliases.value : "").split("|").concat(wt).map((x) => x.trim()))].filter((a) => a && a.length <= 40 && nkey(a).length >= 2 && nkey(a) !== k).slice(0, 20);
    const a = { name, aliases, tier: 2, qid: qidOf(r.item.value), links: +r.links.value };
    if (r.title) a.title = String(r.title.value);
    A.push(a);
  }
  const withT = A.filter((a) => a.title);
  // Views only for the best-known (rows come most-linked first); the long tail ranks by links and is top rarity anyway.
  const viewed = withT.slice(0, 400);
  for (let i = 0; i < viewed.length; i += 50) {
    const b = viewed.slice(i, i + 50);
    try {
      const pvu = "https://en.wikipedia.org/w/api.php?action=query&format=json&prop=pageviews&pvipdays=60&titles=" + encodeURIComponent(b.map((a) => a.title).join("|"));
      const q = (await cached("pageviews", pvu, async () => { const r = await fetch(pvu, { headers: { "User-Agent": UA } }); if (!r.ok) throw new Error("pageviews " + r.status); return r.json(); })).query || {};
      const nmap = new Map((q.normalized || []).map((x) => [x.from, x.to]));
      const pv = new Map(Object.values(q.pages || {}).map((p) => [p.title, Object.values(p.pageviews || {}).reduce((s, v) => s + (v || 0), 0)]));
      for (const a of b) a.pv = pv.get(nmap.get(a.title) || a.title) || 0;
    } catch { /* keep going without views */ }
  }
  Object.assign(report, { at: today(), total: A.length, wiki: withT.length });
  if (playtestOn) {
    try {
      const d = await playtest(env, text);
      const cnt = {}, miss = {};
      let hit = 0;
      for (const t of d.answers) { const m = match(A, t); if (m) { hit++; cnt[nkey(m.name)] = (cnt[nkey(m.name)] || 0) + 1; } else { const k = norm(t); if (k) miss[k] = (miss[k] || 0) + 1; } }
      for (const a of A) a.bot = cnt[nkey(a.name)] || 0;
      Object.assign(report, {
        bots: d.answers.length, coverage: d.answers.length ? Math.round((100 * hit) / d.answers.length) : 0,
        distinct: Object.keys(cnt).length + Object.keys(miss).length,
        missing: Object.entries(miss).sort((x, y) => y[1] - x[1]).slice(0, 12).map((x) => x[0]),
        junk: (d.decoys || []).filter((t) => match(A, t)).slice(0, 10),
      });
    } catch { report.botError = 1; }
  }
  const mP = Math.max(0, ...A.map((a) => a.pv || 0)), mL = Math.max(0, ...A.map((a) => a.links || 0)), mB = Math.max(0, ...A.map((a) => a.bot || 0));
  const score = (a) => {
    const lk = mL > 0 ? Math.log10((a.links || 0) + 1) / Math.log10(mL + 1) : 0;
    const s = [a.pv != null && mP > 0 ? Math.log10(a.pv + 1) / Math.log10(mP + 1) : (a.title && mP > 0 ? 0.2 : 0.6) * lk];
    if (report.bots && mB > 0) s.push(Math.sqrt((a.bot || 0) / mB));
    return s.reduce((x, y) => x + y) / s.length;
  };
  const ranked = A.map((a) => [a, score(a)]).sort((x, y) => y[1] - x[1]), n = ranked.length;
  // r = popularity percentile (0 = best known); the game maps it to Common/Uncommon/Rare/Epic/Legendary.
  ranked.forEach(([a], i) => { a.tier = i < Math.max(1, Math.round(n * 0.15)) ? 1 : i < Math.round(n * 0.5) ? 2 : 3; a.r = n > 1 ? +Math.min(1, i / (Math.min(n, RANK_N) - 1)).toFixed(3) : 0; });
  report.ranked = n;
  return A;
}

// Single categories from content/categories.json.
async function buildWikidata(env, c) {
  const w = c.wikidata || {};
  const max = Math.min(ANSWER_CAP, Math.max(10, +(c.max || w.max) || ANSWER_CAP)), min = Math.max(0, +(c.min ?? w.min ?? 1));
  let extra = "";
  for (const f of Array.isArray(w.filters) ? w.filters : []) {
    const [prop, val] = f;
    if (!/^P\d+$/.test(prop || "")) throw new Error("bad filter property " + prop);
    const hit = (await wdSearch(String(val)))[0];
    if (!hit) throw new Error("could not find filter value " + val);
    extra += ` ?item wdt:${prop} wd:${hit.id} .`;
  }
  if (w.pattern) {
    // A hand-written pattern binding ?item, e.g. "?item wdt:P144 ?v . ?v wdt:P136 {{visual novel}} ."
    let inner = String(w.pattern), first = null;
    for (const m of [...inner.matchAll(/\{\{([^}]+)\}\}/g)]) {
      const hit = (await wdSearch(m[1].trim()))[0];
      if (!hit) throw new Error("could not find " + m[1]);
      first = first || hit;
      inner = inner.replace(m[0], "wd:" + hit.id);
    }
    const wp = await wikipediaRows(c, inner, await patternRows(inner, min, max), min);
    const rows = wp.rows;
    const report = { cls: first?.id, clsLabel: first?.label, clsDesc: first?.desc, rel: "pattern", wp: { cats: wp.cats, added: wp.added, error: wp.error } };
    const fb = await finishBuild(env, rows, c.text, c.playtest !== false, report);
    const answers = applyOverrides(c.people ? addShortNames(fb) : fb, c);
    report.total = answers.length;
    if (answers.length < MIN_ANSWERS) throw new Error(`only ${answers.length} answers for "${c.text}" (needs ${MIN_ANSWERS})`);
    return { answers, report, source: { type: "wikidata", cls: first?.id || "Q5", label: first?.label || "", rel: "pattern", vpattern: inner } };
  }
  const cands = (await wdSearch(String(w.class || w.cls || ""))).slice(0, w.cls ? 1 : 3);
  if (!cands.length) throw new Error("could not find a Wikidata class for " + (w.class || w.cls));
  const rels = w.rel ? [w.rel] : ["instance", "subclass", "instance+sub"];
  let rows = [], used = null, rel = null, inner = "";
  outer: for (const cand of cands) for (const r of rels) {
    if (!PATHS[r]) throw new Error("unknown rel " + r);
    inner = `${extra} ?item ${PATHS[r]} wd:${cand.id} .`;
    rows = await patternRows(inner, min, max);
    if (rows.length >= MIN_ANSWERS || (w.rel && rows.length)) { used = cand; rel = r; break outer; }
  }
  if (!used) throw new Error(`no answers found for "${w.class || w.cls}" (tried ${cands.map((x) => x.label + " " + x.id).join(", ")})`);
  const wp = await wikipediaRows(c, inner, rows, min);
  rows = wp.rows;
  const report = { cls: used.id, clsLabel: used.label, clsDesc: used.desc, rel, wp: { cats: wp.cats, added: wp.added, error: wp.error } };
  const A = await finishBuild(env, rows, c.text, c.playtest !== false, report);
  const answers = applyOverrides(c.people ? addShortNames(A) : A, c);
  report.total = answers.length;
  if (answers.length < MIN_ANSWERS) throw new Error(`only ${answers.length} answers for "${c.text}" (needs ${MIN_ANSWERS})`);
  return { answers, report, source: { type: "wikidata", cls: used.id, label: used.label, rel, sub: rel === "instance+sub", extra, vpattern: inner } };
}

// ---------------- Wikipedia categories as a second source ----------------
// Wikidata often misses a detail that Wikipedia's categories have (a UFC striker tagged "kickboxer" but not
// "Thai boxer", or neither). For "X who was also a Y" questions the build also reads Y's Wikipedia people
// category (e.g. Category:Muay Thai practitioners, with subcategories) and adds every page in it that
// Wikidata says is an X. Questions can also name categories themselves: wp: { cats: [...], base: "?item ...", deep: 2 }.
async function wikipediaRows(c, inner, rows, min) {
  try { return await wikipediaRowsInner(c, inner, rows, min); } catch (e) { return { rows, added: 0, cats: [], error: String(e.message || e).slice(0, 200) }; }
}
async function wikipediaRowsInner(c, inner, rows, min) {
  let cats = [].concat(c.wp?.cats || []), base = c.wp?.base || null;
  const deep = Math.min(3, Math.max(0, c.wp?.deep ?? 2));
  if (!cats.length) {
    const occ = [...String(inner).matchAll(/wdt:P106 wd:(Q\d+)/g)].map((m) => m[1]);
    if (occ.length < 2) return { rows, added: 0, cats: [] };
    base = base || `?item wdt:P106 wd:${occ[0]} .`;
    const r = await sparql(`SELECT ?t WHERE { VALUES ?o { ${occ.slice(1).map((q) => "wd:" + q).join(" ")} } ?o wdt:P1792 ?cat . ?art schema:about ?cat ; schema:isPartOf <https://en.wikipedia.org/> ; schema:name ?t }`);
    cats = r.map((x) => String(x.t.value).replace(/^Category:/, ""));
  }
  if (!cats.length || !base) return { rows, added: 0, cats };
  const titles = new Set();
  for (const name of cats) {
    const cat = await resolveCat("wikipedia", name).catch(() => null);
    if (!cat) continue;
    for (const t of (await catMembers("wikipedia", cat.title, deep)).keys()) titles.add(t);
  }
  const have = new Set(rows.map((r) => qidOf(r.item.value))), found = [];
  const T = [...titles];
  for (let i = 0; i < T.length; i += 200) {
    const vals = T.slice(i, i + 200).map((t) => JSON.stringify(t) + "@en").join(" ");
    const r = await sparql(`SELECT DISTINCT ?item WHERE { VALUES ?t { ${vals} } ?art schema:name ?t ; schema:isPartOf <https://en.wikipedia.org/> ; schema:about ?item . ${base} }`);
    for (const x of r) { const q = qidOf(x.item.value); if (!have.has(q)) { have.add(q); found.push(q); } }
  }
  let extra = [];
  for (let i = 0; i < found.length; i += 150) extra = extra.concat(await patternRows(`VALUES ?item { ${found.slice(i, i + 150).map((q) => "wd:" + q).join(" ")} }`, Math.min(min, 2), 150));
  const all = rows.concat(extra).sort((a, b) => +b.links.value - +a.links.value);
  return { rows: all, added: extra.length, cats };
}

/* ---------------- Fandom wikis (MediaWiki API on <wiki>.fandom.com) ---------------- */
// Question: { fandom: { wiki: "onepiece", cat: "Marines" | ["A","B"] (in all), any: [...] (in at least one), not: [...], deep: 1 (include subcategories), rank: "length", rankWithin: ["Show people"], people: false (not names, so no one-word short forms), ask: "[[Prop::Value]]" (Semantic MediaWiki) } }
const FANDOM_OK = /^[a-z0-9-]{2,60}$/;
async function fapi(wiki, params) {
  if (!FANDOM_OK.test(wiki)) throw new Error("bad fandom wiki name " + wiki);
  const base = wiki === "wikipedia" ? "https://en.wikipedia.org/w/api.php?" : `https://${wiki}.fandom.com/api.php?`;
  const u = base + new URLSearchParams({ format: "json", formatversion: "2", ...params });
  return cached("mw", u, () => fapiLive(wiki, u));
}
async function fapiLive(wiki, u) {
  for (let i = 0; ; i++) {
    const r = await fetch(u, { headers: { "User-Agent": UA } });
    if (r.ok) return r.json();
    if (i >= 6 || (r.status !== 429 && r.status < 500)) throw new Error(`${wiki}.fandom.com ${r.status}`);
    const ra = +(r.headers.get("retry-after") || 0);
    await new Promise((res) => setTimeout(res, Math.min(30000, Math.max(ra * 1000, 2000 * 2 ** i))));
  }
}
const catCache = new Map();
// Find the category by its exact title (no guessing: a near match is usually the wrong list).
async function resolveCat(wiki, name, fuzzy = false) {
  const k = wiki + "|" + name;
  if (catCache.has(k)) return catCache.get(k);
  const title = "Category:" + String(name).replace(/^Category:/i, "").replace(/_/g, " ");
  let res = null;
  const d = await fapi(wiki, { action: "query", prop: "categoryinfo", titles: title, redirects: "1" });
  const pg = (d.query?.pages || [])[0];
  if (pg && pg.categoryinfo && (pg.categoryinfo.pages > 0 || pg.categoryinfo.subcats > 0)) res = { title: pg.title, size: pg.categoryinfo.pages, exact: true };
  if (!res && fuzzy) {
    const s = await fapi(wiki, { action: "query", generator: "search", gsrsearch: String(name).replace(/^Category:/i, ""), gsrnamespace: "14", gsrlimit: "10", prop: "categoryinfo" });
    const c = (s.query?.pages || []).filter((p) => (p.categoryinfo?.pages || 0) >= 10).sort((a, b) => (a.index || 0) - (b.index || 0))[0];
    if (c) res = { title: c.title, size: c.categoryinfo.pages, exact: false };
  }
  catCache.set(k, res);
  return res;
}
const memCache = new Map();
// Pages in a category, optionally including its subcategories (deep = how many levels down).
async function catMembers(wiki, title, deep = 0) {
  const own = await catPages(wiki, title);
  if (!deep) return own;
  const out = new Map(own), seen = new Set([title]);
  let level = [title];
  for (let d = 0; d < deep && level.length; d++) {
    const next = [];
    for (const c of level) {
      const r = await fapi(wiki, { action: "query", list: "categorymembers", cmtitle: c, cmtype: "subcat", cmlimit: "500" });
      for (const m of r.query?.categorymembers || []) if (!seen.has(m.title) && seen.size < 200) { seen.add(m.title); next.push(m.title); }
    }
    for (const c of next) for (const [t, l] of await catPages(wiki, c)) out.set(t, l);
    level = next;
  }
  return out;
}
// Semantic MediaWiki query (wikis that have it, e.g. Narutopedia): "[[Affiliation::Konohagakure]][[Category:Characters]]".
async function smwAsk(wiki, query) {
  if (/\|/.test(query)) throw new Error("ask query must not contain |");
  const titles = [];
  for (let off = 0; off < 5000;) {
    const d = await fapi(wiki, { action: "ask", query: `${query}|limit=500|offset=${off}` });
    titles.push(...Object.keys(d.query?.results || {}));
    if (d["query-continue-offset"] == null) break;
    off = d["query-continue-offset"];
  }
  const out = new Map();
  for (let i = 0; i < titles.length; i += 50) {
    const d = await fapi(wiki, { action: "query", prop: "info|pageprops", ppprop: "disambiguation", titles: titles.slice(i, i + 50).join("|") });
    for (const p of d.query?.pages || []) if (!p.missing && !p.redirect && p.ns === 0 && !(p.pageprops && "disambiguation" in p.pageprops)) out.set(p.title, p.length || 0);
  }
  return out;
}
async function catPages(wiki, title) {
  const k = wiki + "|" + title;
  if (memCache.has(k)) return memCache.get(k);
  const out = new Map();
  let cont = {};
  for (let i = 0; i < 12; i++) {
    const d = await fapi(wiki, { action: "query", generator: "categorymembers", gcmtitle: title, gcmnamespace: "0", gcmlimit: "500", prop: "info|pageprops", ppprop: "disambiguation", ...cont });
    for (const p of d.query?.pages || []) if (!p.redirect && !(p.pageprops && "disambiguation" in p.pageprops)) out.set(p.title, p.length || 0);
    if (!d.continue) break;
    cont = d.continue;
  }
  memCache.set(k, out);
  return out;
}
// Popularity on a wiki: how many articles link to the page (main characters are linked from thousands,
// minor ones from a handful). Counted up to 4000; page length breaks ties. Cached per wiki for the whole build.
const linkCache = new Map();
async function linkFrom(wiki, title) {
  const k = wiki + "|" + title;
  if (!linkCache.has(k)) linkCache.set(k, (async () => {
    const out = [];
    let cont = {};
    for (let i = 0; i < 8; i++) {
      const d = await fapi(wiki, { action: "query", list: "backlinks", bltitle: title, blnamespace: "0", bllimit: "500", blfilterredir: "nonredirects", ...cont });
      for (const b of d.query?.backlinks || []) out.push(b.title);
      if (!d.continue) break;
      cont = d.continue;
    }
    return out;
  })().catch(() => { linkCache.delete(k); return null; })); // unknown, not zero: don't rank it as obscure
  return linkCache.get(k);
}
const linkCount = async (wiki, title) => (await linkFrom(wiki, title) || []).length;
async function poolMap(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
// Other names from the wiki's redirects ("Ero-Sennin" -> Jiraiya, "Kakashi Sensei" -> Kakashi Hatake),
// skipping any that is another answer's name. Best effort: a failed lookup just adds nothing.
async function addRedirects(wiki, titles, A) {
  const byName = new Map(A.map((a) => [nkey(a.name), a])), taken = new Set(A.flatMap((a) => [a.name, ...(a.aliases || [])].map(nkey)));
  const strip = (t) => String(t).replace(/\s*\([^)]*\)\s*$/, "").trim();
  const list = titles.map((x) => x[0]);
  try {
    await poolMap(Array.from({ length: Math.ceil(list.length / 50) }, (_, i) => list.slice(i * 50, i * 50 + 50)), 3, async (b) => {
      let cont = {};
      for (let i = 0; i < 6; i++) {
        const d = await fapi(wiki, { action: "query", prop: "redirects", titles: b.join("|"), rdlimit: "max", rdnamespace: "0", ...cont });
        for (const p of d.query?.pages || []) {
          const a = byName.get(nkey(strip(p.title)).slice(0, 60)) || byName.get(nkey(strip(p.title).slice(0, 60)));
          if (!a) continue;
          for (const r of p.redirects || []) {
            const n = strip(r.title), k = nkey(n);
            if (!k || k.length < 3 || n.length > 40 || /[/#]/.test(n) || taken.has(k)) continue;
            taken.add(k); if ((a.aliases = a.aliases || []).length < 20) a.aliases.push(n);
          }
        }
        if (!d.continue) break;
        cont = d.continue;
      }
    });
  } catch { /* keep what we have */ }
  return A;
}
// The fan wiki for a work, guessed from its name ("One Piece" -> onepiece.fandom.com) and checked by the wiki's own name.
const wikiCache = new Map();
async function findWiki(label) {
  const base = String(label).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\s*[:(].*$/, "").trim();
  if (wikiCache.has(base)) return wikiCache.get(base);
  const w = norm(base).split(" ").filter(Boolean), want = nkey(base);
  // Whole name, hyphenated, without "the", then shorter and shorter ("Dragon Ball Z" -> dragonball).
  const pre = w.map((_, i) => w.slice(0, w.length - i).join(""));
  const cands = [...new Set([w.join(""), w.join("-"), w.filter((x) => !["the", "a", "an"].includes(x)).join(""), ...pre].filter((x) => x && FANDOM_OK.test(x)))];
  let found = null;
  const tried = [];
  for (const c of cands) {
    try {
      const d = await fapi(c, { action: "query", meta: "siteinfo", siprop: "general" });
      tried.push(c + ":" + (d.query?.general?.sitename || "?"));
      const name = nkey(String(d.query?.general?.sitename || "").replace(/\b(wiki|fandom)\b/gi, ""));
      if (name && (name.includes(want) || want.includes(name)) && Math.min(name.length, want.length) >= 4) { found = c; break; }
    } catch (e) { tried.push(c + ":" + String(e.message || e).slice(0, 60)); }
  }
  findWiki.last = tried.join(", ");
  wikiCache.set(base, found);
  return found;
}
// Characters of a work from its fan wiki's Characters category (one level of subcategories), longest pages first.
// Canon-only where the wiki marks non-canon pages.
async function fandomCharacters(label, max) {
  const wiki = await findWiki(label);
  if (!wiki) return null;
  // "Characters" (and one level below), plus by-gender lists, which some wikis use instead (One Piece).
  const m = new Map();
  for (const n of ["Characters", "Male Characters", "Female Characters", "Male characters", "Female characters"]) {
    const r = await resolveCat(wiki, n).catch(() => null);
    if (r) for (const [t, l] of await catMembers(wiki, r.title, n === "Characters" ? 1 : 0)) m.set(t, l);
  }
  if (!m.size) { findWiki.last = (findWiki.last || "") + " | " + wiki + ": no character categories"; return null; }
  for (const n of ["Non-Canon Characters", "Non-canon characters", "Anime Only", "Filler characters", "Unnamed Characters"]) {
    const x = await resolveCat(wiki, n).catch(() => null);
    if (x) for (const t of (await catMembers(wiki, x.title)).keys()) m.delete(t);
  }
  const titles = [...m].filter(([t]) => !JUNK_TITLE.test(t) && !/^(characters|list)\b/i.test(t)).sort((a, b) => b[1] - a[1]).slice(0, max).map(([t, len]) => [t, len, 0]);
  return { wiki, answers: await addRedirects(wiki, titles, fandomAnswers(titles, true)) };
}
const JUNK_TITLE = /\/|^(list|lists|timeline|gallery|history) of\b|\b(episode|chapter|volume) \d/i;
const SMALL = new Set(["d", "no", "of", "the", "von", "de", "el", "la", "jr", "sr", "san", "sama", "kun", "chan"]);
function fandomAnswers(titles, people = true) {
  const base = titles.map(([t, len, links]) => ({ t, len, links, name: t.replace(/\s*\([^)]*\)\s*$/, "").trim().slice(0, 60) })).filter((a) => nkey(a.name).length >= 1);
  // Short forms: each word of a name, and the part after "X: " in technique names, if no other answer shares it.
  const parts = (n) => {
    const out = new Set();
    const after = n.includes(":") ? n.split(":").pop().trim() : "";
    if (after) { out.add(after); out.add(after.replace(/\s+(technique|jutsu)$/i, "")); }
    if (people && !/'s\b/i.test(n)) n.split(/[\s:]+/).map((w) => w.replace(/[.,]$/, "")).filter((w) => nkey(w).length >= 3 && !SMALL.has(norm(w))).forEach((w) => out.add(w));
    else { const t = n.replace(/\s+(arc|saga|clan|village|pirates|island|kingdom|technique|jutsu)$/i, "").replace(/^(the|land of( the)?)\s+/i, ""); if (nkey(t).length >= 3) { out.add(t); if (/(technique|jutsu)$/i.test(n)) out.add(t + " Jutsu"); } }
    return [...out].filter((x) => nkey(x) && nkey(x) !== nkey(n));
  };
  // Who may use each short form. A word only one answer has is theirs. A shared word ("Kenpachi", "Rukia")
  // goes to the best-known answer if it starts that answer's name and isn't a family name others start with too
  // (so "Uchiha" or "Charlotte" stay unclaimed). base is already sorted best known first.
  const sharers = new Map();
  for (const a of base) for (const p of new Set(parts(a.name).map(nkey))) { if (!sharers.has(p)) sharers.set(p, []); sharers.get(p).push(a); }
  const first = (a) => nkey(a.name.split(/[\s:]+/)[0]);
  const owner = new Map();
  for (const [p, list] of sharers) {
    if (list.length === 1) { owner.set(p, list[0]); continue; }
    const lead = list.filter((a) => first(a) === p);
    if (lead.length === 1 || (lead.length === list.length && list.length <= 3)) owner.set(p, lead[0]);
  }
  const seen = new Set(), A = [];
  for (const a of base) {
    const k = nkey(a.name);
    if (seen.has(k)) continue;
    seen.add(k);
    const ali = parts(a.name).filter((p) => owner.get(nkey(p)) === a && !seen.has(nkey(p)));
    if (a.t !== a.name) ali.push(a.t);
    A.push({ name: a.name, aliases: [...new Set(ali)].slice(0, 8), tier: 2 });
  }
  // Already in popularity order (links, then page length).
  A.forEach((a, i) => { a.r = A.length > 1 ? +(i / (A.length - 1)).toFixed(3) : 0; a.tier = i < A.length * 0.15 ? 1 : i < A.length * 0.5 ? 2 : 3; });
  return A;
}
async function buildFandom(env, c) {
  const f = c.fandom || {}, wiki = String(f.wiki || "").toLowerCase();
  const all = [].concat(f.cat || []), any = [].concat(f.any || []), not = [].concat(f.not || []);
  if (!all.length && !any.length && !f.ask) throw new Error("fandom question needs cat, any or ask");
  const deep = Math.min(3, Math.max(0, +f.deep || 0));
  const used = [], notes = [];
  const get = async (name, fuzzy) => {
    const r = await resolveCat(wiki, name, fuzzy);
    if (r) { used.push(r.title); if (!r.exact) notes.push(`"${name}" → ${r.title}`); }
    return r;
  };
  let set = f.ask ? await smwAsk(wiki, String(f.ask)) : null;
  if (f.ask) used.push("ask: " + f.ask);
  for (const n of all) {
    const r = await get(n, false);
    if (!r) throw new Error(`no category like "${n}" on ${wiki}.fandom.com`);
    const m = await catMembers(wiki, r.title, deep);
    set = set ? new Map([...set].filter(([t]) => m.has(t))) : new Map(m);
  }
  if (any.length) {
    const u = new Map();
    for (const n of any) { const r = await get(n, false); if (r) for (const [t, l] of await catMembers(wiki, r.title, deep)) u.set(t, l); else notes.push(`"${n}" not found`); }
    set = set ? new Map([...set].filter(([t]) => u.has(t))) : u;
  }
  for (const n of not) {
    const r = await get(n, false);
    if (!r) { notes.push(`exclude "${n}" not found`); continue; }
    const m = await catMembers(wiki, r.title); // exclusions never include subcategories
    for (const t of m.keys()) set.delete(t);
  }
  const max = Math.min(ANSWER_CAP, Math.max(20, +f.max || ANSWER_CAP));
  // Overview pages filed in their own category ("Kidō" in Category:Kidō, "Miscellaneous Quincy") aren't answers.
  const own = new Set(used.map((c) => nkey(c.replace(/^Category:/, "")).replace(/s$/, "")));
  const cand = [...set].filter(([t, len]) => !JUNK_TITLE.test(t) && !/^miscellaneous\b/i.test(t) && !own.has(nkey(t).replace(/s$/, "")) && len >= (+f.minBytes || 0));
  // rank: "links" (default; how many articles link here) or "length" (better for songs, where list pages
  // link every obscure track but famous singles have long articles).
  // rankWithin: count only links from pages in these categories (a show's own pages), so crossover guests
  // rank low and the show's main characters rank high.
  const byLen = f.rank === "length";
  let scope = null;
  if (f.rankWithin) { scope = new Set(); for (const n of [].concat(f.rankWithin)) { const r = await resolveCat(wiki, n); if (r) for (const t of (await catMembers(wiki, r.title)).keys()) scope.add(t); } }
  const links = byLen ? cand.map(() => 0) : await poolMap(cand, 3, async ([t]) => { let L = await linkFrom(wiki, t); if (!L) L = await linkFrom(wiki, t); if (!L) throw new Error(`couldn't count links for ${t} on ${wiki}.fandom.com`); return scope ? L.filter((x) => scope.has(x)).length * 10000 + Math.min(9999, L.length) : L.length; });
  const titles = cand.map(([t, len], i) => [t, len, links[i]]).sort((a, b) => b[2] - a[2] || b[1] - a[1]).slice(0, max);
  const answers = applyOverrides(await addRedirects(wiki, titles, fandomAnswers(titles, f.people !== false)), c);
  const report = { at: today(), total: answers.length, wiki, cats: used, notes };
  if (answers.length < MIN_ANSWERS) throw new Error(`only ${answers.length} answers for "${c.text}" (needs ${MIN_ANSWERS})${notes.length ? "; " + notes.join("; ") : ""}`);
  return { answers, report, source: { type: "fandom", wiki, cats: used } };
}
// Y Combinator companies, from the community feed at yc-oss.github.io (YC's own directory index, refreshed daily).
// c.yc: { industry, tag, status, top, max } — each filter optional; industry/tag may be lists (any of).
// Fame is approximated by YC's "top company" flag, then team size.
let ycAll = null;
async function ycCompanies() {
  if (ycAll) return ycAll;
  let last = "";
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch("https://yc-oss.github.io/api/companies/all.json", { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(120000) });
      if (r.ok) return (ycAll = await r.json());
      last = "YC list " + r.status;
    } catch (e) { last = String(e.message || e); }
    await new Promise((ok) => setTimeout(ok, 5000 * (i + 1)));
  }
  throw new Error(last || "couldn't load the YC company list");
}
// Household-name YC companies rank first (in this order); team size alone would put big but unknown firms ahead of Reddit.
const YC_FAMOUS = ["Airbnb", "Stripe", "DoorDash", "Coinbase", "Reddit", "Dropbox", "Twitch", "Instacart", "GitLab", "Cruise", "Scale AI", "Brex", "Gusto", "Zapier", "Rippling", "Deel", "Faire", "Docker", "Heroku", "OpenSea", "Replit", "Supabase", "PagerDuty", "Webflow", "Retool", "Segment", "Mixpanel", "Weebly", "Codecademy", "Justin.tv", "Pebble", "Razorpay", "Meesho", "Groww", "Rappi", "Zepto", "Flexport", "Checkr", "Fivetran", "PostHog", "Algolia", "Mercury", "Whatnot", "Boom Supersonic", "Ginkgo Bioworks", "Helion Energy", "Oklo", "Amplitude", "Lattice", "Ironclad", "Disqus", "Scribd", "Flock Safety", "Podium", "Matterport", "Embark Trucks"].map((n) => nkey(n));
const tierOfR = (r) => (r < 0.1 ? 1 : r < 0.3 ? 2 : r < 0.6 ? 3 : r < 0.85 ? 4 : 5);
async function buildYC(env, c) {
  const f = c.yc || {}, low = (x) => [].concat(x || []).map((v) => String(v).toLowerCase());
  const inds = low(f.industry), tags = low(f.tag), st = low(f.status);
  const max = Math.min(1500, Math.max(20, +f.max || 600));
  const rows = (await ycCompanies()).filter((x) => x && x.name && !x.nonprofit &&
    (!inds.length || [x.industry, x.subindustry, ...(x.industries || [])].some((v) => inds.includes(String(v || "").toLowerCase()))) &&
    (!tags.length || (x.tags || []).some((v) => tags.includes(String(v).toLowerCase()))) &&
    (!st.length || st.includes(String(x.status || "").toLowerCase())) &&
    (!f.top || x.top_company) &&
    (!f.years || ((y) => y >= f.years[0] && y <= f.years[1])(+(String(x.batch || "").match(/\d{4}/) || [0])[0])));
  const fam = (x) => { const i = YC_FAMOUS.indexOf(nkey(x.name)); return i < 0 ? 1e9 : i; };
  rows.sort((a, b) => fam(a) - fam(b) || (b.top_company ? 1 : 0) - (a.top_company ? 1 : 0) || (+b.team_size || 0) - (+a.team_size || 0));
  const seen = new Set(), list = [];
  for (const x of rows) { const k = nkey(x.name); if (!k || seen.has(k)) continue; seen.add(k); list.push(x); if (list.length >= max) break; }
  const n = list.length;
  let answers = list.map((x, i) => {
    const al = new Set((x.former_names || []).filter(Boolean).map(String));
    const bare = String(x.name).replace(/(\s+(ai|inc\.?|labs|hq)|\.(ai|com|io|co|so|dev|app))$/i, "").trim();
    if (bare !== x.name && nkey(bare).length >= 4) al.add(bare);
    const r = n > 1 ? +(i / (n - 1)).toFixed(3) : 0;
    return { name: String(x.name).slice(0, 60), aliases: [...al].slice(0, 6), r, tier: tierOfR(r) };
  });
  answers = applyOverrides(answers, c);
  const report = { at: today(), total: answers.length, matched: rows.length };
  if (answers.length < MIN_ANSWERS) throw new Error(`only ${answers.length} answers for "${c.text}" (needs ${MIN_ANSWERS})`);
  return { answers, report, source: { type: "yc", filter: { industry: f.industry || null, tag: f.tag || null, status: f.status || null, years: f.years || null } } };
}
// Categories with 15+ pages on a wiki, saved by the build so question ideas can be checked against real ones.
async function fandomCategories(wiki) {
  const out = [];
  let cont = {};
  for (let i = 0; i < 20; i++) {
    const d = await fapi(wiki, { action: "query", list: "allcategories", acmin: "15", aclimit: "500", acprop: "size", ...cont });
    for (const c of d.query?.allcategories || []) out.push([c.category, c.pages]);
    if (!d.continue) break;
    cont = d.continue;
  }
  return out.sort((a, b) => b[1] - a[1]);
}

/* ---------------- Topics: one subject -> many questions ---------------- */
const an = (s) => (/^[aeiou]/i.test(s) ? "an " : "a ") + s;
// Things linked from the topic's items that make good "Name a ..." questions.
const ROLES = {
  P178: (c) => `Name ${an(c)} developer`, P123: (c) => `Name ${an(c)} publisher`,
  P725: (c) => `Name a voice actor from ${an(c)}`, P86: (c) => `Name a composer who wrote music for ${an(c)}`,
  P57: (c) => `Name ${an(c)} director`, P58: (c) => `Name ${an(c)} writer`, P50: (c) => `Name ${an(c)} author`,
  P110: (c) => `Name ${an(c)} illustrator`, P162: (c) => `Name ${an(c)} producer`, P170: (c) => `Name ${an(c)} creator`,
  P179: (c) => `Name ${an(c)} series`, P4969: (c) => `Name an adaptation of ${an(c)}`, P175: (c) => `Name ${an(c)} performer`,
  P161: (c) => `Name an actor from ${an(c)}`, P272: (c) => `Name ${an(c)} production company`, P176: (c) => `Name ${an(c)} manufacturer`,
  P287: (c) => `Name ${an(c)} designer`,
  P112: (c) => `Name someone who founded ${an(c)}`, P169: (c) => `Name a CEO of ${an(c)}`,
  P2176: (c) => `Name a drug used to treat ${an(c)}`, P780: (c) => `Name a symptom of ${an(c)}`, P1995: (c) => `Name a medical specialty that treats ${an(c)}`,
};
// Slices of a topic's main list: property -> [question text, family].
const SLICES = {
  P136: [null, "genre"],
  P178: [(c, l) => `Name ${an(c)} by ${l}`, "maker"], P123: [(c, l) => `Name ${an(c)} published by ${l}`, "maker"],
  P50: [(c, l) => `Name ${an(c)} by ${l}`, "maker"], P57: [(c, l) => `Name ${an(c)} directed by ${l}`, "maker"],
  P272: [(c, l) => `Name ${an(c)} from ${l}`, "maker"], P176: [(c, l) => `Name ${an(c)} made by ${l}`, "maker"],
  P264: [(c, l) => `Name ${an(c)} signed to ${l}`, "maker"],
  P179: [(c, l) => `Name ${an(c)} in the ${l} series`, "series"], P1441: [(c, l) => `Name ${an(c)} from ${l}`, "series"],
  P1080: [(c, l) => `Name ${an(c)} from the ${l}`, "series"],
  P400: [(c, l) => `Name ${an(c)} on ${l}`, "platform"], P449: [(c, l) => `Name ${an(c)} that aired on ${l}`, "platform"],
  P495: [(c, l, tl) => `Name ${an(c)} from ${tl}`, "country"], P27: [(c, l, tl) => `Name ${an(c)} from ${tl}`, "country"],
  P17: [(c, l, tl) => `Name ${an(c)} in ${tl}`, "country"],
  P102: [(c, l) => `Name ${an(c)} from the ${l}`, "party"], P39: [(c, l) => `Name someone who served as ${l}`, "office"],
  P166: [(c, l, tl, ppl) => `Name ${an(c)} ${ppl ? "who" : "that"} won the ${l}`, "award"],
  P135: [(c, l) => `Name ${an(c)} associated with ${l}`, "movement"],
  P31: [(c, l) => `Name ${an(l.toLowerCase())}`, "type"],
  // people
  P19: [(c, l) => `Name ${an(c)} born in ${l}`, "birthplace"], P69: [(c, l) => `Name ${an(c)} who studied at ${l}`, "school"],
  P106: [(c, l) => `Name ${an(c)} who was also ${an(l.toLowerCase())}`, "also"],
  // works
  P161: [(c, l) => `Name ${an(c)} starring ${l}`, "cast"], P86: [(c, l) => `Name ${an(c)} with music by ${l}`, "music"],
  P840: [(c, l) => `Name ${an(c)} set in ${l}`, "setting"], P921: [(c, l) => `Name ${an(c)} about ${l}`, "subject"],
  // places
  P131: [(c, l) => `Name ${an(c)} in ${l}`, "region"], P30: [(c, l) => `Name ${an(c)} in ${l}`, "continent"],
  // wars, government, medicine
  P710: [(c, l, tl) => `Name ${an(c)} involving ${tl}`, "participant"], P1142: [(c, l) => `Name ${an(c)} associated with ${l}`, "ideology"],
  P780: [(c, l) => `Name ${an(c)} that causes ${l.toLowerCase()}`, "symptom"], P1995: [(c, l) => `Name ${an(c)} treated in ${l.toLowerCase()}`, "specialty"],
  // art, business, countries, tech, travel
  P276: [(c, l) => `Name ${an(c)} in ${l}`, "location"], P195: [(c, l) => `Name ${an(c)} in the collection of ${l}`, "location"],
  P452: [(c, l) => `Name ${an(c)} in ${l.toLowerCase()}`, "industry"], P159: [(c, l) => `Name ${an(c)} headquartered in ${l}`, "location"],
  P37: [(c, l) => `Name ${an(c)} where ${l} is an official language`, "language"], P38: [(c, l) => `Name ${an(c)} that uses the ${l}`, "currency"],
  P463: [(c, l, tl) => `Name ${an(c)} that's a member of ${tl}`, "membership"], P122: [(c, l) => `Name ${an(c)} that's ${an(l.toLowerCase())}`, "government"],
  P3966: [(c, l) => `Name ${an(c)} that supports ${l.toLowerCase()}`, "paradigm"], P114: [(c, l) => `Name ${an(c)} in ${l}`, "alliance"],
  P170: [(c, l) => `Name ${an(c)} by ${l}`, "maker"],
  // food
  P2012: [(c, l) => `Name ${an(c)} from ${l}`, "cuisine"], P527: [(c, l) => `Name ${an(c)} made with ${l.toLowerCase()}`, "ingredient"],
  P186: [(c, l) => `Name ${an(c)} made with ${l.toLowerCase()}`, "ingredient"],
  P118: [(c, l) => `Name ${an(c)} in the ${l}`, "league"], P54: [(c, l) => `Name ${an(c)} who played for ${l}`, "team"],
};
const ADULT = /eroge|hentai|porn|adult|nukige|erotic|sexual/i;
const cleanGenre = (g) => String(g).replace(/\s*\(.*?\)\s*/g, " ").replace(/\b(video game|computer game|game|fiction)\b/gi, "").replace(/\s+/g, " ").trim();
const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30);

// Decide which questions a topic gets. Cheap: a handful of Wikidata queries, no AI.
async function planTopic(t) {
  const w = t.wikidata || {};
  const cands = (await wdSearch(String(w.class || w.cls || t.name))).slice(0, w.cls ? 1 : 3);
  if (!cands.length) throw new Error("could not find a Wikidata class for " + (w.class || t.name));
  let best = null;
  const minL = Math.max(1, +t.minLinks || 1); // big topics: only items with this many Wikipedia language editions
  // Topic filters narrow the subject, e.g. Horror = films whose genre is horror film: [["P136", "horror film"]].
  let tf = "";
  for (const f of Array.isArray(w.filters) ? w.filters : []) {
    const [prop, val] = f;
    if (!/^P\d+$/.test(prop || "")) throw new Error("bad topic filter property " + prop);
    const hit = /^Q\d+$/.test(val) ? { id: val } : (await wdSearch(String(val)))[0];
    if (!hit) throw new Error("could not find topic filter value " + val);
    tf += ` ?VAR wdt:${prop} wd:${hit.id} .`;
  }
  const tfv = (v) => tf.replace(/\?VAR/g, "?" + v);
  const rels = w.rel ? [w.rel] : ["instance", "genre", "subclass"];
  for (const cand of cands) for (const r of rels) {
    try {
      const n = +((await sparql(`SELECT (COUNT(DISTINCT ?item) AS ?n) WHERE { ?item ${PATHS[r]} wd:${cand.id} .${tfv("item")} ?item wikibase:sitelinks ?l . FILTER(?l >= ${minL}) }`))[0]?.n?.value || 0);
      if (!best || n > best.n) best = { cand, r, n };
    } catch { /* try the next */ }
  }
  if (!best || best.n < MIN_ANSWERS) throw new Error(`not enough Wikidata items for "${w.class || t.name}" (best: ${best ? best.cand.label + " " + best.cand.id + " " + best.r + " = " + best.n : "none"})`);
  const cls = best.cand.id, c = t.noun ? String(t.noun) : String(best.cand.label).toLowerCase(), path = PATHS[best.r];
  const people = /^(occupation|position|canonized|religion)/.test(best.r) || t.people === true;
  const anchor = (v) => `?${v} ${path} wd:${cls} .` + tfv(v) + (minL > 1 ? ` ?${v} wikibase:sitelinks ?sl_${v} . FILTER(?sl_${v} >= ${minL})` : "");
  // Keep adult content out (common in some topics, e.g. visual novels).
  let bad = [];
  if (t.safe !== false) {
    try {
      bad = (await sparql(`SELECT DISTINCT ?g WHERE { ${anchor("item")} ?item wdt:P136 ?g . ?g rdfs:label ?gl . FILTER(LANG(?gl)="en" && REGEX(?gl, "eroge|hentai|porn|adult|nukige|erotic", "i")) }`)).map((r) => qidOf(r.g.value));
    } catch { /* no filter */ }
  }
  const safe = (v) => (bad.length ? ` FILTER NOT EXISTS { ?${v} wdt:P136 ?bad . VALUES ?bad { ${bad.map((b) => "wd:" + b).join(" ")} } }` : "");
  const specs = [{ key: "main", fam: "main", text: `Name ${an(c)}`, inner: `${anchor("item")}${safe("item")}`, need: MIN_ANSWERS, playtest: true }];
  const A = anchor("item") + safe("item");
  // Related things (developers, characters, voice actors...).
  try {
    const rows = await sparql(`SELECT ?p (COUNT(DISTINCT ?v) AS ?n) WHERE { VALUES ?p { ${Object.keys(ROLES).map((p) => "wdt:" + p).join(" ")} } ${anchor("x")} ?x ?p ?v . ?v wikibase:sitelinks ?vl . FILTER(?vl >= 1) } GROUP BY ?p`);
    for (const r of rows.map((r) => ({ p: qidOf(r.p.value), n: +r.n.value })).filter((r) => r.n >= MIN_ANSWERS && ROLES[r.p]).sort((a, b) => b.n - a.n)) {
      specs.push({ key: r.p.toLowerCase(), fam: "role", text: ROLES[r.p](c), inner: `${anchor("x")}${safe("x")} ?x wdt:${r.p} ?item .`, need: MIN_ANSWERS });
    }
  } catch { /* fewer questions */ }
  // Characters, linked either way (character "present in work", or work lists its "characters").
  const CH = (w) => `{ ?item wdt:P1441 ${w} } UNION { ${w} wdt:P674 ?item }`;
  try {
    const n = +((await sparql(`SELECT (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("w")}${safe("w")} ${CH("?w")} }`))[0]?.n?.value || 0);
    if (n >= MIN_ANSWERS) specs.push({ key: "characters", fam: "characters", text: `Name ${an(c)} character`, inner: `${anchor("w")}${safe("w")} ${CH("?w")}`, need: MIN_ANSWERS });
    // Per series ("Name a character from the Danganronpa series") and per work ("Name a character from Clannad").
    const ser = await sparql(`SELECT ?s (SAMPLE(?sl) AS ?sLabel) (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("w")}${safe("w")} ?w wdt:P179 ?s . ${CH("?w")} ?s rdfs:label ?sl . FILTER(LANG(?sl)="en") } GROUP BY ?s HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 8`);
    for (const r of ser) { const sid = qidOf(r.s.value), sl = String(r.sLabel?.value || ""); if (sl) specs.push({ key: "chars-series-" + slug(sl), fam: "characters", text: `Name a character from the ${sl} series`, inner: `?w wdt:P179 wd:${sid} . ${CH("?w")}`, need: MIN_ANSWERS }); }
    const works = await sparql(`SELECT ?w (SAMPLE(?wl) AS ?wLabel) (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("w")}${safe("w")} ${CH("?w")} ?w rdfs:label ?wl . FILTER(LANG(?wl)="en") } GROUP BY ?w HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 8`);
    for (const r of works) { const wid = qidOf(r.w.value), wl = String(r.wLabel?.value || ""); if (wl) specs.push({ key: "chars-" + slug(wl), fam: "characters", text: `Name a character from ${wl}`, inner: CH("wd:" + wid), need: MIN_ANSWERS }); }
  } catch { /* fewer questions */ }
  // Things adapted from / based on the topic (anime of a visual novel, films of a book...).
  try {
    const n = +((await sparql(`SELECT (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("x")} ?item wdt:P144 ?x . }`))[0]?.n?.value || 0);
    if (n >= MIN_ANSWERS) specs.push({ key: "based-on", fam: "inverse", text: `Name something adapted from ${an(c)}`, inner: `${anchor("x")}${safe("x")} ?item wdt:P144 ?x .`, need: MIN_ANSWERS });
  } catch { /* skip */ }
  // Slices of the main list: genre, maker, publisher, series, platform, country.
  const THE = /^(United States|United Kingdom|Netherlands|Philippines|Czech Republic|People's Republic of China|Republic of China)/;
  try {
    const rows = await sparql(`SELECT ?p ?v (SAMPLE(?vl) AS ?vLabel) (COUNT(DISTINCT ?item) AS ?n) WHERE { VALUES ?p { ${Object.keys(SLICES).map((p) => "wdt:" + p).join(" ")} } ${anchor("item")} ?item ?p ?v . ?v rdfs:label ?vl . FILTER(LANG(?vl)="en") } GROUP BY ?p ?v HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 150`);
    for (const r of rows) {
      const p = qidOf(r.p.value), v = qidOf(r.v.value), label = String(r.vLabel?.value || "");
      if (!label || v === cls || bad.includes(v) || ADULT.test(label)) continue;
      let text, fam;
      if (p === "P136") { const g = cleanGenre(label); if (!g || g.toLowerCase().includes(c) || c.includes(g.toLowerCase())) continue; text = `Name ${an(g.toLowerCase() + " " + c)}`; fam = "genre"; }
      else { const sl = SLICES[p]; if (!sl || (p === "P31" && /^(human|taxon|Wikimedia)/i.test(label)) || (p === "P106" && (v === cls || label.toLowerCase() === c))) continue; text = sl[0](c, label, (THE.test(label) ? "the " : "") + label, people); fam = sl[1]; }
      // Companies include their subsidiaries and labels ("published by Electronic Arts" counts EA Sports games).
      const via = ["P123", "P178", "P272", "P176", "P264"].includes(p) ? `wdt:${p}/wdt:P749*` : `wdt:${p}`;
      specs.push({ key: slug(p + "-" + label), fam, text, inner: `${anchor("item")} ?item ${via} wd:${v} .${safe("item")}`, need: MIN_ANSWERS });
    }
  } catch { /* fewer questions */ }
  // Slices by decade: born in (people), released (works) or founded/formed (groups, clubs, companies).
  const DATES = people ? [["P569", "born in the"]] : [["P577", "from the"], ["P580", "that started in the"], ["P571", "founded in the"]];
  for (const [dp, phrase] of DATES) {
    try {
      const rows = await sparql(`SELECT ?dec (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("item")} ?item wdt:${dp} ?d . BIND(FLOOR(YEAR(?d) / 10) * 10 AS ?dec) } GROUP BY ?dec HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 8`);
      for (const r of rows) {
        const d = +r.dec.value;
        if (!(d >= 1000 && d <= 2030)) continue;
        specs.push({ key: "decade-" + dp.toLowerCase() + "-" + d, fam: "decade", text: `Name ${an(c)} ${phrase} ${d}s`, inner: `${A} ?item wdt:${dp} ?d0 . FILTER(YEAR(?d0) >= ${d} && YEAR(?d0) < ${d + 10})`, need: MIN_ANSWERS });
      }
      if (rows.length) break; // one kind of date per topic
    } catch { /* try the next date kind */ }
  }
  // Women in people topics ("Name a female scientist").
  if (people) {
    try {
      const n = +((await sparql(`SELECT (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("item")} ?item wdt:P21 wd:Q6581072 . }`))[0]?.n?.value || 0);
      if (n >= MIN_ANSWERS) specs.push({ key: "female", fam: "gender", text: `Name a female ${c}`, inner: `${A} ?item wdt:P21 wd:Q6581072 .`, need: MIN_ANSWERS });
    } catch { /* skip */ }
  }
  // "Got a sequel", "part of a series", "got an adaptation".
  const HAS = { P156: `that got a sequel`, P179: `that's part of a series`, P4969: `that got an adaptation` };
  try {
    const rows = await sparql(`SELECT ?p (COUNT(DISTINCT ?item) AS ?n) WHERE { VALUES ?p { wdt:P156 wdt:P179 wdt:P4969 } ${anchor("item")} ?item ?p ?x . } GROUP BY ?p`);
    for (const r of rows) {
      const p = qidOf(r.p.value);
      if (+r.n.value >= MIN_ANSWERS && HAS[p]) specs.push({ key: "has-" + p.toLowerCase(), fam: "has", text: `Name ${an(c)} ${HAS[p]}`, inner: `${A} FILTER EXISTS { ?item wdt:${p} ?any }`, need: MIN_ANSWERS });
    }
  } catch { /* skip */ }
  // First-letter questions: cheap, endless variety ("Name a visual novel that starts with S").
  try {
    const rows = await sparql(`SELECT ?l (COUNT(DISTINCT ?item) AS ?n) WHERE { ${anchor("item")} ?item rdfs:label ?lab . FILTER(LANG(?lab)="en") BIND(UCASE(SUBSTR(STR(?lab), 1, 1)) AS ?l) } GROUP BY ?l HAVING(?n >= ${MIN_ANSWERS}) ORDER BY DESC(?n) LIMIT 12`);
    for (const r of rows) {
      const L = String(r.l.value);
      if (!/^[A-Z0-9]$/.test(L)) continue;
      specs.push({ key: "letter-" + L.toLowerCase(), fam: "letter", text: /\d/.test(L) ? `Name ${an(c)} whose title starts with a number` : `Name ${an(c)} that starts with ${L}`, inner: /\d/.test(L) ? `${A} ?item rdfs:label ?lb . FILTER(LANG(?lb)="en" && REGEX(STR(?lb), "^[0-9]"))` : `${A} ?item rdfs:label ?lb . FILTER(LANG(?lb)="en" && UCASE(SUBSTR(STR(?lb), 1, 1)) = "${L}")`, need: MIN_ANSWERS });
    }
  } catch { /* skip */ }
  // Interleave families so a cap keeps variety, then drop duplicates.
  const byFam = new Map();
  for (const sp of specs) { if (!byFam.has(sp.fam)) byFam.set(sp.fam, []); byFam.get(sp.fam).push(sp); }
  const mixed = [];
  for (let k = 0; mixed.length < specs.length; k++) for (const list of byFam.values()) if (list[k]) mixed.push(list[k]);
  const seenText = new Set();
  const out = mixed.filter((s) => !seenText.has(s.text) && seenText.add(s.text)).slice(0, +t.maxQuestions || 40);
  return { anchor: { id: cls, label: best.cand.label, desc: best.cand.desc, rel: best.r, n: best.n }, specs: out };
}

// One topic question: fetch answers for its pattern, rank them, and check it has enough.
async function buildTopicQuestion(env, spec) {
  // The topic's "well-known" bar decides which questions exist, not which answers count: any matching item
  // with a Wikipedia article is accepted (best known first, up to ANSWER_CAP).
  // A floor of 3 Wikipedia language editions keeps the lookup quick enough for the shared query service
  // (with no floor, big classes like "actor" time out) while still counting far more than the topic's bar.
  const open = String(spec.inner).replace(/ \?(\w+) wikibase:sitelinks \?sl_\1 \. FILTER\(\?sl_\1 >= (\d+)\)/g, (m, v, n) => ` ?${v} wikibase:sitelinks ?sl_${v} . FILTER(?sl_${v} >= ${spec.fam === "letter" ? +n : Math.min(3, +n)})`);
  // ("Starts with a letter" questions keep the topic's bar: over all famous people or scientists the name test
  // is too heavy for the query service, and a first letter is a wide enough net anyway.)
  let wp;
  const lm = spec.fam === "letter" && /^(.*?) \?item rdfs:label \?lb \. FILTER\(.*$/.exec(open);
  if (lm) {
    // First-letter questions: one lookup of the whole class (best known first; the same query, so cached, for
    // every letter) filtered here, instead of a name test inside the query, which timed out on big classes.
    const L = (/= "([A-Z])"\)\s*$/.exec(open) || [])[1];
    const all = await patternRows(lm[1], 1, 6000);
    wp = { rows: all.filter((r) => { const f = norm(String(r.label.value)).charAt(0).toUpperCase(); return L ? f === L : /[0-9]/.test(f); }) };
  } else wp = await wikipediaRows(spec, open, await patternRows(open, 1, Math.min(ANSWER_CAP, spec.max || ANSWER_CAP)), 1);
  const rows = wp.rows;
  const report = { cls: spec.cls, clsLabel: spec.clsLabel, clsDesc: spec.clsDesc, rel: spec.rel, topic: spec.topicName, wp: { cats: wp.cats, added: wp.added, error: wp.error } };
  let fb = await finishBuild(env, rows, spec.text, !!spec.playtest, report);
  // "Name a character from X": Wikidata lists only a work's best-known characters, so add the rest from X's fan wiki.
  // Characters Wikidata knows stay first; the wiki's others follow, longest article first.
  const work = spec.fam === "characters" && String(spec.text).match(/^Name a character from (?:the )?(.+?)(?: series)?$/);
  if (work) {
    try {
      const fc = await fandomCharacters(work[1], ANSWER_CAP);
      if (!fc) report.fandomMiss = { work: work[1], tried: findWiki.last || "" };
      if (fc) {
        const have = new Map(); for (const a of fb) for (const n of [a.name, ...(a.aliases || [])]) have.set(nkey(n), a);
        let added = 0;
        for (const x of fc.answers) {
          const hit = [x.name, ...(x.aliases || [])].map((n) => have.get(nkey(n))).find(Boolean);
          if (hit) { hit.aliases = [...new Set([...(hit.aliases || []), ...(x.aliases || []), x.name].filter((n) => nkey(n) !== nkey(hit.name)))].slice(0, 20); continue; }
          if (fb.length >= ANSWER_CAP) break;
          fb.push({ name: x.name, aliases: x.aliases || [], tier: 3 }); added++;
        }
        const n = fb.length;
        fb.forEach((a, i) => { a.r = n > 1 ? +Math.min(1, i / (Math.min(n, RANK_N) - 1)).toFixed(3) : 0; a.tier = i < Math.max(1, Math.round(Math.min(n, RANK_N) * 0.15)) ? 1 : i < Math.round(Math.min(n, RANK_N) * 0.5) ? 2 : 3; });
        report.fandom = { wiki: fc.wiki, added };
      }
    } catch (e) { report.fandomError = String(e.message || e).slice(0, 200); }
  }
  const answers = applyOverrides(spec.people ? addShortNames(fb) : fb, spec);
  if (answers.length < spec.need) return { skipped: `only ${answers.length} answers (needs ${spec.need})` };
  return { answers, report, source: { type: "wikidata", cls: spec.cls, label: spec.clsLabel, rel: spec.rel, sub: spec.rel === "instance+sub", vpattern: spec.inner, ...(report.fandom ? { wiki: report.fandom.wiki } : {}) } };
}

export { sparql, rawStats, addRedirects, findWiki, fandomCharacters, addShortNames, MIN_ANSWERS, hash, slug, nkey, norm, match, manualAnswers, applyOverrides, buildWikidata, buildFandom, buildYC, fandomCategories, planTopic, buildTopicQuestion, playtest };
