// The OpenGame build: the game's front end only, in og-dist/. Rooms, ranked, stats and the question library stay
// on eliteballknowledge.party, which the front end calls by full address when served from elsewhere (app.js, API).
import fs from "node:fs";
import path from "node:path";
const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const src = path.join(root, "public"), out = path.join(root, "og-dist");
const FILES = ["index.html", "app.js", "core.js", "qr.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon-maskable.png", "apple-touch-icon.png"];
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const f of FILES) fs.copyFileSync(path.join(src, f), path.join(out, f));
console.log(`og-dist: ${FILES.length} files`);
