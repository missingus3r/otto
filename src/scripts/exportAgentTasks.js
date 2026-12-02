// otto — export the agent's work order to JSON.
//
// Run by the background Claude Code agent at the start of each cycle. Dumps the
// current open listings (with a market-price reference when available), the
// pairs already matched (so the agent doesn't re-propose), and fresh Reddit
// posts awaiting classification. Claude reads this file, reasons, and writes
// data/agent-outbox.json, which applyAgentResults.js then commits to the DB.

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

import { connectDB } from '../config/db.js';
import Listing, { CATEGORIES } from '../models/Listing.js';
import Match from '../models/Match.js';
import { getMarketBaseline } from '../services/priceScraper.js';
import { fetchFreshPosts, isEnabled as redditEnabled } from '../services/redditIngest.js';

const PRICE_SCRAPE_ENABLED = process.env.PRICE_SCRAPE_ENABLED === 'true';

function inboxPath() {
  return (
    process.argv[2] ||
    process.env.AGENT_INBOX ||
    path.join(process.cwd(), 'data', 'agent-inbox.json')
  );
}

async function compactListing(l) {
  const out = {
    id: String(l._id),
    userId: String(l.userId),
    type: l.type,
    title: l.title,
    description: l.description || '',
    priceMin: l.priceMin || 0,
    priceMax: l.priceMax || 0,
    currency: l.currency || 'UYU',
    swapForDescription: l.swapForDescription || '',
    category: l.category || 'otros',
    city: l.city || '',
    source: (l.source && l.source.kind) || 'user',
  };
  if (PRICE_SCRAPE_ENABLED && l.type !== 'swap') {
    try {
      const baseline = await getMarketBaseline(l.title, l.currency || 'UYU');
      if (baseline && baseline.median != null) {
        out.marketReference = { median: baseline.median, samples: baseline.samples };
      }
    } catch {
      /* market reference is best-effort */
    }
  }
  return out;
}

async function main() {
  await connectDB();

  const openListings = await Listing.find({
    status: 'open',
    moderationStatus: { $nin: ['pending', 'rejected'] },
  }).lean();

  const compact = [];
  for (const l of openListings) compact.push(await compactListing(l));

  const liveMatches = await Match.find({
    status: { $in: ['proposed', 'accepted_a', 'accepted_b', 'accepted_both'] },
  })
    .select('listingA listingB')
    .lean();
  const existingMatchPairs = liveMatches.map((m) => [String(m.listingA), String(m.listingB)]);

  let rawRedditPosts = [];
  if (redditEnabled()) {
    try {
      const posts = await fetchFreshPosts();
      rawRedditPosts = posts.map((p) => ({
        externalId: p.externalId,
        title: p.title,
        selftext: p.selftext,
        author: p.author,
        permalink: p.permalink,
        subreddit: p.subreddit,
        createdUtc: p.createdUtc ? p.createdUtc.toISOString() : null,
        imageUrl: p.imageUrl || '',
      }));
    } catch (err) {
      console.error('[export] reddit fetch failed:', err.message);
    }
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    categories: CATEGORIES,
    openListings: compact,
    existingMatchPairs,
    rawRedditPosts,
  };

  const out = inboxPath();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(payload, null, 2), 'utf8');

  console.log(
    `[export] wrote ${out} — openListings=${compact.length} existingPairs=${existingMatchPairs.length} rawRedditPosts=${rawRedditPosts.length}`
  );

  await mongoose.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error('[export] failed:', err);
  process.exit(1);
});
