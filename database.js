import pg from 'pg';

const DEFAULT_POOL_SIZE = 10;
const MAX_POOL_SIZE = 100;

export function validateDatabasePoolSize(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_POOL_SIZE;
  if (!/^[0-9]+$/.test(String(value))) throw new Error('Database pool size configuration is invalid.');
  const size = Number(value);
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_POOL_SIZE) {
    throw new Error('Database pool size configuration is invalid.');
  }
  return size;
}

function createPool(connectionString, env, {PoolClass = pg.Pool, logger = console} = {}) {
  const pool = new PoolClass({
    connectionString,
    max: validateDatabasePoolSize(env.DATABASE_POOL_SIZE),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });
  pool.on?.('error', error => {
    const code = typeof error?.code === 'string' && /^[A-Z0-9]{5}$/.test(error.code) ? error.code : undefined;
    logger.error('CampusNext PostgreSQL pool reported an idle-client error.', code ? {code} : {});
  });
  return pool;
}

export function createDatabase(env = process.env, options = {}) {
  if (!env.DATABASE_URL) return null;
  return createPool(env.DATABASE_URL, env, options);
}

export function createMigrationDatabase(env = process.env, options = {}) {
  const connectionString = env.DATABASE_MIGRATION_URL;
  if (!connectionString) throw new Error('Migration database configuration is required.');
  return createPool(connectionString, env, options);
}

export function createProvisioningDatabase(env = process.env, options = {}) {
  if (!env.DATABASE_PROVISIONING_URL) throw new Error('Administrator provisioning database configuration is required.');
  return createPool(env.DATABASE_PROVISIONING_URL, env, options);
}

export {runMigrations as migrateDatabase, verifyMigrations} from './migration-runner.js';
