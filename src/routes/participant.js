'use strict';

const express = require('express');
const { wantsJson } = require('../http');
const { tokenRateLimit } = require('../rate-limit');
const { AppError } = require('../errors');
const { formatDate } = require('../presenters');

function parseMarked(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new AppError(400, 'L’état du cochage est invalide.', 'validation_error');
}

function createParticipantRouter({ service, pushService }) {
  const router = express.Router();
  const stateLimiter = tokenRateLimit({ windowMs: 60 * 1000, limit: 120 });
  const markLimiter = tokenRateLimit({ windowMs: 60 * 1000, limit: 120 });
  const colorLimiter = tokenRateLimit({ windowMs: 60 * 1000, limit: 30 });
  const pushLimiter = tokenRateLimit({ windowMs: 60 * 1000, limit: 60 });

  router.use('/:token', (req, res, next) => {
    const context = service.resolveParticipant(req.params.token);
    if (!context) {
      return next(new AppError(404, 'Ce lien participant est invalide ou a été supprimé.', 'invalid_participant'));
    }
    req.participantContext = context;
    req.participant = context.participant;
    res.set('Cache-Control', 'no-store');
    return next();
  });

  router.get('/:token', (req, res) => {
    const context = req.participantContext;
    res.render('participant', {
      title: context.state.title,
      script: ['/js/participant.js', '/js/push-notifications.js'],
      state: context.state,
      participant: req.participant,
      token: req.params.token,
      readOnly: context.readOnly,
      snapshotId: context.snapshotId,
      snapshotCreatedAt: formatDate(context.snapshotCreatedAt),
    });
  });

  router.get('/:token/state', stateLimiter, (req, res) => {
    res.json(req.participantContext.state);
  });

  router.get('/:token/push-config', pushLimiter, (req, res, next) => {
    if (req.participantContext.readOnly) {
      return next(new AppError(403, 'Cette archive est en lecture seule.', 'game_archived'));
    }
    return res.json({ ok: true, ...pushService.getConfig() });
  });

  router.post('/:token/push-subscription/status', pushLimiter, (req, res, next) => {
    if (req.participantContext.readOnly) {
      return next(new AppError(403, 'Cette archive est en lecture seule.', 'game_archived'));
    }
    const status = pushService.getSubscriptionStatus(req.participant.id, req.body);
    return res.json({ ok: true, status });
  });

  router.put('/:token/push-subscription', pushLimiter, (req, res, next) => {
    if (req.participantContext.readOnly) {
      return next(new AppError(403, 'Cette archive est en lecture seule.', 'game_archived'));
    }
    if (!pushService.enabled) {
      return next(new AppError(409, 'Les notifications push ne sont pas configurées.', 'push_disabled'));
    }
    pushService.saveSubscription(req.participant.id, req.body);
    return res.json({ ok: true });
  });

  router.delete('/:token/push-subscription', pushLimiter, (req, res, next) => {
    if (req.participantContext.readOnly) {
      return next(new AppError(403, 'Cette archive est en lecture seule.', 'game_archived'));
    }
    pushService.removeSubscription(req.participant.id, req.body);
    return res.json({ ok: true });
  });

  router.post('/:token/cells/:cellId/mark', markLimiter, (req, res, next) => {
    if (req.participantContext.readOnly) {
      return next(new AppError(403, 'Cette archive est en lecture seule.', 'game_archived'));
    }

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

  router.post('/:token/color', colorLimiter, (req, res, next) => {
    if (req.participantContext.readOnly) {
      return next(new AppError(403, 'Cette archive est en lecture seule.', 'game_archived'));
    }

    const result = service.setParticipantColor(req.participant.id, req.body?.color);
    if (wantsJson(req)) {
      return res.json({ ok: true, ...result, state: service.getPublicState() });
    }
    return res.redirect(303, `/p/${encodeURIComponent(req.params.token)}`);
  });

  return router;
}

module.exports = { createParticipantRouter, parseMarked };
