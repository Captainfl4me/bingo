'use strict';

const path = require('node:path');

function parsePort(value) {
  const port = Number(value ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT doit être un entier compris entre 0 et 65535.');
  }
  return port;
}

function parseBaseUrl(value, port) {
  let url;
  try {
    url = new URL(value || `http://localhost:${port}`);
  } catch {
    throw new Error('BASE_URL doit être une URL HTTP(S) valide.');
  }

  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('BASE_URL doit être une origine HTTP(S), sans chemin, query string ni fragment.');
  }

  return url.origin;
}

function parsePushAllowedOrigins(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('PUSH_ALLOWED_ORIGINS doit contenir des origines HTTPS séparées par des virgules.');
  }

  const entries = value.split(',').map((entry) => entry.trim());
  const origins = entries.map((entry) => {
    const wildcard = /^https:\/\/\*\./i.test(entry);
    if (entry.includes('*') && (!wildcard || entry.indexOf('*') !== entry.lastIndexOf('*'))) {
      throw new Error('PUSH_ALLOWED_ORIGINS contient une origine invalide.');
    }

    let url;
    try {
      url = new URL(wildcard ? entry.replace(/^https:\/\/\*\./i, 'https://wildcard.') : entry);
    } catch {
      throw new Error('PUSH_ALLOWED_ORIGINS contient une origine invalide.');
    }
    if (
      !entry
      || url.protocol !== 'https:'
      || url.pathname !== '/'
      || url.search
      || url.hash
      || url.username
      || url.password
      || (wildcard && (
        !url.hostname.startsWith('wildcard.')
        || url.hostname.endsWith('.')
        || url.hostname.length === 'wildcard.'.length
      ))
    ) {
      throw new Error('PUSH_ALLOWED_ORIGINS exige des origines HTTPS sans chemin, query string ni fragment.');
    }

    if (wildcard) {
      const suffix = url.hostname.slice('wildcard.'.length);
      if (suffix.startsWith('.') || suffix.includes('..')) {
        throw new Error('PUSH_ALLOWED_ORIGINS contient une origine invalide.');
      }
      return `https://*.${suffix}${url.port ? `:${url.port}` : ''}`;
    }
    return url.origin;
  });
  return [...new Set(origins)];
}

function parseVapidSubject(value, baseUrl) {
  if (!value && new URL(baseUrl).protocol === 'http:') {
    throw new Error('VAPID_SUBJECT doit être une URL HTTPS ou un contact mailto: explicite lorsque BASE_URL utilise HTTP.');
  }

  const subject = value || baseUrl;
  let url;
  try {
    url = new URL(subject);
  } catch {
    throw new Error('VAPID_SUBJECT doit être une URL HTTPS ou une adresse mailto: valide.');
  }
  if (
    !['https:', 'mailto:'].includes(url.protocol)
    || (url.protocol === 'mailto:' && !url.pathname)
  ) {
    throw new Error('VAPID_SUBJECT doit être une URL HTTPS ou une adresse mailto: valide.');
  }
  return subject;
}

function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const port = parsePort(env.PORT);
  const adminPassword = env.ADMIN_PASSWORD || 'dev-admin-password-change-me';

  if (nodeEnv === 'production' && !env.ADMIN_PASSWORD) {
    throw new Error('ADMIN_PASSWORD doit être défini en production.');
  }
  if (nodeEnv === 'production' && adminPassword.length < 12) {
    throw new Error('ADMIN_PASSWORD doit contenir au moins 12 caractères en production.');
  }

  const baseUrl = parseBaseUrl(env.BASE_URL, port);
  if (nodeEnv === 'production' && baseUrl.startsWith('http:')) {
    const hostname = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
      throw new Error('BASE_URL doit utiliser HTTPS en production (HTTP est réservé au loopback local).');
    }
  }

  let trustProxy = false;
  if (env.TRUST_PROXY && env.TRUST_PROXY !== 'false') {
    trustProxy = env.TRUST_PROXY === 'true' ? true : env.TRUST_PROXY;
  }

  if (Boolean(env.VAPID_PUBLIC_KEY) !== Boolean(env.VAPID_PRIVATE_KEY)) {
    throw new Error('VAPID_PUBLIC_KEY et VAPID_PRIVATE_KEY doivent être définis ensemble.');
  }
  const vapid = env.VAPID_PUBLIC_KEY
    ? {
      publicKey: env.VAPID_PUBLIC_KEY,
      privateKey: env.VAPID_PRIVATE_KEY,
      subject: parseVapidSubject(env.VAPID_SUBJECT, baseUrl),
    }
    : null;
  const pushAllowedOrigins = parsePushAllowedOrigins(env.PUSH_ALLOWED_ORIGINS);

  return {
    nodeEnv,
    isProduction: nodeEnv === 'production',
    port,
    baseUrl,
    adminPassword,
    dataDir: path.resolve(env.DATA_DIR || path.join(process.cwd(), 'data')),
    trustProxy,
    vapid,
    pushAllowedOrigins,
  };
}

module.exports = {
  loadConfig,
  parseBaseUrl,
  parsePort,
  parsePushAllowedOrigins,
  parseVapidSubject,
};
