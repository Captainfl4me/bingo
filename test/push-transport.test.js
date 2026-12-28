'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const webPush = require('web-push');
const { openDatabase } = require('../src/db');
const { GameService } = require('../src/game-service');
const { PushService } = require('../src/push-service');
const { createWebPushTransport } = require('../src/push-transport');

// Certificat uniquement réservé aux tests locaux ; rejectUnauthorized est désactivé
// sur l’agent de test et cette clé ne protège aucune ressource réelle.
const TEST_KEY = fs.readFileSync(path.join(__dirname, 'fixtures/push-test-key.pem'));
const TEST_CERT = fs.readFileSync(path.join(__dirname, 'fixtures/push-test-cert.pem'));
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

function createLocalAgent() {
  return new https.Agent({
    keepAlive: false,
    rejectUnauthorized: false,
    lookup(hostname, options, callback) {
      if (typeof options === 'function') {
        callback = options;
        options = {};
      }
      if (options && options.all) {
        callback(null, [{ address: '127.0.0.1', family: 4 }]);
      } else {
        callback(null, '127.0.0.1', 4);
      }
    },
  });
}

async function createTlsServer(t, handler) {
  const sockets = new Set();
  const server = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    handler(req, res);
  });
  server.on('secureConnection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve).once('error', reject);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  return { server, port: server.address().port };
}

function createService(t, { limits = {}, client, agentFactory = createLocalAgent } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-push-transport-'));
  const db = openDatabase(dataDir);
  const errors = [];
  const service = new PushService({
    db,
    config: {
      baseUrl: 'https://bingo.test',
      pushAllowedOrigins: null,
      vapid: {
        subject: 'mailto:admin@bingo.test',
        publicKey: VAPID_KEYS.publicKey,
        privateKey: VAPID_KEYS.privateKey,
      },
    },
    logger: { error: (error) => errors.push(error) },
    limits: { sendTimeoutMs: 100, ...limits },
    agentFactory,
    ...(client ? { client } : {}),
  });
  const participant = new GameService(db).addParticipant('Alice');

  t.after(async () => {
    service.close();
    await service.drain();
    if (db.open) db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  return { service, participant, db, errors };
}

function subscribe(service, participant, endpoint) {
  service.saveSubscription(participant.token, makeSubscription(endpoint));
}

function createTransport() {
  const transport = createWebPushTransport();
  transport.setVapidDetails(
    'mailto:admin@bingo.test',
    VAPID_KEYS.publicKey,
    VAPID_KEYS.privateKey,
  );
  return transport;
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail('Condition réseau non atteinte dans le délai imparti.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('le timeout absolu détruit l’agent et libère la file même si le client ne termine jamais', async (t) => {
  let destroyCalls = 0;
  const agent = { destroy: () => { destroyCalls += 1; } };
  const client = {
    setVapidDetails() {},
    sendNotification: () => new Promise(() => {}),
  };
  const { service, participant, errors } = createService(t, {
    client,
    agentFactory: () => agent,
    limits: { sendTimeoutMs: 40 },
  });
  subscribe(service, participant, 'https://push.test/alice');

  const result = await service.handleEvent({ type: 'grid-updated' });
  await service.drain();

  assert.equal(result.length, 1);
  assert.equal(result[0].status, 'failed');
  assert.ok(destroyCalls >= 1);
  assert.equal(service.pending.size, 0);
  assert.equal(service.processing, false);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /ERR_PUSH_TIMEOUT/);
});

test('une réponse qui goutte est coupée à l’échéance absolue avec le vrai transport', async (t) => {
  let responseFinished = false;
  let responseClosed = false;
  const { port } = await createTlsServer(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200);
      res.flushHeaders();
      let count = 0;
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write('x');
        count += 1;
        if (count === 24) {
          clearInterval(timer);
          responseFinished = true;
          res.end();
        }
      }, 50);
      res.on('close', () => {
        clearInterval(timer);
        responseClosed = true;
      });
    });
  });
  const { service, participant, errors } = createService(t, {
    limits: { sendTimeoutMs: 100 },
  });
  subscribe(service, participant, `https://public.example:${port}/trickle`);

  const result = await service.handleEvent({ type: 'grid-updated' });
  await service.drain();
  await waitFor(() => responseClosed);

  assert.equal(result[0].status, 'failed');
  assert.equal(responseFinished, false);
  assert.equal(responseClosed, true);
  assert.equal(service.pending.size, 0);
  assert.equal(service.processing, false);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /ERR_PUSH_TIMEOUT/);
});

test('le transport détruit sa propre requête à échéance sans dépendre du service', async (t) => {
  let responseFinished = false;
  let responseClosed = false;
  const { port } = await createTlsServer(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200);
      res.flushHeaders();
      let count = 0;
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write('x');
        count += 1;
        if (count === 24) {
          clearInterval(timer);
          responseFinished = true;
          res.end();
        }
      }, 50);
      res.on('close', () => {
        clearInterval(timer);
        responseClosed = true;
      });
    });
  });
  const transport = createTransport();
  const agent = createLocalAgent();
  const endpoint = `https://public.example:${port}/direct-trickle`;

  try {
    const sending = transport.sendNotification(
      makeSubscription(endpoint),
      null,
      { timeout: 80, agent },
    );
    await assert.rejects(sending, (error) => error.code === 'ERR_PUSH_TIMEOUT');
    await waitFor(() => responseClosed);
    assert.equal(responseFinished, false);
    assert.equal(responseClosed, true);
  } finally {
    agent.destroy();
  }
});

test('une réponse au-delà du plafond est refusée sans purger l’abonnement', async (t) => {
  const { port } = await createTlsServer(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('x'.repeat(256 * 1024));
    });
  });
  const { service, participant, db, errors } = createService(t, {
    limits: { sendTimeoutMs: 1000, maxResponseBytes: 1024 },
  });
  const endpoint = `https://public.example:${port}/large`;
  subscribe(service, participant, endpoint);

  const result = await service.handleEvent({ type: 'grid-updated' });
  await service.drain();

  assert.equal(result[0].status, 'failed');
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /ERR_PUSH_RESPONSE_TOO_LARGE/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 1);
  assert.equal(service.pending.size, 0);
  assert.equal(service.processing, false);
});

test('le transport conserve VAPID et le chiffrement et accepte la limite exacte', async (t) => {
  let captured;
  const { port } = await createTlsServer(t, (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      captured = {
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      res.writeHead(201);
      res.end('created');
    });
  });
  const transport = createTransport();
  const agent = createLocalAgent();
  const endpoint = `https://public.example:${port}/ok`;

  try {
    const result = await transport.sendNotification(
      makeSubscription(endpoint),
      'charge secrète',
      { TTL: 60, timeout: 1000, maxResponseBytes: 7, agent },
    );

    assert.equal(result.statusCode, 201);
    assert.equal(result.body, 'created');
    assert.equal(captured.url, '/ok');
    assert.equal(captured.headers.ttl, '60');
    assert.equal(captured.headers['content-encoding'], 'aes128gcm');
    assert.match(captured.headers.authorization, /^vapid /);
    assert.ok(captured.body.length > Buffer.byteLength('charge secrète'));
    assert.notDeepEqual(captured.body, Buffer.from('charge secrète'));
  } finally {
    agent.destroy();
  }
});

test('une vraie réponse 410 conserve son statut et purge l’abonnement expiré', async (t) => {
  const { port } = await createTlsServer(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(410);
      res.end('gone');
    });
  });
  const { service, participant, db, errors } = createService(t, {
    limits: { sendTimeoutMs: 1000 },
  });
  subscribe(service, participant, `https://public.example:${port}/expired`);

  const result = await service.handleEvent({ type: 'grid-updated' });
  await service.drain();

  assert.equal(result[0].status, 'expired');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 0);
  assert.equal(errors.length, 0);
});

test('les plafonds de réponse invalides sont refusés avant toute requête', async () => {
  assert.throws(() => createWebPushTransport({ maxResponseBytes: 0 }), /entier positif/);
  const transport = createTransport();
  await assert.rejects(
    transport.sendNotification(
      makeSubscription('https://public.example/push'),
      null,
      { maxResponseBytes: 0 },
    ),
    /entier positif/,
  );
  await assert.rejects(
    transport.sendNotification(
      makeSubscription('https://public.example/push'),
      null,
      { headers: { 'Invalid Header': 'value' } },
    ),
    /valid HTTP token/,
  );
});
