import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createMigrationDatabase} from './database.js';
import {loadEnv} from './env.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const LOCK_NAMESPACE = 1128352817;
const LOCK_ID = 1;
const migrationFiles = [
  ['001_auth', 1, '001_auth.sql'],
  ['002_campus_modules', 2, '002_campus_modules.sql'],
  ['003_team_announcements', 3, '003_team_announcements.sql'],
  ['004_oidc_identities', 4, '004_oidc_identities.sql'],
  ['005_identity_linking', 5, '005_identity_linking.sql'],
  ['006_identity_audit_hardening', 6, '006_identity_audit_hardening.sql'],
  ['007_coordinator_identity_grants', 7, '007_coordinator_identity_grants.sql'],
  ['008_api_rate_limits', 8, '008_api_rate_limits.sql'],
  ['009_append_only_security_audit', 9, '009_append_only_security_audit.sql']
];

async function readManifest() {
  return Promise.all(migrationFiles.map(async ([id, version, filename]) => {
    const file = new URL(`./migrations/${filename}`, import.meta.url);
    const contents = await readFile(file);
    return {id, version, filename, contents, checksum: createHash('sha256').update(contents).digest('hex')};
  }));
}

function migrationError(message) {
  return Object.assign(new Error(message), {code: 'MIGRATION_STATE_INVALID'});
}

function validateManifest(manifest) {
  const ids = new Set();
  const versions = new Set();
  for (const migration of manifest) {
    if (!migration.id || !Number.isInteger(migration.version) || !/^[a-f\d]{64}$/i.test(migration.checksum) ||
        ids.has(migration.id) || versions.has(migration.version)) {
      throw migrationError('Migration manifest contains an invalid or duplicate entry.');
    }
    ids.add(migration.id);
    versions.add(migration.version);
  }
  const ordered = [...manifest].sort((a, b) => a.version - b.version);
  if (ordered.some((migration, index) => migration.version !== index + 1)) {
    throw migrationError('Migration manifest versions must be a stable contiguous sequence.');
  }
  return ordered;
}

async function withClient(database, callback) {
  if (typeof database.connect !== 'function') return callback(database);
  const client = await database.connect();
  try { return await callback(client); }
  finally { client.release(); }
}

async function acquireMigrationLock(client) {
  await client.query('SELECT pg_advisory_lock($1::integer, $2::integer)', [LOCK_NAMESPACE, LOCK_ID]);
  return true;
}

async function releaseMigrationLock(client) {
  const result = await client.query('SELECT pg_advisory_unlock($1::integer, $2::integer) AS released', [LOCK_NAMESPACE, LOCK_ID]);
  const value = result.rows?.[0]?.released;
  if (value === false || value === 'f') throw migrationError('Migration lock could not be released.');
}

async function upgradeLegacyLedger(client, manifest) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    await client.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS migration_id text');
    await client.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text');

    const rows = await client.query('SELECT version, migration_id, checksum FROM schema_migrations ORDER BY version');
    const byVersion = new Map(manifest.map(item => [item.version, item]));
    const seenIds = new Set();
    const sortedRows = [...rows.rows].sort((a, b) => a.version - b.version);
    for (let index = 0; index < sortedRows.length; index++) {
      const row = sortedRows[index];
      const expected = byVersion.get(Number(row.version));
      if (!expected) throw migrationError('Migration ledger contains an unknown version.');
      if (Number(row.version) !== index + 1) throw migrationError('Migration ledger has a version gap. Manual review is required.');
      if (seenIds.has(row.migration_id)) throw migrationError('Migration ledger contains duplicate migration IDs.');
      if (row.migration_id && row.migration_id !== expected.id) throw migrationError('Migration ID does not match its stable version.');
      if (row.checksum && row.checksum !== expected.checksum) throw migrationError('Applied migration checksum does not match the approved file.');
      if (Boolean(row.migration_id) !== Boolean(row.checksum)) throw migrationError('Migration ledger metadata is incomplete.');
      if (row.migration_id) seenIds.add(row.migration_id);
      else {
        await client.query('UPDATE schema_migrations SET migration_id = $2, checksum = $3 WHERE version = $1',
          [row.version, expected.id, expected.checksum]);
        seenIds.add(expected.id);
      }
    }

    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS schema_migrations_migration_id_uidx
      ON schema_migrations(migration_id)`);
    await client.query(`ALTER TABLE schema_migrations
      ALTER COLUMN migration_id SET NOT NULL,
      ALTER COLUMN checksum SET NOT NULL`);
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'schema_migrations'::regclass
          AND conname = 'schema_migrations_checksum_format_check'
      ) THEN
        ALTER TABLE schema_migrations
          ADD CONSTRAINT schema_migrations_checksum_format_check
          CHECK (checksum ~ '^[a-f0-9]{64}$');
      END IF;
    END $$`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if (error?.code === 'MIGRATION_STATE_INVALID') throw error;
    throw migrationError('Migration ledger compatibility check failed.');
  }
}

async function readLedger(client, manifest) {
  let result;
  try {
    result = await client.query('SELECT version, migration_id, checksum FROM schema_migrations ORDER BY version');
  } catch {
    throw migrationError('Migration ledger is missing or unreadable. Run the approved migration release step.');
  }

  const byVersion = new Map(manifest.map(item => [item.version, item]));
  const byId = new Map(manifest.map(item => [item.id, item]));
  const seenVersions = new Set();
  const seenIds = new Set();
  for (const row of result.rows) {
    const version = Number(row.version);
    const expected = byVersion.get(version);
    if (!expected || !byId.has(row.migration_id)) throw migrationError('Migration ledger contains an unknown migration.');
    if (seenVersions.has(version) || seenIds.has(row.migration_id)) throw migrationError('Migration ledger contains duplicate entries.');
    if (expected.id !== row.migration_id || expected.checksum !== row.checksum) {
      throw migrationError('Migration ID or checksum mismatch. Manual review is required.');
    }
    seenVersions.add(version);
    seenIds.add(row.migration_id);
  }
  return {seenVersions, seenIds};
}

async function runWithLock(database, callback) {
  const pooled = typeof database.connect === 'function';
  const client = pooled ? await database.connect() : database;
  let lockAttempted = false;
  let locked = false;
  let operationError;
  let discardClient = false;
  let lockReleaseError;
  try {
    lockAttempted = true;
    await acquireMigrationLock(client);
    locked = true;
    return await callback(client);
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    if (locked) {
      try { await releaseMigrationLock(client); }
      catch {
        discardClient = true;
        lockReleaseError = migrationError('Migration lock could not be released; the database connection was discarded.');
      }
    } else if (lockAttempted) {
      // Acquisition may have succeeded at the server even if its response was lost.
      discardClient = true;
    }
    if (pooled) client.release(discardClient);
    if (lockReleaseError && !operationError) throw lockReleaseError;
  }
}

export async function runMigrations(database, {manifest: suppliedManifest} = {}) {
  if (!database) throw new TypeError('A PostgreSQL database connection is required.');
  const manifest = validateManifest(suppliedManifest || await readManifest());
  return runWithLock(database, async client => {
    await upgradeLegacyLedger(client, manifest);
    let {seenVersions} = await readLedger(client, manifest);
    const orderedVersions = [...seenVersions].sort((a, b) => a - b);
    if (orderedVersions.some((version, index) => version !== index + 1)) {
      throw migrationError('Migration ledger has a version gap. Manual review is required.');
    }
    let appliedCount = 0;
    for (const migration of manifest) {
      if (seenVersions.has(migration.version)) continue;
      await client.query('BEGIN');
      try {
        if (typeof client.exec === 'function') await client.exec(migration.contents.toString('utf8'));
        else await client.query(migration.contents.toString('utf8'));
        await client.query(
          'INSERT INTO schema_migrations (version, migration_id, checksum) VALUES ($1, $2, $3)',
          [migration.version, migration.id, migration.checksum]
        );
        await client.query('COMMIT');
      } catch {
        await client.query('ROLLBACK');
        throw migrationError(`Migration ${migration.id} failed and was rolled back.`);
      }
      seenVersions.add(migration.version);
      appliedCount++;
    }
    return {applied: appliedCount};
  });
}

export async function verifyMigrations(database, {manifest: suppliedManifest} = {}) {
  if (!database) throw new TypeError('A PostgreSQL database connection is required.');
  const manifest = validateManifest(suppliedManifest || await readManifest());
  return withClient(database, async client => {
    const {seenIds} = await readLedger(client, manifest);
    const missing = manifest.filter(item => !seenIds.has(item.id));
    if (missing.length) throw migrationError('Required database migrations are missing. Run the approved release migration step.');
    return {verified: manifest.length};
  });
}

export async function getMigrationManifest() {
  return validateManifest(await readManifest());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await loadEnv(root);
  if (!process.env.DATABASE_MIGRATION_URL) {
    throw migrationError('DATABASE_MIGRATION_URL is required to run database migrations.');
  }
  const database = createMigrationDatabase();
  try { await runMigrations(database); }
  finally { await database.end(); }
}
