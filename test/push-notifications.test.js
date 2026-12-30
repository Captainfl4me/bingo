'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const request = require('supertest');
const webPush = require('web-push');
const { PushService, normalizeSubscription } = require('../src/push-service');
const {
  createTestContext,
  makeLabels,
  adminClient,
  addParticipantViaAdmin,
} = require('./helpers');

const VAPID_KEYS = webPush.generateVAPIDKeys();

function makeSubscription(endpoint) {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return {
    endpoint,
    keys: {
      p256dh: Buffer.concat([
        Buffer.from([0x04]),
        Buffer.from(x, 'base64url'),
        Buffer.from(y, 'base64url'),
      ]).toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
}

function createPushContext(t, behavior = null, pushLimits = {}, envOverrides = {}) {
  const calls = [];
  const pushClient = {
    setVapidDetails() {},
    sendNotification: async (subscription, payload, options) => {
      const call = { subscription, payload: JSON.parse(payload), options };
      calls.push(call);
      if (behavior) return behavior(call);
      return { statusCode: 201 };
    },
  };
  const context = createTestContext(t, {
    VAPID_PUBLIC_KEY: VAPID_KEYS.publicKey,
    VAPID_PRIVATE_KEY: VAPID_KEYS.privateKey,
    VAPID_SUBJECT: 'mailto:admin@bingo.test',
    ...envOverrides,
  }, { pushClient, pushLimits });
  return { ...context, calls };
}

async function subscribe(context, participant, endpoint) {
  return request(context.app)
    .put(`/p/${participant.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription(endpoint))
    .expect(200);
}

async function mark(context, participant, cellId, marked = true) {
  return request(context.app)
    .post(`/p/${participant.token}/cells/${cellId}/mark`)
    .type('form')
    .set('Accept', 'application/json')
    .send({ marked: String(marked) })
    .expect(200);
}

function flushDeliveries(context) {
  return context.app.locals.pushService.drain();
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('Condition push non atteinte dans le délai imparti.');
}

function createWorker(windows = []) {
  const listeners = {};
  const shown = [];
  const opened = [];
  const self = {
    location: { origin: 'https://bingo.test' },
    registration: {
      showNotification: async (title, options) => { shown.push({ title, options }); },
    },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url) => { opened.push(url); },
    },
    addEventListener: (type, listener) => { listeners[type] = listener; },
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/public/sw.js'), 'utf8');
  vm.runInNewContext(source, { self, URL });

  return {
    shown,
    opened,
    async dispatch(type, event) {
      let pending;
      event.waitUntil = (promise) => { pending = promise; };
      listeners[type](event);
      await pending;
    },
  };
}

test('les clés validées et le sujet mailto fonctionnent avec le vrai web-push sur loopback HTTP', (t) => {
  const context = createPushContext(t, null, {}, {
    BASE_URL: 'http://localhost:3000',
    VAPID_SUBJECT: 'mailto:admin@bingo.test',
  });
  const service = new PushService({
    db: context.db,
    config: context.config,
    client: webPush,
  });
  assert.equal(service.enabled, true);

  const normalized = normalizeSubscription(makeSubscription('https://push.test/real'));
  const details = webPush.generateRequestDetails(
    {
      endpoint: normalized.endpoint,
      keys: { p256dh: normalized.p256dh, auth: normalized.auth },
    },
    JSON.stringify({ title: 'Test', body: 'Charge chiffrée' }),
    { TTL: 60 },
  );
  assert.equal(details.method, 'POST');
  assert.match(details.headers.Authorization, /^vapid /);
  assert.ok(details.body.length > 0);
});

test('Web Push reste désactivé sans VAPID et les assets nécessaires sont servis', async (t) => {
  const context = createTestContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');

  const config = await request(context.app)
    .get(`/p/${alice.token}/push-config`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.deepEqual(config.body, { ok: true, enabled: false, publicKey: null, readOnly: false });

  await request(context.app)
    .put(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription('https://push.test/alice'))
    .expect(409)
    .expect((response) => assert.equal(response.body.error.code, 'push_disabled'));

  const page = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.match(page.text, /data-push-notifications/);
  assert.match(page.text, /src="\/js\/participant\.js"/);
  assert.match(page.text, /src="\/js\/push-notifications\.js"/);
  await request(context.app).get('/js/push-notifications.js').expect(200);
  await request(context.app)
    .get('/sw.js')
    .expect('Service-Worker-Allowed', '/')
    .expect('Cache-Control', 'no-store')
    .expect('Content-Type', /javascript/)
    .expect(200);
});

test('les abonnements push sont validés, idempotents et supprimables', async (t) => {
  const context = createPushContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const endpoint = 'https://push.test/alice?device=1';

  const config = await request(context.app)
    .get(`/p/${alice.token}/push-config`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(config.body.enabled, true);
  assert.equal(config.body.publicKey, VAPID_KEYS.publicKey);
  assert.equal(JSON.stringify(config.body).includes(VAPID_KEYS.privateKey), false);
  const page = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.equal(page.text.includes(VAPID_KEYS.privateKey), false);

  await request(context.app)
    .put(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription('http://push.test/insecure'))
    .expect(400);
  const invalidKeys = makeSubscription('https://push.test/invalid');
  invalidKeys.keys.auth = 'secret invalide';
  await request(context.app)
    .put(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(invalidKeys)
    .expect(400);

  const offCurve = makeSubscription('https://push.test/invalid');
  const offCurveBytes = Buffer.from(offCurve.keys.p256dh, 'base64url');
  offCurveBytes[64] ^= 1;
  offCurve.keys.p256dh = offCurveBytes.toString('base64url');
  const wrongPrefix = makeSubscription('https://push.test/invalid');
  const wrongPrefixBytes = Buffer.from(wrongPrefix.keys.p256dh, 'base64url');
  wrongPrefixBytes[0] = 0x02;
  wrongPrefix.keys.p256dh = wrongPrefixBytes.toString('base64url');
  const shortAuth = makeSubscription('https://push.test/invalid');
  shortAuth.keys.auth = 'AQID';
  const shortPoint = makeSubscription('https://push.test/invalid');
  shortPoint.keys.p256dh = 'AQID';
  for (const invalid of [offCurve, wrongPrefix, shortAuth, shortPoint]) {
    await request(context.app)
      .put(`/p/${alice.token}/push-subscription`)
      .set('Accept', 'application/json')
      .send(invalid)
      .expect(400)
      .expect((response) => assert.equal(response.body.error.code, 'validation_error'));
  }

  await request(context.app)
    .put(`/p/${alice.token}/push-subscription`)
    .set('Origin', 'https://evil.test')
    .send(makeSubscription(endpoint))
    .expect(403);

  await subscribe(context, alice, endpoint);
  await subscribe(context, alice, endpoint);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 1);

  await request(context.app)
    .delete(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
  assert.equal(context.errors.length, 0);
});

test('un endpoint ne peut appartenir qu’à une seule identité', async (t) => {
  const context = createPushContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');
  const endpoint = 'https://push.test/shared-browser';
  await subscribe(context, alice, endpoint);

  const own = await request(context.app)
    .post(`/p/${alice.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.deepEqual(own.body, { ok: true, status: 'own' });

  const conflict = await request(context.app)
    .post(`/p/${bob.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.deepEqual(conflict.body, { ok: true, status: 'conflict' });
  assert.equal(JSON.stringify(conflict.body).includes(alice.token), false);
  assert.equal(JSON.stringify(conflict.body).includes(bob.token), false);

  await request(context.app)
    .put(`/p/${bob.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription(endpoint))
    .expect(409)
    .expect((response) => assert.equal(response.body.error.code, 'push_subscription_owner_conflict'));
  await request(context.app)
    .delete(`/p/${bob.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(409)
    .expect((response) => assert.equal(response.body.error.code, 'push_subscription_owner_conflict'));
  assert.equal(context.db.prepare('SELECT participant_id FROM push_subscriptions WHERE endpoint = ?').get(endpoint).participant_id, alice.id);

  context.service.updateGrid('Partie privée', makeLabels());
  await flushDeliveries(context);
  assert.equal(context.calls.length, 1);
  assert.equal(context.calls[0].subscription.endpoint, endpoint);
  assert.equal(context.calls[0].payload.url, `https://bingo.test/p/${alice.token}`);
  assert.equal(context.calls[0].payload.url.includes(bob.token), false);

  await request(context.app)
    .delete(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  const missing = await request(context.app)
    .post(`/p/${alice.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.deepEqual(missing.body, { ok: true, status: 'none' });
  await request(context.app)
    .delete(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(404)
    .expect((response) => assert.equal(response.body.error.code, 'push_subscription_not_found'));
  assert.equal(context.errors.length, 0);
});

test('un PUT résolu avant un reset ne peut pas réutiliser l’identifiant du nouveau participant', async (t) => {
  const context = createPushContext(t);
  const oldAlice = await addParticipantViaAdmin(context, 'Alice');
  const pushService = context.app.locals.pushService;
  const originalSave = pushService.saveSubscription.bind(pushService);
  let newAlice;

  // Simule le reset entre la résolution du contexte HTTP et la transaction PUT.
  pushService.saveSubscription = (token, value) => {
    pushService.saveSubscription = originalSave;
    context.service.resetGame();
    newAlice = context.service.addParticipant('Nouvelle Alice');
    return originalSave(token, value);
  };

  await request(context.app)
    .put(`/p/${oldAlice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription('https://push.test/stale-context'))
    .expect(404)
    .expect((response) => assert.equal(response.body.error.code, 'participant_not_found'));
  assert.equal(newAlice.id, oldAlice.id);
  assert.notEqual(newAlice.token, oldAlice.token);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
  assert.equal(context.errors.length, 0);
});

test('les destinations locales, privées et hors allowlist sont refusées par HTTP', async (t) => {
  const openContext = createPushContext(t);
  const openAlice = await addParticipantViaAdmin(openContext, 'Alice');
  for (const endpoint of [
    'https://127.0.0.1/internal',
    'https://10.0.0.1/internal',
    'https://[::1]/internal',
    'https://localhost/internal',
  ]) {
    await request(openContext.app)
      .put(`/p/${openAlice.token}/push-subscription`)
      .set('Accept', 'application/json')
      .send(makeSubscription(endpoint))
      .expect(403)
      .expect((response) => assert.equal(response.body.error.code, 'push_endpoint_not_allowed'));
  }

  const restrictedContext = createPushContext(t, null, {}, {
    PUSH_ALLOWED_ORIGINS: 'https://push.test',
  });
  const restrictedAlice = await addParticipantViaAdmin(restrictedContext, 'Alice');
  await request(restrictedContext.app)
    .put(`/p/${restrictedAlice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription('https://evil.test/push'))
    .expect(403)
    .expect((response) => assert.equal(response.body.error.code, 'push_endpoint_not_allowed'));
  await subscribe(restrictedContext, restrictedAlice, 'https://push.test/allowed');
  assert.equal(restrictedContext.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 1);
});

test('les motifs de sous-domaines sont appliqués aux abonnements HTTP', async (t) => {
  const context = createPushContext(t, null, {}, {
    PUSH_ALLOWED_ORIGINS: 'https://*.push.apple.com,https://*.notify.windows.com',
  });
  const alice = await addParticipantViaAdmin(context, 'Alice');

  await subscribe(context, alice, 'https://web.push.apple.com/Qabc');
  await subscribe(context, alice, 'https://wns2-db5p.notify.windows.com/w/?token=abc');
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 2);

  for (const endpoint of [
    'https://push.apple.com/Qabc',
    'https://web.push.apple.com.evil.test/Qabc',
    'https://wns2-db5p.notify.windows.com.evil.test/w/',
  ]) {
    await request(context.app)
      .put(`/p/${alice.token}/push-subscription`)
      .set('Accept', 'application/json')
      .send(makeSubscription(endpoint))
      .expect(403)
      .expect((response) => assert.equal(response.body.error.code, 'push_endpoint_not_allowed'));
  }
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 2);

  context.service.updateGrid('Grille wildcard', makeLabels());
  await flushDeliveries(context);
  assert.deepEqual(context.calls.map((call) => call.subscription.endpoint).sort(), [
    'https://web.push.apple.com/Qabc',
    'https://wns2-db5p.notify.windows.com/w/?token=abc',
  ]);
  assert.equal(context.errors.length, 0);
});

test('la destination est revérifiée à l’envoi avec un agent filtré sans keep-alive', async (t) => {
  const context = createPushContext(t, null, {}, {
    PUSH_ALLOWED_ORIGINS: 'https://push.test',
  });
  const alice = await addParticipantViaAdmin(context, 'Alice');
  await subscribe(context, alice, 'https://push.test/allowed');

  context.service.updateGrid('Première version', makeLabels());
  await flushDeliveries(context);
  assert.equal(context.calls.length, 1);
  const agent = context.calls[0].options.agent;
  assert.equal(agent.keepAlive, false);
  assert.equal(typeof agent.options.lookup, 'function');
  agent.destroy();

  context.db.prepare('DELETE FROM push_subscriptions').run();
  context.db.prepare(`
    INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
    VALUES (?, 'https://evil.test/stored', 'key', 'auth')
  `).run(alice.id);
  context.service.updateGrid('Seconde version', makeLabels());
  await flushDeliveries(context);

  assert.equal(context.calls.length, 1);
  assert.equal(context.errors.length, 1);
  assert.equal(String(context.errors[0]).includes('https://evil.test/stored'), false);
  assert.equal(String(context.errors[0]).includes(alice.token), false);
});

test('un abonnement devenu interdit reste consultable et révocable', async (t) => {
  const context = createPushContext(t, null, {}, {
    PUSH_ALLOWED_ORIGINS: 'https://push.test',
  });
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const endpoint = 'https://127.0.0.1/stored';
  context.db.prepare(`
    INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
    VALUES (?, ?, 'key', 'auth')
  `).run(alice.id, endpoint);

  const status = await request(context.app)
    .post(`/p/${alice.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.deepEqual(status.body, { ok: true, status: 'own' });
  await request(context.app)
    .delete(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
});

test('un changement de taille notifie une fois et un no-op ne notifie pas', async (t) => {
  const context = createPushContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  await subscribe(context, alice, 'https://push.test/alice');
  const admin = await adminClient(context);

  const changed = await admin
    .post('/admin/grid-size')
    .type('form')
    .send({ size: '4' })
    .expect(303);
  assert.match(changed.headers.location, /notice=grid-size-updated/);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 1);
  assert.equal(context.calls[0].subscription.endpoint, 'https://push.test/alice');
  assert.match(context.calls[0].payload.body, /La grille vient d’être mise à jour\./);

  const version = context.service.getGame().version;
  const unchanged = await admin
    .post('/admin/grid-size')
    .type('form')
    .send({ size: '4' })
    .expect(303);
  assert.match(unchanged.headers.location, /notice=grid-size-unchanged/);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 1);
  assert.equal(context.service.getGame().version, version);
  assert.equal(context.errors.length, 0);
});

test('les événements notifient les bons destinataires avec leur propre lien d’ouverture', async (t) => {
  const context = createPushContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');
  await subscribe(context, alice, 'https://push.test/alice');
  await subscribe(context, bob, 'https://push.test/bob');
  const cellId = context.service.getPublicState().cells[0].id;

  await mark(context, alice, cellId);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 1);
  assert.equal(context.calls[0].subscription.endpoint, 'https://push.test/bob');
  assert.match(context.calls[0].payload.body, /Alice a coché/);
  assert.equal(context.calls[0].payload.url, `https://bingo.test/p/${bob.token}`);
  assert.equal(context.calls[0].payload.title.includes(bob.token), false);
  assert.equal(context.calls[0].payload.body.includes(bob.token), false);
  assert.equal(context.calls[0].options.TTL, 86400);
  assert.equal(context.calls[0].options.timeout, 10000);

  await mark(context, alice, cellId);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 1);
  await mark(context, alice, cellId, false);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 2);
  assert.match(context.calls[1].payload.body, /Alice a décoché/);

  const admin = await adminClient(context);
  await admin
    .post('/admin/grid')
    .type('form')
    .send({ title: 'Soirée push', labels: makeLabels('Défi') })
    .expect(303);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 4);
  assert.deepEqual(context.calls.slice(2).map((call) => call.subscription.endpoint).sort(), [
    'https://push.test/alice',
    'https://push.test/bob',
  ]);

  await admin.post('/admin/reset-marks').expect(303);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 6);
  await admin.post('/admin/finalize').expect(303);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 8);
  assert.match(context.calls[7].payload.body, /partie est terminée/);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);

  const archivedConfig = await request(context.app)
    .get(`/p/${alice.token}/push-config`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(archivedConfig.body.enabled, true);
  assert.equal(archivedConfig.body.readOnly, true);
  const archivedStatus = await request(context.app)
    .post(`/p/${alice.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint: 'https://push.test/alice' })
    .expect(200);
  assert.deepEqual(archivedStatus.body, { ok: true, status: 'none' });
  await request(context.app)
    .delete(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint: 'https://push.test/alice' })
    .expect(404)
    .expect((response) => assert.equal(response.body.error.code, 'push_subscription_not_found'));

  await request(context.app)
    .put(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription('https://push.test/archive'))
    .expect(403)
    .expect((response) => assert.equal(response.body.error.code, 'game_archived'));
  const archivedPage = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.equal(archivedPage.text.includes('data-push-notifications'), false);
  assert.equal(context.errors.length, 0);
});

test('une page déjà ouverte peut révoquer son abonnement pendant la livraison finale', async (t) => {
  let releaseFinal;
  const context = createPushContext(t, () => new Promise((resolve) => {
    releaseFinal = () => resolve({ statusCode: 201 });
  }));
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const endpoint = 'https://push.test/alice';
  await subscribe(context, alice, endpoint);
  const admin = await adminClient(context);

  await admin.post('/admin/finalize').expect(303);
  await waitFor(() => context.calls.length === 1);
  const status = await request(context.app)
    .post(`/p/${alice.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.deepEqual(status.body, { ok: true, status: 'own' });
  await request(context.app)
    .get(`/p/${alice.token}/push-config`)
    .set('Accept', 'application/json')
    .expect(200);
  await request(context.app)
    .put(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription('https://push.test/forbidden'))
    .expect(403)
    .expect((response) => assert.equal(response.body.error.code, 'game_archived'));
  await request(context.app)
    .delete(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);

  releaseFinal();
  await flushDeliveries(context);
  assert.equal(context.errors.length, 0);
});

test('le démarrage préserve une partie active et purge une archive même sans VAPID', async (t) => {
  const context = createTestContext(t);
  const participant = await addParticipantViaAdmin(context, 'Alice');
  context.db.prepare(`
    INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
    VALUES (?, 'https://push.test/archived', 'key', 'auth')
  `).run(participant.id);

  new PushService({ db: context.db, config: context.config });
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 1);
  context.db.prepare("UPDATE game_state SET status = 'archived' WHERE id = 1").run();
  new PushService({ db: context.db, config: context.config });
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
});

test('un événement final sans VAPID purge tout de même les abonnements', async (t) => {
  const context = createTestContext(t);
  const participant = await addParticipantViaAdmin(context, 'Alice');
  context.db.prepare(`
    INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
    VALUES (?, 'https://push.test/disabled', 'key', 'auth')
  `).run(participant.id);
  const admin = await adminClient(context);

  await admin.post('/admin/finalize').expect(303);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
});

test('la purge finale vérifie indépendamment la version et le snapshot courants', async (t) => {
  const context = createTestContext(t);
  const participant = await addParticipantViaAdmin(context, 'Alice');
  context.db.prepare(`
    INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
    VALUES (?, 'https://push.test/guarded', 'key', 'auth')
  `).run(participant.id);
  const version = context.service.getGame().version;
  context.db.prepare("UPDATE game_state SET status = 'archived', current_snapshot_id = 42 WHERE id = 1").run();
  const pushService = context.app.locals.pushService;
  const count = () => context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count;

  pushService.purgeFinalSubscriptions(version, 41);
  assert.equal(count(), 1);
  pushService.purgeFinalSubscriptions(version + 1, 42);
  assert.equal(count(), 1);
  pushService.purgeFinalSubscriptions(version, 42);
  assert.equal(count(), 0);
});

test('un événement final perdu par la file pleine purge tout de même les abonnements', async (t) => {
  const resolvers = [];
  const context = createPushContext(t, () => new Promise((resolve) => {
    resolvers.push(() => resolve({ statusCode: 201 }));
  }), { queueLimit: 1 });
  const alice = await addParticipantViaAdmin(context, 'Alice');
  await subscribe(context, alice, 'https://push.test/alice');
  const pushService = context.app.locals.pushService;
  const first = pushService.handleEvent({ type: 'grid-updated' });
  await waitFor(() => context.calls.length === 1);

  const admin = await adminClient(context);
  await admin.post('/admin/finalize').expect(303);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
  assert.equal(context.errors.length, 1);

  resolvers.splice(0).forEach((resolve) => resolve());
  await first;
  await flushDeliveries(context);
  assert.equal(context.calls.length, 1);
});

test('un reset pendant l’envoi final préserve le nouvel abonnement et lie la révocation au jeton', async (t) => {
  let releaseFinal;
  const context = createPushContext(t, () => new Promise((resolve) => {
    releaseFinal = () => resolve({ statusCode: 201 });
  }));
  const oldAlice = await addParticipantViaAdmin(context, 'Alice');
  const endpoint = 'https://push.test/shared';
  await subscribe(context, oldAlice, endpoint);
  const admin = await adminClient(context);
  await admin.post('/admin/finalize').expect(303);
  await waitFor(() => context.calls.length === 1);

  await admin.post('/admin/reset-game').expect(303);
  const newAlice = await addParticipantViaAdmin(context, 'Nouvelle Alice');
  assert.equal(newAlice.id, oldAlice.id);
  assert.notEqual(newAlice.token, oldAlice.token);
  await subscribe(context, newAlice, endpoint);
  releaseFinal();
  await flushDeliveries(context);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 1);

  const oldStatus = await request(context.app)
    .post(`/p/${oldAlice.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.deepEqual(oldStatus.body, { ok: true, status: 'conflict' });
  await request(context.app)
    .delete(`/p/${oldAlice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(409)
    .expect((response) => assert.equal(response.body.error.code, 'push_subscription_owner_conflict'));
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 1);

  const newStatus = await request(context.app)
    .post(`/p/${newAlice.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
  assert.deepEqual(newStatus.body, { ok: true, status: 'own' });
  await request(context.app)
    .delete(`/p/${newAlice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint })
    .expect(200);
});

test('les abonnements expirés sont purgés et les erreurs push ne bloquent pas le jeu', async (t) => {
  const context = createPushContext(t, (call) => {
    if (call.subscription.endpoint.includes('expired')) {
      const error = new Error('Expiré');
      error.statusCode = 410;
      throw error;
    }
    if (call.subscription.endpoint.includes('failure')) {
      const error = new Error('Indisponible');
      error.statusCode = 500;
      throw error;
    }
    return { statusCode: 201 };
  });
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const expired = await addParticipantViaAdmin(context, 'Expired');
  const failure = await addParticipantViaAdmin(context, 'Failure');
  const healthy = await addParticipantViaAdmin(context, 'Healthy');
  await subscribe(context, alice, 'https://push.test/alice');
  await subscribe(context, expired, 'https://push.test/expired');
  await subscribe(context, failure, 'https://push.test/failure');
  await subscribe(context, healthy, 'https://push.test/healthy');

  const response = await mark(context, alice, context.service.getPublicState().cells[0].id);
  await flushDeliveries(context);
  assert.equal(response.body.ok, true);
  assert.equal(context.calls.length, 3);
  const remaining = context.db.prepare('SELECT endpoint FROM push_subscriptions ORDER BY endpoint').all()
    .map((row) => row.endpoint);
  assert.deepEqual(remaining, [
    'https://push.test/alice',
    'https://push.test/failure',
    'https://push.test/healthy',
  ]);
  assert.equal(context.errors.length, 1);
  assert.equal(String(context.errors[0]).includes('https://push.test/failure'), false);
  assert.equal(String(context.errors[0]).includes(failure.token), false);

  const admin = await adminClient(context);
  await admin.post(`/admin/participants/${failure.id}/delete`).expect(303);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 2);
  await admin.post('/admin/reset-game').expect(303);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
});

test('un ancien 404/410 préserve chaque clé renouvelée indépendamment pendant l’envoi', async (t) => {
  const rejectOldSends = [];
  const context = createPushContext(t, () => new Promise((resolve, reject) => {
    rejectOldSends.push((statusCode) => {
      const error = new Error('Ancien abonnement expiré');
      error.statusCode = statusCode;
      reject(error);
    });
  }));
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const endpoint = 'https://push.test/alice';
  await subscribe(context, alice, endpoint);

  const renewAndExpire = async (rotatedField, statusCode) => {
    const before = context.db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
    const callCount = context.calls.length;
    context.service.updateGrid(`Rotation ${rotatedField}`, makeLabels());
    await waitFor(() => context.calls.length === callCount + 1);

    const refreshedSubscription = makeSubscription(endpoint);
    const preservedField = rotatedField === 'p256dh' ? 'auth' : 'p256dh';
    refreshedSubscription.keys[preservedField] = before[preservedField];
    await request(context.app)
      .put(`/p/${alice.token}/push-subscription`)
      .set('Accept', 'application/json')
      .send(refreshedSubscription)
      .expect(200);
    const refreshed = context.db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
    assert.equal(refreshed.id, before.id);
    assert.notEqual(refreshed[rotatedField], before[rotatedField]);
    assert.equal(refreshed[preservedField], before[preservedField]);

    rejectOldSends.shift()(statusCode);
    await flushDeliveries(context);
    const remaining = context.db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
    assert.equal(remaining.id, refreshed.id);
    assert.equal(remaining.p256dh, refreshedSubscription.keys.p256dh);
    assert.equal(remaining.auth, refreshedSubscription.keys.auth);
  };

  await renewAndExpire('p256dh', 404);
  await renewAndExpire('auth', 410);
  assert.equal(context.errors.length, 0);
});

test('les quotas par participant et globaux sont appliqués sans bloquer un renouvellement', async (t) => {
  const context = createPushContext(t, null, {
    maxSubscriptionsPerParticipant: 1,
    maxSubscriptionsTotal: 2,
  });
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');
  const charlie = await addParticipantViaAdmin(context, 'Charlie');

  await subscribe(context, alice, 'https://push.test/alice-1');
  await subscribe(context, alice, 'https://push.test/alice-1');
  await request(context.app)
    .put(`/p/${alice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription('https://push.test/alice-2'))
    .expect(409)
    .expect((response) => assert.equal(response.body.error.code, 'push_subscription_limit'));

  await subscribe(context, bob, 'https://push.test/bob-1');
  await request(context.app)
    .put(`/p/${charlie.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send(makeSubscription('https://push.test/charlie-1'))
    .expect(409)
    .expect((response) => assert.equal(response.body.error.code, 'push_subscription_limit'));
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 2);
  assert.equal(context.errors.length, 0);
});

test('la réponse du jeu n’attend pas les envois et la concurrence reste bornée', async (t) => {
  const resolvers = [];
  let active = 0;
  let maxActive = 0;
  const context = createPushContext(t, () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise((resolve) => {
      resolvers.push(() => {
        active -= 1;
        resolve({ statusCode: 201 });
      });
    });
  }, { concurrency: 2, sendTimeoutMs: 1234 });

  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');
  const charlie = await addParticipantViaAdmin(context, 'Charlie');
  const dave = await addParticipantViaAdmin(context, 'Dave');
  await subscribe(context, bob, 'https://push.test/bob');
  await subscribe(context, charlie, 'https://push.test/charlie');
  await subscribe(context, dave, 'https://push.test/dave');

  const response = await mark(context, alice, context.service.getPublicState().cells[0].id);
  assert.equal(response.body.ok, true);
  await waitFor(() => context.calls.length === 2);
  assert.equal(context.calls.length, 2);
  assert.equal(maxActive, 2);
  assert.equal(context.calls.every((call) => call.options.timeout === 1234), true);

  resolvers.shift()();
  await waitFor(() => context.calls.length === 3);
  assert.equal(maxActive, 2);
  resolvers.splice(0).forEach((resolve) => resolve());
  await flushDeliveries(context);
  assert.equal(context.calls.length, 3);
  assert.equal(active, 0);
  assert.equal(context.errors.length, 0);
});

test('close refuse les nouveaux événements, purge le final non envoyé et draine l’existant', async (t) => {
  let releaseSend;
  const context = createPushContext(t, () => new Promise((resolve) => {
    releaseSend = () => resolve({ statusCode: 201 });
  }));
  const alice = await addParticipantViaAdmin(context, 'Alice');
  await subscribe(context, alice, 'https://push.test/alice');
  const pushService = context.app.locals.pushService;
  const first = pushService.handleEvent({ type: 'grid-updated' });
  await waitFor(() => context.calls.length === 1);

  pushService.close();
  pushService.close();
  const admin = await adminClient(context);
  await admin.post('/admin/finalize').expect(303);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
  assert.deepEqual(await pushService.handleEvent({ type: 'grid-updated' }), []);
  assert.equal(pushService.pending.size, 1);
  assert.equal(context.calls.length, 1);

  releaseSend();
  await first;
  await pushService.drain();
  assert.equal(pushService.pending.size, 0);
  assert.equal(pushService.processing, false);
  assert.equal(context.calls.length, 1);
  assert.equal(context.errors.length, 0);
});

test('une file pleine applique une backpressure sans bloquer le jeu', async (t) => {
  const resolvers = [];
  const context = createPushContext(t, () => new Promise((resolve) => {
    resolvers.push(() => resolve({ statusCode: 201 }));
  }), { queueLimit: 1 });
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const endpoint = 'https://push.test/alice';
  await subscribe(context, alice, endpoint);
  const pushService = context.app.locals.pushService;

  const first = pushService.handleEvent({ type: 'grid-updated' });
  const dropped = await pushService.handleEvent({ type: 'grid-updated' });
  assert.deepEqual(dropped, { status: 'dropped', reason: 'queue_full' });
  assert.equal(context.calls.length, 0);

  await waitFor(() => context.calls.length === 1);
  resolvers.shift()();
  await first;
  await flushDeliveries(context);
  assert.equal(context.calls.length, 1);
  assert.equal(context.errors.length, 1);
  assert.equal(String(context.errors[0]).includes(endpoint), false);
  assert.equal(String(context.errors[0]).includes(alice.token), false);
});

test('un événement devenu obsolète est ignoré sans lire les nouveaux identifiants', async (t) => {
  const context = createPushContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  await subscribe(context, alice, 'https://push.test/alice');
  const pushService = context.app.locals.pushService;

  const handling = pushService.handleEvent({ type: 'grid-updated' });
  context.service.touch();
  assert.deepEqual(await handling, []);
  await flushDeliveries(context);
  assert.equal(context.calls.length, 0);
  assert.equal(context.errors.length, 0);
});

test('le service worker affiche la notification sans exposer le jeton dans son texte', async () => {
  const worker = createWorker();
  await worker.dispatch('push', {
    data: {
      json: () => ({
        title: 'Bingo entre amis',
        body: 'Alice a coché « Faire connaissance ».',
        url: 'https://bingo.test/p/token-prive',
        tag: 'bingo-participant-2',
      }),
    },
  });

  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].title, 'Bingo entre amis');
  assert.equal(worker.shown[0].options.body.includes('token-prive'), false);
  assert.equal(worker.shown[0].options.data.url, 'https://bingo.test/p/token-prive');
  assert.equal(worker.shown[0].options.tag, 'bingo-participant-2');
});

test('le service worker tolère une charge push nulle ou invalide', async () => {
  const worker = createWorker();
  await worker.dispatch('push', { data: { json: () => null } });
  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].title, 'Bingo partagé');
  assert.equal(worker.shown[0].options.data.url, '/');
});

test('le clic ouvre ou donne le focus uniquement à une URL participant de même origine', async () => {
  const url = 'https://bingo.test/p/token-prive';
  const openingWorker = createWorker();
  let closed = false;
  await openingWorker.dispatch('notificationclick', {
    notification: { data: { url }, close: () => { closed = true; } },
  });
  assert.equal(closed, true);
  assert.deepEqual(openingWorker.opened, [url]);

  let focused = 0;
  const focusingWorker = createWorker([{ url, focus: async () => { focused += 1; } }]);
  await focusingWorker.dispatch('notificationclick', {
    notification: { data: { url }, close() {} },
  });
  assert.equal(focused, 1);
  assert.equal(focusingWorker.opened.length, 0);

  const externalWorker = createWorker();
  await externalWorker.dispatch('notificationclick', {
    notification: { data: { url: 'https://evil.test/p/token-prive' }, close() {} },
  });
  assert.equal(externalWorker.opened.length, 0);
});

test('une ligne complétée notifie tous les abonnés sauf son auteur', async (t) => {
  const context = createPushContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');
  await subscribe(context, alice, 'https://push.test/alice');
  await subscribe(context, bob, 'https://push.test/bob');
  const state = context.service.getPublicState();
  const cellId = (pos) => state.cells.find((c) => c.position === pos).id;

  // Alice coche les 4 premières cases de la ligne 0
  for (let pos = 1; pos <= 4; pos += 1) {
    await mark(context, alice, cellId(pos));
  }
  await flushDeliveries(context);
  const callsBefore = context.calls.length;

  // Bob coche la 5ème case : la ligne est complète, Alice est notifiée, pas Bob
  await mark(context, bob, cellId(5));
  await flushDeliveries(context);
  const lineCalls = context.calls.slice(callsBefore);
  const bingoCalls = lineCalls.filter((call) => /Bingo/.test(call.payload.body));
  assert.equal(bingoCalls.length, 1);
  assert.equal(bingoCalls[0].subscription.endpoint, 'https://push.test/alice');
  assert.match(bingoCalls[0].payload.body, /Bingo ! Une ligne vient d’être complétée\./);
  assert.equal(bingoCalls[0].payload.url, `https://bingo.test/p/${alice.token}`);
});
