// GitHub build sign-in check (src/oidc.js) with a locally made key standing in for GitHub's.
const { fromBuild } = await import(new URL("../../src/oidc.js", import.meta.url));
const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const pub = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k1" };
globalThis.fetch = async () => new Response(JSON.stringify({ keys: [pub] }));
const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
async function jwt(claims, key = kp.privateKey) {
  const h = b64({ alg: "RS256", kid: "k1" }), p = b64(claims);
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(h + "." + p))).toString("base64url");
  return h + "." + p + "." + sig;
}
const now = Math.floor(Date.now() / 1000);
const good = { iss: "https://token.actions.githubusercontent.com", aud: "eliteballknowledge", repository: "SurajGajula/elite-ball-knowledge", ref: "refs/heads/main", exp: now + 300, nbf: now - 5 };
const req = (t) => new Request("https://x/api/lib/put", { method: "POST", headers: { authorization: "Bearer " + t } });
const other = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"]);
const cases = [
  ["this repo's main branch", good, true],
  ["another repo", { ...good, repository: "someone/fork" }, false],
  ["another branch", { ...good, ref: "refs/heads/pr" }, false],
  ["wrong audience", { ...good, aud: "x" }, false],
  ["expired", { ...good, exp: now - 10 }, false],
];
let fails = 0;
for (const [m, c, want] of cases) { const got = await fromBuild(req(await jwt(c))); console.log((got === want ? "ok " : "FAIL ") + m); if (got !== want) fails++; }
const forged = await fromBuild(req(await jwt(good, other.privateKey)));
console.log((forged ? "FAIL " : "ok ") + "signed with someone else's key"); if (forged) fails++;
console.log(fails ? fails + " failed" : "all passed"); process.exit(fails ? 1 : 0);
