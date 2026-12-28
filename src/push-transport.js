'use strict';

const https = require('node:https');
const { parse: parseUrl } = require('node:url');
const webPush = require('web-push');

const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;

function assertMaxResponseBytes(value) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('La limite de réponse push doit être un entier positif.');
  }
}

function responseTooLargeError(maxResponseBytes) {
  const error = new Error('La réponse du service push dépasse la limite autorisée.');
  error.code = 'ERR_PUSH_RESPONSE_TOO_LARGE';
  error.maxResponseBytes = maxResponseBytes;
  return error;
}

class WebPushTransport {
  constructor({ client = webPush, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES } = {}) {
    assertMaxResponseBytes(maxResponseBytes);
    this.client = client;
    this.maxResponseBytes = maxResponseBytes;
  }

  setVapidDetails(...args) {
    return this.client.setVapidDetails(...args);
  }

  sendNotification(subscription, payload, options = {}) {
    let details;
    let url;
    let maxResponseBytes;

    try {
      maxResponseBytes = options.maxResponseBytes ?? this.maxResponseBytes;
      assertMaxResponseBytes(maxResponseBytes);
      const requestOptions = { ...options };
      delete requestOptions.maxResponseBytes;
      // Conserver le chiffrement, les en-têtes VAPID et le parsing de web-push,
      // mais reprendre la lecture réseau pour la borner effectivement.
      details = this.client.generateRequestDetails(subscription, payload, requestOptions);
      url = parseUrl(details.endpoint);
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let request;
      let timer;
      const clearDeadline = () => {
        if (timer) clearTimeout(timer);
        timer = null;
      };
      const succeed = (value) => {
        if (settled) return;
        settled = true;
        clearDeadline();
        resolve(value);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearDeadline();
        reject(error);
      };

      if (details.timeout) {
        timer = setTimeout(() => {
          const error = new Error('Le délai maximal d’envoi push est dépassé.');
          error.code = 'ERR_PUSH_TIMEOUT';
          fail(error);
          // Contrairement à la destruction de l’agent, request.destroy annule
          // aussi une requête encore en DNS ou en négociation TLS.
          if (request) request.destroy(error);
        }, details.timeout);
      }

      try {
        request = https.request({
          hostname: url.hostname,
          port: url.port,
          path: url.path,
          method: details.method,
          headers: details.headers,
          agent: details.agent,
        }, (response) => {
          const chunks = [];
          let size = 0;

          response.on('data', (chunk) => {
            if (settled) return;
            size += chunk.length;
            if (size > maxResponseBytes) {
              const error = responseTooLargeError(maxResponseBytes);
              fail(error);
              request.destroy(error);
              return;
            }
            chunks.push(chunk);
          });

          response.on('end', () => {
            if (settled) return;
            const body = Buffer.concat(chunks, size).toString('utf8');
            if (response.statusCode < 200 || response.statusCode > 299) {
              fail(new webPush.WebPushError(
                'Received unexpected response code',
                response.statusCode,
                response.headers,
                body,
                details.endpoint,
              ));
              return;
            }
            succeed({
              statusCode: response.statusCode,
              body,
              headers: response.headers,
            });
          });

          response.on('aborted', () => {
            const error = new Error('La réponse du service push a été interrompue.');
            error.code = 'ERR_PUSH_RESPONSE_ABORTED';
            fail(error);
          });
          response.on('error', fail);
        });

        request.on('error', fail);
        if (details.body) request.write(details.body);
        request.end();
      } catch (error) {
        fail(error);
        if (request) request.destroy();
      }
    });
  }
}

function createWebPushTransport(options) {
  return new WebPushTransport(options);
}

module.exports = {
  DEFAULT_MAX_RESPONSE_BYTES,
  WebPushTransport,
  createWebPushTransport,
};
