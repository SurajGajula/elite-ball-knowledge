// Learn from missed answers. Reads what players typed that wasn't on a question's list (the live site's
// /api/misses, only answers several players typed), checks each against the question's own Wikidata
// definition, and adds the ones that fit: to build/learned.json (so rebuilds keep them) and to the question
// files. Misses on hand-made or Fandom questions can't be checked this way; they go to the Lab's queue.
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

let checked = 0, added = 0, queued = 0;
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
        const rows = await sparql(`SELECT DISTINCT ?item ?label WHERE { VALUES ?item { ${cands.map((q) => "wd:" + q).join(" ")} } ${pat} ?item rdfs:label ?label . FILTER(LANG(?label)="en") }`);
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
console.log(`misses: ${misses.length} listed, ${checked} checked, ${added} added, ${queued} sent to the Lab queue, ${patched} question files updated`);
