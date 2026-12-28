'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createPublicAgent,
  createPublicLookup,
  isPublicAddress,
  publicLookup,
} = require('../src/push-security');
const { normalizeEndpoint } = require('../src/push-service');

function resolveLookup(lookup, hostname, options = {}) {
  return new Promise((resolve, reject) => {
    lookup(hostname, options, (error, address, family) => {
      if (error) {
        reject(error);
      } else {
        resolve({ address, family });
      }
    });
  });
}

function assertBlocked(promise) {
  return assert.rejects(promise, (error) => error.code === 'ERR_PUSH_DESTINATION_BLOCKED');
}

test('seules les adresses unicast publiques sont acceptées', () => {
  const allowed = [
    '8.8.8.8',
    '1.1.1.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
  ];
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '::',
    '::1',
    '::7f00:1',
    '::a00:1',
    '::127.0.0.1',
    '::10.0.0.1',
    '::8.8.8.8',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '64:ff9b::127.0.0.1',
    '2001:db8::1',
    'not-an-ip',
  ];

  for (const address of allowed) {
    assert.equal(isPublicAddress(address), true, address);
  }
  for (const address of blocked) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('les endpoints appliquent allowlist, localhost et IP privées', () => {
  const endpoint = 'https://push.test:443/socket';
  assert.equal(normalizeEndpoint(endpoint, ['https://push.test']), endpoint);
  assert.equal(normalizeEndpoint('https://8.8.8.8/push'), 'https://8.8.8.8/push');

  for (const value of [
    'https://evil.test/push',
    'https://localhost/push',
    'https://foo.localhost/push',
    'https://127.0.0.1/push',
    'https://10.0.0.1/push',
    'https://[::1]/push',
    'https://[::7f00:1]/push',
    'https://[::a00:1]/push',
    'https://[::ffff:127.0.0.1]/push',
  ]) {
    assert.throws(
      () => normalizeEndpoint(value, ['https://push.test', 'https://127.0.0.1']),
      (error) => error.code === 'push_endpoint_not_allowed',
      value,
    );
  }
});

test('le lookup de connexion filtre les réponses DNS mixtes', async () => {
  const lookup = createPublicLookup((hostname, options, callback) => {
    callback(null, [
      { address: '127.0.0.1', family: 4 },
      { address: '8.8.8.8', family: 4 },
      { address: '::1', family: 6 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
  });

  const all = await resolveLookup(lookup, 'rebind.test', { all: true });
  assert.deepEqual(all.address, [
    { address: '8.8.8.8', family: 4 },
    { address: '2606:4700:4700::1111', family: 6 },
  ]);

  const ipv4 = await resolveLookup(lookup, 'rebind.test', { family: 4 });
  assert.deepEqual(ipv4, { address: '8.8.8.8', family: 4 });
  const ipv6 = await resolveLookup(lookup, 'rebind.test', { family: 6 });
  assert.deepEqual(ipv6, { address: '2606:4700:4700::1111', family: 6 });
});

test('le lookup refuse une destination entièrement privée ou une famille absente', async () => {
  const privateLookup = createPublicLookup((hostname, options, callback) => {
    callback(null, [
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ]);
  });
  await assertBlocked(resolveLookup(privateLookup, 'rebind.test', { all: true }));

  const ipv4Only = createPublicLookup((hostname, options, callback) => {
    callback(null, [{ address: '8.8.8.8', family: 4 }]);
  });
  await assertBlocked(resolveLookup(ipv4Only, 'public.test', { family: 6 }));
});

test('le lookup par défaut bloque localhost et les littéraux privés', async () => {
  await assertBlocked(resolveLookup(publicLookup, 'localhost', { all: true }));
  await assertBlocked(resolveLookup(publicLookup, '127.0.0.1'));
  const publicResult = await resolveLookup(publicLookup, '8.8.8.8');
  assert.deepEqual(publicResult, { address: '8.8.8.8', family: 4 });
});

test("l’agent HTTPS neuf utilise le lookup filtré sans keep-alive", () => {
  const lookup = () => {};
  const agent = createPublicAgent(lookup);
  assert.equal(agent.keepAlive, false);
  assert.equal(agent.options.lookup, lookup);
  agent.destroy();
});
