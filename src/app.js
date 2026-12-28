'use strict';

const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const { GameService } = require('./game-service');
const { PushService } = require('./push-service');
const { AppError } = require('./errors');
const { wantsJson, sameOriginOnly } = require('./http');
const { createAdminRouter } = require('./routes/admin');
const { createParticipantRouter } = require('./routes/participant');

function createApp({ config, db, logger = console, pushClient, pushLimits }) {
  const app = express();
  const pushService = new PushService({ db, config, logger, client: pushClient, limits: pushLimits });
  const service = new GameService(db, {
    onEvent: (event) => {
      try {
        const handling = pushService.handleEvent(event);
        if (handling && typeof handling.catch === 'function') {
          handling.catch((error) => logger.error(error));
        }
      } catch (error) {
        logger.error(error);
      }
    },
  });
  const publicDir = path.join(__dirname, 'public');
  const picoCss = path.join(
    path.dirname(require.resolve('@picocss/pico/package.json')),
    'css',
    'pico.min.css',
  );

  app.disable('x-powered-by');
  if (config.trustProxy) {
    app.set('trust proxy', config.trustProxy);
  }
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  app.locals.gameService = service;
  app.locals.pushService = pushService;

  app.use(helmet({
    referrerPolicy: { policy: 'same-origin' },
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  }));

  app.get('/favicon.svg', (req, res) => {
    res.sendFile(path.join(publicDir, 'favicon.svg'), { maxAge: config.isProduction ? '1d' : 0 });
  });
  app.get('/sw.js', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Service-Worker-Allowed', '/');
    res.sendFile(path.join(publicDir, 'sw.js'));
  });
  app.get('/vendor/pico/pico.min.css', (req, res) => {
    res.sendFile(picoCss, { maxAge: config.isProduction ? '1d' : 0 });
  });
  app.use('/css', express.static(path.join(publicDir, 'css'), {
    maxAge: config.isProduction ? '1h' : 0,
  }));
  app.use('/js', express.static(path.join(publicDir, 'js'), {
    maxAge: config.isProduction ? '1h' : 0,
  }));

  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const parseForm = express.urlencoded({ extended: false, limit: '32kb' });
  const parseGridForm = express.urlencoded({ extended: false, limit: '64kb' });
  app.use((req, res, next) => {
    const isGridForm = req.method === 'POST' && /^\/admin\/grid\/?$/.test(req.path);
    return (isGridForm ? parseGridForm : parseForm)(req, res, next);
  });
  app.use(express.json({ limit: '32kb' }));
  app.use(sameOriginOnly(config.baseUrl));

  app.get('/health', (req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.get('/', (req, res) => {
    res.render('home', { title: 'Bingo partagé', script: null });
  });
  app.use('/admin', createAdminRouter({ service, config }));
  app.use('/p', createParticipantRouter({ service, pushService }));

  app.use((req, res, next) => {
    next(new AppError(404, 'Page introuvable.', 'not_found'));
  });

  app.use((error, req, res, next) => {
    const isClientError = Number.isInteger(error.status) && error.status >= 400 && error.status < 500;
    const status = error instanceof AppError ? error.status : isClientError ? error.status : 500;
    const message = status < 500
      ? error.message
      : 'Une erreur interne est survenue. Réessayez plus tard.';
    const code = status >= 500
      ? 'internal_error'
      : error instanceof AppError ? error.code : 'invalid_request';

    if (status >= 500) {
      logger.error(error);
    }
    if (res.headersSent) {
      return next(error);
    }
    if (wantsJson(req)) {
      return res.status(status).json({ ok: false, error: { code, message } });
    }
    return res.status(status).render('error', {
      title: status === 404 ? 'Page introuvable' : 'Erreur',
      script: null,
      status,
      message,
    });
  });

  return app;
}

module.exports = { createApp };
