/**
 * routes/accountRoutes.js
 * Mounted at /api/account in server.js. Both routes need a signed-in user.
 */
const express = require('express');
const {
  requireUser,
  requestEmailChange,
  confirmEmailChange,
} = require('../controllers/accountController');

const router = express.Router();

router.post('/request-email-change', requireUser, requestEmailChange);
router.post('/confirm-email-change', requireUser, confirmEmailChange);

module.exports = router;
