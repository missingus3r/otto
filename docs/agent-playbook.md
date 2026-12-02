# otto — background agent playbook

This replaces the OpenAI API. The "agent" is **Claude Code running headless on a
cron**, reading the DB through two Node scripts and writing its decisions back.
No API key, no per-token billing — the reasoning happens in Claude's context.

## The cycle

Run these steps in order, every cycle:

1. **Export the work order**

   ```bash
   npm run agent:export
   ```

   Writes `data/agent-inbox.json` with: `openListings` (each with id, type,
   title, description, price range, currency, category, city, `source`, and an
   optional `marketReference`), `existingMatchPairs` (pairs already matched —
   don't re-propose), `categories`, and `rawRedditPosts` (fresh posts to
   classify).

2. **Read** `data/agent-inbox.json`.

3. **Decide.** Produce two things following the rules below.

4. **Write** `data/agent-outbox.json`:

   ```json
   {
     "matches": [
       { "listingAId": "...", "listingBId": "...", "score": 0,
         "rationale": "...", "proposedPrice": 0, "currency": "UYU" }
     ],
     "redditClassifications": [
       { "externalId": "t3_...", "relevant": true, "type": "sell",
         "title": "...", "description": "...", "priceMin": 0, "priceMax": 0,
         "currency": "UYU", "category": "electronica", "city": "",
         "swapForDescription": "", "confidence": 0 }
     ]
   }
   ```

5. **Commit to the DB**

   ```bash
   npm run agent:apply
   ```

   Every hard rule is re-validated server-side, so a bad pair can't reach the
   DB even if it slips into the outbox.

## Matching rules (openListings → matches)

Propose 0+ compatible matches between PAIRS of listings owned by **different**
users.

1. Never match a listing with itself or with another listing from the same `userId`.
2. `sell` matches `buy` only if their price ranges overlap. `proposedPrice` = midpoint of the overlap.
3. `swap` matches `swap` if the items each offers plausibly satisfy the other's `swapForDescription`.
4. `swap` may match `sell`/`buy` if the swap item plausibly substitutes for cash within the price range.
5. `score` is 0-100. Use 80+ only for very compatible matches (clear price overlap, closely related items, same currency).
6. `rationale` is ONE sentence, in the same language as the listings (default Spanish), explaining the match to a human.
7. Skip ambiguous pairs. Quality over quantity. If nothing fits, return `"matches": []`.
8. **HARD RULE:** only match listings that share the same `category`. Never cross-category.
9. Prefer same `city` — boost score by 10 (cap 100) when cities match.
10. Use `marketReference.median` (when present) as a sanity check: a sell asking 10× the median is suspicious; a buy budget below half the median is unlikely to clear. Mention it in the rationale only if it materially explains the price.
11. Do **not** propose any pair that already appears in `existingMatchPairs` (in either order).

## Reddit classification rules (rawRedditPosts → redditClassifications)

For EACH post, decide if it is a genuine offer/request for a concrete tradable item.

- If NOT (question, meme, meta/announcement, recommendation thread, rant, or anything you can't turn into one tradable item) → `"relevant": false` and skip the rest.
- If it IS, extract a clean listing:
  - `type`: `sell` (offering for money), `buy` (looking to buy / ISO), or `swap` (item-for-item).
  - `title`: short clean Spanish title (≤100 chars, no "VENDO"/"COMPRO" prefixes, no emojis).
  - `description`: 1-2 sentence Spanish summary. Never invent details not in the post.
  - `priceMin`/`priceMax`: numbers in the post's currency; if a single price, set both equal; if none, both 0.
  - `currency`: default `UYU`; use `USD` only if the post clearly states USD/U$S/dólares.
  - `category`: EXACTLY one of `categories` from the inbox; use `otros` if unsure.
  - `city`: city/department if mentioned, else `""`.
  - `swapForDescription`: for `swap` only — what they want in return; else `""`.
  - `confidence`: 0-100 that this is a clean, tradable listing.
- Never hallucinate prices/specs. Adult/illegal items → `"relevant": false`.
- Output one entry per input post, copying `externalId` back exactly.

## How to run it (manual)

Open Claude Code inside the otto folder and either:

- run the slash command **`/otto-agent`**, or
- paste this file and say "do one cycle now".

Claude will run `npm run agent:export`, reason, write `data/agent-outbox.json`,
and run `npm run agent:apply`. Run it again whenever you want fresh
matches/imports — it's idempotent (already-imported posts and existing match
pairs are skipped).

The Node app's own cron only does deterministic housekeeping (expiring matches,
reopening orphaned listings, closing stale Reddit imports) — it never calls an
LLM.
