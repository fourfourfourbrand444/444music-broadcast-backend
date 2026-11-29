const express = require('express');
const admin = require('firebase-admin');
const { requireFirebaseUser, createRateLimiter } = require('../middleware/firebaseUser');

const router = express.Router();

const CACHE_TTL_MS = 2 * 60 * 60 * 1000; // song list refreshes at most every 2 hours
const MAX_DOCS = 1000;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

let cache = null; // { songs, exp }
let inflight = null;

function toMillis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
}

function videoIdFromUrl(url) {
  if (typeof url !== 'string') return null;
  const m =
    url.match(/[?&]v=([A-Za-z0-9_-]{11})/) ||
    url.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

// Turns one Firestore submission into public song objects.
// Only safe, public fields leave the server.
function shapeSongs(doc) {
  const d = doc.data();
  const artist = d.artistName || '';
  const artwork = d.coverURL || d.officialCoverURL || null;
  const files = Array.isArray(d.audioFiles) ? d.audioFiles : [];
  const out = [];

  const matches =
    d.youtubeTrackMatches && typeof d.youtubeTrackMatches === 'object'
      ? d.youtubeTrackMatches
      : {};

  for (const [key, m] of Object.entries(matches)) {
    if (!m || m.status !== 'matched' || !VIDEO_ID_RE.test(m.videoId || '')) continue;
    const idx = parseInt(key, 10);
    const file = Number.isNaN(idx) ? null : files[idx];
    out.push({
      id: `${doc.id}_${key}`,
      videoId: m.videoId,
      title: m.title || (file && file.title) || d.releaseTitle || '',
      artist,
      artwork,
      genre: d.genre || '',
      views: Number(m.views) || 0,
      matchedAt: toMillis(m.matchedAt),
    });
  }

  // Fallback: YouTube link saved on the smartlink page
  if (!out.length) {
    const id = videoIdFromUrl(d.smartLink && d.smartLink.stores && d.smartLink.stores.youtube);
    if (id) {
      out.push({
        id: `${doc.id}_0`,
        videoId: id,
        title: d.releaseTitle || '',
        artist,
        artwork,
        genre: d.genre || '',
        views: 0,
        matchedAt: toMillis(d.liveConfirmedAt),
      });
    }
  }
  return out;
}

async function loadSongs() {
  const snap = await admin
    .firestore()
    .collection('submissions')
    .where('status', '==', 'Approved')
    .select(
      'artistName',
      'releaseTitle',
      'audioFiles',
      'coverURL',
      'officialCoverURL',
      'genre',
      'youtubeTrackMatches',
      'smartLink',
      'liveConfirmedAt'
    )
    .limit(MAX_DOCS)
    .get();

  const songs = [];
  snap.forEach((doc) => songs.push(...shapeSongs(doc)));
  return songs;
}

// Cached, one load at a time, falls back to the old list if Firestore fails
async function getSongs() {
  if (cache && cache.exp > Date.now()) return cache.songs;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const songs = await loadSongs();
      cache = { songs, exp: Date.now() + CACHE_TTL_MS };
      return songs;
    } catch (err) {
      if (cache) return cache.songs;
      throw err;
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}

router.use(requireFirebaseUser);
router.use(createRateLimiter({ limit: 60 }));

// GET /api/music/songs?sort=new|top&q=&genre=&limit=20&offset=0
router.get('/songs', async (req, res) => {
  const sort = req.query.sort === 'top' ? 'top' : 'new';
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100);
  const genre = String(req.query.genre || '').trim().toLowerCase().slice(0, 40);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

  try {
    let songs = await getSongs();
    if (q) {
      songs = songs.filter(
        (s) => s.title.toLowerCase().includes(q) || s.artist.toLowerCase().includes(q)
      );
    }
    if (genre) songs = songs.filter((s) => s.genre.toLowerCase() === genre);

    songs = [...songs].sort(
      sort === 'top' ? (a, b) => b.views - a.views : (a, b) => b.matchedAt - a.matchedAt
    );

    res.json({ total: songs.length, songs: songs.slice(offset, offset + limit) });
  } catch (err) {
    console.error('[music]', err.message);
    res.status(500).json({ error: 'Could not load songs' });
  }
});

module.exports = router;
