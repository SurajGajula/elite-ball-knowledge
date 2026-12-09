// Learn from missed answers. Reads what players typed that wasn't on a question's list (the live site's
// /api/misses, only answers several players typed), checks each against the question's own Wikidata
// definition, and adds the ones that fit: to build/learned.json (so rebuilds keep them) and to the question
// files. Fandom questions are checked against the fan wiki's categories. Misses on hand-made lists can't be
// checked automatically; they go to the suggestions queue (/api/suggestions) for review.
import fs from "node:fs";
import path from "node:path";
import { sparql, match, nkey } from "../src/build-lib.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const QDIR = path.join(ROOT, "public", "data", "q"), LEARNED = path.join(ROOT, "build", "learned.json");
const SITE = process.env.SITE_URL || "https://eliteballknowledge.party";
const MAX = +(process.env.LEARN_MAX || 300), RECHECK_DAYS = 30;
const UA = "EliteBallKnowledge/1.0 (https://eliteballknowledge.party; question builder)";
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const L = readJSON(LEARNED, { accepted: {}, checked: {} });
const now = Date.now(), day = 864e5;

async function search(text) {
  const r = await fetch("https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&uselang=en&type=item&limit=7&search=" + encodeURIComponent(text), { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error("wikidata search " + r.status);
  return ((await r.json()).search || []).map((x) => x.id);
}

let misses = [];
try {
  const r = await fetch(SITE + "/api/misses?min=3", { headers: { "User-Agent": UA } });
  if (r.ok) misses = await r.json();
  else console.log("couldn't read misses:", r.status);
} catch (e) { console.log("couldn't read misses:", e.message); }

// Fandom questions: find the answer's page on that wiki and check it's in the question's categories
// (directly, or in a subcategory for questions that include subcategories).
const SPECS = new Map();
try { for (const t of JSON.parse(fs.readFileSync(path.join(ROOT, "content", "topics.json"), "utf8")).topics || []) for (const q of t.questions || []) if (q.fandom) SPECS.set(q.id, q.fandom); } catch { /* none */ }
async function wiki(w, params) {
  const u = `https://${w}.fandom.com/api.php?` + new URLSearchParams({ format: "json", formatversion: "2", ...params });
  for (let i = 0; i < 5; i++) {
    const r = await fetch(u, { headers: { "User-Agent": UA } });
    if (r.ok) return r.json();
    await new Promise((ok) => setTimeout(ok, 2000 * (i + 1)));
  }
  throw new Error("fandom api " + w);
}
const subcatCache = new Map();
async function catSet(w, name, deep) {
  const title = name.startsWith("Category:") ? name : "Category:" + name, ck = w + "|" + title + "|" + deep;
  if (subcatCache.has(ck)) return subcatCache.get(ck);
  const out = new Set([title]);
  if (deep) {
    const j = await wiki(w, { action: "query", list: "categorymembers", cmtitle: title, cmtype: "subcat", cmlimit: "500" });
    for (const m of j.query?.categorymembers || []) out.add(m.title);
  }
  subcatCache.set(ck, out); return out;
}
async function fandomHit(f, text) {
  if (f.ask || !f.wiki) return null; // Semantic MediaWiki questions can't be checked this way
  const s = await wiki(f.wiki, { action: "query", list: "search", srsearch: text, srlimit: "5", srnamespace: "0" });
  for (const hit of s.query?.search || []) {
    const pg = await wiki(f.wiki, { action: "query", prop: "categories", titles: hit.title, cllimit: "max", redirects: "1" });
    const page = (pg.query?.pages || [])[0];
    const cats = new Set((page?.categories || []).map((c) => c.title));
    const inAny = async (names) => { for (const n of names) { const set = await catSet(f.wiki, n, f.deep || 0); if ([...cats].some((c) => set.has(c))) return true; } return false; };
    const all = [].concat(f.cat || []), any = [].concat(f.any || []), not = [].concat(f.not || []);
    let ok = true;
    for (const c of all) if (!(await inAny([c]))) { ok = false; break; }
    if (ok && any.length && !(await inAny(any))) ok = false;
    if (ok && not.length && not.some((n) => cats.has("Category:" + n))) ok = false;
    if (ok && (all.length || any.length)) return { name: page.title, qid: null };
  }
  return null;
}

let checked = 0, added = 0, queued = 0;
misses.sort((a, b) => (b.reports || 0) - (a.reports || 0) || b.n - a.n);
for (const m of misses) {
  if (checked >= MAX) break;
  const ck = m.pid + "|" + m.k, prev = L.checked[ck];
  if (prev && now - prev.at < RECHECK_DAYS * day) continue;
  const f = path.join(QDIR, m.pid + ".json");
  const P = readJSON(f, null);
  if (!P) { L.checked[ck] = { s: "gone", at: now }; continue; }
  if (match(P.answers || [], m.text)) { L.checked[ck] = { s: "ok", at: now }; continue; }
  checked++;
  const src = P.source || {};
  try {
    if (src.type === "wikidata" && src.vpattern) {
      const cands = await search(m.text);
      let hit = null;
      if (cands.length) {
        const pat = String(src.vpattern).replace(/\?item wikibase:sitelinks \?\w+ \. FILTER\(\?\w+ >= \d+\)/g, "");
        const rows = await sparql(`SELECT DISTINCT ?item ?label WHERE { VALUES ?item { ${cands.map((q) => "wd:" + q).join(" ")} } ${pat} OPTIONAL { ?item rdfs:label ?le . FILTER(LANG(?le)="en") } OPTIONAL { ?item rdfs:label ?lm . FILTER(LANG(?lm)="mul") } BIND(COALESCE(?le, ?lm) AS ?label) FILTER(BOUND(?label)) }`);
        const byId = new Map(rows.map((x) => [String(x.item.value).split("/").pop(), String(x.label.value)]));
        const id = cands.find((q) => byId.has(q));
        if (id) hit = { qid: id, name: byId.get(id).slice(0, 60) };
      }
      if (hit) {
        const list = (L.accepted[m.pid] = L.accepted[m.pid] || []);
        if (!list.some((a) => a.qid === hit.qid)) {
          list.push({ name: hit.name, aliases: nkey(hit.name) !== nkey(m.text) ? [m.text] : [], qid: hit.qid, r: 0.75, from: "players" });
          added++;
          console.log(`added ${hit.name} (${hit.qid}) to ${m.pid} — typed "${m.text}" by ${m.n} players`);
        }
        L.checked[ck] = { s: "added", at: now };
      } else L.checked[ck] = { s: "no", at: now };
    } else if (src.type === "fandom" && SPECS.has(m.pid) && (m.reports || m.n >= 3)) {
      const hit = await fandomHit(SPECS.get(m.pid), m.text);
      if (hit) {
        const list = (L.accepted[m.pid] = L.accepted[m.pid] || []);
        if (!list.some((a) => a.name === hit.name)) {
          list.push({ name: hit.name.slice(0, 60), aliases: nkey(hit.name) !== nkey(m.text) ? [m.text] : [], r: 0.75, from: "players" });
          added++;
          console.log(`added ${hit.name} to ${m.pid} (${SPECS.get(m.pid).wiki}.fandom.com) — "${m.text}", ${m.n} players, ${m.reports || 0} reports`);
        }
        L.checked[ck] = { s: "added", at: now };
      } else L.checked[ck] = { s: "no", at: now };
    } else {
      const r = await fetch(SITE + "/api/suggestions", { method: "POST", headers: { "content-type": "application/json", "User-Agent": UA },
        body: JSON.stringify({ kind: "answer", pid: m.pid, ptext: P.text, text: `${m.text} (typed by ${m.n} players)`, src: "player" }) });
      L.checked[ck] = { s: r.ok ? "queued" : "queue-failed", at: now };
      if (r.ok) queued++;
    }
  } catch (e) { console.log(`couldn't check "${m.text}" for ${m.pid}: ${e.message}`); }
}

// Apply every learned answer to its question file (rebuilt files get them in build.mjs too).
let patched = 0;
for (const [pid, list] of Object.entries(L.accepted)) {
  const f = path.join(QDIR, pid + ".json"), P = readJSON(f, null);
  if (!P) continue;
  let n = 0;
  for (const a of list) if (!match(P.answers, a.name) && !(a.aliases || []).some((x) => match(P.answers, x))) { P.answers.push({ name: a.name, aliases: a.aliases || [], qid: a.qid, r: a.r ?? 0.75 }); n++; }
  if (n) { if (P.meta) P.meta.n = P.answers.length; fs.writeFileSync(f, JSON.stringify(P)); patched++; }
}
fs.mkdirSync(path.dirname(LEARNED), { recursive: true });
fs.writeFileSync(LEARNED, JSON.stringify(L, null, 1));
console.log(`misses: ${misses.length} listed, ${checked} checked, ${added} added, ${queued} sent to the suggestions queue, ${patched} question files updated`);
