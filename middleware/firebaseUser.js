const admin = require('firebase-admin');

// Accepts only requests with a valid Firebase ID token:
//   Authorization: Bearer <idToken>
async function requireFirebaseUser(req, res, next) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer (.+)$/i);
  if (!match) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = await admin.auth().verifyIdToken(match[1]);
    next();
  } catch (err) {
    res.status(401).json({ error: 'Unauthorized' });
  }
}

// Per-user rate limit. Each call creates its own counter,
// so every route group can have its own limit.
function createRateLimiter({ limit = 60, windowMs = 60 * 1000 } = {}) {
  const hits = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, windowMs).unref();

  return function rateLimit(req, res, next) {
    const key = (req.user && req.user.uid) || req.ip;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.reset <= now) {
      hits.set(key, { count: 1, reset: now + windowMs });
      return next();
    }
    if (entry.count >= limit) {
      return res.status(429).json({ error: 'Too many requests' });
    }
    entry.count++;
    next();
  };
}

module.exports = { requireFirebaseUser, createRateLimiter };
