'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');
const { AppError } = require('./errors');

function wantsJson(req) {
  return (req.get('accept') || '').includes('application/json');
}

function safeSecretEqual(received, expected) {
  const receivedHash = createHash('sha256').update(received).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(receivedHash, expectedHash);
}

function sameOriginOnly(expectedOrigin) {
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      return next();
    }

    const fetchSite = req.get('sec-fetch-site');
    if (['cross-site', 'same-site'].includes(fetchSite)) {
      return next(new AppError(403, 'Requête intersite refusée.', 'cross_origin'));
    }

    const origin = req.get('origin');
    if (!origin) {
      // Les clients non navigateur n’envoient pas toujours Origin. Les navigateurs
      // modernes envoient Origin et/ou Sec-Fetch-Site, qui sont vérifiés ici.
      return next();
    }

    try {
      if (new URL(origin).origin !== expectedOrigin) {
        return next(new AppError(403, 'Origine de la requête refusée.', 'cross_origin'));
      }
    } catch {
      return next(new AppError(403, 'Origine de la requête invalide.', 'cross_origin'));
    }

    return next();
  };
}

module.exports = { wantsJson, safeSecretEqual, sameOriginOnly };
