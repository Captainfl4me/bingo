'use strict';

const { loadConfig } = require('./config');
const { openDatabase } = require('./db');
const { createApp } = require('./app');

let db;
let server;

try {
  const config = loadConfig();
  db = openDatabase(config.dataDir);
  const app = createApp({ config, db });
  server = app.listen(config.port, () => {
    console.log(`Bingo prêt sur le port ${config.port} (${config.nodeEnv}).`);
    if (!config.isProduction) {
      console.log(`Administration locale : ${config.baseUrl}/admin/${config.adminToken}`);
    }
  });
} catch (error) {
  console.error(error);
  if (db) db.close();
  process.exit(1);
}

function shutdown(signal) {
  console.log(`${signal} reçu, arrêt du serveur…`);
  const forceExit = setTimeout(() => process.exit(1), 10000);
  forceExit.unref();
  server.close(() => {
    clearTimeout(forceExit);
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
