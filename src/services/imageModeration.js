// otto — image NSFW moderation (no-op).
//
// The OpenAI moderation integration was removed along with the rest of the API
// dependency. checkImage is kept as a no-op so the listing upload flow keeps
// its call site; image review, if desired, can be done by the background Claude
// Code agent or a future dedicated service.

/**
 * Check an image at absolute path. Always returns a non-flagged result now.
 * Signature preserved for callers in src/routes/listings.js.
 */
export async function checkImage(_absPath) {
  return { flagged: false, reason: 'disabled' };
}

export default { checkImage };
