'use strict';

const webPush = require('web-push');
const { AppError } = require('./errors');

function normalizeEndpoint(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new AppError(400, 'Le point d’accès push est invalide.', 'validation_error');
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new AppError(400, 'Le point d’accès push est invalide.', 'validation_error');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new AppError(400, 'Le point d’accès push doit être une URL HTTPS valide.', 'validation_error');
  }
  return value;
}

function normalizeKey(value, field, maxLength) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > maxLength
    || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)
  ) {
    throw new AppError(400, `${field} est invalide.`, 'validation_error');
  }
  return value;
}

function normalizeSubscription(value) {
  if (!value || typeof value !== 'object' || !value.keys || typeof value.keys !== 'object') {
    throw new AppError(400, 'L’abonnement push est invalide.', 'validation_error');
  }
  return {
    endpoint: normalizeEndpoint(value.endpoint),
    p256dh: normalizeKey(value.keys.p256dh, 'La clé publique push', 512),
    auth: normalizeKey(value.keys.auth, 'Le secret d’authentification push', 256),
  };
}

class PushService {
  constructor({ db, config, logger = console, client = webPush }) {
    this.db = db;
    this.config = config;
    this.logger = logger;
    this.client = client;
    this.enabled = Boolean(config.vapid);

    if (this.enabled) {
      this.client.setVapidDetails(
        config.vapid.subject,
        config.vapid.publicKey,
        config.vapid.privateKey,
      );
    }
  }

  getConfig() {
    return {
      enabled: this.enabled,
      publicKey: this.enabled ? this.config.vapid.publicKey : null,
    };
  }

  saveSubscription(participantId, value) {
    const subscription = normalizeSubscription(value);
    const game = this.db.prepare('SELECT status FROM game_state WHERE id = 1').get();
    if (game.status !== 'active') {
      throw new AppError(409, 'Cette archive est en lecture seule.', 'game_archived');
    }
    const participant = this.db.prepare('SELECT id FROM participants WHERE id = ?').get(participantId);
    if (!participant) {
      throw new AppError(404, 'Participant introuvable.', 'participant_not_found');
    }

    this.db.prepare(`
      INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(participant_id, endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        created_at = CURRENT_TIMESTAMP
    `).run(participantId, subscription.endpoint, subscription.p256dh, subscription.auth);
  }

  removeSubscription(participantId, value) {
    const endpoint = normalizeEndpoint(value?.endpoint);
    this.db.prepare(`
      DELETE FROM push_subscriptions
      WHERE participant_id = ? AND endpoint = ?
    `).run(participantId, endpoint);
  }

  getEventContent(event) {
    const game = this.db.prepare('SELECT title FROM game_state WHERE id = 1').get();
    if (event.type === 'mark-changed') {
      const actor = this.db.prepare('SELECT name FROM participants WHERE id = ?').get(event.participantId);
      const cell = this.db.prepare('SELECT label FROM cells WHERE id = ?').get(event.cellId);
      if (!actor || !cell) return null;
      return {
        title: game.title,
        body: `${actor.name} a ${event.marked ? 'coché' : 'décoché'} « ${cell.label} ».`,
        excludeParticipantId: event.participantId,
      };
    }
    if (event.type === 'grid-updated') {
      return { title: game.title, body: 'La grille vient d’être mise à jour.', excludeParticipantId: null };
    }
    if (event.type === 'marks-reset') {
      return { title: game.title, body: 'Tous les cochages ont été réinitialisés.', excludeParticipantId: null };
    }
    if (event.type === 'game-finalized') {
      return { title: game.title, body: 'La partie est terminée. Consultez l’état final.', excludeParticipantId: null };
    }
    return null;
  }

  listRecipients(excludeParticipantId) {
    const exclusion = excludeParticipantId === null ? '' : 'WHERE p.id != ?';
    const parameters = excludeParticipantId === null ? [] : [excludeParticipantId];
    return this.db.prepare(`
      SELECT
        ps.id,
        ps.endpoint,
        ps.p256dh,
        ps.auth,
        p.id AS participant_id,
        p.token
      FROM push_subscriptions AS ps
      JOIN participants AS p ON p.id = ps.participant_id
      ${exclusion}
      ORDER BY ps.id
    `).all(...parameters);
  }

  async handleEvent(event) {
    if (!this.enabled) return [];
    const content = this.getEventContent(event);
    if (!content) return [];
    const recipients = this.listRecipients(content.excludeParticipantId);

    return Promise.all(recipients.map(async (recipient) => {
      const payload = JSON.stringify({
        title: content.title,
        body: content.body,
        url: `${this.config.baseUrl}/p/${encodeURIComponent(recipient.token)}`,
        tag: `bingo-participant-${recipient.participant_id}`,
      });

      try {
        await this.client.sendNotification({
          endpoint: recipient.endpoint,
          keys: { p256dh: recipient.p256dh, auth: recipient.auth },
        }, payload, { TTL: 86400 });
        return { id: recipient.id, status: 'sent' };
      } catch (error) {
        if ([404, 410].includes(error.statusCode)) {
          this.db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(recipient.id);
          return { id: recipient.id, status: 'expired' };
        }
        this.logger.error(`Notification push non envoyée (statut ${error.statusCode || 'inconnu'}).`);
        return { id: recipient.id, status: 'failed' };
      }
    }));
  }
}

module.exports = { PushService, normalizeEndpoint, normalizeSubscription };
