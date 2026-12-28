'use strict';

const dns = require('node:dns');
const https = require('node:https');
const ipaddr = require('ipaddr.js');

function isPublicAddress(value) {
  if (typeof value !== 'string') return false;

  try {
    const address = value.replace(/^\[|\]$/g, '');
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === 'ipv6' && parsed.isIPv4MappedAddress()) {
      parsed = parsed.toIPv4Address();
    }
    // Les ranges private, loopback, linkLocal, uniqueLocal, reserved,
    // carrierGradeNat, multicast et les mécanismes de transition sont refusés.
    return parsed.range() === 'unicast';
  } catch {
    return false;
  }
}

function blockedDestinationError() {
  const error = new Error('Destination push locale, privée ou non publique refusée.');
  error.code = 'ERR_PUSH_DESTINATION_BLOCKED';
  return error;
}

function createPublicLookup(resolver = dns.lookup) {
  return function publicLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    options = options || {};
    const all = options.all === true;
    const family = Number(options.family) || 0;

    resolver(hostname, { ...options, all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        callback(error);
        return;
      }

      const publicAddresses = (Array.isArray(addresses) ? addresses : [])
        .filter((entry) => isPublicAddress(entry.address));
      if (publicAddresses.length === 0) {
        callback(blockedDestinationError());
        return;
      }

      if (all) {
        callback(null, publicAddresses);
        return;
      }

      const selected = publicAddresses.find((entry) => (
        family === 0 || entry.family === family
      ));
      if (!selected) {
        callback(blockedDestinationError());
        return;
      }
      callback(null, selected.address, selected.family);
    });
  };
}

const publicLookup = createPublicLookup();

// Un agent neuf par envoi évite de réutiliser une connexion ouverte avant un
// changement DNS. Le hostname reste inchangé pour le SNI et la validation TLS.
function createPublicAgent(lookup = publicLookup) {
  return new https.Agent({ keepAlive: false, lookup });
}

module.exports = {
  blockedDestinationError,
  createPublicAgent,
  createPublicLookup,
  isPublicAddress,
  publicLookup,
};
