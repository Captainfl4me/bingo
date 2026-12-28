'use strict';

const express = require('express');
const { createAdminAuth } = require('../admin-auth');
const { adminLoginRateLimit } = require('../rate-limit');
const { formatDate } = require('../presenters');
const { GRID_SIZES } = require('../defaults');

const BASE_PATH = '/admin';
const NOTICES = Object.freeze({
  'grid-updated': 'La grille a été mise à jour. Les cochages sont conservés.',
  'grid-size-updated': 'La taille de la grille a été modifiée. Les cases conservées gardent leurs cochages.',
  'grid-size-unchanged': 'La grille est déjà à cette taille. Aucun changement effectué.',
  'participant-added': 'Le participant et son lien personnel ont été créés.',
  'participant-removed': 'Le participant et ses cochages ont été supprimés.',
  'marks-reset': 'Tous les cochages ont été réinitialisés.',
  'game-reset': 'La partie a été réinitialisée avec les textes d’exemple.',
  'game-finalized': 'La partie est terminée et archivée en lecture seule.',
  'snapshot-deleted': 'L’archive a été supprimée.',
  'current-snapshot-deleted': 'L’archive a été supprimée et un nouveau bingo a été démarré.',
});

function getNotice(value) {
  if (typeof value !== 'string' || !Object.hasOwn(NOTICES, value)) return null;
  return NOTICES[value];
}

function createAdminRouter({ service, config }) {
  const router = express.Router();
  const auth = createAdminAuth({
    password: config.adminPassword,
    secureCookie: config.isProduction && new URL(config.baseUrl).protocol === 'https:',
  });
  const loginLimiter = adminLoginRateLimit({ windowMs: 15 * 60 * 1000, limit: 10 });

  function renderLogin(req, res, status = 200) {
    res.status(status).render('login', {
      title: 'Connexion administrateur',
      script: null,
      error: status === 401 ? 'Mot de passe incorrect.' : null,
      notice: req.query.notice === 'logged-out' ? 'Vous êtes maintenant déconnecté.' : null,
    });
  }

  router.get('/login', (req, res) => {
    if (auth.isAuthenticated(req)) return res.redirect(302, BASE_PATH);
    return renderLogin(req, res);
  });

  router.post('/login', loginLimiter, (req, res) => {
    if (!auth.verifyPassword(req.body?.password)) {
      return renderLogin(req, res, 401);
    }
    auth.startSession(req, res);
    return res.redirect(303, BASE_PATH);
  });

  router.post('/logout', auth.requireAuth, (req, res) => {
    auth.endSession(req, res);
    res.redirect(303, '/admin/login?notice=logged-out');
  });

  router.use(auth.requireAuth);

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
      gridSizes: GRID_SIZES,
      snapshots: service.listSnapshots().slice(0, 5),
      basePath: BASE_PATH,
      notice: getNotice(req.query.notice),
      formatDate,
    });
  }

  router.get('/snapshots', (req, res) => {
    res.render('snapshots', {
      title: 'Historique des bingos',
      script: null,
      basePath: BASE_PATH,
      snapshots: service.listSnapshots(),
      notice: getNotice(req.query.notice),
      formatDate,
    });
  });

  router.get('/snapshots/:id', (req, res) => {
    const snapshot = service.getSnapshot(Number(req.params.id));
    res.render('snapshot', {
      title: snapshot.title,
      script: '/js/admin.js',
      basePath: BASE_PATH,
      snapshot,
      currentArchive: service.getGame().currentSnapshotId === snapshot.id,
      notice: getNotice(req.query.notice),
      formatDate,
    });
  });

  router.get('/', (req, res) => renderAdmin(req, res));

  router.post('/grid', (req, res) => {
    service.updateGrid(req.body?.title, req.body?.labels);
    res.redirect(303, `${BASE_PATH}?notice=grid-updated`);
  });

  router.post('/grid-size', (req, res) => {
    const previousSize = service.getGame().gridSize;
    const state = service.setGridSize(Number(req.body?.size));
    const notice = state.gridSize === previousSize ? 'grid-size-unchanged' : 'grid-size-updated';
    res.redirect(303, `${BASE_PATH}?notice=${notice}`);
  });

  router.post('/participants', (req, res) => {
    service.addParticipant(req.body?.name);
    res.redirect(303, `${BASE_PATH}?notice=participant-added`);
  });

  router.post('/participants/:id/delete', (req, res) => {
    service.removeParticipant(Number(req.params.id));
    res.redirect(303, `${BASE_PATH}?notice=participant-removed`);
  });

  router.post('/finalize', (req, res) => {
    const snapshot = service.finalizeGame();
    res.redirect(303, `${BASE_PATH}/snapshots/${snapshot.id}?notice=game-finalized`);
  });

  router.post('/snapshots/:id/delete', (req, res) => {
    const deletedCurrent = service.deleteSnapshot(Number(req.params.id));
    if (deletedCurrent) {
      return res.redirect(303, `${BASE_PATH}?notice=current-snapshot-deleted`);
    }
    return res.redirect(303, `${BASE_PATH}/snapshots?notice=snapshot-deleted`);
  });

  router.post('/reset-marks', (req, res) => {
    service.resetMarks();
    res.redirect(303, `${BASE_PATH}?notice=marks-reset`);
  });

  router.post('/reset-game', (req, res) => {
    service.resetGame();
    res.redirect(303, `${BASE_PATH}?notice=game-reset`);
  });

  return router;
}

module.exports = { createAdminRouter };
