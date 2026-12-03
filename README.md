# Deep Cut

A multiplayer party game: everyone answers the same prompt, and the rarer your (valid) answer, the more points you get.
Everything runs in one free Cloudflare Worker:

| Part | Cloudflare piece |
|---|---|
| Website | Workers static assets (`public/`) |
| Live rooms (4-letter codes) | Durable Object `GameRoom`, one per room |
| Prompts, pick counts, review queue | Durable Object `Store` (SQLite) |
| Bot playtests + AI drafting | Workers AI (free daily allowance) |

Players need no account. Editors sign in to the Lab with one shared password.

## Deploy

1. In Cloudflare, go to Workers & Pages → Create → Import a repository, and pick this repo.
   - Deploy command: `npx wrangler deploy`
   - Leave the build command empty.
2. Set the editor password: Worker → Settings → Variables and Secrets → Add → type **Secret**, name `EDITOR_KEY`, value: a long password.
3. Open the site, go to Lab, and sign in with that password.
4. Build prompts with **Build from Wikidata**, or import JSON with **Bulk import**.

Every push to `main` redeploys automatically.

## Optional settings (Worker → Settings → Variables and Secrets)

- `WORKERS_AI_MODEL`: switches the Workers AI model. The default is `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. A smaller model, such as `@cf/meta/llama-3.1-8b-instruct-fast`, allows many more playtests per day on the free allowance.
- `AI_API_KEY` (secret), `AI_BASE_URL`, `AI_MODEL`: use any OpenAI-compatible free tier (Groq by default) instead of Workers AI.

## Free-plan notes

- **AI:** the Workers AI free allowance covers roughly 15 bot playtests a day with the default 70B model. Switch to a smaller model for more.
- **Rooms:** idle rooms hibernate and cost nothing.
- **Over a limit:** if you exceed a free limit, requests fail until the daily reset. You are never billed on the free plan.
