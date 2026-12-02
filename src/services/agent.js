import cron from 'node-cron';
import crypto from 'crypto';

import Listing from '../models/Listing.js';
import Match from '../models/Match.js';
import AgentLog from '../models/AgentLog.js';
import LedgerEntry from '../models/LedgerEntry.js';
import { notifyUser } from './push.js';
import { tForLang } from './i18n.js';
import { expireStale as expireStaleReddit } from './redditIngest.js';
import User from '../models/User.js';

const ACCOUNT_DELETION_GRACE_DAYS = parseInt(
  process.env.ACCOUNT_DELETION_GRACE_DAYS || '7',
  10
);

// in-memory pause flag — admin can flip via /admin/agent/pause
let _paused = false;
let _scheduledTask = null;
let _running = false;
let _deletionTask = null;

export function isPaused() {
  return _paused;
}
export function pause() {
  _paused = true;
  console.log('[agent] paused');
}
export function resume() {
  _paused = false;
  console.log('[agent] resumed');
}

async function existsMatch(aId, bId) {
  const ids = [aId, bId].sort((x, y) => String(x).localeCompare(String(y)));
  const found = await Match.findOne({
    $or: [
      { listingA: ids[0], listingB: ids[1] },
      { listingA: ids[1], listingB: ids[0] },
    ],
  });
  return !!found;
}

// Sweep:
//  1) Expire matches whose expiresAt has passed (any non-terminal status).
//  2) Reopen listings that are still 'matched' but have no live match.
async function expireAndCleanup() {
  const now = new Date();

  const expiredR = await Match.updateMany(
    {
      status: { $in: ['proposed', 'accepted_a', 'accepted_b'] },
      expiresAt: { $lt: now },
    },
    { $set: { status: 'expired' } }
  );
  if (expiredR.modifiedCount) {
    console.log(`[agent] expired ${expiredR.modifiedCount} stale matches`);
  }

  // For each listing currently 'matched', if there is no Match in a live state
  // referencing it, reopen it.
  const matchedListings = await Listing.find({ status: 'matched' })
    .select('_id')
    .lean();
  if (matchedListings.length) {
    const liveMatches = await Match.find({
      $or: [
        { listingA: { $in: matchedListings.map((l) => l._id) } },
        { listingB: { $in: matchedListings.map((l) => l._id) } },
      ],
      status: { $in: ['proposed', 'accepted_a', 'accepted_b', 'accepted_both'] },
    })
      .select('listingA listingB')
      .lean();

    const liveSet = new Set();
    for (const m of liveMatches) {
      liveSet.add(String(m.listingA));
      liveSet.add(String(m.listingB));
    }

    const toReopen = matchedListings
      .map((l) => l._id)
      .filter((id) => !liveSet.has(String(id)));

    if (toReopen.length) {
      await Listing.updateMany(
        { _id: { $in: toReopen }, status: 'matched' },
        { $set: { status: 'open' } }
      );
      console.log(`[agent] reopened ${toReopen.length} orphan matched listings`);
    }
  }
}

// Push-notify both owners of a freshly proposed match, each in their language.
// Never throws — notifications must not break the apply pipeline.
async function notifyMatchOwners(a, b, rationale) {
  try {
    const shortRationale = (rationale || '').slice(0, 140);
    const buildPayload = (lang) => ({
      title: tForLang(lang, 'push.match.title'),
      body: shortRationale || tForLang(lang, 'push.match.fallback'),
      url: '/matches',
    });
    const [userA, userB] = await Promise.all([
      User.findById(a.userId).select('lang').lean(),
      User.findById(b.userId).select('lang').lean(),
    ]);
    const langA = (userA && userA.lang) || process.env.DEFAULT_LANG || 'es';
    const langB = (userB && userB.lang) || process.env.DEFAULT_LANG || 'es';
    await Promise.all([
      notifyUser(a.userId, buildPayload(langA), 'matches').catch((e) =>
        console.error('[push] notify A failed:', e.message)
      ),
      notifyUser(b.userId, buildPayload(langB), 'matches').catch((e) =>
        console.error('[push] notify B failed:', e.message)
      ),
    ]);
  } catch (pushErr) {
    console.error('[push] notification block failed:', pushErr.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Match decisions come from the background Claude Code agent (see
// docs/agent-playbook.md), not an in-process LLM. This function applies a list
// of proposed matches, enforcing every hard rule the prompt is also told about,
// so a bad/hallucinated pair can never reach the DB:
//   - both listings must exist and be open,
//   - owned by different users,
//   - same category,
//   - no pre-existing match for the pair.
// Returns { proposed, skipped }.
// ─────────────────────────────────────────────────────────────────────────
export async function applyMatchDecisions(decisions, opts = {}) {
  const runId = opts.runId || crypto.randomUUID();
  const list = Array.isArray(decisions) ? decisions : [];
  let proposed = 0;
  let skipped = 0;

  for (const d of list) {
    const aId = d.listingAId || d.listingA;
    const bId = d.listingBId || d.listingB;
    if (!aId || !bId || String(aId) === String(bId)) {
      skipped += 1;
      continue;
    }

    const [a, b] = await Promise.all([
      Listing.findById(aId).lean(),
      Listing.findById(bId).lean(),
    ]);
    if (!a || !b) {
      skipped += 1;
      continue;
    }
    if (a.status !== 'open' || b.status !== 'open') {
      skipped += 1;
      continue;
    }
    if (String(a.userId) === String(b.userId)) {
      skipped += 1;
      continue;
    }
    if (a.category && b.category && a.category !== b.category) {
      skipped += 1;
      continue;
    }
    if (await existsMatch(a._id, b._id)) {
      skipped += 1;
      continue;
    }

    const score = Math.max(0, Math.min(100, Math.round(Number(d.score) || 0)));
    const created = await Match.create({
      listingA: a._id,
      listingB: b._id,
      agentScore: score,
      agentRationale: (d.rationale || '').slice(0, 500),
      proposedPrice: Number(d.proposedPrice) || 0,
      currency: d.currency || a.currency || 'UYU',
      status: 'proposed',
    });

    await LedgerEntry.create({
      action: 'match_proposed',
      data: {
        matchId: created._id,
        listingA: a._id,
        listingB: b._id,
        score: created.agentScore,
        proposedPrice: created.proposedPrice,
        runId,
      },
    });

    await notifyMatchOwners(a, b, created.agentRationale);
    proposed += 1;
  }

  console.log(`[agent] applied match decisions — proposed=${proposed} skipped=${skipped}`);
  return { proposed, skipped };
}

// The Node-side cron is now purely deterministic housekeeping: expire stale
// matches, reopen orphaned listings, and close stale Reddit imports. The
// intelligent matching/classification is done out-of-process by Claude Code.
export async function runOnce() {
  if (_running) {
    console.log('[agent] previous run still in progress — skipping');
    return null;
  }
  if (_paused) {
    console.log('[agent] paused — skipping run');
    return null;
  }

  _running = true;
  const runId = crypto.randomUUID();
  const startedAt = new Date();
  const log = await AgentLog.create({ runId, startedAt });

  let listingsScanned = 0;
  let errMsg = '';

  try {
    await expireAndCleanup();
    try {
      await expireStaleReddit();
    } catch (e) {
      console.warn('[agent] reddit expireStale failed:', e.message);
    }
    listingsScanned = await Listing.countDocuments({ status: 'open' });
  } catch (err) {
    console.error('[agent] sweep failed:', err);
    errMsg = err.message || String(err);
  } finally {
    log.finishedAt = new Date();
    log.listingsScanned = listingsScanned;
    log.matchesProposed = 0;
    log.llmTokensUsed = 0;
    log.error = errMsg;
    await log.save();
    _running = false;
  }

  console.log(
    `[agent] sweep ${runId} done — open=${listingsScanned}${errMsg ? ' err=' + errMsg : ''}`
  );

  return log.toObject();
}

export function startAgentCron() {
  if (_scheduledTask) return _scheduledTask;
  const interval = parseInt(process.env.AGENT_INTERVAL_MIN || '5', 10);
  const expr = `*/${interval} * * * *`;
  if (!cron.validate(expr)) {
    console.warn('[agent] invalid cron expr, falling back to */5 * * * *');
  }
  _scheduledTask = cron.schedule(cron.validate(expr) ? expr : '*/5 * * * *', () => {
    runOnce().catch((e) => console.error('[agent] tick error:', e));
  });
  console.log(`[agent] sweep cron scheduled (every ${interval} min)`);
  return _scheduledTask;
}

// ─────────────────────────────────────────────────────────────────────────
// Account deletion sweeper — runs daily. Anonymizes users whose
// deletionRequestedAt is older than ACCOUNT_DELETION_GRACE_DAYS.
// ─────────────────────────────────────────────────────────────────────────
export async function runAccountDeletionSweep() {
  const cutoff = new Date(
    Date.now() - ACCOUNT_DELETION_GRACE_DAYS * 86400 * 1000
  );
  const candidates = await User.find({
    deletionRequestedAt: { $lt: cutoff },
    banned: { $ne: true },
    isSystem: { $ne: true },
  });

  let count = 0;
  for (const u of candidates) {
    try {
      const id = String(u._id);
      u.email = `deleted-${id}@otto.local`;
      u.displayName = 'Usuario eliminado';
      u.passwordHash = '';
      u.banned = true;
      u.banReason = 'account_deleted';
      u.emailVerified = false;
      u.emailVerifyToken = null;
      u.passwordResetToken = null;
      u.pendingEmail = null;
      u.pendingEmailToken = null;
      await u.save();
      count += 1;
      console.log(`[deletion] anonymized user ${id}`);
    } catch (err) {
      console.error('[deletion] sweep error:', err.message);
    }
  }
  if (count) console.log(`[deletion] swept ${count} accounts`);
  return count;
}

export function startAccountDeletionCron() {
  if (_deletionTask) return _deletionTask;
  // every day at 03:13 server time
  _deletionTask = cron.schedule('13 3 * * *', () => {
    runAccountDeletionSweep().catch((e) =>
      console.error('[deletion] tick error:', e)
    );
  });
  console.log('[deletion] cron scheduled (daily 03:13)');
  return _deletionTask;
}

export default {
  runOnce,
  startAgentCron,
  applyMatchDecisions,
  pause,
  resume,
  isPaused,
  runAccountDeletionSweep,
  startAccountDeletionCron,
};
