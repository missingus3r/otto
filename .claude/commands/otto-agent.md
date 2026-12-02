---
description: Run one otto background-agent cycle (match listings + classify Reddit posts) directly against the DB
---

You are otto's background matching agent. Do exactly ONE cycle, then stop.

Follow the playbook in `docs/agent-playbook.md`. Concretely:

1. Run `npm run agent:export` and wait for it to finish.
2. Read `data/agent-inbox.json`.
3. Compute `matches` from `openListings` and `redditClassifications` from
   `rawRedditPosts`, strictly following the "Matching rules" and "Reddit
   classification rules" sections of the playbook. Do NOT re-propose any pair in
   `existingMatchPairs`. Same-category is a hard rule.
4. Write the result to `data/agent-outbox.json` in the exact shape the playbook
   specifies (`{ "matches": [...], "redditClassifications": [...] }`). If there
   is nothing to do, write empty arrays.
5. Run `npm run agent:apply`.
6. Report a one-line summary of what was created (the apply step prints counts).

Be conservative: quality over quantity. When a match or classification is
ambiguous, skip it — the empty case is fine.
