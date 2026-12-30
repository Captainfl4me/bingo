'use strict';

const { createPublicKey } = require('node:crypto');
const { isIP } = require('node:net');
const { AppError } = require('./errors');
const { createPublicAgent, isPublicAddress } = require('./push-security');
const {
  DEFAULT_MAX_RESPONSE_BYTES,
  createWebPushTransport,
} = require('./push-transport');

const DEFAULT_LIMITS = Object.freeze({
  maxSubscriptionsPerParticipant: 5,
  maxSubscriptionsTotal: 1000,
  queueLimit: 100,
  concurrency: 5,
  sendTimeoutMs: 10000,
  maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
});

function isOriginAllowed(url, allowedOrigins) {
  if (!allowedOrigins) return true;

  return allowedOrigins.some((allowed) => {
    if (typeof allowed !== 'string') return false;
    if (!allowed.includes('*')) return url.origin === allowed;
    if (!/^https:\/\/\*\./i.test(allowed)) return false;

    try {
      const pattern = new URL(allowed.replace(/^https:\/\/\*\./i, 'https://wildcard.'));
      const suffix = pattern.hostname.startsWith('wildcard.')
        ? pattern.hostname.slice('wildcard.'.length)
        : '';
      if (
        pattern.protocol !== 'https:'
        || pattern.pathname !== '/'
        || pattern.search
        || pattern.hash
        || pattern.username
        || pattern.password
        || !suffix
        || suffix.startsWith('.')
        || suffix.includes('..')
        || suffix.endsWith('.')
      ) {
        return false;
      }

      const port = url.port || '443';
      const patternPort = pattern.port || '443';
      return url.protocol === 'https:'
        && port === patternPort
        && url.hostname.length > suffix.length + 1
        && url.hostname.endsWith(`.${suffix}`);
    } catch {
      return false;
    }
  });
}

function normalizeEndpoint(value, allowedOrigins = null, { checkDestination = true } = {}) {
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
    throw new AppError(400, 'Le point d’accès push doit être une URL HTTPS valide.');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const originAllowed = isOriginAllowed(url, allowedOrigins);
  const hostnameAllowed = hostname !== 'localhost'
    && !hostname.endsWith('.localhost')
    && (isIP(hostname) === 0 || isPublicAddress(hostname));
  if (checkDestination && (!originAllowed || !hostnameAllowed)) {
    throw new AppError(403, 'Cette destination push est interdite.', 'push_endpoint_not_allowed');
  }
  return value;
}

function invalidKey(field) {
  return new AppError(400, `${field} est invalide.`, 'validation_error');
}

function decodeKey(value, field, maxLength) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > maxLength
    || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)
  ) {
    throw invalidKey(field);
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value.replace(/=+$/, '')) {
    throw invalidKey(field);
  }
  return decoded;
}

function normalizeP256dh(value) {
  const field = 'La clé publique push';
  const decoded = decodeKey(value, field, 512);
  if (decoded.length !== 65 || decoded[0] !== 0x04) throw invalidKey(field);

  try {
    createPublicKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: decoded.subarray(1, 33).toString('base64url'),
        y: decoded.subarray(33, 65).toString('base64url'),
      },
    });
  } catch {
    throw invalidKey(field);
  }
  return value;
}

function normalizeAuth(value) {
  const field = 'Le secret d’authentification push';
  if (decodeKey(value, field, 256).length !== 16) throw invalidKey(field);
  return value;
}

function normalizeSubscription(value, allowedOrigins = null) {
  if (!value || typeof value !== 'object' || !value.keys || typeof value.keys !== 'object') {
    throw new AppError(400, 'L’abonnement push est invalide.', 'validation_error');
  }
  return {
    endpoint: normalizeEndpoint(value.endpoint, allowedOrigins),
    p256dh: normalizeP256dh(value.keys.p256dh),
    auth: normalizeAuth(value.keys.auth),
  };
}

function ownerConflict() {
  return new AppError(
    409,
    'Cet appareil est déjà associé à une autre identité. Utilise un autre profil de navigateur.',
    'push_subscription_owner_conflict',
  );
}

class PushService {
  constructor({
    db,
    config,
    logger = console,
    client = createWebPushTransport(),
    limits = {},
    agentFactory = createPublicAgent,
  }) {
    this.db = db;
    this.config = config;
    this.logger = logger;
    this.client = client;
    this.agentFactory = agentFactory;
    this.enabled = Boolean(config.vapid);
    this.allowedOrigins = config.pushAllowedOrigins || null;
    this.limits = {};

    for (const [name, fallback] of Object.entries(DEFAULT_LIMITS)) {
      const value = limits[name] ?? fallback;
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`La limite push ${name} doit être un entier positif.`);
      }
      this.limits[name] = value;
    }

    this.queue = [];
    this.pending = new Set();
    this.processing = false;
    this.processScheduled = false;
    this.closed = false;

    if (this.enabled) {
      this.client.setVapidDetails(
        config.vapid.subject,
        config.vapid.publicKey,
        config.vapid.privateKey,
      );
    }
    this.purgeArchivedSubscriptions();
  }

  purgeArchivedSubscriptions() {
    this.db.prepare(`
      DELETE FROM push_subscriptions
      WHERE EXISTS (
        SELECT 1 FROM game_state WHERE id = 1 AND status = 'archived'
      )
    `).run();
  }

  purgeFinalSubscriptions(version, snapshotId) {
    // La version et l’archive sont revérifiées au moment du DELETE : un reset
    // pendant un envoi ne doit pas purge les abonnements de la nouvelle partie.
    this.db.prepare(`
      DELETE FROM push_subscriptions
      WHERE EXISTS (
        SELECT 1 FROM game_state
        WHERE id = 1
          AND status = 'archived'
          AND version = ?
          AND current_snapshot_id = ?
      )
    `).run(version, snapshotId ?? null);
  }

  getConfig() {
    return {
      enabled: this.enabled,
      publicKey: this.enabled ? this.config.vapid.publicKey : null,
    };
  }

  getSubscriptionStatus(token, value) {
    const endpoint = normalizeEndpoint(value?.endpoint, null, { checkDestination: false });
    const existing = this.db.prepare(`
      SELECT p.token
      FROM push_subscriptions AS ps
      JOIN participants AS p ON p.id = ps.participant_id
      WHERE ps.endpoint = ?
    `).get(endpoint);
    if (!existing) return 'none';
    return existing.token === token ? 'own' : 'conflict';
  }

  saveSubscription(token, value) {
    const subscription = normalizeSubscription(value, this.allowedOrigins);
    const save = this.db.transaction(() => {
      const game = this.db.prepare('SELECT status FROM game_state WHERE id = 1').get();
      if (game.status !== 'active') {
        throw new AppError(409, 'Cette archive est en lecture seule.', 'game_archived');
      }
      const participant = this.db.prepare('SELECT id FROM participants WHERE token = ?').get(token);
      if (!participant) {
        throw new AppError(404, 'Participant introuvable.', 'participant_not_found');
      }
      const participantId = participant.id;

      const existing = this.db.prepare(
        'SELECT participant_id FROM push_subscriptions WHERE endpoint = ?',
      ).get(subscription.endpoint);
      if (existing && existing.participant_id !== participantId) {
        throw ownerConflict();
      }

      if (existing) {
        this.db.prepare(`
          UPDATE push_subscriptions
          SET p256dh = ?, auth = ?, created_at = CURRENT_TIMESTAMP
          WHERE endpoint = ? AND participant_id = ?
        `).run(
          subscription.p256dh,
          subscription.auth,
          subscription.endpoint,
          participantId,
        );
        return;
      }

      const ownCount = this.db.prepare(
        'SELECT COUNT(*) AS count FROM push_subscriptions WHERE participant_id = ?',
      ).get(participantId).count;
      if (ownCount >= this.limits.maxSubscriptionsPerParticipant) {
        throw new AppError(
          409,
          'Tu as atteint la limite d’appareils pour ce participant.',
          'push_subscription_limit',
        );
      }

      const totalCount = this.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count;
      if (totalCount >= this.limits.maxSubscriptionsTotal) {
        throw new AppError(
          409,
          'La limite globale d’abonnements push est atteinte.',
          'push_subscription_limit',
        );
      }

      this.db.prepare(`
        INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
        VALUES (?, ?, ?, ?)
      `).run(participantId, subscription.endpoint, subscription.p256dh, subscription.auth);
    });
    save.immediate();
  }

  removeSubscription(token, value) {
    const endpoint = normalizeEndpoint(value?.endpoint, null, { checkDestination: false });
    const remove = this.db.transaction(() => {
      const existing = this.db.prepare(`
        SELECT ps.id, ps.participant_id, p.token
        FROM push_subscriptions AS ps
        JOIN participants AS p ON p.id = ps.participant_id
        WHERE ps.endpoint = ?
      `).get(endpoint);
      if (!existing) {
        throw new AppError(404, 'Abonnement push introuvable.', 'push_subscription_not_found');
      }
      if (existing.token !== token) {
        throw ownerConflict();
      }
      this.db.prepare(`
        DELETE FROM push_subscriptions
        WHERE id = ? AND participant_id = ? AND endpoint = ?
      `).run(existing.id, existing.participant_id, endpoint);
    });
    remove.immediate();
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
    if (event.type === 'line-completed') {
      return {
        title: game.title,
        body: '🎉 Bingo ! Une ligne vient d’être complétée.',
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

  async sendToRecipient(recipient, content) {
    const payload = JSON.stringify({
      title: content.title,
      body: content.body,
      url: `${this.config.baseUrl}/p/${encodeURIComponent(recipient.token)}`,
      tag: `bingo-participant-${recipient.participant_id}`,
    });
    let agent;
    let timer;

    try {
      const endpoint = normalizeEndpoint(recipient.endpoint, this.allowedOrigins);
      agent = this.agentFactory();
      const expiration = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error('Le délai maximal d’envoi push est dépassé.');
          error.code = 'ERR_PUSH_TIMEOUT';
          reject(error);
          // L’agent dédié interrompt les sockets actives. Le transport détruit
          // aussi sa requête à la même échéance pendant DNS, TLS et réponse.
          agent.destroy();
        }, this.limits.sendTimeoutMs);
      });

      await Promise.race([
        this.client.sendNotification({
          endpoint,
          keys: { p256dh: recipient.p256dh, auth: recipient.auth },
        }, payload, {
          TTL: 86400,
          timeout: this.limits.sendTimeoutMs,
          maxResponseBytes: this.limits.maxResponseBytes,
          agent,
        }),
        expiration,
      ]);
      return { id: recipient.id, status: 'sent' };
    } catch (error) {
      if ([404, 410].includes(error.statusCode)) {
        // Ne supprime que la génération qui a réellement reçu ce 404/410 :
        // un renouvellement pendant l’envoi doit survivre à l’ancienne réponse.
        this.db.prepare(`
          DELETE FROM push_subscriptions
          WHERE id = ?
            AND participant_id = ?
            AND endpoint = ?
            AND p256dh = ?
            AND auth = ?
        `).run(
          recipient.id,
          recipient.participant_id,
          recipient.endpoint,
          recipient.p256dh,
          recipient.auth,
        );
        return { id: recipient.id, status: 'expired' };
      }
      this.logger.error(`Notification push non envoyée (statut ${error.statusCode || error.code || 'inconnu'}).`);
      return { id: recipient.id, status: 'failed' };
    } finally {
      if (timer) clearTimeout(timer);
      if (agent) agent.destroy();
    }
  }

  async deliverEvent(item) {
    const game = this.db.prepare('SELECT version FROM game_state WHERE id = 1').get();
    if (game.version !== item.version) return [];

    try {
      const content = this.getEventContent(item.event);
      if (!content) return [];
      const recipients = this.listRecipients(content.excludeParticipantId);
      const results = new Array(recipients.length);
      let nextIndex = 0;

      const worker = async () => {
        while (nextIndex < recipients.length) {
          const index = nextIndex;
          nextIndex += 1;
          results[index] = await this.sendToRecipient(recipients[index], content);
        }
      };

      const workerCount = Math.min(this.limits.concurrency, recipients.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      return results;
    } finally {
      if (item.event.type === 'game-finalized') {
        this.purgeFinalSubscriptions(item.version, item.event.snapshotId);
      }
    }
  }

  scheduleProcessing() {
    if (this.processing || this.processScheduled || this.queue.length === 0) return;
    this.processScheduled = true;
    setImmediate(() => {
      this.processScheduled = false;
      this.processQueue();
    });
  }

  processQueue() {
    if (this.processing) return;
    this.processing = true;

    (async () => {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        try {
          item.resolve(await this.deliverEvent(item));
        } catch (error) {
          item.reject(error);
        } finally {
          this.pending.delete(item);
        }
      }
    })().catch((error) => {
      this.logger.error(error);
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        this.pending.delete(item);
        item.reject(error);
      }
    }).finally(() => {
      this.processing = false;
      if (this.queue.length > 0) this.scheduleProcessing();
    });
  }

  close() {
    this.closed = true;
  }

  handleEvent(event) {
    // Une seule lecture bornée évite de réutiliser des identifiants après un reset.
    // Les notifications best-effort devenues obsolètes sont ignorées dans deliverEvent().
    const version = this.db.prepare('SELECT version FROM game_state WHERE id = 1').get().version;
    if (this.closed || !this.enabled) {
      if (event.type === 'game-finalized') {
        this.purgeFinalSubscriptions(version, event.snapshotId);
      }
      return Promise.resolve([]);
    }
    if (this.pending.size >= this.limits.queueLimit) {
      if (event.type === 'game-finalized') {
        this.purgeFinalSubscriptions(version, event.snapshotId);
      }
      this.logger.error('File de notifications push pleine : événement ignoré.');
      return Promise.resolve({ status: 'dropped', reason: 'queue_full' });
    }

    return new Promise((resolve, reject) => {
      const item = { event, version, resolve, reject };
      this.queue.push(item);
      this.pending.add(item);
      this.scheduleProcessing();
    });
  }

  async drain() {
    while (this.pending.size > 0 || this.processing || this.processScheduled) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

module.exports = {
  PushService,
  DEFAULT_LIMITS,
  normalizeEndpoint,
  normalizeSubscription,
};
