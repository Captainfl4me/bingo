'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomBytes } = require('node:crypto');
const request = require('supertest');
const webPush = require('web-push');
const {
  createTestContext,
  makeLabels,
  adminClient,
  addParticipantViaAdmin,
} = require('./helpers');

const VAPID_KEYS = webPush.generateVAPIDKeys();

function makeSubscription(endpoint) {
  return {
    endpoint,
    keys: {
      p256dh: randomBytes(65).toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
}

function createPushContext(t, behavior = null) {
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
  }, { pushClient });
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

function flushDeliveries() {
  return new Promise((resolve) => setImmediate(resolve));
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

test('Web Push reste désactivé sans VAPID et les assets nécessaires sont servis', async (t) => {
  const context = createTestContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');

  const config = await request(context.app)
    .get(`/p/${alice.token}/push-config`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.deepEqual(config.body, { ok: true, enabled: false, publicKey: null });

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

test('les événements notifient les bons destinataires avec leur propre lien d’ouverture', async (t) => {
  const context = createPushContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');
  await subscribe(context, alice, 'https://push.test/alice');
  await subscribe(context, bob, 'https://push.test/bob');
  const cellId = context.service.getPublicState().cells[0].id;

  await mark(context, alice, cellId);
  await flushDeliveries();
  assert.equal(context.calls.length, 1);
  assert.equal(context.calls[0].subscription.endpoint, 'https://push.test/bob');
  assert.match(context.calls[0].payload.body, /Alice a coché/);
  assert.equal(context.calls[0].payload.url, `https://bingo.test/p/${bob.token}`);
  assert.equal(context.calls[0].payload.title.includes(bob.token), false);
  assert.equal(context.calls[0].payload.body.includes(bob.token), false);
  assert.equal(context.calls[0].options.TTL, 86400);

  await mark(context, alice, cellId);
  await flushDeliveries();
  assert.equal(context.calls.length, 1);
  await mark(context, alice, cellId, false);
  await flushDeliveries();
  assert.equal(context.calls.length, 2);
  assert.match(context.calls[1].payload.body, /Alice a décoché/);

  const admin = await adminClient(context);
  await admin
    .post('/admin/grid')
    .type('form')
    .send({ title: 'Soirée push', labels: makeLabels('Défi') })
    .expect(303);
  await flushDeliveries();
  assert.equal(context.calls.length, 4);
  assert.deepEqual(context.calls.slice(2).map((call) => call.subscription.endpoint).sort(), [
    'https://push.test/alice',
    'https://push.test/bob',
  ]);

  await admin.post('/admin/reset-marks').expect(303);
  await flushDeliveries();
  assert.equal(context.calls.length, 6);
  await admin.post('/admin/finalize').expect(303);
  await flushDeliveries();
  assert.equal(context.calls.length, 8);
  assert.match(context.calls[7].payload.body, /partie est terminée/);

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
  await flushDeliveries();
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
