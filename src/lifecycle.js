'use strict';

function createShutdown({
  server,
  db,
  pushService,
  logger = console,
  exit = process.exit,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  timeoutMs = 10000,
}) {
  let shuttingDown = false;

  return function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log(`${signal} reçu, arrêt du serveur…`);
    pushService.close();

    const forceExit = setTimer(() => exit(1), timeoutMs);
    if (forceExit && typeof forceExit.unref === 'function') forceExit.unref();

    const serverClosed = new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    const drained = Promise.resolve().then(() => pushService.drain());

    Promise.all([serverClosed, drained]).then(() => {
      clearTimer(forceExit);
      try {
        db.close();
        exit(0);
      } catch (error) {
        logger.error(error);
        exit(1);
      }
    }, (error) => {
      clearTimer(forceExit);
      logger.error(error);
      exit(1);
    });
  };
}

module.exports = { createShutdown };
