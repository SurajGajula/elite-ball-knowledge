// Is this request from this repo's GitHub build? GitHub Actions gives every run a signed identity token
// (OIDC); we check its signature against GitHub's published keys and that it names this repo's main branch.
// Nothing to set up and no secret to leak.
const ISSUER = "https://token.actions.githubusercontent.com";
export const AUDIENCE = "eliteballknowledge";
const REPO = "SurajGajula/elite-ball-knowledge";
let keys = null, keysAt = 0;

const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const part = (s) => JSON.parse(new TextDecoder().decode(b64u(s)));

async function jwks(force) {
  if (!keys || force || Date.now() - keysAt > 3600e3) {
    const r = await fetch(ISSUER + "/.well-known/jwks");
    if (!r.ok) throw new Error("jwks " + r.status);
    keys = (await r.json()).keys || [];
    keysAt = Date.now();
  }
  return keys;
}

export async function fromBuild(req) {
  try {
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const [h, p, sig] = tok.split(".");
    if (!h || !p || !sig) return false;
    const head = part(h), claims = part(p);
    if (head.alg !== "RS256") return false;
    let jwk = (await jwks()).find((k) => k.kid === head.kid);
    if (!jwk) jwk = (await jwks(true)).find((k) => k.kid === head.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(sig), new TextEncoder().encode(h + "." + p));
    const now = Date.now() / 1000;
    return ok && claims.iss === ISSUER && claims.aud === AUDIENCE && claims.repository === REPO && claims.ref === "refs/heads/main" && claims.exp > now && (claims.nbf || 0) <= now + 60;
  } catch {
    return false;
  }
}
