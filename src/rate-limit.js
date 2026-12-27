'use strict';

const { rateLimit } = require('express-rate-limit');
const { AppError } = require('./errors');

function tokenRateLimit({ windowMs, limit }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // La limite est propre à chaque lien secret : l’IP du reverse proxy n’est pas utilisée.
    keyGenerator: (req) => req.params.token,
    validate: { keyGeneratorIpFallback: false, trustProxy: false },
    handler: (req, res, next) => {
      next(new AppError(429, 'Trop de requêtes. Réessayez dans quelques instants.', 'rate_limited'));
    },
  });
}

module.exports = { tokenRateLimit };
