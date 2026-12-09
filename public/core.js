// Game rules shared by the browser and the game server (src/room.js), so both score an answer the same way.
// Plain ES module with no dependencies.

export const norm = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, " ").replace(/(.)\1{2,}/g, "$1$1").trim().replace(/^(the|a|an) /, "");
export const key = (s) => norm(s).replace(/ /g, "");
export const clean = (s) => String(s || "").replace(/[\u0000-\u001f\u007f-\u009f­​-‏‪-‮⁠-⁯﻿]/g, "");

// Rarity tiers: index 0 Casual (best known) .. 4 Elite (deepest cut).
export const RT = [
  { n: "Casual", p: 10, c: "r0", e: "⬜" },
  { n: "Fan", p: 25, c: "r1", e: "🟩" },
  { n: "Die-hard", p: 50, c: "r2", e: "🟦" },
  { n: "Ball Knower", p: 100, c: "r3", e: "🟪" },
  { n: "Elite", p: 200, c: "r4", e: "🟨" },
];
const R_OF_TIER = { 1: 0.05, 2: 0.45, 3: 0.8 }, CUT = [0.1, 0.3, 0.6, 0.85];
export const MAX_ANS = 500;

// Tiers are assigned by rank WITHIN each question, so every question has answers of every tier.
// Rank = popularity from the build, blended with real pick rates once a question has been played enough.
const TCACHE = new WeakMap();
export function tiersOf(P, st) {
  const total = st?.total || 0, c = TCACHE.get(P);
  if (c && c.total === total) return c.m;
  const A = P.answers || [], n = A.length, w = total >= 30 ? Math.min(1, total / 150) : 0;
  const sc = A.map((a, i) => {
    let p = typeof a.r === "number" ? a.r : (R_OF_TIER[a.tier] ?? 0.45);
    if (w) {
      const sh = (st.counts?.[key(a.name)] || 0) / total;
      const ps = sh >= 0.08 ? 0.05 : sh >= 0.03 ? 0.2 : sh >= 0.01 ? 0.45 : sh > 0 ? 0.72 : 0.95;
      p = w * ps + (1 - w) * p;
    }
    return [i, p];
  }).sort((x, y) => x[1] - y[1] || x[0] - y[0]);
  const m = new Map();
  const rn = Math.min(n, 300); // past the best-known 300, everything is top rarity
  sc.forEach(([i], k) => { const q = rn > 1 ? Math.min(1, k / (rn - 1)) : 0; m.set(A[i], q < CUT[0] ? 0 : q < CUT[1] ? 1 : q < CUT[2] ? 2 : q < CUT[3] ? 3 : 4); });
  TCACHE.set(P, { total, m });
  return m;
}
export function rarity(a, st, P) {
  if (P) { const t = tiersOf(P, st).get(a); if (t != null) return t; }
  const p = typeof a.r === "number" ? a.r : (R_OF_TIER[a.tier] ?? 0.45);
  return p < 0.1 ? 0 : p < 0.3 ? 1 : p < 0.6 ? 2 : p < 0.85 ? 3 : 4;
}

// Typo distance: insertions, deletions, substitutions and swapped neighbours ("Sasuek") each count as one.
export function lev(a, b, max = 3) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const m = a.length, n = b.length;
  let pp = null, p = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const c = [i]; let lo = i;
    for (let j = 1; j <= n; j++) {
      let v = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (pp && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, pp[j - 2] + 1);
      c[j] = v; if (v < lo) lo = v;
    }
    if (lo > max) return max + 1;
    pp = p; p = c;
  }
  return p[n];
}
// How many slips a name allows: none under 6 letters, 1 up to 9, 2 from 10, 3 from 15.
// Doubled letters never count ("Lufy"), the first letter must be right, and sequel numbers must match ("GTA VI" is not "GTA V").
const tolOf = (x) => (x.length >= 15 ? 3 : x.length >= 10 ? 2 : x.length >= 6 ? 1 : 0);
const sq = (z) => z.replace(/(.)\1+/g, "$1");
const nums = (t) => norm(t).split(" ").map((w) => (/^\d+$/.test(w) ? w : ROMAN[w] ? String(ROMAN[w]) : WORDN[w] != null ? String(WORDN[w]) : "")).filter(Boolean).join(",");
const names = (a) => [a.name, ...(a.aliases || [])];
// A looser form for one more exact check: "Rocky 2" = "Rocky II", "Tom and Jerry" = "Tom & Jerry", "Fifty Cent" = "50 Cent".
const ROMAN = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15, xvi: 16 };
const WORDN = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100 };
const canon = (t) => norm(t).split(" ").filter((w) => w && w !== "and" && w !== "n").map((w, i, all) => (ROMAN[w] && (i > 0 || all.length === 1) ? ROMAN[w] : WORDN[w] ?? w)).join("");
const CANON = new WeakMap();
// Initials of a name of 3+ words, with any number kept: "GTA 5", "CoD", "LoL", "NYC". Best-known answer wins a clash.
const SMALLW = new Set(["of", "the", "and", "a", "an", "in", "on", "to", "for", "de", "la"]);
function acronyms(raw) {
  const w = norm(raw).split(" ").filter(Boolean), out = new Set();
  const num = (x) => /^\d+$/.test(x) || ROMAN[x] || WORDN[x];
  const words = w.filter((x) => !num(x)), tail = w.filter((x, i) => num(x) && i > 0).map((x) => String(ROMAN[x] || WORDN[x] || x)).join("");
  if (words.length < 3 && !(words.length === 2 && tail)) return out;
  out.add(words.map((x) => x[0]).join("") + tail);
  const big = words.filter((x) => !SMALLW.has(x));
  if (big.length >= 2) out.add(big.map((x) => x[0]).join("") + tail);
  return out;
}
function canonExact(P, text) {
  let m = CANON.get(P);
  if (!m) {
    m = { c: new Map(), a: new Map() };
    const byR = (P.answers || []).slice().sort((x, y) => (x.r ?? 0.5) - (y.r ?? 0.5));
    for (const a of byR) for (const raw of names(a)) {
      const c = canon(raw); if (c && !m.c.has(c)) m.c.set(c, a);
      for (const x of [raw, ...(raw.includes(":") ? raw.split(":") : [])].flatMap((y) => [...acronyms(y)])) if (x.length >= 3 && !m.a.has(x)) m.a.set(x, a);
    }
    CANON.set(P, m);
  }
  const c = canon(text);
  return m.c.get(c) || (/^[a-z]{2,6}\d*$/.test(c) ? m.a.get(c) : null) || null;
}

// Matching order: exact, exact with the name order flipped ("Unohana Retsu"), then the closest answer within its typo allowance.
export function match(P, text) {
  const k = key(text);
  if (!k) { const raw = String(text || "").trim(); return raw ? (P.answers || []).find((a) => names(a).includes(raw)) || null : null; }
  const w = norm(text).split(" "), r = w.length === 2 ? key(w[1] + " " + w[0]) : null;
  return exact(P, k) || (r && exact(P, r)) || canonExact(P, text) || fuzzy(P, text, k) || (r && fuzzy(P, text, r)) || partial(P, text) || close(P, text) || null;
}
// Part of a longer name counts as that name: "Naruto" is Naruto Uzumaki, "Madden" is a Madden NFL game.
// When several answers contain it, the best-known one wins. Generic words on their own ("The", "King") don't count.
const STOP = new Set("the of and a an in on at to for from by with man men woman king queen star war wars world game games new city team club united love life day night black white red blue green great super big little old high one two three first last north south east west saint san st de la le el los las del da di van von der mr mrs dr".split(" "));
function partial(P, text) {
  const tw = norm(text).split(" ").filter(Boolean);
  if (tw.join("").length < 4 || (tw.every((w) => STOP.has(w)) && (tw.length < 2 || tw.join("").length < 7))) return null;
  let best = null, br = 9;
  for (const a of P.answers || []) {
    const ar = typeof a.r === "number" ? a.r : (R_OF_TIER[a.tier] ?? 0.45);
    if (ar >= br) continue;
    for (const raw of names(a)) {
      const nw = norm(raw).split(" ");
      if (nw.length <= tw.length) continue;
      let hit = false;
      for (let i = 0; i + tw.length <= nw.length && !hit; i++) hit = tw.every((w, j) => nw[i + j] === w);
      if (hit) { best = a; br = ar; break; }
    }
  }
  return best;
}
function exact(P, k) { for (const a of P.answers || []) if (names(a).some((x) => key(x) === k)) return a; return null; }
function fuzzy(P, text, k) {
  if (k.length < 4) return null;
  const n = nums(text), sk = sq(k);
  let best = null, bd = 99;
  for (const a of P.answers || []) for (const raw of names(a)) {
    const x = key(raw);
    if (x[0] !== k[0] || nums(raw) !== n) continue;
    if (sq(x) === sk) return a;
    const t = tolOf(x); if (!t) continue;
    const d = lev(sk, sq(x), t);
    if (d <= t && d < bd) { bd = d; best = a; }
  }
  return best;
}
// Last resort: a couple more slips than the typo allowance (first letter right), or the start of a long name.
// Close enough counts; the best-known closest answer wins.
function close(P, text) {
  const k = key(text);
  if (k.length < 4 || sq(k).length < 4) return null;
  const sk = sq(k), n = nums(text);
  let best = null, bd = 99, br = 9;
  const one = !norm(text).includes(" ");
  for (const a of P.answers || []) for (const raw of names(a)) {
    // The whole name, or (for a one-word guess) any single long word of it: "Schwarzeneger".
    const full = key(raw), parts = one ? norm(raw).split(" ").filter((w) => w.length >= 6 && w !== full) : [];
    for (const x of [full, ...parts]) {
    if (x.length < 4 || x[0] !== k[0] || (x === full && nums(raw) !== n)) continue;
    let d = x === full ? 0 : 0.5;
    let e = 99;
    if (x.length >= 8 && k.length >= 5 && x.startsWith(k)) e = 2.5;
    const t = tolOf(x) + 1;
    if (Math.abs(x.length - k.length) <= t) { const l = lev(sk, sq(x), t); if (l <= t) e = Math.min(e, l); }
    d += e;
    const r = typeof a.r === "number" ? a.r : 0.5;
    if (e < 99 && (d < bd || (d === bd && r < br))) { bd = d; br = r; best = a; }
    }
  }
  return best;
}
export const near = (P, text) => !!close(P, text);

// Score one round. subs: [{id, nick, list: [typed strings]}]. Each answer earns its rarity points, halved for each
// other player who said it too (jinxed). Returns per-player results, the round's best picks, and answers nobody said.
// item = [typed, matched name or '', points, code]; code = tier digit (or x = no match) + s<k> when k players said it.
export function scoreRound(P, st, subs) {
  const canon = (x) => (x.m ? key(x.m.name) || x.m.name : "u" + (key(x.t) || x.t));
  const cleaned = subs.map((s) => {
    const seen = new Set(), items = [];
    for (const raw of (s.list || []).slice(0, MAX_ANS)) {
      const t = clean(raw).trim().slice(0, 40);
      if (!t) continue;
      const m = match(P, t), k = canon({ t, m });
      if (seen.has(k)) continue;
      seen.add(k); items.push({ t, m });
    }
    return { ...s, items };
  });
  const cnt = {};
  cleaned.forEach((s) => new Set(s.items.map(canon)).forEach((c) => (cnt[c] = (cnt[c] || 0) + 1)));
  const bump = [];
  const res = cleaned.map((s) => {
    let total = 0;
    const it = s.items.map((x) => {
      if (!x.m) return [x.t, "", 0, "x"];
      const tier = rarity(x.m, st, P), k = cnt[canon(x)] || 1, pts = Math.floor(RT[tier].p / 2 ** (k - 1));
      bump.push(key(x.m.name));
      total += pts;
      return [x.t, key(x.m.name) !== key(x.t) ? x.m.name : "", pts, tier + (k > 1 ? "s" + k : "")];
    }).sort((a, b) => b[2] - a[2]);
    return { id: s.id, nick: s.nick, pts: total, it };
  }).sort((a, b) => b.pts - a.pts);
  // Best picks: highest-scoring answers (rarer first on ties), each answer once.
  const bestMap = new Map();
  res.forEach((r) => r.it.forEach((x) => {
    if (x[2] <= 0) return;
    const nm = x[1] || x[0], k = key(nm) || nm, b = bestMap.get(k);
    if (b) { if (!b[1].includes(r.nick)) b[1].push(r.nick); } else bestMap.set(k, [nm, [r.nick], x[2], +x[3][0]]);
  }));
  const best = [...bestMap.values()].sort((a, b) => b[2] - a[2] || b[3] - a[3]).slice(0, 3);
  // Answers nobody said: the best-known ones (what you "should" have got) and a few deep cuts.
  const said = new Set(cleaned.flatMap((s) => s.items.filter((x) => x.m).map((x) => key(x.m.name))));
  const TM = tiersOf(P, st), A = (P.answers || []).filter((a) => !said.has(key(a.name)));
  const byRank = A.map((a) => [a, TM.get(a)]).sort((x, y) => x[1] - y[1] || (x[0].r ?? 0.5) - (y[0].r ?? 0.5));
  const missed = byRank.filter(([, t]) => t <= 1).slice(0, 6).map(([a, t]) => [a.name, t]);
  const deep = byRank.filter(([, t]) => t >= 3);
  const deepPick = [];
  for (let i = 0; i < 3 && deep.length; i++) deepPick.push(deep.splice(Math.floor(Math.random() * deep.length), 1)[0]);
  return { res, best, miss: { top: missed, deep: deepPick.map(([a, t]) => [a.name, t]) }, bump };
}

// Turn a custom pack question ({text, answers: ["name | alias", ...] best known first}) into a playable question.
export function packQuestion(id, q) {
  const lines = (q.answers || []).map((s) => String(s).split("|").map((x) => clean(x).trim().slice(0, 60)).filter(Boolean)).filter((l) => l.length);
  const n = lines.length, seen = new Set(), answers = [];
  lines.forEach((l, i) => {
    const k = key(l[0]); if (!k || seen.has(k)) return; seen.add(k);
    answers.push({ name: l[0], aliases: l.slice(1, 8), r: n > 1 ? +(i / (n - 1)).toFixed(3) : 0 });
  });
  return { id, text: clean(q.text).trim().slice(0, 100), note: q.note ? clean(q.note).slice(0, 140) : "", topic: "Custom", answers };
}
