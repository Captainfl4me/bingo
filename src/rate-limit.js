'use strict';

const { rateLimit } = require('express-rate-limit');
const { AppError } = require('./errors');

function tooManyRequests(req, res, next) {
  next(new AppError(429, 'Trop de requêtes. Réessayez dans quelques instants.', 'rate_limited'));
}

function tokenRateLimit({ windowMs, limit }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // La limite est propre à chaque lien secret : l’IP du reverse proxy n’est pas utilisée.
    keyGenerator: (req) => req.params.token,
    validate: { keyGeneratorIpFallback: false, trustProxy: false },
    handler: tooManyRequests,
  });
}

function adminLoginRateLimit({ windowMs, limit }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    // Le générateur par défaut utilise req.ip et agrège correctement les IPv6.
    validate: { trustProxy: false },
    handler: tooManyRequests,
  });
}

module.exports = { tokenRateLimit, adminLoginRateLimit };
