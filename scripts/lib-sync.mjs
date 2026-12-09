// Moves the question library between the build and the live site's storage (Cloudflare Durable Object).
//   node scripts/lib-sync.mjs pull   download the live library into public/data (what the build starts from)
//   node scripts/lib-sync.mjs push   upload questions that changed, then the index (GitHub Actions only:
//                                    signed with the run's GitHub identity token, no secret needed)
// SITE overrides the site address. STARTED (ms) is when this build began, so questions a build running
// alongside uploaded meanwhile are not removed.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const SITE = (process.env.SITE || "https://eliteballknowledge.party").replace(/\/$/, "");
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "public", "data");
const QDIR = path.join(OUT, "q");
const UA = "EliteBallKnowledgeBuild/1.0 (github.com/SurajGajula/elite-ball-knowledge)";
const sha = (s) => crypto.createHash("sha1").update(s).digest("hex");

async function get(u, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(u, { headers: { "User-Agent": UA }, cache: "no-store" });
      if (r.ok) return r;
      if (r.status === 404) return null;
      throw new Error(u + " " + r.status);
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((ok) => setTimeout(ok, 1500 * (i + 1)));
    }
  }
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

async function pull() {
  // Bypass the edge cache so a build starts from what's actually stored.
  const bust = "?fresh=" + Date.now();
  const ir = await get(SITE + "/data/index.json" + bust);
  if (!ir) throw new Error("no index on the site");
  const index = await ir.text();
  fs.mkdirSync(QDIR, { recursive: true });
  const ids = JSON.parse(index).questions.map((q) => q.id);
  let n = 0;
  // Every file must come down: a missing one would look deleted to this build's index.
  await pool(ids, 16, async (id) => {
    const r = await get(SITE + "/data/q/" + id + ".json" + bust);
    if (!r) throw new Error("missing question file " + id);
    fs.writeFileSync(path.join(QDIR, id + ".json"), await r.text());
    n++;
  });
  fs.writeFileSync(path.join(OUT, "index.json"), index);
  const lr = await get(SITE + "/data/build-log.json" + bust);
  if (lr) fs.writeFileSync(path.join(OUT, "build-log.json"), await lr.text());
  console.log(`Pulled ${n} questions from ${SITE}.`);
}

async function token() {
  const u = process.env.ACTIONS_ID_TOKEN_REQUEST_URL, t = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!u || !t) throw new Error("push runs in GitHub Actions only (needs permissions: id-token: write)");
  const r = await fetch(u + "&audience=eliteballknowledge", { headers: { Authorization: "Bearer " + t } });
  if (!r.ok) throw new Error("identity token " + r.status);
  return (await r.json()).value;
}

async function post(p, body) {
  for (let i = 0; ; i++) {
    const r = await fetch(SITE + p, { method: "POST", headers: { Authorization: "Bearer " + (await token()), "content-type": "application/json", "User-Agent": UA }, body });
    if (r.ok) return r.json();
    if (i >= 4 || r.status === 403) throw new Error(p + " " + r.status + " " + (await r.text()).slice(0, 200));
    await new Promise((ok) => setTimeout(ok, 3000 * (i + 1)));
  }
}

async function push() {
  const started = +process.env.STARTED || 0;
  const have = await (await get(SITE + "/api/lib/list")).json();
  const changed = [];
  for (const f of fs.readdirSync(QDIR)) {
    if (!f.endsWith(".json")) continue;
    const body = fs.readFileSync(path.join(QDIR, f), "utf8"), h = sha(body), p = "q/" + f.slice(0, -5);
    if (have[p] !== h) changed.push({ path: p, body, h });
  }
  // Batches of ~4 MB.
  let batch = [], size = 0, sent = 0;
  const flush = async () => { if (!batch.length) return; const r = await post("/api/lib/put", JSON.stringify({ files: batch })); sent += r.n; batch = []; size = 0; };
  for (const f of changed) {
    if (size + f.body.length > 4e6) await flush();
    batch.push(f); size += f.body.length;
  }
  await flush();
  const index = JSON.parse(fs.readFileSync(path.join(OUT, "index.json"), "utf8"));
  let log = null;
  try { log = JSON.parse(fs.readFileSync(path.join(OUT, "build-log.json"), "utf8")); } catch { /* none */ }
  const r = await post("/api/lib/commit", JSON.stringify({ index, log, started }));
  console.log(`Uploaded ${sent} changed questions; library has ${r.questions} (${r.playable} topics playable, ${r.dropped} removed).`);
}

const cmd = process.argv[2];
await (cmd === "pull" ? pull() : cmd === "push" ? push() : Promise.reject(new Error("usage: lib-sync.mjs pull|push")));
