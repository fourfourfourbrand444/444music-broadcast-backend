const express = require('express');
const admin = require('firebase-admin');

const router = express.Router();

const AUDIUS_BASE = 'https://api.audius.co/v1';
const APP_NAME = '444Music';
const REQUEST_TIMEOUT_MS = 8000;
const MAX_CACHE_ENTRIES = 500;
const TTL = {
  trending: 10 * 60 * 1000,
  search: 5 * 60 * 1000,
  stream: 5 * 60 * 1000,
};
const RATE_LIMIT = 60; // requests per minute, per user
const RATE_WINDOW_MS = 60 * 1000;

if (!process.env.AUDIUS_BEARER_TOKEN) {
  console.warn('[audius] AUDIUS_BEARER_TOKEN is not set');
}

// ---------- Auth: signed-in Firebase user ----------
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

// ---------- Per-user rate limit ----------
const hits = new Map();

function rateLimit(req, res, next) {
  const key = req.user.uid;
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.reset <= now) {
    hits.set(key, { count: 1, reset: now + RATE_WINDOW_MS });
    return next();
  }
  if (entry.count >= RATE_LIMIT) {
    return res.status(429).json({ error: 'Too many requests' });
  }
  entry.count++;
  next();
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
}, RATE_WINDOW_MS).unref();

// ---------- Cache (serves stale data if Audius is down) ----------
const cache = new Map();
const inflight = new Map();

async function cached(key, ttl, loader) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.val;
  if (inflight.has(key)) return inflight.get(key);

  const p = (async () => {
    try {
      const val = await loader();
      if (cache.size >= MAX_CACHE_ENTRIES) {
        cache.delete(cache.keys().next().value);
      }
      cache.set(key, { val, exp: Date.now() + ttl });
      return val;
    } catch (err) {
      if (hit) return hit.val; // stale fallback
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}

// ---------- Audius request helper ----------
async function audius(path, params = {}) {
  const url = new URL(AUDIUS_BASE + path);
  url.searchParams.set('app_name', APP_NAME);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${process.env.AUDIUS_BEARER_TOKEN}` },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Audius ${res.status} on ${path}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Shape tracks for the app ----------
function shapeTrack(t) {
  const art = t.artwork || {};
  return {
    id: t.id,
    title: t.title,
    artist: t.user ? t.user.name : '',
    artistHandle: t.user ? t.user.handle : '',
    artistId: t.user ? t.user.id : '',
    artwork: art['480x480'] || art['1000x1000'] || art['150x150'] || null,
    duration: t.duration || 0,
    genre: t.genre || '',
    playCount: t.play_count || 0,
  };
}

function isPlayable(t) {
  if (t.is_streamable === false) return false;
  if (t.access && t.access.stream === false) return false;
  return true;
}

function clampLimit(v, def = 20) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(Math.max(n, 1), 50);
}

function fail(res, err) {
  console.error('[audius]', err.message);
  res.status(502).json({ error: 'Music service unavailable' });
}

// ---------- Routes ----------
router.use(requireFirebaseUser);
router.use(rateLimit);

// GET /api/audius/trending?time=week&genre=&limit=20
router.get('/trending', async (req, res) => {
  const time = ['week', 'month', 'allTime'].includes(req.query.time) ? req.query.time : 'week';
  const genre = String(req.query.genre || '').slice(0, 40);
  const limit = clampLimit(req.query.limit);
  try {
    const tracks = await cached(`trending:${time}:${genre}:${limit}`, TTL.trending, async () => {
      const json = await audius('/tracks/trending', { time, genre, limit });
      return (json.data || []).filter(isPlayable).map(shapeTrack);
    });
    res.json({ tracks });
  } catch (err) {
    fail(res, err);
  }
});

// GET /api/audius/search?q=afro&limit=20
router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (!q) return res.status(400).json({ error: 'Missing search query' });
  const limit = clampLimit(req.query.limit);
  try {
    const tracks = await cached(`search:${q.toLowerCase()}:${limit}`, TTL.search, async () => {
      const json = await audius('/tracks/search', { query: q, limit });
      return (json.data || []).filter(isPlayable).map(shapeTrack);
    });
    res.json({ tracks });
  } catch (err) {
    fail(res, err);
  }
});

// GET /api/audius/stream/:id  ->  { url }
router.get('/stream/:id', async (req, res) => {
  const id = req.params.id;
  if (!/^[A-Za-z0-9]{3,20}$/.test(id)) {
    return res.status(400).json({ error: 'Invalid track id' });
  }
  try {
    const url = await cached(`stream:${id}`, TTL.stream, async () => {
      const json = await audius(`/tracks/${id}/stream`, {
        no_redirect: 'true',
        api_key: process.env.AUDIUS_API_KEY,
      });
      if (!json.data) throw new Error('No stream URL returned');
      return json.data;
    });
    res.json({ url });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
