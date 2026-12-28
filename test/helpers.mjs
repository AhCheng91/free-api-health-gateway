/**
 * Shared test helpers: config builders and a running mock upstream.
 * All keys used here are obvious placeholders; no real credential ever appears in tests.
 * @module test/helpers
 */

import { startMockUpstreams } from './mock-upstreams.mjs';

/** Placeholder keys — never real credentials. */
export const FAKE_ENV = {
  OK_KEY: 'key-test-ok-0000',
  OK2_KEY: 'key-test-ok2-0000',
  RL_KEY: 'key-test-ratelimited-0000',
  BROKEN_KEY: 'key-test-broken-0000',
  SLOW_KEY: 'key-test-slow-0000',
  AUTHFAIL_KEY: 'key-test-authfail-0000',
  BADREQ_KEY: 'key-test-badrequest-0000',
};

/**
 * Build a channel definition pointing at a mock prefix.
 * @param {string} prefix Mock upstream prefix (`ok`, `ratelimited`, ...).
 * @param {object} [overrides]
 * @returns {object} Raw channel object for `normalizeConfig`.
 */
export function mockChannel(prefix, overrides = {}) {
  const envName = {
    ok: 'OK_KEY',
    ok2: 'OK2_KEY',
    ratelimited: 'RL_KEY',
    broken: 'BROKEN_KEY',
    slow: 'SLOW_KEY',
    authfail: 'AUTHFAIL_KEY',
    badrequest: 'BADREQ_KEY',
  }[prefix];

  return {
    id: prefix,
    label: `mock ${prefix}`,
    base_url: `${overrides.baseUrl ?? 'http://127.0.0.1:1'}/${prefix}`,
    api_key_env: envName,
    models: [
      {
        id: `${prefix}-model`,
        tier: overrides.tier ?? 'general',
        context: 32768,
        tags: overrides.tags ?? ['tools', 'json'],
        rating: overrides.rating ?? 50,
      },
    ],
    ...(overrides.extra ?? {}),
  };
}

/**
 * Start the mock upstream and return it plus a URL prefixer.
 * @param {object} [options] Passed to `startMockUpstreams`.
 * @returns {Promise<{mock: object, urlFor: (prefix:string) => string}>}
 */
export async function withMock(options = {}) {
  const mock = await startMockUpstreams(options);
  return { mock, urlFor: (prefix) => `${mock.baseUrl}/${prefix}` };
}
