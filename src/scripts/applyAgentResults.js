// otto — apply the agent's decisions to the DB.
//
// Reads data/agent-outbox.json (written by the background Claude Code agent)
// and data/agent-inbox.json (for the raw Reddit post metadata), then:
//   - creates the proposed matches (all hard rules re-validated server-side),
//   - creates listings for the relevant classified Reddit posts.
//
// Outbox shape:
// {
//   "matches": [
//     { "listingAId": "...", "listingBId": "...", "score": 0-100,
//       "rationale": "...", "proposedPrice": 123, "currency": "UYU" }
//   ],
//   "redditClassifications": [
//     { "externalId": "t3_...", "relevant": true, "type": "sell|buy|swap",
//       "title": "...", "description": "...", "priceMin": 0, "priceMax": 0,
//       "currency": "UYU", "category": "electronica", "city": "",
//       "swapForDescription": "", "confidence": 0-100 }
//   ]
// }

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

import { connectDB } from '../config/db.js';
import { applyMatchDecisions } from '../services/agent.js';
import { createRedditListings } from '../services/redditIngest.js';

function inboxPath() {
  return process.env.AGENT_INBOX || path.join(process.cwd(), 'data', 'agent-inbox.json');
}
function outboxPath() {
  return (
    process.argv[2] ||
    process.env.AGENT_OUTBOX ||
    path.join(process.cwd(), 'data', 'agent-outbox.json')
  );
}

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    console.warn(`[apply] could not read ${p}: ${err.message}`);
    return fallback;
  }
}

async function main() {
  const outbox = readJson(outboxPath(), null);
  if (!outbox) {
    console.error('[apply] no outbox file — nothing to apply');
    process.exit(1);
  }
  const inbox = readJson(inboxPath(), { rawRedditPosts: [] });

  await connectDB();

  const matchResult = await applyMatchDecisions(outbox.matches || []);

  const rawPosts = inbox.rawRedditPosts || [];
  // Re-hydrate createdUtc (ISO string in the inbox) into Date for postedAt.
  const posts = rawPosts.map((p) => ({
    ...p,
    createdUtc: p.createdUtc ? new Date(p.createdUtc) : null,
  }));
  const redditResult = await createRedditListings(
    posts,
    outbox.redditClassifications || []
  );

  console.log(
    `[apply] done — matches: proposed=${matchResult.proposed} skipped=${matchResult.skipped}; ` +
      `reddit: created=${redditResult.created} skipped=${redditResult.skipped}`
  );

  await mongoose.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error('[apply] failed:', err);
  process.exit(1);
});
