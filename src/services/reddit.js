// otto — Reddit reader (RSS / Atom).
//
// Reddit's per-subreddit Atom feed (`/r/<sub>/new/.rss`) is public, needs no
// OAuth app, and — unlike the `.json` endpoint — is served to plain HTTP
// clients without a 403. Each <entry> carries everything we need: the post
// fullname (id), title, permalink, author, timestamp and the HTML body. We
// parse it with small regexes (the Atom shape is stable) to avoid pulling in an
// XML dependency.

function userAgent() {
  return (
    process.env.REDDIT_USER_AGENT ||
    'otto-marketplace/0.1 (RSS reader; +https://github.com/missingus3r/otto)'
  );
}

const NAMED_ENTITIES = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&nbsp;': ' ',
};

function decodeEntities(input) {
  let s = String(input || '');
  for (const [ent, ch] of Object.entries(NAMED_ENTITIES)) {
    s = s.split(ent).join(ch);
  }
  // Numeric entities (&#32;, &#x27;, …)
  s = s.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
    try {
      return String.fromCodePoint(parseInt(hex, 16));
    } catch {
      return ' ';
    }
  });
  s = s.replace(/&#(\d+);/g, (_, dec) => {
    try {
      return String.fromCodePoint(parseInt(dec, 10));
    } catch {
      return ' ';
    }
  });
  // Decode &amp; last so we don't double-decode the others above.
  s = s.split('&amp;').join('&');
  return s;
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Pull the human-written post body out of an Atom <content> blob. Reddit wraps
// the actual selftext between SC_OFF/SC_ON markers and appends a "submitted by
// … [link] [comments]" trailer we don't want.
function extractBody(contentRaw) {
  const html = decodeEntities(contentRaw);
  const m = html.match(/SC_OFF\s*-->([\s\S]*?)<!--\s*SC_ON/);
  let body = m ? m[1] : html;
  body = body.replace(/submitted by[\s\S]*$/i, '');
  return stripHtml(body).slice(0, 4000);
}

function firstMatch(block, re) {
  const m = block.match(re);
  return m ? m[1] : '';
}

function parseEntry(block, sub) {
  const id = firstMatch(block, /<id>([\s\S]*?)<\/id>/);
  const title = decodeEntities(firstMatch(block, /<title>([\s\S]*?)<\/title>/)).trim();
  const link = firstMatch(block, /<link[^>]*href="([^"]+)"/);
  const authorRaw = firstMatch(block, /<author>[\s\S]*?<name>([\s\S]*?)<\/name>/);
  const author = authorRaw.replace(/^\/u\//, '').trim();
  const published =
    firstMatch(block, /<published>([\s\S]*?)<\/published>/) ||
    firstMatch(block, /<updated>([\s\S]*?)<\/updated>/);
  const contentRaw = firstMatch(block, /<content[^>]*>([\s\S]*?)<\/content>/);

  // Best-effort image. Collect every reddit-hosted image URL (body previews +
  // the mrss <media:thumbnail>), then pick the highest resolution: an i.redd.it
  // original if present, else the preview with the largest width. Body URLs are
  // double-escaped in the feed (&amp;amp;), so we strip the residual &amp;.
  const decoded = decodeEntities(contentRaw);
  const candidates = [];
  const re = /https?:\/\/(?:preview|i)\.redd\.it\/[^\s"'<>)]+/g;
  let mm;
  while ((mm = re.exec(decoded)) !== null) candidates.push(mm[0]);
  const mt = firstMatch(block, /<media:thumbnail[^>]*url="([^"]+)"/);
  if (mt) candidates.push(decodeEntities(mt));

  const cleaned = candidates
    .map((u) => u.replace(/&amp;/g, '&').trim())
    .filter((u) => u && !/^(self|default|nsfw|spoiler|image)$/i.test(u));

  let imageUrl = '';
  const original = cleaned.find((u) => u.includes('i.redd.it'));
  if (original) {
    imageUrl = original;
  } else {
    let bestW = -1;
    for (const u of cleaned) {
      const w = parseInt((u.match(/[?&]width=(\d+)/) || [])[1] || '0', 10);
      if (w > bestW) {
        bestW = w;
        imageUrl = u;
      }
    }
    if (!imageUrl && cleaned.length) imageUrl = cleaned[0];
  }

  // The Atom <id> already is the post fullname, e.g. "t3_abc123".
  const externalId = id && id.startsWith('t3_') ? id : id ? `t3_${id}` : '';
  const createdUtc = published ? new Date(published) : null;

  return {
    externalId,
    redditId: externalId.replace(/^t3_/, ''),
    title,
    selftext: extractBody(contentRaw),
    flair: '', // not present in the Atom feed
    author,
    permalink: link || '',
    subreddit: sub,
    createdUtc: createdUtc && !Number.isNaN(createdUtc.getTime()) ? createdUtc : null,
    over18: false, // not exposed by the feed; the LLM classifier rejects adult items
    imageUrl,
  };
}

/**
 * Fetch the newest posts of a subreddit via its public Atom feed. Returns a
 * (possibly empty) array of normalized post objects. Throws on a hard HTTP
 * failure so the caller can log and skip this subreddit for the cycle.
 */
export async function fetchNewPosts(subreddit, limit = 25) {
  const sub = String(subreddit || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!sub) return [];
  const lim = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));

  const url = `https://www.reddit.com/r/${sub}/new/.rss?limit=${lim}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': userAgent(), Accept: 'application/atom+xml, application/xml' },
  });
  if (!res.ok) {
    throw new Error(`reddit RSS ${res.status} for r/${sub}`);
  }
  const xml = await res.text();

  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  return entries
    .map((block) => parseEntry(block, sub))
    .filter((p) => p.externalId && p.title);
}

export default { fetchNewPosts };
