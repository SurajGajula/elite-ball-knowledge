# Elite Ball Knowledge

A multiplayer party game: everyone answers the same prompt, and the rarer your (valid) answer, the more points you get.
Everything runs in one free Cloudflare Worker:

| Part | Cloudflare piece |
|---|---|
| Website | Workers static assets (`public/`) |
| Live rooms (4-letter codes) | Durable Object `GameRoom`, one per room |
| Prompts, pick counts, review queue | Durable Object `Store` (SQLite) |
| Bot playtests + AI drafting | Workers AI (free daily allowance) |

Players need no account and there is no login. Prompts are managed in `content/topics.json`.

## Deploy

1. In Cloudflare, go to Workers & Pages → Create → Import a repository, and pick this repo.
   - Deploy command: `npx wrangler deploy`
   - Leave the build command empty.
2. That's it. Questions are built by GitHub Actions and stored by the site itself (see below); the build log is at `/data/build-log.json` on the site.

Every push to `main` redeploys automatically.

## Topics and questions

There are only two things:

- **Topics** are what players pick in the lobby. A topic shows up once it has at least **20 playable questions**.
- **Questions** belong to a topic. A question is playable once it has at least **20 answers**.

Answers are ranked from best known to most obscure, then split into Casual / Fan / Die-hard / Ball Knower / Elite. Every question therefore has at least one answer in every tier.

Everything lives in `content/topics.json`:

```json
{"id": "politicians", "name": "Politicians",
 "wikidata": {"class": "politician", "rel": "occupation"}, "noun": "politician", "minLinks": 40,
 "questions": [
   {"id": "us-presidents", "text": "Name a US president", "wikidata": {"class": "President of the United States", "rel": "position"}},
   {"id": "my-question", "text": "Name a ...", "answers": {"1": ["common answer|alias"], "3": ["rare one"], "5": ["legendary one"]}}
 ]}
```

### Generated questions

A topic with `wikidata` generates up to 60 questions on deploy, mixing kinds:

- **The main list:** "Name a politician".
- **Related things:** developers, characters, voice actors, authors and more.
- **Slices:** by genre, maker, series, platform, country, party, office, award, movement, subtype or first letter.
  - For people: birthplace, school, other job ("a politician who was also an actor"), women, and decade born.
  - For works: cast ("a movie starring…"), composer, setting ("set in Tokyo"), subject ("about World War II") and release decade.
  - For places: region and continent.
  - For food: cuisine and ingredient.
  - For groups, clubs and companies: decade founded.
- **"Got a…" questions:** "got a sequel" or "got an adaptation".
- **Characters:** "Name a visual novel character", plus "Name a character from the ___ series" and "Name a character from ___" for any series or work with 20+ characters on Wikidata.

How generated questions are filtered and ranked:

- Questions with fewer than 20 answers, or with nearly the same answers as another question, are dropped.
- Adult genres are filtered out unless `"safe": false` is set.
- Only the main question gets a bot playtest, to save AI use.

### Extra questions

`questions` adds extra questions to a topic. There are two kinds:

- **Wikidata questions:** a `class` with an optional `rel` and `filters`.
- **Pattern questions:** a raw SPARQL `pattern` that binds `?item`, with `{{name}}` placeholders that are looked up on Wikidata. For example: `"pattern": "?item wdt:P144 ?v . ?v wdt:P136 {{visual novel}} ."`
- **Hand-made lists:** either an ordered list (best known first) such as `"answers": ["Charizard", "Pikachu|pika", …]`, or answers by tier, from `"1"` (Casual) to `"5"` (Elite).

### Topic options

- `noun`: how generated questions refer to the subject.
- `minLinks`: keeps huge subjects to well-known items.
- `maxQuestions`: the most generated questions to keep (default 40). Big subjects are better split into several topics, since a game can combine topics.
- `wikidata.filters`: narrows a topic, for example Horror is films with `[["P136", "horror film"]]`.
- `wikidata.rel`:
  - `instance`, `subclass` or `instance+sub`
  - `occupation` / `occupation+sub`: people by job
  - `position`: office holders
  - `canonized`: saints
  - `religion`: followers of a religion
  - `taxon`: living things

### Question options

- `"remove": ["name"]`
- `"add": [["name|alias", 4]]`
- `"tiers": {"name": 2}`
- `"aliases": {"name": ["alt"]}`
- `"active": false` hides the question.
- `"playtest": false` skips the bot playtest.
- `"max"` / `"min"` (minimum Wikipedia language links).

### In the game

In the lobby, the host picks topics, and rounds draw only from those. Rounds never repeat a kind of question back to back, spread kinds across the game, and prefer questions the host hasn't played recently.

## Optional settings (Worker → Settings → Variables and Secrets)

- `EDITOR_KEY` (secret): allows deleting entries from the suggestions queue (`DELETE /api/suggestions/<id>`).

- `WORKERS_AI_MODEL`: switches the Workers AI model. The default is `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. A smaller model, such as `@cf/meta/llama-3.1-8b-instruct-fast`, allows many more playtests per day on the free allowance.
- `AI_API_KEY` (secret), `AI_BASE_URL`, `AI_MODEL`: use any OpenAI-compatible free tier (Groq by default) instead of Workers AI.

## Free-plan notes

- **AI:** the Workers AI free allowance covers roughly 15 bot playtests a day with the default 70B model. Switch to a smaller model for more.
- **Rooms:** idle rooms hibernate and cost nothing.
- **Over a limit:** if you exceed a free limit, requests fail until the daily reset. You are never billed on the free plan.

## How it's built and served

- **GitHub Actions** (`.github/workflows/build-questions.yml`) runs `node scripts/build.mjs` whenever `content/` changes, weekly, or on demand (Actions → Build questions → Run workflow; tick *force* to rebuild everything, or list topic ids in *only*). It downloads the live question library, queries Wikidata, Wikipedia and fan wikis, then uploads the questions that changed to the site (`scripts/lib-sync.mjs`). Uploads are signed with the run's GitHub identity token, which the site checks (`src/oidc.js`), so no secret needs setting up. Raw lookups are kept for 6 days in the Actions cache (`build/raw-cache`), so a rebuild after a change to ranking or wording reuses them instead of asking Wikidata again.
- Only changed questions are rebuilt (a hash of each question's definition), and answers are refreshed every 30 days.
- Output: `/data/index.json` (topic and question list, no answers), `/data/q/<id>.json` (one file per question) and `/data/build-log.json`, stored in the `lib` instance of the Store Durable Object and edge-cached for a few minutes. `node scripts/lib-sync.mjs pull` downloads them into `public/data/` (for local dev and the build).
- The lobby loads just the index. The host downloads only the questions picked for that game.
- The Worker (`src/worker.js`) handles only game rooms, pick counts (`/api/stats?ids=`, `/api/bump`) and player suggestions. Its work doesn't grow with the number or size of questions.
- Optional repo secrets `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL` turn on the AI playtest during builds.

### Game rooms

Each game is one Durable Object (`src/room.js`) and it runs the whole game: players, the timer
(an alarm), everyone's answers and the scores. Browsers only send what a player does. So a host whose
phone locks doesn't end the game (the host role passes on after 20 seconds), players can rejoin
with the same seat, and nobody can see or change another player's answers. Scoring rules live in
`public/core.js`, shared by the browser (instant feedback) and the room (the real score).
Rooms hibernate between messages, so idle rooms cost nothing. Pick counts are stored per question
(`q:<id>` Store shards) so busy questions don't queue behind each other. The daily question, its
scores and custom question packs live in their own Stores. See `dev/README.md` to run it locally.

### Answers that didn't count

When a player types an answer that isn't on the list, the room logs it (`/api/misses`), and players can tap
"Should count?" on their own misses after the round. Each Wikidata build runs `scripts/learn.mjs`: it checks
reported answers, and answers several players typed, against the question's Wikidata definition or, for
fan-wiki questions, that wiki's categories. Answers that fit are added for good (`build/learned.json`).
Misses on hand-made lists go to the suggestions queue (`/api/suggestions`) for review.

## Ranked 1v1 (duels)

Best of 5 rallies (first to 3). In a rally both players take turns naming answers to one question; whoever runs
out of time loses it. The next turn's time depends on how rare the last answer was: 12s after a Casual answer
down to 6s after an Elite one. First turn alternates; questions are hand-picked ones with 60+ answers, one per topic.

- Matchmaking: `POST /api/ranked/queue` (polled every 2s while waiting) pairs the closest ratings, widening the
  window the longer anyone waits, then sets the room up (`GameRoom.initDuel`, an RPC call browsers can't reach).
- Ratings: Elo from 1000 (K 40 for the first 10 games, then 24), kept in the Store's `ranked` instance under a
  lasting player id (`ebk-pid` in the browser). Leaving, or being gone 45s mid-match, is a loss; an opponent who
  never connects cancels the match. `GET /api/ranked/me?pid=`, `GET /api/ranked/top`.
- "Challenge a friend" makes an unranked duel with a share link (`/#duel=<code>`).
- Bot: after 15 s in the queue, "Play a bot instead" (`POST /api/ranked/bot`): a bot at your rating, named for
  your tier, that answers on its turn (rarer answers more often the better it is). Counts half.
- Ratings show under both names in the match; win streaks; monthly seasons (`YYYY-MM`): a new month moves your
  rating halfway back to 1000 and keeps a badge of last season's best tier. The leaderboard is this season's.
- Test: `node dev/test/duel.mjs`, `node dev/test/season.mjs`.

## Parties: TV mode, join links, reactions

- "Show on a TV or laptop" (host, in the lobby) opens `/#tv=CODE`: a spectator screen (not a player) with a QR
  code to join, the question and timer in big type, who's done, the podium and scores. QR codes come from
  `public/qr.js` (a small encoder, byte mode, level M).
- `/#join=CODE` joins straight in (or asks for a name first).
- Emoji reactions during the reveal float up on everyone's screen (about one a second per player).

## Your profile and the app

- Profile (home, "Your profile"): ranked rating and trend, daily streak and the last 7 dailies, best Elite and
  Ball Knower picks, favourite topics. Kept in the browser, except the rating.
- Transfer code: your player id, shown on the profile; entering it on another device brings your rating, record
  and season badges there.
- Daily results share as an image (where the phone supports sharing files), else as text.
- Installable (manifest + `public/sw.js`, which keeps the app's own files so it opens offline). Settings in the
  help dialog: vibration, reduce motion (defaults to the phone's setting).
