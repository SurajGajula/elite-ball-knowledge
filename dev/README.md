# Local dev and tests

`node dev/server.mjs` runs the real Worker and game rooms locally (Durable Objects, hibernating
WebSockets, alarms and SQLite are stood in for in `dev/server.mjs`). It needs `esbuild` and `ws`
from `/opt/npm-tools/node_modules` (set `NODE_TOOLS` to point elsewhere).

With it running on port 8787:

- `node dev/test/engine.mjs`: the room engine over WebSockets (joining, hidden answers, jinxes,
  rejoining, host hand-off, the round timer, daily and custom packs).
- `python3 dev/test/browser.py`: two players in real browsers, plus solo, daily and a pack (Playwright).
- `node dev/test/potato.mjs` and `python3 dev/test/potato_ui.py`: hot potato mode.
- `python3 dev/test/fit.py`: every screen fits a small phone with no page scrolling.
- `node dev/test/load.mjs 100 6`: 100 rooms of 6 players playing at once.
