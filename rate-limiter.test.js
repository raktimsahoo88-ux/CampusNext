import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {migrateDatabase} from './database.js';
import {createRateLimiter, getTrustedClientAddress, RATE_LIMIT_BUCKET_CAPACITY} from './rate-limiter.js';
import {createCampusServer} from './server.js';

const KEY = 'test-only-rate-limit-hmac-key-which-is-long-enough';

async function databaseFor(t) {
  const database = new PGlite();
  await migrateDatabase(database);
  t.after(() => database.close());
  return database;
}

test('atomic PostgreSQL counters are shared between limiter instances', async t => {
  const database = await databaseFor(t);
  let now = 1_800_000_000_000;
  const env = {NODE_ENV: 'test', RATE_LIMIT_HMAC_KEY: KEY};
  const first = createRateLimiter(database, {env, clock: () => now});
  const second = createRateLimiter(database, {env, clock: () => now});
  const attempts = await Promise.all(Array.from({length: 20}, (_, index) =>
    (index % 2 ? first : second).check('chatbot_user', 'account-1', 7, 60_000)
  ));
  assert.equal(attempts.filter(result => result.allowed).length, 7);
  assert.equal(attempts.filter(result => !result.allowed).length, 13);
  assert.ok(attempts.filter(result => !result.allowed).every(result => result.retryAfter > 0));

  now += 60_000;
  assert.equal((await first.check('chatbot_user', 'account-1', 7, 60_000)).allowed, true);
});

test('rate-limit cleanup deletes no more than one bounded batch', async t => {
  const database = await databaseFor(t);
  const expired = new Date('2020-01-01T00:00:00.000Z');
  for (let start = 0; start < 505; start += 100) {
    const end = Math.min(start + 100, 505);
    const values = [];
    const parameters = [];
    for (let slot = start; slot < end; slot++) {
      const offset = parameters.length;
      values.push(`('write_user', $${offset + 1}, $${offset + 2}, 1, $${offset + 3})`);
      parameters.push(slot, expired, expired);
    }
    await database.query(
      `INSERT INTO api_rate_limit_buckets (policy, bucket_slot, window_start, request_count, expires_at) VALUES ${values.join(',')}`,
      parameters
    );
  }
  const limiter = createRateLimiter(database, {env: {NODE_ENV: 'test', RATE_LIMIT_HMAC_KEY: KEY}, clock: () => Date.now()});
  assert.equal(await limiter.cleanup(50_000), 500);
  assert.equal((await database.query('SELECT count(*)::integer AS count FROM api_rate_limit_buckets')).rows[0].count, 5);
  assert.equal(await limiter.cleanup(), 5);
  assert.equal((await database.query('SELECT count(*)::integer AS count FROM api_rate_limit_buckets')).rows[0].count, 0);
  assert.ok(RATE_LIMIT_BUCKET_CAPACITY < 3_000_000, 'fixed policy slots keep the maximum row count bounded');
});

test('forwarded client IP is ignored unless the immediate peer is a configured trusted proxy', () => {
  const untrusted = createRateLimiter(null, {env: {NODE_ENV: 'test'}});
  assert.equal(untrusted.clientAddress({
    socket: {remoteAddress: '198.51.100.12'},
    headers: {'x-forwarded-for': '203.0.113.45'}
  }), '198.51.100.12');

  const trusted = createRateLimiter(null, {
    env: {NODE_ENV: 'test', TRUSTED_PROXY_CIDRS: '10.20.0.0/16'}
  });
  assert.equal(trusted.clientAddress({
    socket: {remoteAddress: '10.20.1.9'},
    headers: {'x-forwarded-for': '203.0.113.99, 198.51.100.45'}
  }), '198.51.100.45');
  assert.equal(trusted.clientAddress({
    socket: {remoteAddress: '192.0.2.10'},
    headers: {'x-forwarded-for': '203.0.113.99'}
  }), '192.0.2.10');
});

test('production rate-limit storage fails closed without a valid HMAC key or database', async () => {
  assert.throws(() => createRateLimiter(null, {env: {NODE_ENV: 'production'}}), /Production rate-limit configuration is invalid/);
  assert.throws(() => createRateLimiter(null, {env: {NODE_ENV: 'production', RATE_LIMIT_HMAC_KEY: KEY}}), /Production rate-limit storage is unavailable/);
  const limiter = createRateLimiter({query: async () => { throw new Error('private database detail'); }}, {
    env: {NODE_ENV: 'production', RATE_LIMIT_HMAC_KEY: KEY}
  });
  await assert.rejects(() => limiter.check('oidc_start', 'client-ip', 10, 60_000), /Shared rate-limit storage is unavailable/);
  const malformedStore = createRateLimiter({query: async () => ({rows: []})}, {
    env: {NODE_ENV: 'production', RATE_LIMIT_HMAC_KEY: KEY}
  });
  await assert.rejects(() => malformedStore.check('oidc_start', 'client-ip', 10, 60_000), /Shared rate-limit storage is unavailable/);
});

test('invalid trusted proxy configuration is rejected instead of trusting forwarded headers', () => {
  assert.throws(() => createRateLimiter(null, {
    env: {NODE_ENV: 'test', TRUSTED_PROXY_CIDRS: 'not-an-ip/12'}
  }), /Trusted proxy configuration is invalid/);
  assert.equal(getTrustedClientAddress({socket: {remoteAddress: '203.0.113.5'}, headers: {'x-forwarded-for': '198.51.100.1'}}), '203.0.113.5');
});

test('HTTP limiter returns generic 429 and Retry-After, fails closed, and skips static assets', async t => {
  let checks = 0;
  let failStore = false;
  const limiter = {
    clientAddress: () => '198.51.100.10',
    check: async () => {
      checks++;
      if (failStore) throw new Error('private database detail');
      return {allowed: false, retryAfter: 37};
    },
    cleanup: async () => 0
  };
  const server = createCampusServer({
    authService: {authenticate: async () => null, publicStatus: () => ({})}, rateLimiter: limiter
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/index.html`)).status, 200);
  assert.equal(checks, 0);

  const limited = await fetch(`${base}/api/auth/google`);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '37');
  assert.deepEqual(await limited.json(), {error: 'Too many requests. Please try again later.', code: 'RATE_LIMITED'});

  failStore = true;
  const unavailable = await fetch(`${base}/api/auth/google`);
  assert.equal(unavailable.status, 503);
  const body = await unavailable.json();
  assert.equal(body.code, 'RATE_LIMIT_UNAVAILABLE');
  assert.equal(JSON.stringify(body).includes('private database detail'), false);
  assert.equal(checks, 2);
});
