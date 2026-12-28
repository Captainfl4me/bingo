'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, parseBaseUrl, parsePort, parsePushAllowedOrigins } = require('../src/config');
const { colorForIndex, contrastText } = require('../src/colors');

test('la configuration valide le port et refuse les chemins dans BASE_URL', () => {
  assert.equal(parsePort('3000'), 3000);
  assert.equal(parsePort('0'), 0);
  assert.throws(() => parsePort('abc'), /PORT/);
  assert.throws(() => parsePort('70000'), /PORT/);
  assert.equal(parseBaseUrl('https://bingo.test/', 3000), 'https://bingo.test');
  assert.throws(() => parseBaseUrl('https://bingo.test/bingo', 3000), /BASE_URL/);
  assert.throws(() => parseBaseUrl('ftp://bingo.test', 3000), /BASE_URL/);
});

test('la production exige un mot de passe admin défini et suffisamment long', () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', BASE_URL: 'https://bingo.test' }),
    /ADMIN_PASSWORD doit être défini/,
  );
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'production',
      ADMIN_PASSWORD: 'court',
      BASE_URL: 'https://bingo.test',
    }),
    /12 caractères/,
  );

  const config = loadConfig({
    NODE_ENV: 'production',
    ADMIN_PASSWORD: 'x'.repeat(12),
    BASE_URL: 'https://bingo.test',
    TRUST_PROXY: 'false',
  });
  assert.equal(config.isProduction, true);
  assert.equal(config.adminPassword, 'x'.repeat(12));
  assert.equal('adminToken' in config, false);
  assert.equal(config.trustProxy, false);
});

test('le développement conserve un mot de passe local documenté', () => {
  const config = loadConfig({ NODE_ENV: 'development' });
  assert.equal(config.adminPassword, 'dev-admin-password-change-me');
});

test('la production impose HTTPS sauf pour un test local en loopback', () => {
  const base = { NODE_ENV: 'production', ADMIN_PASSWORD: 'x'.repeat(12) };
  assert.throws(() => loadConfig({ ...base, BASE_URL: 'http://bingo.test' }), /HTTPS/);
  const local = loadConfig({ ...base, BASE_URL: 'http://127.0.0.1:3100' });
  assert.equal(local.baseUrl, 'http://127.0.0.1:3100');
});

test('les clés VAPID sont optionnelles mais doivent être configurées ensemble', () => {
  const base = { NODE_ENV: 'test', BASE_URL: 'https://bingo.test' };
  assert.equal(loadConfig(base).vapid, null);
  assert.throws(() => loadConfig({ ...base, VAPID_PUBLIC_KEY: 'publique' }), /définis ensemble/);
  assert.throws(() => loadConfig({ ...base, VAPID_PRIVATE_KEY: 'privée' }), /définis ensemble/);

  const configured = loadConfig({
    ...base,
    VAPID_PUBLIC_KEY: 'publique',
    VAPID_PRIVATE_KEY: 'privée',
    VAPID_SUBJECT: 'mailto:admin@bingo.test',
  });
  assert.deepEqual(configured.vapid, {
    publicKey: 'publique',
    privateKey: 'privée',
    subject: 'mailto:admin@bingo.test',
  });
  assert.equal(loadConfig({
    ...base,
    VAPID_PUBLIC_KEY: 'publique',
    VAPID_PRIVATE_KEY: 'privée',
  }).vapid.subject, 'https://bingo.test');
});

test('le sujet VAPID est explicite et valide avec une BASE_URL HTTP', () => {
  const base = {
    NODE_ENV: 'test',
    BASE_URL: 'http://localhost:3000',
    VAPID_PUBLIC_KEY: 'publique',
    VAPID_PRIVATE_KEY: 'privée',
  };
  assert.throws(() => loadConfig(base), /VAPID_SUBJECT.*explicite/);
  assert.equal(loadConfig({
    ...base,
    VAPID_SUBJECT: 'mailto:admin@bingo.test',
  }).vapid.subject, 'mailto:admin@bingo.test');
  assert.equal(loadConfig({
    ...base,
    VAPID_SUBJECT: 'https://bingo.test/contact',
  }).vapid.subject, 'https://bingo.test/contact');

  for (const subject of ['http://localhost:3000', 'ftp://bingo.test', 'mailto:', 'invalide']) {
    assert.throws(
      () => loadConfig({ ...base, BASE_URL: 'https://bingo.test', VAPID_SUBJECT: subject }),
      /VAPID_SUBJECT/,
      subject,
    );
  }
});

test('les origines push autorisées sont normalisées et validées', () => {
  assert.equal(parsePushAllowedOrigins(undefined), null);
  assert.equal(parsePushAllowedOrigins(''), null);
  assert.deepEqual(
    parsePushAllowedOrigins('https://push.test/, https://fcm.googleapis.com,https://push.test'),
    ['https://push.test', 'https://fcm.googleapis.com'],
  );
  assert.deepEqual(
    parsePushAllowedOrigins('https://*.Push.Apple.com:443,https://*.push.apple.com,https://*.notify.windows.com:8443'),
    ['https://*.push.apple.com', 'https://*.notify.windows.com:8443'],
  );
  assert.equal(loadConfig({
    NODE_ENV: 'test',
    BASE_URL: 'https://bingo.test',
    PUSH_ALLOWED_ORIGINS: 'https://push.test',
  }).pushAllowedOrigins[0], 'https://push.test');

  for (const value of [
    'http://push.test',
    'https://push.test/path',
    'https://push.test/?query=1',
    'https://user:secret@push.test',
    'https://push.test,,https://other.test',
    'https://*',
    'https://foo.*.example.com',
    'https://*.*.example.com',
    'https://*..example.com',
    'https://*.example..com',
    'https://*.example.com/path',
    'https://*.example.com?query=1',
    'https://*.example.com.',
    'http://*.example.com',
    'https://user:secret@*.example.com',
    'not-a-url',
  ]) {
    assert.throws(() => parsePushAllowedOrigins(value), /PUSH_ALLOWED_ORIGINS/, value);
  }
});

test('les couleurs générées restent des couleurs hex avec un texte contrasté', () => {
  for (const index of [0, 11, 12, 30, 100]) {
    const color = colorForIndex(index);
    assert.match(color, /^#[0-9A-F]{6}$/);
    assert.match(contrastText(color), /^#[0-9A-F]{6}$/);
  }
  assert.notEqual(colorForIndex(12), colorForIndex(13));
});
