import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createDatabase, createMigrationDatabase, createProvisioningDatabase, validateDatabasePoolSize} from './database.js';
import {installGracefulShutdown, createCampusServer} from './server.js';

class FakePool extends EventEmitter {
  static lastOptions;
  constructor(options) { super(); FakePool.lastOptions = options; }
  async end() {}
}

test('pool size defaults safely and accepts only bounded positive integers', () => {
  assert.equal(validateDatabasePoolSize(undefined), 10);
  assert.equal(validateDatabasePoolSize('1'), 1);
  assert.equal(validateDatabasePoolSize('100'), 100);
  for (const value of ['0', '-1', '1.5', 'many', '101', '']) {
    if (value === '') continue;
    assert.throws(() => validateDatabasePoolSize(value), /pool size configuration is invalid/);
  }
});

test('runtime, migration and provisioning pools require distinct environment names', () => {
  assert.equal(createDatabase({}), null);
  assert.equal(createDatabase({DATABASE_URL: 'postgres://runtime.invalid/db'}, {PoolClass: FakePool}).constructor, FakePool);
  assert.equal(FakePool.lastOptions.connectionString, 'postgres://runtime.invalid/db');
  for (const NODE_ENV of ['development', 'test', 'production']) {
    assert.throws(() => createMigrationDatabase({NODE_ENV, DATABASE_URL: 'postgres://runtime.invalid/db'}, {PoolClass: FakePool}),
      /Migration database configuration is required/);
  }
  createMigrationDatabase({NODE_ENV: 'production', DATABASE_MIGRATION_URL: 'postgres://migration.invalid/db'}, {PoolClass: FakePool});
  assert.equal(FakePool.lastOptions.connectionString, 'postgres://migration.invalid/db');
  createMigrationDatabase({NODE_ENV: 'development', DATABASE_URL: 'postgres://runtime.invalid/db', DATABASE_MIGRATION_URL: 'postgres://migration.invalid/dev-db'}, {PoolClass: FakePool});
  assert.equal(FakePool.lastOptions.connectionString, 'postgres://migration.invalid/dev-db');
  assert.throws(() => createProvisioningDatabase({DATABASE_URL: 'postgres://runtime.invalid/db'}, {PoolClass: FakePool}),
    /provisioning database configuration is required/);
  createProvisioningDatabase({DATABASE_PROVISIONING_URL: 'postgres://provisioning.invalid/db'}, {PoolClass: FakePool});
  assert.equal(FakePool.lastOptions.connectionString, 'postgres://provisioning.invalid/db');
});

test('idle pool errors log only a validated SQLSTATE and never the raw provider message', () => {
  const logs = [];
  const pool = createDatabase({DATABASE_URL: 'postgres://runtime.invalid/db'}, {
    PoolClass: FakePool,
    logger: {error: (...args) => logs.push(args)}
  });
  pool.emit('error', Object.assign(new Error('private host, password and connection details'), {code: '08006'}));
  assert.equal(JSON.stringify(logs).includes('private host'), false);
  assert.deepEqual(logs, [['CampusNext PostgreSQL pool reported an idle-client error.', {code: '08006'}]]);
  assert.throws(() => validateDatabasePoolSize('1;secret'), /pool size configuration is invalid/);
});

test('uncaught database errors return generic HTTP responses', async t => {
  const server = createCampusServer({
    authService: {publicStatus: () => { throw new Error('private table and connection details'); }},
    rateLimiter: {clientAddress: () => '127.0.0.1', check: async () => ({allowed: true, retryAfter: 0}), cleanup: async () => 0}
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/status`);
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.deepEqual(body, {error: 'Request failed. Please try again.'});
  assert.equal(JSON.stringify(body).includes('private table'), false);
});

test('graceful shutdown stops HTTP before draining the database pool', async () => {
  const signals = new EventEmitter();
  const order = [];
  const server = {
    close(callback) { order.push('http-close'); callback(); },
    closeIdleConnections() { order.push('http-idle-close'); },
    closeAllConnections() { order.push('http-force-close'); }
  };
  const database = {end: async () => { order.push('pool-end'); }};
  const controller = installGracefulShutdown(server, database, {signals, graceMs: 1000});
  signals.emit('SIGTERM');
  await controller.shutdown();
  assert.deepEqual(order, ['http-idle-close', 'http-close', 'pool-end']);
  controller.dispose();
  assert.equal(signals.listenerCount('SIGTERM'), 0);
  assert.equal(signals.listenerCount('SIGINT'), 0);
});
