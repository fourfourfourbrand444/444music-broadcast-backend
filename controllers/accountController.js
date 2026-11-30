/**
 * controllers/accountController.js
 *
 * Secure email change for signed-in users.
 *  1) request-email-change : user proves identity (Firebase token + recent
 *     password login), a 6-digit code is emailed to the NEW address.
 *  2) confirm-email-change : code is checked, then the email is changed in
 *     Firebase Auth + users/{uid}, owner-email fields on the user's own
 *     submissions are moved over, old sessions are revoked, and a notice
 *     is sent to the OLD address.
 *
 * Songs are linked by userId (uid), which never changes, so they stay put.
 */
const crypto = require('crypto');
const { auth, db } = require('../config/firebase');
const emailProvider = require('../services/emailProvider');

const CODE_TTL_MS = 10 * 60 * 1000;   // code valid for 10 minutes
const RESEND_MS = 45 * 1000;          // minimum gap between codes
const MAX_ATTEMPTS = 5;               // wrong tries before the code is dead
const FRESH_LOGIN_SECONDS = 300;      // password must have been entered in the last 5 min
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OWNER_EMAIL_FIELDS = ['email', 'userEmail', 'ownerEmail'];

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const hashCode = (uid, code) =>
  crypto.createHash('sha256').update(`${uid}:${code}:${process.env.APP_SECRET || ''}`).digest('hex');

function shell(inner) {
  return `
  <div style="font-family:'Nunito',Arial,sans-serif; background:#f4f4f6; padding:48px 20px;">
    <div style="max-width:480px; margin:0 auto; background:#ffffff; border-radius:16px; overflow:hidden; box-shadow:0 2px 12px rgba(0,0,0,0.08); border:1px solid #ececef;">
      <div style="background:#0a0a0c; padding:32px; text-align:center;">
        <h1 style="margin:0; font-family:'Arial Black',sans-serif; font-size:26px; letter-spacing:2px; color:#ffffff;">444MUSIC</h1>
      </div>
      <div style="padding:40px 36px; text-align:center;">${inner}</div>
      <div style="background:#f9f9fb; padding:20px; text-align:center; border-top:1px solid #ececef;">
        <p style="font-size:12px; color:#a6a6ab; margin:0;">© 444Music Distribution</p>
      </div>
    </div>
  </div>`;
}

const codeEmail = (name, code) => shell(`
  <p style="font-size:17px; color:#1a1a1d; margin:0 0 8px;">Hi ${esc(name)},</p>
  <p style="font-size:15px; color:#6b6b70; margin:0 0 24px;">Use this code to confirm your new 444Music login email:</p>
  <div style="display:inline-block; background:#f4f4f6; border-radius:12px; padding:16px 28px; font-size:32px; font-weight:800; letter-spacing:10px; color:#0a0a0c;">${code}</div>
  <p style="font-size:13px; color:#9a9a9f; margin:28px 0 0;">This code expires in 10 minutes.</p>
  <p style="font-size:13px; color:#9a9a9f; margin:8px 0 0;">If you didn't request this, you can safely ignore this email.</p>`);

const noticeEmail = (name, newEmail) => shell(`
  <p style="font-size:17px; color:#1a1a1d; margin:0 0 8px;">Hi ${esc(name)},</p>
  <p style="font-size:15px; color:#6b6b70; margin:0 0 8px;">Your 444Music login email was changed to:</p>
  <p style="font-size:16px; font-weight:800; color:#0a0a0c; margin:0 0 24px;">${esc(newEmail)}</p>
  <p style="font-size:13px; color:#9a9a9f; margin:0;">If this wasn't you, contact 444Music support right away.</p>`);

/* ── Auth middleware: valid Firebase ID token required ── */
async function requireUser(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Please sign in again.' });
    req.user = await auth.verifyIdToken(token);
    next();
  } catch (_) {
    res.status(401).json({ error: 'Please sign in again.' });
  }
}

/* ── Step 1: send the code to the NEW email ── */
async function requestEmailChange(req, res) {
  try {
    const { uid, auth_time: authTime } = req.user;
    const newEmail = String(req.body.newEmail || '').trim().toLowerCase();

    if (!EMAIL_RE.test(newEmail)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    if (Math.floor(Date.now() / 1000) - authTime > FRESH_LOGIN_SECONDS) {
      return res.status(401).json({ error: 'Confirm your password again and retry.' });
    }

    const userRecord = await auth.getUser(uid);
    if ((userRecord.email || '').toLowerCase() === newEmail) {
      return res.status(400).json({ error: 'That is already your email.' });
    }
    try {
      await auth.getUserByEmail(newEmail);
      return res.status(409).json({ error: 'That email is already used by another account.' });
    } catch (e) {
      if (e.code !== 'auth/user-not-found') throw e;
    }

    const ref = db.collection('emailChangeRequests').doc(uid);
    const existing = await ref.get();
    if (existing.exists && Date.now() - (existing.data().lastSentAt || 0) < RESEND_MS) {
      return res.status(429).json({ error: 'Please wait a moment before requesting another code.' });
    }

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    await ref.set({
      newEmail,
      codeHash: hashCode(uid, code),
      expiresAt: Date.now() + CODE_TTL_MS,
      attempts: 0,
      lastSentAt: Date.now(),
    });

    let name = 'there';
    const userDoc = await db.collection('users').doc(uid).get();
    if (userDoc.exists && userDoc.data().name) name = userDoc.data().name;

    const result = await emailProvider.sendEmail({
      to: newEmail,
      subject: 'Confirm your new 444Music email',
      html: codeEmail(name, code),
    });
    if (!result.success) throw new Error(result.error || 'Email could not be sent.');

    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Something went wrong.' });
  }
}

/* ── Step 2: check the code and switch the email ── */
async function confirmEmailChange(req, res) {
  try {
    const { uid } = req.user;
    const code = String(req.body.code || '').trim();
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Enter the 6-digit code.' });
    }

    const ref = db.collection('emailChangeRequests').doc(uid);
    const snap = await ref.get();
    if (!snap.exists) {
      return res.status(400).json({ error: 'No pending request. Send a new code.' });
    }
    const reqData = snap.data();

    if (Date.now() > reqData.expiresAt) {
      await ref.delete();
      return res.status(400).json({ error: 'Code expired. Send a new code.' });
    }
    if (reqData.attempts >= MAX_ATTEMPTS) {
      await ref.delete();
      return res.status(429).json({ error: 'Too many wrong attempts. Send a new code.' });
    }

    const given = Buffer.from(hashCode(uid, code));
    const stored = Buffer.from(reqData.codeHash);
    const ok = given.length === stored.length && crypto.timingSafeEqual(given, stored);
    if (!ok) {
      await ref.update({ attempts: reqData.attempts + 1 });
      return res.status(400).json({ error: 'Incorrect code. Try again.' });
    }

    const newEmail = reqData.newEmail;
    const oldRecord = await auth.getUser(uid);
    const oldEmail = (oldRecord.email || '').toLowerCase();

    try {
      await auth.updateUser(uid, { email: newEmail, emailVerified: true });
    } catch (e) {
      if (e.code === 'auth/email-already-exists') {
        await ref.delete();
        return res.status(409).json({ error: 'That email is already used by another account.' });
      }
      throw e;
    }

    // users/{uid}
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();
    const name = (userDoc.exists && userDoc.data().name) || 'there';
    await userRef.set({ email: newEmail, emailVerified: true }, { merge: true });

    // Owner-email fields on this user's own submissions (only if they hold the old email)
    try {
      const subs = await db.collection('submissions').where('userId', '==', uid).get();
      let batch = db.batch();
      let pending = 0;
      for (const d of subs.docs) {
        const data = d.data();
        const patch = {};
        for (const f of OWNER_EMAIL_FIELDS) {
          if (typeof data[f] === 'string' && data[f].toLowerCase() === oldEmail) patch[f] = newEmail;
        }
        if (Object.keys(patch).length) {
          batch.update(d.ref, patch);
          pending++;
          if (pending === 450) { await batch.commit(); batch = db.batch(); pending = 0; }
        }
      }
      if (pending) await batch.commit();
    } catch (_) { /* non-fatal: songs are linked by userId */ }

    await ref.delete();
    await auth.revokeRefreshTokens(uid);

    // Notice to the OLD address (best effort)
    if (oldEmail) {
      emailProvider.sendEmail({
        to: oldEmail,
        subject: 'Your 444Music email was changed',
        html: noticeEmail(name, newEmail),
      }).catch(() => {});
    }

    res.status(200).json({ success: true, email: newEmail });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Something went wrong.' });
  }
}

module.exports = { requireUser, requestEmailChange, confirmEmailChange };
