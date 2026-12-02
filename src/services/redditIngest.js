// otto — Reddit ingestion (no in-process LLM).
//
// Split into two deterministic halves so the *classification* can be done
// out-of-process by the background Claude Code agent:
//   - fetchFreshPosts(): pull the subreddit RSS and drop anything already
//     imported. The export script puts these in the agent inbox.
//   - createRedditListings(): given Claude's classifications, create the
//     relevant ones as OPEN listings owned by the system bot user.
// Imported listings carry source.kind === 'reddit' so the UI disclaims them and
// routes deals through the broker flow.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import sharp from 'sharp';
import { fileURLToPath } from 'url';

import Listing from '../models/Listing.js';
import User from '../models/User.js';
import LedgerEntry from '../models/LedgerEntry.js';
import { fetchNewPosts } from './reddit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsDir = path.join(__dirname, '..', '..', 'public', 'uploads');
const thumbsDir = path.join(uploadsDir, 'thumbs');

// Best-effort download of a post's image to self-hosted storage (CSP only
// allows 'self'). Returns { path, thumbPath } or null on any failure, so the
// caller falls back to a category illustrative image.
export async function tryDownloadImage(url) {
  if (!url) return null;
  try {
    fs.mkdirSync(thumbsDir, { recursive: true });
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 8000);
    let res;
    try {
      res = await fetch(url, {
        headers: { 'User-Agent': process.env.REDDIT_USER_AGENT || 'otto-marketplace/0.1' },
        signal: ac.signal,
      });
    } finally {
      clearTimeout(to);
    }
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 8 * 1024 * 1024) return null;

    const base = `reddit-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const ext = ct.includes('png')
      ? 'png'
      : ct.includes('webp')
      ? 'webp'
      : ct.includes('gif')
      ? 'gif'
      : 'jpg';
    fs.writeFileSync(path.join(uploadsDir, `${base}.${ext}`), buf);
    const origRel = `/uploads/${base}.${ext}`;

    try {
      await sharp(buf)
        .resize(600, 600, { fit: 'cover', position: 'centre' })
        .webp({ quality: 78 })
        .toFile(path.join(thumbsDir, `${base}.webp`));
      return { path: origRel, thumbPath: `/uploads/thumbs/${base}.webp` };
    } catch {
      return { path: origRel, thumbPath: origRel };
    }
  } catch {
    return null;
  }
}

const BOT_EMAIL = (
  process.env.REDDIT_BOT_EMAIL || 'reddit-bot@otto.local'
).toLowerCase();

export function isEnabled() {
  return process.env.REDDIT_INGEST_ENABLED === 'true';
}

export function subreddits() {
  return (process.env.REDDIT_SUBREDDITS || 'UruguayMarketplace')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function listingTtlDays() {
  return parseInt(process.env.REDDIT_LISTING_TTL_DAYS || '14', 10);
}

function minConfidence() {
  return parseInt(process.env.REDDIT_MIN_CONFIDENCE || '55', 10);
}

// Idempotently ensure the system bot user that owns imported listings exists.
export async function getBotUser() {
  let bot = await User.findOne({ email: BOT_EMAIL });
  if (bot) return bot;
  bot = await User.create({
    email: BOT_EMAIL,
    // Unusable password hash — this account never logs in.
    passwordHash: 'x',
    displayName: 'otto · Reddit',
    role: 'user',
    isSystem: true,
    emailVerified: true,
    lang: process.env.DEFAULT_LANG || 'es',
  });
  console.log('[reddit] created system bot user', BOT_EMAIL);
  return bot;
}

// Close imported listings whose original post is older than the TTL — the
// offer has likely changed or expired ("la oferta pudo haber bajado").
export async function expireStale() {
  const days = listingTtlDays();
  if (!days || days <= 0) return 0;
  const cutoff = new Date(Date.now() - days * 86400 * 1000);
  const r = await Listing.updateMany(
    {
      'source.kind': 'reddit',
      status: 'open',
      $or: [
        { 'source.postedAt': { $lt: cutoff } },
        { 'source.postedAt': { $exists: false }, 'source.fetchedAt': { $lt: cutoff } },
      ],
    },
    { $set: { status: 'closed' } }
  );
  if (r.modifiedCount) {
    console.log(`[reddit] expired ${r.modifiedCount} stale imported listings`);
  }
  return r.modifiedCount;
}

/**
 * Fetch fresh (not-yet-imported, non-NSFW) posts from all configured
 * subreddits. Returns an array of normalized post objects ready for the agent
 * to classify. Does NOT touch the DB beyond a dedup read.
 */
export async function fetchFreshPosts(limit) {
  const lim = parseInt(limit || process.env.REDDIT_INGEST_LIMIT || '25', 10);
  const all = [];
  for (const sub of subreddits()) {
    let posts = [];
    try {
      posts = await fetchNewPosts(sub, lim);
    } catch (err) {
      console.error(`[reddit] fetch r/${sub} failed:`, err.message);
      continue;
    }
    if (!posts.length) continue;

    const ids = posts.map((p) => p.externalId);
    const existing = await Listing.find({ 'source.externalId': { $in: ids } })
      .select('source.externalId')
      .lean();
    const seen = new Set(existing.map((l) => l.source && l.source.externalId));
    const fresh = posts.filter((p) => p.externalId && !p.over18 && !seen.has(p.externalId));
    all.push(...fresh);
    console.log(`[reddit] r/${sub}: ${fresh.length} fresh / ${posts.length} fetched`);
  }
  return all;
}

/**
 * Create listings from Claude's classifications.
 * @param posts      raw posts (carry url/author/subreddit/postedAt meta)
 * @param classified array of { externalId, relevant, type, title, description,
 *                   priceMin, priceMax, currency, category, city,
 *                   swapForDescription, confidence }
 * Returns { created, skipped }.
 */
export async function createRedditListings(posts, classified) {
  const bot = await getBotUser();
  const minConf = minConfidence();

  const postById = {};
  for (const p of posts || []) postById[p.externalId] = p;

  let created = 0;
  let skipped = 0;
  for (const c of classified || []) {
    const post = postById[c.externalId];
    if (!post) {
      skipped += 1;
      continue;
    }
    if (!c.relevant || (Number(c.confidence) || 0) < minConf) {
      skipped += 1;
      continue;
    }

    const type = ['sell', 'buy', 'swap'].includes(c.type) ? c.type : 'sell';
    const priceMin = Math.max(0, Number(c.priceMin) || 0);
    const priceMax = Math.max(priceMin, Number(c.priceMax) || 0);
    const category = c.category || 'otros';

    // Image: use the post's own image when we can fetch it; otherwise attach a
    // category illustrative placeholder (disclaimed in the UI as ilustrativa).
    let photoPath = '';
    let thumbPath = null;
    let illustrative = false;
    const dl = await tryDownloadImage(post.imageUrl);
    if (dl) {
      photoPath = dl.path;
      thumbPath = dl.thumbPath;
    } else {
      photoPath = `/img/cat/${category}.svg`;
      thumbPath = photoPath;
      illustrative = true;
    }

    try {
      const listing = await Listing.create({
        userId: bot._id,
        title: String(c.title || post.title).slice(0, 140),
        description: String(c.description || '').slice(0, 1000),
        type,
        priceMin,
        priceMax,
        currency: String(c.currency || 'UYU').toUpperCase().slice(0, 6) || 'UYU',
        swapForDescription: type === 'swap' ? String(c.swapForDescription || '').slice(0, 500) : '',
        category,
        city: String(c.city || '').slice(0, 80),
        status: 'open',
        moderationStatus: 'approved',
        photos: [{ path: photoPath, thumbPath, order: 0 }],
        photoPath,
        thumbPath,
        source: {
          kind: 'reddit',
          externalId: post.externalId,
          url: post.permalink,
          author: post.author,
          subreddit: post.subreddit,
          postedAt: post.createdUtc || undefined,
          fetchedAt: new Date(),
          illustrativeImage: illustrative,
        },
      });
      created += 1;
      await LedgerEntry.create({
        action: 'reddit_listing_created',
        data: {
          listingId: listing._id,
          externalId: post.externalId,
          subreddit: post.subreddit,
          url: post.permalink,
          type,
        },
      });
    } catch (err) {
      if (err && err.code === 11000) {
        skipped += 1; // dup race — already imported
        continue;
      }
      console.error('[reddit] create listing failed:', err.message);
      skipped += 1;
    }
  }

  console.log(`[reddit] created ${created} listings (skipped ${skipped})`);
  return { created, skipped };
}

export default {
  isEnabled,
  subreddits,
  getBotUser,
  expireStale,
  fetchFreshPosts,
  createRedditListings,
};
