'use strict';

const express = require('express');
const { safeTokenEqual } = require('../http');
const { tokenRateLimit } = require('../rate-limit');
const { AppError } = require('../errors');

const NOTICES = Object.freeze({
  'grid-updated': 'La grille a été mise à jour. Les cochages sont conservés.',
  'participant-added': 'Le participant et son lien personnel ont été créés.',
  'participant-removed': 'Le participant et ses cochages ont été supprimés.',
  'marks-reset': 'Tous les cochages ont été réinitialisés.',
  'game-reset': 'La partie a été réinitialisée avec les textes d’exemple.',
});

function getNotice(value) {
  if (typeof value !== 'string' || !Object.hasOwn(NOTICES, value)) return null;
  return NOTICES[value];
}

function createAdminRouter({ service, config }) {
  const router = express.Router();
  const limiter = tokenRateLimit({ windowMs: 15 * 60 * 1000, limit: 200 });

  router.use('/:token', (req, res, next) => {
    if (!safeTokenEqual(req.params.token, config.adminToken)) {
      return next(new AppError(404, 'Page introuvable.', 'not_found'));
    }
    return next();
  }, limiter);

  function basePath(req) {
    return `/admin/${encodeURIComponent(req.params.token)}`;
  }

  function renderAdmin(req, res, status = 200) {
    const state = service.getAdminState();
    const participants = state.participants.map((participant) => ({
      ...participant,
      url: `${config.baseUrl}/p/${encodeURIComponent(participant.token)}`,
    }));

    res.status(status).render('admin', {
      title: 'Administration',
      script: '/js/admin.js',
      state,
      participants,
      basePath: basePath(req),
      notice: getNotice(req.query.notice),
    });
  }

  router.get('/:token', (req, res) => renderAdmin(req, res));

  router.post('/:token/grid', (req, res) => {
    service.updateGrid(req.body?.title, req.body?.labels);
    res.redirect(303, `${basePath(req)}?notice=grid-updated`);
  });

  router.post('/:token/participants', (req, res) => {
    service.addParticipant(req.body?.name);
    res.redirect(303, `${basePath(req)}?notice=participant-added`);
  });

  router.post('/:token/participants/:id/delete', (req, res) => {
    service.removeParticipant(Number(req.params.id));
    res.redirect(303, `${basePath(req)}?notice=participant-removed`);
  });

  router.post('/:token/reset-marks', (req, res) => {
    service.resetMarks();
    res.redirect(303, `${basePath(req)}?notice=marks-reset`);
  });

  router.post('/:token/reset-game', (req, res) => {
    service.resetGame();
    res.redirect(303, `${basePath(req)}?notice=game-reset`);
  });

  return router;
}

module.exports = { createAdminRouter };
