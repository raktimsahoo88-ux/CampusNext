import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {getMigrationManifest, runMigrations, verifyMigrations} from './migration-runner.js';

async function makeDatabase(t) {
  const database = new PGlite();
  t.after(() => database.close());
  return database;
}

test('stable migration IDs preserve the numeric 001–008 ledger and add checksums', async t => {
  const database = await makeDatabase(t);
  const legacy = await getMigrationManifest();
  for (const migration of legacy.slice(0, 8)) {
    await database.exec(migration.contents.toString('utf8'));
  }
  await database.exec(`CREATE TABLE schema_migrations (
    version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  for (let version = 1; version <= 8; version++) {
    await database.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
  }

  const result = await runMigrations(database);
  assert.deepEqual(result, {applied: 1});
  assert.deepEqual(await verifyMigrations(database), {verified: 9});
  const rows = await database.query('SELECT version, migration_id, checksum FROM schema_migrations ORDER BY version');
  assert.equal(rows.rows.length, 9);
  for (let version = 1; version <= 8; version++) {
    assert.equal(rows.rows[version - 1].version, version);
    assert.equal(rows.rows[version - 1].migration_id, legacy[version - 1].id);
    assert.equal(rows.rows[version - 1].checksum, legacy[version - 1].checksum);
  }
  assert.equal(rows.rows[8].version, 9);
  assert.equal(rows.rows[8].migration_id, '009_append_only_security_audit');
});

test('migration runner holds advisory lock, ledger operations and SQL on one checked-out client', async t => {
  const database = await makeDatabase(t);
  const statements = [];
  const client = {
    query: async (sql, values) => {
      statements.push({client: 'checked-out', sql: String(sql).trim().slice(0, 80)});
      return database.query(sql, values);
    },
    exec: async sql => {
      statements.push({client: 'checked-out', sql: 'migration SQL'});
      return database.exec(sql);
    },
    release() { statements.push({client: 'checked-out', sql: 'release client'}); }
  };
  const pool = {connect: async () => client};
  await runMigrations(pool);
  const lock = statements.findIndex(item => item.sql.startsWith('SELECT pg_advisory_lock'));
  const unlock = statements.findIndex(item => item.sql.startsWith('SELECT pg_advisory_unlock'));
  const release = statements.findIndex(item => item.sql === 'release client');
  assert.ok(lock >= 0 && unlock > lock && release > unlock);
  assert.ok(statements.every(item => item.client === 'checked-out'));
});

test('failed advisory unlock discards the checked-out client rather than returning a possibly locked session', async t => {
  const database = await makeDatabase(t);
  let discarded = false;
  const client = {
    query: (sql, values) => {
      if (String(sql).includes('pg_advisory_unlock')) throw new Error('test unlock failure');
      return database.query(sql, values);
    },
    exec: sql => database.exec(sql),
    release: destroy => { discarded = destroy === true; }
  };
  await assert.rejects(() => runMigrations({connect: async () => client}), /Migration lock could not be released/);
  assert.equal(discarded, true);
});

test('verification is read-only and fails safely when migrations are missing', async t => {
  const database = await makeDatabase(t);
  await database.exec(`CREATE TABLE schema_migrations (
    version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  await assert.rejects(() => verifyMigrations(database), /Migration ledger is missing or unreadable/);
  const columns = await database.query(`SELECT column_name FROM information_schema.columns
    WHERE table_name = 'schema_migrations' ORDER BY ordinal_position`);
  assert.deepEqual(columns.rows.map(row => row.column_name), ['version', 'applied_at']);
});

test('verification rejects unknown IDs, duplicate IDs and checksum mismatches', async t => {
  const database = await makeDatabase(t);
  await runMigrations(database);
  await database.query("UPDATE schema_migrations SET checksum = repeat('0', 64) WHERE version = 9");
  await assert.rejects(() => verifyMigrations(database), /checksum mismatch/);

  const manifest = await getMigrationManifest();
  await database.query('UPDATE schema_migrations SET checksum = $1 WHERE version = 9', [manifest[8].checksum]);
  await database.query("UPDATE schema_migrations SET migration_id = '009_unknown' WHERE version = 9");
  await assert.rejects(() => verifyMigrations(database), /unknown migration/);

  await database.query("UPDATE schema_migrations SET migration_id = '009_append_only_security_audit' WHERE version = 9");
  await database.query('DROP INDEX schema_migrations_migration_id_uidx');
  await database.query("UPDATE schema_migrations SET migration_id = '008_api_rate_limits' WHERE version = 9");
  await assert.rejects(() => verifyMigrations(database), /duplicate entries/);
});

test('failed migration rolls back its SQL and ledger row, then a corrected retry succeeds', async t => {
  const database = await makeDatabase(t);
  const entry = sql => ({
    id: '001_test_fixture', version: 1, filename: 'test-fixture.sql',
    contents: Buffer.from(sql), checksum: createHash('sha256').update(sql).digest('hex')
  });
  await assert.rejects(() => runMigrations(database, {manifest: [entry('CREATE TABLE retry_fixture (')] }), /failed and was rolled back/);
  assert.equal((await database.query('SELECT to_regclass(\'retry_fixture\') AS table_name')).rows[0].table_name, null);
  assert.equal((await database.query('SELECT count(*)::integer AS count FROM schema_migrations')).rows[0].count, 0);

  await runMigrations(database, {manifest: [entry('CREATE TABLE retry_fixture (id integer PRIMARY KEY)')]});
  assert.equal((await database.query("SELECT to_regclass('retry_fixture') AS table_name")).rows[0].table_name, 'retry_fixture');
  assert.deepEqual(await verifyMigrations(database, {manifest: [entry('CREATE TABLE retry_fixture (id integer PRIMARY KEY)')]}), {verified: 1});
});

test('manifest checksum is calculated from migration file bytes', async () => {
  const manifest = await getMigrationManifest();
  const bytes = await readFile(new URL('./migrations/001_auth.sql', import.meta.url));
  assert.equal(manifest[0].checksum, createHash('sha256').update(bytes).digest('hex'));
});
