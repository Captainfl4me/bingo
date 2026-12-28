'use strict';

(() => {
  const panel = document.querySelector('[data-push-notifications]');
  if (!panel) return;
  if (
    !window.isSecureContext
    || !('serviceWorker' in navigator)
    || !('PushManager' in window)
    || !('Notification' in window)
  ) return;

  const button = panel.querySelector('[data-push-toggle]');
  const message = panel.querySelector('[data-push-message]');
  let registration = null;
  let subscription = null;
  let applicationServerKey = null;
  let busy = false;
  let initialized = false;

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: {
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload || !payload.ok) {
      throw new Error(payload?.error?.message || 'Le service de notifications est indisponible.');
    }
    return payload;
  }

  function decodePublicKey(value) {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const decoded = window.atob(padded);
    return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  }

  function hasCurrentKey(current) {
    const actual = current.options && current.options.applicationServerKey;
    if (!actual) return false;
    const bytes = new Uint8Array(actual);
    return bytes.length === applicationServerKey.length
      && bytes.every((value, index) => value === applicationServerKey[index]);
  }

  function setBusy(value) {
    busy = value;
    button.disabled = busy || Notification.permission === 'denied';
  }

  function render() {
    const denied = Notification.permission === 'denied';
    button.textContent = subscription
      ? 'Désactiver les notifications'
      : 'Activer les notifications';
    button.disabled = busy || denied;
    if (denied) {
      message.textContent = 'Les notifications sont bloquées dans les réglages de ce navigateur.';
    } else if (subscription) {
      message.textContent = 'Les notifications sont activées sur cet appareil.';
    } else {
      message.textContent = 'Recevez les nouveautés même lorsque cette page est fermée.';
    }
  }

  async function saveSubscription() {
    await api(panel.dataset.subscriptionUrl, {
      method: 'PUT',
      body: JSON.stringify(subscription.toJSON()),
    });
  }

  async function enable() {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return;
    let created = false;
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      created = true;
    }
    try {
      await saveSubscription();
    } catch (error) {
      if (created) {
        await subscription.unsubscribe().catch(() => {});
        subscription = null;
      }
      throw error;
    }
  }

  async function disable() {
    const current = subscription;
    await api(panel.dataset.subscriptionUrl, {
      method: 'DELETE',
      body: JSON.stringify({ endpoint: current.endpoint }),
    });
    await current.unsubscribe();
    subscription = null;
  }

  async function initialize() {
    initialized = false;
    setBusy(true);
    try {
      const config = await api(panel.dataset.configUrl);
      if (!config.enabled) {
        panel.hidden = true;
        return;
      }
      applicationServerKey = decodePublicKey(config.publicKey);
      await navigator.serviceWorker.register('/sw.js');
      registration = await navigator.serviceWorker.ready;
      panel.hidden = false;
      subscription = await registration.pushManager.getSubscription();
      if (subscription && !hasCurrentKey(subscription)) {
        await disable();
      }
      if (subscription) await saveSubscription();
      initialized = true;
      render();
    } catch (error) {
      panel.hidden = false;
      button.textContent = 'Réessayer';
      button.disabled = false;
      message.textContent = error.message || 'Les notifications ne peuvent pas être initialisées.';
    } finally {
      busy = false;
      if (registration) setBusy(false);
    }
  }

  button.addEventListener('click', async () => {
    if (busy) return;
    if (!initialized) {
      await initialize();
      return;
    }

    setBusy(true);
    try {
      if (subscription) {
        await disable();
      } else {
        await enable();
      }
      render();
    } catch (error) {
      message.textContent = error.message || 'La modification des notifications a échoué.';
    } finally {
      setBusy(false);
    }
  });

  initialize();
})();
