# Deep Cut

A multiplayer party game: everyone answers the same prompt, and the rarer your (valid) answer, the more points you get.
Everything runs in one free Cloudflare Worker:

| Part | Cloudflare piece |
|---|---|
| Website | Workers static assets (`public/`) |
| Live rooms (4-letter codes) | Durable Object `GameRoom`, one per room |
| Prompts, pick counts, review queue | Durable Object `Store` (SQLite) |
| Bot playtests + AI drafting | Workers AI (free daily allowance) |

Players need no account and there is no login. Prompts are managed in `content/categories.json`.

## Deploy

1. In Cloudflare, go to Workers & Pages → Create → Import a repository, and pick this repo.
   - Deploy command: `npx wrangler deploy`
   - Leave the build command empty.
2. That's it. On first load the Worker builds every category, one at a time (a few seconds each). The Lab shows progress and any that failed.

Every push to `main` redeploys automatically.

## Topics (one subject, many questions)

```json
"topics": [{"id": "vn", "name": "Visual Novels", "wikidata": {"class": "visual novel"}}]
```

On deploy, the Worker turns a topic into up to 60 questions, mixing kinds:

- **The main list:** "Name a visual novel".
- **Related things:** developers, characters, voice actors, composers, series and adaptations.
- **Slices:** by genre, maker, series, platform, country and decade.
- **More kinds:** first letter, "got a sequel" or "got an adaptation", and things adapted from the subject.

How the questions are built and checked:

- Each question is built from Wikidata and ranked by Wikipedia pageviews.
- Questions with fewer than 20 answers, or with nearly the same answers as another question, are dropped.
- A topic shows in the lobby only once it has at least 12 such questions. Smaller topics are listed in the Lab as hidden. The Lab's build log shows what was kept and what was skipped.
- Adult genres are filtered out unless `"safe": false` is set.
- Only the main question gets a bot playtest, which keeps AI use low.

Optional settings:

- `noun`: how questions refer to the subject.
- `maxQuestions`: the most questions to keep (default 60).
- `minLinks`: keep huge subjects to well-known items.
- `wikidata.rel`: `occupation` / `occupation+sub` (people by job), `position` (office holders), `canonized` (saints), `religion` (followers of a religion), or `taxon` (living things).

In the lobby, the host picks topics, and rounds draw only from those. Rounds never repeat a kind of question back to back, spread kinds across the game, and prefer questions the host hasn't played recently.

## Adding and editing categories

Edit `content/categories.json` and push (or ask Claude to). On deploy, new or changed categories rebuild automatically.

Wikidata categories:
```json
{"id": "dog-breeds", "text": "Name a dog breed", "wikidata": {"class": "dog breed"}}
{"id": "pixar-movies", "text": "Name a Pixar movie", "wikidata": {"class": "film", "rel": "instance+sub", "filters": [["P272", "Pixar"]]}}
```
- **`class`:** a name (it's looked up) or a Q-id.
- **`rel`:** `instance` (default try), `subclass` or `instance+sub`.
- **`filters`:** [property, value] pairs.

Hand-made categories list their answers by tier, written as `"name|alias|alias"`:
```json
{"id": "meme-animal", "text": "A meme animal", "answers": {"1": ["moo deng"], "2": ["big floppa|floppa"], "3": ["bingus"]}}
```

Optional tweaks on any category:
- `"remove": ["name"]`
- `"add": [["name|alias", 3]]`
- `"tiers": {"name": 1}`
- `"aliases": {"name": ["alt"]}`
- `"active": false` hides the category.
- `"playtest": false` skips the bot playtest.
- `"max"` / `"min"` (minimum Wikipedia language links).

## Optional settings (Worker → Settings → Variables and Secrets)

- `EDITOR_KEY` (secret): turns the in-site Lab editor back on, with this as the password.

- `WORKERS_AI_MODEL`: switches the Workers AI model. The default is `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. A smaller model, such as `@cf/meta/llama-3.1-8b-instruct-fast`, allows many more playtests per day on the free allowance.
- `AI_API_KEY` (secret), `AI_BASE_URL`, `AI_MODEL`: use any OpenAI-compatible free tier (Groq by default) instead of Workers AI.

## Free-plan notes

- **AI:** the Workers AI free allowance covers roughly 15 bot playtests a day with the default 70B model. Switch to a smaller model for more.
- **Rooms:** idle rooms hibernate and cost nothing.
- **Over a limit:** if you exceed a free limit, requests fail until the daily reset. You are never billed on the free plan.
