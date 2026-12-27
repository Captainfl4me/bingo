'use strict';

const express = require('express');
const { wantsJson } = require('../http');
const { tokenRateLimit } = require('../rate-limit');
const { AppError } = require('../errors');

function parseMarked(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new AppError(400, 'L’état du cochage est invalide.', 'validation_error');
}

function createParticipantRouter({ service }) {
  const router = express.Router();
  const stateLimiter = tokenRateLimit({ windowMs: 60 * 1000, limit: 120 });
  const markLimiter = tokenRateLimit({ windowMs: 60 * 1000, limit: 120 });

  router.use('/:token', (req, res, next) => {
    const participant = service.findParticipantByToken(req.params.token);
    if (!participant) {
      return next(new AppError(404, 'Ce lien participant est invalide ou a été supprimé.', 'invalid_participant'));
    }
    req.participant = participant;
    res.set('Cache-Control', 'no-store');
    return next();
  });

  router.get('/:token', (req, res) => {
    res.render('participant', {
      title: service.getGame().title,
      script: '/js/participant.js',
      state: service.getPublicState(),
      participant: req.participant,
      token: req.params.token,
    });
  });

  router.get('/:token/state', stateLimiter, (req, res) => {
    res.json(service.getPublicState());
  });

  router.post('/:token/cells/:cellId/mark', markLimiter, (req, res) => {
    const result = service.setMark(
      req.participant.id,
      Number(req.params.cellId),
      parseMarked(req.body?.marked),
    );
    if (wantsJson(req)) {
      return res.json({ ok: true, ...result, state: service.getPublicState() });
    }
    return res.redirect(303, `/p/${encodeURIComponent(req.params.token)}`);
  });

  return router;
}

module.exports = { createParticipantRouter, parseMarked };
