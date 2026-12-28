'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const webPush = require('web-push');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/public/js/push-notifications.js'), 'utf8');
const PUBLIC_KEY = webPush.generateVAPIDKeys().publicKey;

function keyBytes(value = PUBLIC_KEY) {
  return Uint8Array.from(Buffer.from(value, 'base64url'));
}

function jsonResponse(payload, ok = true) {
  return { ok, json: async () => payload };
}

function createBrowser({ initialEndpoint = null, initialKey = null, failPutTimes = 0 } = {}) {
  const requests = [];
  const subscriptions = [];
  let clickHandler;
  let current = null;
  let remainingFailures = failPutTimes;

  function makeSubscription(endpoint, applicationServerKey) {
    const subscription = {
      endpoint,
      options: { applicationServerKey },
      unsubscribed: false,
      toJSON: () => ({
        endpoint,
        keys: { p256dh: 'cle-publique_test', auth: 'secret_test' },
      }),
      unsubscribe: async () => {
        subscription.unsubscribed = true;
        if (current === subscription) current = null;
        return true;
      },
    };
    return subscription;
  }

  if (initialEndpoint) current = makeSubscription(initialEndpoint, initialKey || keyBytes());

  const button = {
    textContent: '',
    disabled: false,
    addEventListener: (type, handler) => {
      if (type === 'click') clickHandler = handler;
    },
  };
  const message = { textContent: '' };
  const panel = {
    hidden: true,
    dataset: { configUrl: '/config', subscriptionUrl: '/subscription' },
    querySelector: (selector) => {
      if (selector === '[data-push-toggle]') return button;
      if (selector === '[data-push-message]') return message;
      return null;
    },
  };
  const pushManager = {
    getSubscription: async () => current,
    subscribe: async (options) => {
      current = makeSubscription('https://push.test/new', options.applicationServerKey);
      subscriptions.push({ subscription: current, options });
      return current;
    },
  };
  const registration = { pushManager };
  const navigator = {
    serviceWorker: {
      register: async () => registration,
      ready: Promise.resolve(registration),
    },
  };
  const Notification = {
    permission: 'default',
    requestPermission: async () => {
      Notification.permission = 'granted';
      return 'granted';
    },
  };
  const window = {
    isSecureContext: true,
    PushManager: function PushManager() {},
    Notification,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
  };

  async function fetch(url, options = {}) {
    const method = options.method || 'GET';
    requests.push({
      url,
      method,
      body: options.body ? JSON.parse(options.body) : null,
    });
    if (url === '/config') {
      return jsonResponse({ ok: true, enabled: true, publicKey: PUBLIC_KEY });
    }
    if (method === 'PUT' && remainingFailures > 0) {
      remainingFailures -= 1;
      return jsonResponse({ ok: false, error: { message: 'Échec test' } }, false);
    }
    return jsonResponse({ ok: true });
  }

  vm.runInNewContext(SOURCE, {
    window,
    document: { querySelector: () => panel },
    navigator,
    Notification,
    fetch,
    Uint8Array,
    ArrayBuffer,
  });

  return {
    panel,
    button,
    message,
    requests,
    subscriptions,
    click: () => clickHandler(),
    getCurrent: () => current,
  };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('le bouton active puis désactive l’abonnement navigateur et serveur', async () => {
  const browser = createBrowser();
  await settle();
  assert.equal(browser.panel.hidden, false);
  assert.equal(browser.button.textContent, 'Activer les notifications');

  await browser.click();
  assert.equal(browser.subscriptions.length, 1);
  assert.equal(browser.subscriptions[0].options.userVisibleOnly, true);
  assert.deepEqual([...browser.requests.map((request) => request.method)], ['GET', 'PUT']);
  assert.equal(browser.requests[1].body.endpoint, 'https://push.test/new');
  assert.equal(browser.button.textContent, 'Désactiver les notifications');

  await browser.click();
  assert.deepEqual([...browser.requests.map((request) => request.method)], ['GET', 'PUT', 'DELETE']);
  assert.equal(browser.requests[2].body.endpoint, 'https://push.test/new');
  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.button.textContent, 'Activer les notifications');
});

test('une ancienne clé VAPID remplace proprement l’abonnement existant', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/old',
    initialKey: Uint8Array.from([1, 2, 3]),
  });
  await settle();

  assert.deepEqual([...browser.requests.map((request) => request.method)], ['GET', 'DELETE']);
  assert.equal(browser.requests[1].body.endpoint, 'https://push.test/old');
  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.button.textContent, 'Activer les notifications');

  await browser.click();
  assert.equal(browser.subscriptions.length, 1);
  assert.deepEqual([...browser.subscriptions[0].options.applicationServerKey], [...keyBytes()]);
});

test('le bouton réessaie l’initialisation après un échec serveur', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    failPutTimes: 1,
  });
  await settle();
  assert.equal(browser.button.textContent, 'Réessayer');
  assert.equal(browser.message.textContent, 'Échec test');

  await browser.click();
  assert.deepEqual([...browser.requests.map((request) => request.method)], ['GET', 'PUT', 'GET', 'PUT']);
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
  assert.equal(browser.getCurrent().endpoint, 'https://push.test/existing');
});

test('un nouvel abonnement local est retiré si son enregistrement échoue', async () => {
  const browser = createBrowser({ failPutTimes: 1 });
  await settle();
  await browser.click();

  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.subscriptions[0].subscription.unsubscribed, true);
  assert.equal(browser.message.textContent, 'Échec test');
  await browser.click();
  assert.equal(browser.getCurrent().endpoint, 'https://push.test/new');
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
});
