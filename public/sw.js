// Installable app: keeps the app's own files so it opens offline (games need a connection, so offline it
// opens to the home screen). Network first, so a new version is used as soon as it's online.
const CACHE = "ebk-v1";
const SHELL = ["/", "/app.js", "/core.js", "/qr.js", "/manifest.webmanifest", "/icon-192.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/") || u.pathname.startsWith("/data/")) return;
  const key = e.request.mode === "navigate" ? "/" : u.pathname;
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && SHELL.includes(key)) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); } return r; })
    .catch(() => caches.match(key).then((r) => r || Response.error())));
});
