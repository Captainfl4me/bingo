'use strict';

const { loadConfig } = require('./config');
const { openDatabase } = require('./db');
const { createApp } = require('./app');
const { createShutdown } = require('./lifecycle');

function startServer() {
  let db;

  try {
    const config = loadConfig();
    db = openDatabase(config.dataDir);
    const app = createApp({ config, db });
    const server = app.listen(config.port, () => {
      console.log(`Bingo prêt sur le port ${config.port} (${config.nodeEnv}).`);
      if (!config.isProduction) {
        console.log(`Administration locale : ${config.baseUrl}/admin`);
      }
    });
    const shutdown = createShutdown({
      server,
      db,
      pushService: app.locals.pushService,
    });
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  } catch (error) {
    console.error(error);
    if (db) db.close();
    process.exit(1);
  }
}

if (require.main === module) startServer();

module.exports = { startServer };
