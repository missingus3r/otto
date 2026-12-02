# otto

Agent-mediated marketplace. Users list items with a price range (or item-for-item swap). A **single background agent — Claude Code on a cron** — scans every open listing, looks up market prices, and proposes deals to users. Nothing closes without an explicit one-tap human approval.

## Why this design

Inspired by Anthropic's [Project Deal](https://www.anthropic.com/features/project-deal). They ran a closed Claude-agent marketplace internally and noticed two things:

1. Agent-mediated commerce *works* — 186 deals in a week between 69 employees.
2. **Stronger LLMs got better deals while weaker-LLM users never noticed.**

The asymmetry from #2 is fatal in a public marketplace. So **otto inverts the architecture**: instead of every user running their own agent, the platform runs **one** model for everybody. No premium tier, no skill gap, equal terms. The user keeps full veto power on every proposed deal.

## Architecture (high level)

```
[user device] ──▶ [Express + EJS app] ──▶ [MongoDB] ◀── [Claude Code agent]
                          ▲                    ▲              (cron, headless)
                          │                    │                    │
                  ┌───────┴───────┐    ┌───────┴───────┐    reads via npm run
                  │  Web routes   │    │ Sweep service │    agent:export,
                  │  /listings    │    │  (cron, det.) │    reasons (match +
                  │  /matches     │    │  expire, reopen│   classify Reddit),
                  │  /admin       │    │  close stale   │   writes via npm run
                  └───────────────┘    └───────────────┘    agent:apply
```

The Express app only serves the web UI and runs *deterministic* housekeeping on
its cron (expiring matches, reopening orphans, closing stale Reddit imports).
All the *intelligence* — pairing listings and turning Reddit posts into listings
— happens out-of-process in a headless Claude Code run on a cron. There is no
LLM API key in the app. See [docs/agent-playbook.md](docs/agent-playbook.md).

## Stack

- **Backend**: Node 20+, Express 4, Mongoose 8
- **Templates**: EJS (mobile-first, responsive)
- **DB**: MongoDB Atlas
- **Sessions**: connect-mongo + express-session
- **i18n**: ES / PT / EN (JSON files + middleware)
- **Agent**: headless Claude Code on a cron (no LLM API key) + node-cron for deterministic sweeps
- **Auth**: bcryptjs + sessions (basic email/password)

## Roles

- **user** — list items, browse, accept/reject proposed matches, complete deals
- **admin** — see every listing, user, transaction; pause/resume the agent; ledger view

## Running locally

```bash
git clone https://github.com/missingus3r/otto.git
cd otto
cp .env.example .env
# edit .env: set MONGO_URI and SESSION_SECRET (no LLM API key needed)
npm install
npm run dev
```

The server starts on `http://localhost:3000`. First boot creates an `admin` user from `ADMIN_EMAIL`/`ADMIN_PASSWORD` if no admin exists.

The matching/classification agent runs separately and is started **manually**:
open Claude Code in this folder and run the `/otto-agent` slash command (or paste
[docs/agent-playbook.md](docs/agent-playbook.md) and say "do one cycle now").
That runs `agent:export`, reasons, and runs `agent:apply` for you.

## The ledger

Every transaction (listing → match → accepted → completed) writes an immutable row to a ledger collection. The ledger is read-only from the app side and visible only to admin. It's the audit trail for "did the agent do its job fairly?".

## Roadmap

### v0.1 — skeleton
- [x] Skeleton, models, auth, basic CRUD on listings
- [x] Single-LLM agent with 5-min match cycle

### v0.2 — done
- [x] Image uploads (multer + thumbnails)
- [x] Reputation (reviews per transaction, aggregate score)
- [x] Push notifications (web push) on new match
- [x] Anti-spam + listing moderation queue
- [x] Public price baseline scraping (MercadoLibre / OLX) for the agent
- [x] i18n (ES/PT/EN) + middleware
- [x] Mark transaction complete (two-party confirm), cancel pending tx
- [x] Edit listing (owner, while open)
- [x] Password reset by email + email verification at registration
- [x] Auto-expire matches + reopen orphan listings
- [x] Direct chat between match parties (long-poll)
- [x] CSRF tokens on every state-changing form
- [x] Counter-offer on match
- [x] Temporary ban (admin)
- [x] Account deletion (GDPR-friendly, anonymize after grace period)
- [x] Geolocation (city/country) + agent prefers same-city matches
- [x] Manual search & filters (text, type, category, price, city)
- [x] Multiple photos per listing (gallery, max 6)
- [x] Structured categories (electronica/hogar/.../otros) — hard rule
- [x] NSFW image moderation (OpenAI moderation API, fallback no-op)
- [x] Pagination in admin tables
- [x] Push notification preferences (granular per kind)
- [x] PWA manifest + service worker (network-first cache)
- [x] Cookie consent banner + Terms + Privacy pages
- [x] Sitemap + robots.txt
- [x] Rate limit on POST /listings
- [x] Change password from profile / Change email with verification
- [x] Moderation appeal flow
- [x] More languages: FR + IT
- [x] Currency formatting via Intl.NumberFormat
- [x] Admin activity logs

### v0.3 — candidates
- [x] Seeded supply from Reddit — import offers/requests from a subreddit (LLM-parsed) so the agent has supply with no human users; matches link back to the original post and offer an "otto brokers it" flow. See "Seeded supply" below.
- [ ] Real escrow / payment integration (Mercado Pago, Stripe)
- [ ] In-person meetup safety: shared location pin (one-time)
- [ ] Saved searches → push when a new match shows up
- [ ] Native iOS/Android wrappers
- [ ] User-to-user blocking
- [ ] Two-factor authentication (TOTP)
- [ ] Webhooks for partner integrations
- [ ] LLM-driven duplicate detection across listings
- [ ] Per-listing analytics for owner (views, match attempts)
- [ ] Per-category sub-attributes (size, year, condition)

## Seeded supply (Reddit ingestion)

The marketplace is useless empty. To bootstrap liquidity, otto ingests public
posts from a subreddit (default `r/UruguayMarketplace`). The export step fetches
them; the Claude Code agent classifies each into a structured listing; the apply
step stores the relevant ones as **open listings owned by a system bot user**.
The agent then treats them like any other listing, so a brand-new human user
gets real matches on day one.

External listings are clearly disclaimed: a badge in the feed, a notice on the
detail page and on the match ("price may have changed / item may be gone"), and
a link to the original Reddit post. Because the bot can't accept a deal on its
own, a match against an external listing replaces *Accept* with **"Have otto
contact the seller"** — recording the intent and emailing the operator inbox so
a human reaches out on Reddit on the user's behalf.

Ingestion reads the subreddit's **public Atom/RSS feed**
(`/r/<sub>/new/.rss`) — no Reddit account, app, or API key required. (The `.json`
API is avoided on purpose: Reddit serves it a 403 to most non-browser clients.)

```bash
# In .env:
REDDIT_INGEST_ENABLED=true
REDDIT_SUBREDDITS=UruguayMarketplace
REDDIT_USER_AGENT="otto-marketplace/0.1 (by /u/yourname)"
```

Reddit posts ride the same export → reason → apply cycle as matching: run
`/otto-agent` in Claude Code and it classifies `rawRedditPosts`, proposes
matches, and applies — all in one manual cycle.

Imported posts older than `REDDIT_LISTING_TTL_DAYS` are auto-closed since the
offer has likely gone stale. Classification is done by the background Claude Code
agent — no LLM API key involved.

**Images.** If the post has an image, it's downloaded and self-hosted (the CSP
only allows `'self'`, so external hotlinks won't render) at the highest
resolution available. If it has none, the listing gets a per-category
illustrative placeholder — generated by `npm run assets:cat-images` into
`public/img/cat/` — and the UI shows an "imagen ilustrativa" disclaimer so it's
never mistaken for the real item.

## License

MIT.
