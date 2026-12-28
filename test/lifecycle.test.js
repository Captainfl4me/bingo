'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createShutdown } = require('../src/lifecycle');

async function flushPromises() {
  for (let index = 0; index < 4; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('SIGTERM ferme les admissions, attend HTTP et le drain avant SQLite', async () => {
  const events = [];
  let closeServer;
  let finishDrain;
  let forceExit;
  const drainPromise = new Promise((resolve) => { finishDrain = resolve; });
  const timer = { unref: () => events.push('timer.unref') };
  const shutdown = createShutdown({
    server: {
      close: (callback) => {
        events.push('server.close');
        closeServer = callback;
      },
    },
    db: { close: () => events.push('db.close') },
    pushService: {
      close: () => events.push('push.close'),
      drain: () => {
        events.push('push.drain');
        return drainPromise;
      },
    },
    logger: { log() {}, error: (error) => events.push(error) },
    exit: (code) => events.push(`exit.${code}`),
    setTimer: (callback, delay) => {
      forceExit = callback;
      events.push(`timer.${delay}`);
      return timer;
    },
    clearTimer: () => events.push('timer.clear'),
  });

  shutdown('SIGTERM');
  assert.equal(typeof forceExit, 'function');
  assert.deepEqual(events.slice(0, 4), ['push.close', 'timer.10000', 'timer.unref', 'server.close']);
  await flushPromises();
  assert.equal(events.includes('push.drain'), true);
  assert.equal(events.includes('db.close'), false);

  closeServer();
  await flushPromises();
  assert.equal(events.includes('db.close'), false);
  finishDrain();
  await flushPromises();
  assert.deepEqual(events.slice(-3), ['timer.clear', 'db.close', 'exit.0']);

  const count = events.length;
  shutdown('SIGINT');
  assert.equal(events.length, count);
});

test('la limite de dix secondes force la sortie sans fermer SQLite pendant un drain bloqué', async () => {
  const events = [];
  let forceExit;
  const shutdown = createShutdown({
    server: { close() {} },
    db: { close: () => events.push('db.close') },
    pushService: {
      close: () => events.push('push.close'),
      drain: () => new Promise(() => {}),
    },
    logger: { log() {}, error() {} },
    exit: (code) => events.push(`exit.${code}`),
    setTimer: (callback, delay) => {
      forceExit = callback;
      events.push(`timer.${delay}`);
      return { unref() {} };
    },
    clearTimer: () => events.push('timer.clear'),
  });

  shutdown('SIGTERM');
  await flushPromises();
  forceExit();
  assert.equal(events.includes('timer.10000'), true);
  assert.deepEqual(events.at(-1), 'exit.1');
  assert.equal(events.includes('db.close'), false);
});

test('une erreur de drain journalise et termine en échec sans fermer la base', async () => {
  const events = [];
  const failure = new Error('drain failed');
  const shutdown = createShutdown({
    server: { close: (callback) => callback() },
    db: { close: () => events.push('db.close') },
    pushService: {
      close() {},
      drain: () => Promise.reject(failure),
    },
    logger: { log() {}, error: (error) => events.push(error) },
    exit: (code) => events.push(`exit.${code}`),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => events.push('timer.clear'),
  });

  shutdown('SIGTERM');
  await flushPromises();
  assert.equal(events.includes(failure), true);
  assert.equal(events.at(-1), 'exit.1');
  assert.equal(events.includes('db.close'), false);
});
