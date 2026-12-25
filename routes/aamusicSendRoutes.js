/**
 * routes/aamusicSendRoutes.js
 * POST /api/aamusic-send/:id/send — starts the A&A robot. Admin Firebase login only.
 * Render: GH_UPLOADER_TOKEN, GH_UPLOADER_REPO, optional AAMUSIC_AUTO_SUBMIT=true
 */
const express = require('express');
const admin = require('firebase-admin');
const requireAdminFirebase = require('../middleware/requireAdminFirebase');
const logger = require('../utils/logger');

const router = express.Router();

router.post('/:id/send', requireAdminFirebase, async (req, res) => {
  const fail = (code, message) => res.status(code).json({ success: false, message });
  const id = String(req.params.id || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return fail(400, 'Invalid submission id.');

  const token = process.env.GH_UPLOADER_TOKEN;
  const repo = process.env.GH_UPLOADER_REPO;
  if (!token || !repo) return fail(500, 'The robot is not configured.');

  const ref = admin.firestore().collection('submissions').doc(id);
  const autoSubmit = String(process.env.AAMUSIC_AUTO_SUBMIT || '').trim().toLowerCase() === 'true';
  const status = (s, message) => ({
    partnerUpload: { partner: 'aamusic', status: s, message, progress: 5, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
  });

  try {
    // Transaction stops two clicks from starting two uploads.
    const problem = await admin.firestore().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return 'Submission not found.';
      const d = snap.data();
      const pu = d.partnerUpload || {};
      if (d.status !== 'Review') return 'Release must be in Review.';
      if (d.paymentVerified !== true && d.paid !== 'Paid') return 'Release is not paid.';
      if (pu.partner === 'aamusic' && pu.status === 'submitted') return 'Already sent to A&A.';
      const age = pu.updatedAt ? Date.now() - pu.updatedAt.toMillis() : Infinity;
      if (pu.status === 'running' && age < 30 * 60000) return 'A partner upload is already running.';
      tx.update(ref, status('running', 'Starting A&A robot...'));
      return '';
    });
    if (problem) return fail(409, problem);

    const gh = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/aamusic-upload.yml/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main', inputs: { submissionId: id, autoSubmit: String(autoSubmit) } }),
    });
    if (gh.status !== 204) {
      const message = `GitHub rejected the robot start (HTTP ${gh.status}).`;
      await ref.update(status('failed', message));
      return fail(502, message);
    }
    return res.status(202).json({ success: true, autoSubmit });
  } catch (err) {
    logger.error(`[aamusic-send] ${err.message}`);
    await ref.update(status('failed', 'Could not start the A&A robot.')).catch(() => {});
    return fail(500, 'Could not start the A&A robot.');
  }
});

module.exports = router;
