import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {createAuthService, validateGoogleIdentityClaims, validateMicrosoftIdentityClaims, validateProfileUpdate} from './auth.js';
import {migrateDatabase} from './database.js';
import {createCampusServer} from './server.js';

async function createDatabase() {
  const database = new PGlite();
  await migrateDatabase(database);
  return database;
}

function responseMock() {
  const headers = new Map();
  return {
    status: 0,
    body: '',
    getHeader(name) { return headers.get(name); },
    setHeader(name, value) { headers.set(name, value); },
    writeHead(status, values = {}) {
      this.status = status;
      for (const [name, value] of Object.entries(values)) headers.set(name, value);
    },
    end(value = '') { this.body = value; },
    header(name) { return headers.get(name); }
  };
}

function cookieValue(response, name) {
  const cookies = response.header('Set-Cookie');
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find(value =>
    name.endsWith('_') ? value?.startsWith(name) : value?.startsWith(`${name}=`)
  );
  assert.ok(cookie, `${name} cookie should be set`);
  return cookie.split(';', 1)[0];
}

test('auth migration is idempotent and provisions profile, session, and audit tables', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  await migrateDatabase(database);
  const result = await database.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name IN
     ('campus_users', 'user_profiles', 'campus_sessions', 'oidc_login_states', 'security_audit_events',
      'campus_user_identities', 'campus_identity_administrators', 'campus_identity_link_requests',
      'campus_identity_audit_events', 'api_rate_limit_buckets')`
  );
  assert.equal(result.rows.length, 10);
  const profileColumns = await database.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_name = 'user_profiles' AND column_name = 'onboarding_complete'`
  );
  assert.equal(profileColumns.rows.length, 1);
});

test('identity audit accepts inserts and rejects updates and deletes', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  const actorId = '00000000-0000-4000-8000-000000000901';
  await database.query(
    `INSERT INTO campus_users (id, oidc_subject, email, full_name)
     VALUES ($1, 'audit-test-subject', 'audit@campus.edu', 'Audit Test')`, [actorId]
  );
  const inserted = await database.query(
    `INSERT INTO campus_identity_audit_events
     (actor_user_id, actor_type, actor_id, target_user_id, action, provider, issuer, subject)
     VALUES ($1, 'admin', $1, $1, 'identity_unlinked', 'google', 'https://accounts.google.com', 'audit-test-subject')
     RETURNING id, actor_user_id, actor_type, actor_id`, [actorId]
  );
  assert.equal(inserted.rows.length, 1, 'normal INSERT should continue working');
  const auditId = inserted.rows[0].id;
  await assert.rejects(
    () => database.query('UPDATE campus_identity_audit_events SET action = $2 WHERE id = $1', [auditId, 'link_rejected']),
    /append-only/i
  );
  await assert.rejects(
    () => database.query('DELETE FROM campus_identity_audit_events WHERE id = $1', [auditId]),
    /append-only/i
  );
  await assert.rejects(
    () => database.query('TRUNCATE TABLE campus_identity_audit_events'),
    /append-only/i
  );
  const preserved = await database.query('SELECT action, actor_type, actor_id FROM campus_identity_audit_events WHERE id = $1', [auditId]);
  assert.deepEqual(preserved.rows, [{action: 'identity_unlinked', actor_type: 'admin', actor_id: actorId}]);
});

test('both audit tables reject mutation and prevent user deletion from changing audit rows', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  const actorId = '00000000-0000-4000-8000-000000000902';
  const targetId = '00000000-0000-4000-8000-000000000903';
  await database.query(
    `INSERT INTO campus_users (id, oidc_subject, email, full_name) VALUES
     ($1, 'security-actor', 'security-actor@campus.edu', 'Actor'),
     ($2, 'security-target', 'security-target@campus.edu', 'Target')`, [actorId, targetId]
  );
  const general = await database.query(
    `INSERT INTO security_audit_events (actor_id, action, target_type)
     VALUES ($1, 'login', 'session') RETURNING id`, [actorId]
  );
  const identity = await database.query(
    `INSERT INTO campus_identity_audit_events
     (actor_user_id, actor_type, actor_id, target_user_id, action, provider, issuer, subject)
     VALUES ($1, 'admin', $1, $2, 'link_approved', 'google', 'https://accounts.google.com', 'security-subject')
     RETURNING id`, [actorId, targetId]
  );
  const generalId = general.rows[0].id;
  const identityId = identity.rows[0].id;

  await assert.rejects(() => database.query('UPDATE security_audit_events SET action = $2 WHERE id = $1', [generalId, 'changed']));
  await assert.rejects(() => database.query('DELETE FROM security_audit_events WHERE id = $1', [generalId]));
  await assert.rejects(() => database.query('TRUNCATE security_audit_events'));
  await assert.rejects(() => database.query('UPDATE campus_identity_audit_events SET action = $2 WHERE id = $1', [identityId, 'link_rejected']));
  await assert.rejects(() => database.query('DELETE FROM campus_identity_audit_events WHERE id = $1', [identityId]));
  await assert.rejects(() => database.query('TRUNCATE campus_identity_audit_events'));

  await assert.rejects(() => database.query('DELETE FROM campus_users WHERE id = $1', [actorId]));
  await assert.rejects(() => database.query('DELETE FROM campus_users WHERE id = $1', [targetId]));
  const preserved = await database.query(
    `SELECT (SELECT count(*)::integer FROM security_audit_events WHERE id = $1) AS security_count,
            (SELECT count(*)::integer FROM campus_identity_audit_events WHERE id = $2) AS identity_count,
            (SELECT count(*)::integer FROM campus_users WHERE id = ANY($3::uuid[])) AS user_count`,
    [generalId, identityId, [actorId, targetId]]
  );
  assert.deepEqual(preserved.rows[0], {security_count: 1, identity_count: 1, user_count: 2});
  const actions = await database.query(
    `SELECT action FROM security_audit_events WHERE id = $1
     UNION ALL SELECT action FROM campus_identity_audit_events WHERE id = $2`, [generalId, identityId]
  );
  assert.deepEqual(actions.rows.map(row => row.action).sort(), ['link_approved', 'login']);
});

test('only an explicit administrator can approve or revoke grants; changes apply to the next request', async t => {
  const {database, auth} = await microsoftFixture(t);
  const target = await seedInstitutionalSession(database, {
    userId: '00000000-0000-4000-8000-000000000921', role: 'coordinator', email: 'legacy@campus.edu'
  });
  const identity = await database.query('SELECT id FROM campus_user_identities WHERE user_id = $1', [target.userId]);
  await database.query('UPDATE campus_sessions SET identity_id = $2 WHERE token_hash = $1', [target.tokenHash, identity.rows[0].id]);
  const grant = await database.query(
    `INSERT INTO campus_coordinator_grants
     (user_id, identity_id, provider, issuer, subject, status, legacy_access_preserved,
      legacy_access_expires_at, source)
     VALUES ($1, $2, 'google', 'https://accounts.google.com', $3, 'pending_review', true,
       now() + interval '10 days', 'migration') RETURNING id`,
    [target.userId, identity.rows[0].id, `google-${target.userId}`]
  );
  const adminId = '00000000-0000-4000-8000-000000000922';
  await database.query(
    `INSERT INTO campus_users (id, oidc_subject, email, full_name) VALUES ($1, 'grant-admin', 'grant-admin@campus.edu', 'Grant Admin')`, [adminId]
  );
  await database.query('INSERT INTO campus_identity_administrators (user_id) VALUES ($1)', [adminId]);

  const request = {headers: {cookie: target.cookie}};
  assert.equal((await auth.authenticate(request)).isCoordinator, true, 'migrated grant preserves access during review grace');
  await assert.rejects(() => auth.grantCoordinatorIdentity(target.userId, identity.rows[0].id),
    error => error.loginCode === 'identity_admin_required');
  await assert.rejects(() => auth.reviewCoordinatorGrant(target.userId, grant.rows[0].id, 'approve'),
    error => error.loginCode === 'identity_admin_required');
  assert.deepEqual(await auth.reviewCoordinatorGrant(adminId, grant.rows[0].id, 'approve'), {status: 'active'});
  assert.equal((await auth.authenticate(request)).isCoordinator, true);
  await assert.rejects(() => auth.revokeCoordinatorGrant(target.userId, grant.rows[0].id),
    error => error.loginCode === 'identity_admin_required');
  assert.deepEqual(await auth.revokeCoordinatorGrant(adminId, grant.rows[0].id), {status: 'revoked'});
  assert.equal((await auth.authenticate(request)).role, 'student', 'revocation takes effect on the next authenticated request');
  const audit = await database.query(
    `SELECT actor_user_id, actor_type, actor_id, action FROM campus_identity_audit_events
     WHERE action IN ('coordinator_grant_approved', 'coordinator_grant_revoked') ORDER BY id`
  );
  assert.deepEqual(audit.rows.map(row => row.action), ['coordinator_grant_approved', 'coordinator_grant_revoked']);
  assert.ok(audit.rows.every(row => row.actor_user_id === adminId && row.actor_type === 'admin' && row.actor_id === adminId));
});

test('administrator can grant a mapped stable identity without using the account email', async t => {
  const {database, auth} = await microsoftFixture(t);
  const target = await seedInstitutionalSession(database, {
    userId: '00000000-0000-4000-8000-000000000925', role: 'student', email: 'staff@campus.edu'
  });
  const identity = await database.query('SELECT id FROM campus_user_identities WHERE user_id = $1', [target.userId]);
  await database.query('UPDATE campus_sessions SET identity_id = $2 WHERE token_hash = $1', [target.tokenHash, identity.rows[0].id]);
  const adminId = '00000000-0000-4000-8000-000000000926';
  await database.query(
    `INSERT INTO campus_users (id, oidc_subject, email, full_name) VALUES ($1, 'grant-create-admin', 'grant-create@campus.edu', 'Grant Admin')`, [adminId]
  );
  await database.query('INSERT INTO campus_identity_administrators (user_id) VALUES ($1)', [adminId]);
  assert.deepEqual(await auth.grantCoordinatorIdentity(adminId, identity.rows[0].id), {status: 'active'});
  assert.equal((await auth.authenticate({headers: {cookie: target.cookie}})).isCoordinator, true);
  const row = await database.query('SELECT status, provider, issuer, subject FROM campus_coordinator_grants WHERE identity_id = $1', [identity.rows[0].id]);
  assert.deepEqual(row.rows, [{status: 'active', provider: 'google', issuer: 'https://accounts.google.com', subject: `google-${target.userId}`}]);
  const audit = await database.query("SELECT actor_user_id, actor_type, actor_id, action FROM campus_identity_audit_events WHERE action = 'coordinator_grant_approved'");
  assert.deepEqual(audit.rows, [{actor_user_id: adminId, actor_type: 'admin', actor_id: adminId, action: 'coordinator_grant_approved'}]);
});

test('legacy access expires on time, is audited as system, and pending grant stays inactive', async t => {
  const {database, auth} = await microsoftFixture(t);
  const target = await seedInstitutionalSession(database, {
    userId: '00000000-0000-4000-8000-000000000923', role: 'coordinator', email: 'expiring@campus.edu'
  });
  const identity = await database.query('SELECT id FROM campus_user_identities WHERE user_id = $1', [target.userId]);
  await database.query('UPDATE campus_sessions SET identity_id = $2 WHERE token_hash = $1', [target.tokenHash, identity.rows[0].id]);
  const grant = await database.query(
    `INSERT INTO campus_coordinator_grants
     (user_id, identity_id, provider, issuer, subject, status, legacy_access_preserved,
      legacy_access_expires_at, source)
     VALUES ($1, $2, 'google', 'https://accounts.google.com', $3, 'pending_review', true,
       now() - interval '1 second', 'migration') RETURNING id`,
    [target.userId, identity.rows[0].id, `google-${target.userId}`]
  );
  const user = await auth.authenticate({headers: {cookie: target.cookie}});
  assert.equal(user.isCoordinator, false);
  const savedGrant = await database.query('SELECT status, legacy_access_preserved FROM campus_coordinator_grants WHERE id = $1', [grant.rows[0].id]);
  assert.deepEqual(savedGrant.rows, [{status: 'pending_review', legacy_access_preserved: false}]);
  const audit = await database.query("SELECT actor_user_id, actor_type, actor_id FROM campus_identity_audit_events WHERE action = 'coordinator_legacy_access_expired'");
  assert.deepEqual(audit.rows, [{actor_user_id: null, actor_type: 'system', actor_id: null}]);
  const adminId = '00000000-0000-4000-8000-000000000924';
  await database.query(
    `INSERT INTO campus_users (id, oidc_subject, email, full_name) VALUES ($1, 'grant-reject-admin', 'reject-admin@campus.edu', 'Review Admin')`, [adminId]
  );
  await database.query('INSERT INTO campus_identity_administrators (user_id) VALUES ($1)', [adminId]);
  assert.deepEqual(await auth.reviewCoordinatorGrant(adminId, grant.rows[0].id, 'reject'), {status: 'rejected'});
  const rejection = await database.query("SELECT actor_user_id, actor_type, actor_id FROM campus_identity_audit_events WHERE action = 'coordinator_grant_rejected'");
  assert.deepEqual(rejection.rows, [{actor_user_id: adminId, actor_type: 'admin', actor_id: adminId}]);
});

test('identity audit hardening migration preserves existing audit records', async t => {
  const database = new PGlite();
  t.after(() => database.close());
  for (const version of ['001_auth', '002_campus_modules', '003_team_announcements', '004_oidc_identities', '005_identity_linking']) {
    await database.exec(await readFile(new URL(`./migrations/${version}.sql`, import.meta.url), 'utf8'));
  }
  const actorId = '00000000-0000-4000-8000-000000000902';
  await database.query(
    `INSERT INTO campus_users (id, oidc_subject, email, full_name)
     VALUES ($1, 'legacy-audit-subject', 'legacy@campus.edu', 'Legacy Audit')`, [actorId]
  );
  const previous = await database.query(
    `INSERT INTO campus_identity_audit_events
     (actor_user_id, target_user_id, action, provider, issuer, subject)
     VALUES ($1, $1, 'link_requested', 'google', 'https://accounts.google.com', 'legacy-audit-subject')
     RETURNING id`, [actorId]
  );
  await database.exec(await readFile(new URL('./migrations/006_identity_audit_hardening.sql', import.meta.url), 'utf8'));
  const retained = await database.query(
    'SELECT id, actor_user_id, actor_type, actor_id, action FROM campus_identity_audit_events WHERE id = $1', [previous.rows[0].id]
  );
  assert.deepEqual(retained.rows, [{
    id: previous.rows[0].id,
    actor_user_id: actorId,
    actor_type: 'legacy',
    actor_id: actorId,
    action: 'link_requested'
  }]);
});

test('coordinator grant migration preserves mapped legacy identities as bounded pending review', async t => {
  const database = new PGlite();
  t.after(() => database.close());
  for (const version of ['001_auth', '002_campus_modules', '003_team_announcements', '004_oidc_identities', '005_identity_linking', '006_identity_audit_hardening']) {
    await database.exec(await readFile(new URL(`./migrations/${version}.sql`, import.meta.url), 'utf8'));
  }
  const onlyGoogle = '00000000-0000-4000-8000-000000000911';
  const multipleIdentities = '00000000-0000-4000-8000-000000000912';
  const unmapped = '00000000-0000-4000-8000-000000000913';
  const student = '00000000-0000-4000-8000-000000000914';
  for (const [id, role, suffix] of [
    [onlyGoogle, 'coordinator', 'one'], [multipleIdentities, 'coordinator', 'two'],
    [unmapped, 'coordinator', 'three'], [student, 'student', 'four']
  ]) {
    await database.query(
      'INSERT INTO campus_users (id, oidc_subject, email, full_name, role) VALUES ($1, $2, $3, $4, $5)',
      [id, `legacy-${suffix}`, `${suffix}@campus.edu`, suffix, role]
    );
    await database.query('INSERT INTO user_profiles (user_id) VALUES ($1)', [id]);
  }
  const googleOne = await database.query(
    `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
     VALUES ($1, 'google', 'https://accounts.google.com', 'legacy-google-one') RETURNING id`, [onlyGoogle]
  );
  const googleTwo = await database.query(
    `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
     VALUES ($1, 'google', 'https://accounts.google.com', 'legacy-google-two') RETURNING id`, [multipleIdentities]
  );
  await database.query(
    `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
     VALUES ($1, 'microsoft', $2, 'legacy-ms-oid')`, [multipleIdentities, microsoftIssuer]
  );
  await database.query(
    `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
     VALUES ($1, 'google', 'https://accounts.google.com', 'legacy-student')`, [student]
  );
  const preservedAudit = await database.query(
    `INSERT INTO campus_identity_audit_events
     (actor_user_id, actor_type, actor_id, target_user_id, action, provider, issuer, subject)
     VALUES ($1, 'admin', $1, $1, 'link_approved', 'google', 'https://accounts.google.com', 'legacy-google-one')
     RETURNING id`, [onlyGoogle]
  );
  const legacyTokens = new Map([[onlyGoogle, 'legacy-session-one'], [multipleIdentities, 'legacy-session-two'], [unmapped, 'legacy-session-three'], [student, 'legacy-session-four']]);
  for (const [id, token] of legacyTokens) {
    await database.query(
      `INSERT INTO campus_sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, now() + interval '1 hour')`, [createHash('sha256').update(token).digest('hex'), id]
    );
  }

  await database.exec(await readFile(new URL('./migrations/007_coordinator_identity_grants.sql', import.meta.url), 'utf8'));
  const grants = await database.query(
    'SELECT user_id, identity_id, provider, tenant_id, status, legacy_access_preserved, legacy_access_expires_at FROM campus_coordinator_grants ORDER BY provider, subject'
  );
  assert.equal(grants.rows.length, 3);
  assert.ok(grants.rows.every(grant => grant.status === 'pending_review' && grant.legacy_access_preserved));
  assert.ok(grants.rows.every(grant => new Date(grant.legacy_access_expires_at).getTime() > Date.now() + 59 * 24 * 60 * 60 * 1000));
  assert.ok(grants.rows.every(grant => new Date(grant.legacy_access_expires_at).getTime() < Date.now() + 61 * 24 * 60 * 60 * 1000));
  assert.equal(grants.rows.find(grant => grant.provider === 'microsoft').tenant_id, microsoftTenant);
  const sessions = await database.query('SELECT user_id, identity_id FROM campus_sessions ORDER BY user_id');
  assert.equal(sessions.rows.find(session => session.user_id === onlyGoogle).identity_id, googleOne.rows[0].id);
  assert.equal(sessions.rows.find(session => session.user_id === multipleIdentities).identity_id, null);
  assert.equal(sessions.rows.find(session => session.user_id === unmapped).identity_id, null);
  assert.equal(sessions.rows.find(session => session.user_id === student).identity_id, null);
  const migratedAuth = createAuthService({database, env: {NODE_ENV: 'test'}});
  assert.equal((await migratedAuth.authenticate({headers: {cookie: `campusnext_session=${legacyTokens.get(onlyGoogle)}`}})).isCoordinator, true);
  assert.equal((await migratedAuth.authenticate({headers: {cookie: `campusnext_session=${legacyTokens.get(multipleIdentities)}`}})).isCoordinator, false,
    'a legacy session with multiple provider identities is not guessed');
  assert.equal((await migratedAuth.authenticate({headers: {cookie: `campusnext_session=${legacyTokens.get(unmapped)}`}})).isCoordinator, false,
    'a legacy session without a verified mapping has no coordinator authorization');
  assert.deepEqual((await database.query('SELECT user_id, issue_code FROM campus_coordinator_migration_issues')).rows,
    [{user_id: unmapped, issue_code: 'no_verified_identity'}]);
  const audit = await database.query("SELECT actor_type, actor_id, action FROM campus_identity_audit_events WHERE action = 'coordinator_grant_pending_review'");
  assert.equal(audit.rows.length, 3);
  assert.ok(audit.rows.every(event => event.actor_type === 'system' && event.actor_id === null));
  const retainedAudit = await database.query('SELECT actor_user_id, actor_type, actor_id, action FROM campus_identity_audit_events WHERE id = $1', [preservedAudit.rows[0].id]);
  assert.deepEqual(retainedAudit.rows, [{actor_user_id: onlyGoogle, actor_type: 'admin', actor_id: onlyGoogle, action: 'link_approved'}]);
});

test('profile validation bounds user-supplied values and requires preference flags', () => {
  const valid = {
    fullName: '  Sam Student ',
    course: 'Computer Science',
    interests: ['Research'],
    skills: 'JavaScript',
    availability: '4 hours',
    discoverable: false,
    shareStreak: false,
    reminders: true,
    onboardingComplete: true,
    role: 'coordinator'
  };
  assert.deepEqual(validateProfileUpdate(valid), {
    fullName: 'Sam Student',
    course: 'Computer Science',
    interests: ['Research'],
    skills: 'JavaScript',
    availability: '4 hours',
    discoverable: false,
    shareStreak: false,
    reminders: true,
    onboardingComplete: true
  });
  assert.throws(() => validateProfileUpdate({...valid, fullName: ' '.repeat(121)}), /Full name must be text/);
  assert.throws(() => validateProfileUpdate({...valid, interests: 'Research'}), /Interests must be a list/);
  assert.throws(() => validateProfileUpdate({...valid, onboardingComplete: 'true'}), /onboardingComplete must be a boolean/);
});

test('Google OIDC callback does not grant coordinator from email and binds the session to its identity', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  const env = {
    NODE_ENV: 'development',
    GOOGLE_OIDC_CLIENT_ID: 'test-client',
    GOOGLE_OIDC_CLIENT_SECRET: 'test-secret',
    GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/google/callback',
    CAMPUS_EMAIL_DOMAINS: 'campus.edu',
    CAMPUS_COORDINATOR_EMAILS: 'staff@campus.edu'
  };
  const oidcClient = {
    randomState: () => 'state-value',
    randomNonce: () => 'nonce-value',
    randomPKCECodeVerifier: () => 'verifier-value',
    calculatePKCECodeChallenge: async verifier => `challenge-${verifier}`,
    discovery: async () => ({issuer: 'google'}),
    buildAuthorizationUrl: (_config, parameters) => {
      assert.equal(parameters.code_challenge_method, 'S256');
      return new URL(`https://accounts.google.com/o/oauth2/v2/auth?state=${parameters.state}`);
    },
    authorizationCodeGrant: async (_config, callbackUrl, options) => {
      assert.equal(callbackUrl.searchParams.get('state'), 'state-value');
      assert.equal(options.expectedState, 'state-value');
      assert.equal(options.expectedNonce, 'nonce-value');
      assert.equal(options.pkceCodeVerifier, 'verifier-value');
      return {claims: () => ({
        sub: 'google-subject-1',
        email: 'staff@campus.edu',
        email_verified: true,
        hd: 'campus.edu',
        name: 'Campus Staff'
      })};
    }
  };
  const auth = createAuthService({database, env, oidcClient});
  const start = responseMock();
  await auth.beginLogin(start);
  assert.equal(start.status, 302);
  assert.match(String(start.header('Set-Cookie')), /HttpOnly; SameSite=Lax/);
  const stateCookie = cookieValue(start, 'campusnext_oidc_');
  await assert.rejects(() => auth.handleCallback({
    url: '/api/auth/google/callback?code=one-time-code&state=attacker-state',
    headers: {cookie: stateCookie}
  }, responseMock()), /could not be verified/);
  const callback = responseMock();
  await auth.handleCallback({
    url: '/api/auth/google/callback?code=one-time-code&state=state-value',
    headers: {cookie: stateCookie}
  }, callback);
  assert.equal(callback.status, 303);
  const sessionCookie = cookieValue(callback, 'campusnext_session');
  const user = await auth.authenticate({headers: {cookie: sessionCookie}});
  assert.equal(user.email, 'staff@campus.edu');
  assert.equal(user.role, 'student');
  assert.equal(user.isCoordinator, false);
  assert.equal(user.profile.onboardingComplete, false);
  const storedSession = await database.query('SELECT token_hash, identity_id FROM campus_sessions WHERE user_id = $1', [user.id]);
  assert.equal(storedSession.rows[0].token_hash.length, 64);
  assert.ok(storedSession.rows[0].identity_id);
  assert.notEqual(storedSession.rows[0].token_hash, sessionCookie.slice('campusnext_session='.length));
  const loginAudit = await database.query('SELECT action FROM security_audit_events WHERE actor_id = $1', [user.id]);
  assert.equal(loginAudit.rows[0].action, 'login');

  const updatedProfile = await auth.updateProfile(user.id, {
    ...user.profile,
    fullName: 'Staff Member',
    onboardingComplete: true
  });
  assert.equal(updatedProfile.onboardingComplete, true);
  const refreshedUser = await auth.authenticate({headers: {cookie: sessionCookie}});
  assert.equal(refreshedUser.fullName, 'Staff Member');
  assert.equal(refreshedUser.profile.onboardingComplete, true);

  const userRow = await database.query('SELECT role FROM campus_users WHERE id = $1', [user.id]);
  assert.equal(userRow.rows[0].role, 'student');
  await auth.logout({headers: {cookie: sessionCookie}}, responseMock(), refreshedUser);
  assert.equal(await auth.authenticate({headers: {cookie: sessionCookie}}), null);

  const productionAuth = createAuthService({
    database,
    env: {...env, NODE_ENV: 'production', PUBLIC_ORIGIN: 'https://campus.example', GOOGLE_OIDC_REDIRECT_URI: 'https://campus.example/api/auth/google/callback'},
    oidcClient
  });
  assert.equal(productionAuth.publicStatus().demoEnabled, false);
  const productionStart = responseMock();
  await productionAuth.beginLogin(productionStart);
  assert.match(String(productionStart.header('Set-Cookie')), /; Secure$/);
});

test('Google OIDC configuration requires the exact callback path and a matching public origin', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  const validEnv = {
    NODE_ENV: 'development',
    GOOGLE_OIDC_CLIENT_ID: 'test-client',
    GOOGLE_OIDC_CLIENT_SECRET: 'test-secret',
    GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/google/callback',
    PUBLIC_ORIGIN: 'http://127.0.0.1:4173',
    CAMPUS_EMAIL_DOMAINS: 'campus.edu'
  };

  assert.equal(createAuthService({database, env: validEnv}).publicStatus().oidcConfigured, true);
  for (const env of [
    {...validEnv, GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/google/callback'},
    {...validEnv, GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/google/callback?next=/'},
    {...validEnv, PUBLIC_ORIGIN: 'http://127.0.0.1:4174'},
    {...validEnv, PUBLIC_ORIGIN: 'http://127.0.0.1:4173/campus'},
    {...validEnv, PUBLIC_ORIGIN: 'http://user@127.0.0.1:4173'}
  ]) {
    const status = createAuthService({database, env}).publicStatus();
    assert.equal(status.oidcConfigured, false);
    assert.equal(status.configured, false);
  }

  assert.throws(() => createAuthService({
    database,
    env: {
      ...validEnv,
      NODE_ENV: 'production',
      GOOGLE_OIDC_REDIRECT_URI: 'http://campus.example/api/auth/google/callback',
      PUBLIC_ORIGIN: 'http://campus.example'
    }
  }), /Production authentication origin configuration is invalid/);
});

test('production requires a canonical HTTPS PUBLIC_ORIGIN before startup', () => {
  const base = {
    NODE_ENV: 'production',
    GOOGLE_OIDC_CLIENT_ID: 'google-client',
    GOOGLE_OIDC_CLIENT_SECRET: 'google-secret',
    GOOGLE_OIDC_REDIRECT_URI: 'https://campus.example/api/auth/google/callback',
    CAMPUS_EMAIL_DOMAINS: 'campus.edu'
  };
  assert.throws(() => createAuthService({env: base}), /Production authentication origin configuration is invalid/);
  for (const PUBLIC_ORIGIN of [
    'http://campus.example',
    'https://campus.example/login',
    'https://campus.example?next=/login',
    'https://campus.example#login'
  ]) {
    assert.throws(() => createAuthService({env: {...base, PUBLIC_ORIGIN}}), /Production authentication origin configuration is invalid/);
  }
});

test('production Google callback must match canonical origin and callback path', () => {
  const base = {
    NODE_ENV: 'production',
    GOOGLE_OIDC_CLIENT_ID: 'google-client',
    GOOGLE_OIDC_CLIENT_SECRET: 'google-secret',
    PUBLIC_ORIGIN: 'https://campus.example',
    CAMPUS_EMAIL_DOMAINS: 'campus.edu'
  };
  assert.throws(() => createAuthService({env: {
    ...base, GOOGLE_OIDC_REDIRECT_URI: 'https://other.example/api/auth/google/callback'
  }}), /Production authentication origin configuration is invalid/);
  assert.throws(() => createAuthService({env: {
    ...base, GOOGLE_OIDC_REDIRECT_URI: 'https://campus.example/not-the-callback'
  }}), /Production authentication origin configuration is invalid/);
  const status = createAuthService({env: {
    ...base, GOOGLE_OIDC_REDIRECT_URI: 'https://campus.example/api/auth/google/callback'
  }}).publicStatus();
  assert.equal(status.publicOriginConfigured, true);
  assert.equal(status.oidcConfigured, true);
});

test('production Microsoft callback must match canonical origin and callback path', () => {
  const base = {
    NODE_ENV: 'production',
    PUBLIC_ORIGIN: 'https://campus.example',
    MICROSOFT_OIDC_CLIENT_ID: 'microsoft-client',
    MICROSOFT_OIDC_CLIENT_SECRET: 'microsoft-secret',
    MICROSOFT_OIDC_TENANT_ID: '11111111-1111-4111-8111-111111111111',
    CAMPUS_EMAIL_DOMAINS: 'campus.edu'
  };
  assert.throws(() => createAuthService({env: {
    ...base, MICROSOFT_OIDC_REDIRECT_URI: 'https://other.example/api/auth/microsoft/callback'
  }}), /Production authentication origin configuration is invalid/);
  assert.throws(() => createAuthService({env: {
    ...base, MICROSOFT_OIDC_REDIRECT_URI: 'https://campus.example/not-the-callback'
  }}), /Production authentication origin configuration is invalid/);
  const status = createAuthService({env: {
    ...base, MICROSOFT_OIDC_REDIRECT_URI: 'https://campus.example/api/auth/microsoft/callback'
  }}).publicStatus();
  assert.equal(status.publicOriginConfigured, true);
  assert.equal(status.microsoftOidcConfigured, true);
});

test('development continues to allow localhost OIDC without PUBLIC_ORIGIN', () => {
  const status = createAuthService({env: {
    NODE_ENV: 'development',
    GOOGLE_OIDC_CLIENT_ID: 'google-client',
    GOOGLE_OIDC_CLIENT_SECRET: 'google-secret',
    GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/google/callback',
    CAMPUS_EMAIL_DOMAINS: 'campus.edu'
  }}).publicStatus();
  assert.equal(status.oidcConfigured, true);
  assert.equal(status.publicOriginConfigured, false);
});

test('parallel Google sign-ins keep independent state cookies and can finish in reverse order', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  let attempt = 0;
  const oidcClient = {
    randomState: () => {
      attempt++;
      return 'state-' + attempt;
    },
    randomNonce: () => 'nonce-' + attempt,
    randomPKCECodeVerifier: () => 'verifier-' + attempt,
    calculatePKCECodeChallenge: async verifier => 'challenge-' + verifier,
    discovery: async () => ({issuer: 'google'}),
    buildAuthorizationUrl: (_config, parameters) => {
      const target = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      target.searchParams.set('state', parameters.state);
      return target;
    },
    authorizationCodeGrant: async (_config, callbackUrl, options) => {
      const state = callbackUrl.searchParams.get('state');
      const suffix = state.split('-')[1];
      assert.equal(options.expectedState, state);
      assert.equal(options.expectedNonce, 'nonce-' + suffix);
      assert.equal(options.pkceCodeVerifier, 'verifier-' + suffix);
      return {claims: () => ({
        sub: 'google-subject-' + suffix,
        email: 'student' + suffix + '@campus.edu',
        email_verified: true,
        hd: 'campus.edu',
        name: 'Student ' + suffix
      })};
    }
  };
  const auth = createAuthService({
    database,
    env: {
      NODE_ENV: 'development',
      GOOGLE_OIDC_CLIENT_ID: 'test-client',
      GOOGLE_OIDC_CLIENT_SECRET: 'test-secret',
      GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/google/callback',
      CAMPUS_EMAIL_DOMAINS: 'campus.edu'
    },
    oidcClient
  });

  const firstStart = responseMock();
  const secondStart = responseMock();
  await auth.beginLogin(firstStart);
  await auth.beginLogin(secondStart);
  const firstCookie = cookieValue(firstStart, 'campusnext_oidc_');
  const secondCookie = cookieValue(secondStart, 'campusnext_oidc_');
  const firstCookieName = firstCookie.split('=', 1)[0];
  const secondCookieName = secondCookie.split('=', 1)[0];
  assert.notEqual(firstCookieName, secondCookieName);
  assert.match(String(firstStart.header('Set-Cookie')), /HttpOnly; SameSite=Lax/);
  assert.match(String(secondStart.header('Set-Cookie')), /HttpOnly; SameSite=Lax/);

  const secondCallback = responseMock();
  await auth.handleCallback({
    url: '/api/auth/google/callback?code=second&state=state-2',
    headers: {cookie: firstCookie + '; ' + secondCookie}
  }, secondCallback);
  assert.equal(secondCallback.status, 303);
  assert.match(String(secondCallback.header('Set-Cookie')), new RegExp(secondCookieName + '=.*Max-Age=0'));
  const secondSession = cookieValue(secondCallback, 'campusnext_session');
  assert.equal((await auth.authenticate({headers: {cookie: secondSession}})).email, 'student2@campus.edu');

  const firstCallback = responseMock();
  await auth.handleCallback({
    url: '/api/auth/google/callback?code=first&state=state-1',
    headers: {cookie: firstCookie}
  }, firstCallback);
  assert.equal(firstCallback.status, 303);
  const firstSession = cookieValue(firstCallback, 'campusnext_session');
  assert.equal((await auth.authenticate({headers: {cookie: firstSession}})).email, 'student1@campus.edu');
});

test('OIDC rejects unverified, external-domain, or missing hosted-domain claims', () => {
  for (const claims of [
    {sub: '1', email: 'student@campus.edu', email_verified: false, hd: 'campus.edu'},
    {sub: '2', email: 'person@example.com', email_verified: true, hd: 'example.com'},
    {sub: '3', email: 'student@campus.edu', email_verified: true},
    {sub: '4', email: 'student@notcampus.edu', email_verified: true, hd: 'notcampus.edu'},
    {sub: '5', email: 'student@campus.edu.attacker.test', email_verified: true, hd: 'campus.edu.attacker.test'},
    {sub: '', email: 'student@campus.edu', email_verified: true, hd: 'campus.edu'}
  ]) {
    assert.throws(() => validateGoogleIdentityClaims(claims, ['campus.edu']), /Use a verified Google Workspace account/);
  }
});

test('Google login failures redirect with safe codes and never expose provider details', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  const providerDetail = 'provider-internal-detail-must-not-leak';
  const authService = createAuthService({
    database,
    env: {
      NODE_ENV: 'development',
      GOOGLE_OIDC_CLIENT_ID: 'test-client',
      GOOGLE_OIDC_CLIENT_SECRET: 'test-secret',
      GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/google/callback',
      CAMPUS_EMAIL_DOMAINS: 'campus.edu'
    },
    oidcClient: {
      discovery: async () => { throw new Error(providerDetail); }
    }
  });
  const server = createCampusServer({authService});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const captured = [];
  const originalError = console.error;
  console.error = (...args) => captured.push(args);
  let response;
  try {
    response = await fetch('http://127.0.0.1:' + server.address().port + '/api/auth/google', {redirect: 'manual'});
  } finally {
    console.error = originalError;
  }

  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/?authError=google_unavailable#login');
  assert.equal((await response.text()).includes(providerDetail), false);
  assert.equal(JSON.stringify(captured).includes(providerDetail), false);
});

test('Google cancellation consumes its matching state and returns a friendly login code', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  const authService = createAuthService({
    database,
    env: {
      NODE_ENV: 'development',
      GOOGLE_OIDC_CLIENT_ID: 'test-client',
      GOOGLE_OIDC_CLIENT_SECRET: 'test-secret',
      GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/google/callback',
      CAMPUS_EMAIL_DOMAINS: 'campus.edu'
    },
    oidcClient: {
      randomState: () => 'cancel-state',
      randomNonce: () => 'cancel-nonce',
      randomPKCECodeVerifier: () => 'cancel-verifier',
      calculatePKCECodeChallenge: async () => 'cancel-challenge',
      discovery: async () => ({issuer: 'google'}),
      buildAuthorizationUrl: (_config, parameters) => {
        const target = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        target.searchParams.set('state', parameters.state);
        return target;
      }
    }
  });
  const server = createCampusServer({authService});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;

  const start = await fetch(base + '/api/auth/google', {redirect: 'manual'});
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const stateCookie = start.headers.get('set-cookie').split(';', 1)[0];
  const callbackUrl = new URL('/api/auth/google/callback', base);
  callbackUrl.searchParams.set('state', state);
  callbackUrl.searchParams.set('error', 'access_denied');
  const callback = await fetch(callbackUrl, {
    headers: {Cookie: stateCookie},
    redirect: 'manual'
  });

  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get('location'), '/?authError=google_cancelled#login');
  assert.match(callback.headers.get('set-cookie'), /Max-Age=0/);
  const consumed = await database.query('SELECT state_hash FROM oidc_login_states');
  assert.equal(consumed.rows.length, 0);
});

test('development demo auth expires sessions and never enables in production', async () => {
  let now = 1_000;
  const env = {NODE_ENV: 'development', CAMPUSNEXT_DEMO_AUTH: 'true'};
  const auth = createAuthService({env, clock: () => now});
  assert.equal(auth.publicStatus().demoEnabled, true);
  const response = responseMock();
  await auth.demoLogin({headers: {}}, response, 'coordinator');
  const sessionCookie = cookieValue(response, 'campusnext_session');
  assert.equal((await auth.authenticate({headers: {cookie: sessionCookie}})).role, 'coordinator');
  now += 8 * 60 * 60 * 1000 + 1;
  assert.equal(await auth.authenticate({headers: {cookie: sessionCookie}}), null);
  assert.equal(createAuthService({env: {NODE_ENV: 'production', CAMPUSNEXT_DEMO_AUTH: 'true', PUBLIC_ORIGIN: 'https://campus.example'}}).publicStatus().demoEnabled, false);
});

test('authenticated API requires a session and enforces coordinator/student route roles', async t => {
  const authService = createAuthService({env: {NODE_ENV: 'development', CAMPUSNEXT_DEMO_AUTH: 'true'}});
  const server = createCampusServer({authService});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const unauthenticatedMe = await fetch(`${base}/api/me`);
  assert.equal(unauthenticatedMe.status, 200);
  assert.equal((await unauthenticatedMe.json()).authenticated, false);
  assert.equal((await fetch(`${base}/api/chatbot`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({message: 'hello'})
  })).status, 401);

  const login = await fetch(`${base}/api/auth/demo`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({role: 'student'})
  });
  const sessionCookie = login.headers.get('set-cookie').split(';', 1)[0];
  const meResponse = await fetch(`${base}/api/me`, {headers: {Cookie: sessionCookie}});
  assert.equal(meResponse.status, 200);
  const {user} = await meResponse.json();
  const profileUpdate = await fetch(`${base}/api/profile`, {
    method: 'PATCH',
    headers: {Cookie: sessionCookie, 'Content-Type': 'application/json'},
    body: JSON.stringify({...user.profile, role: 'coordinator'})
  });
  assert.equal(profileUpdate.status, 200);
  const afterProfileUpdate = await fetch(`${base}/api/me`, {headers: {Cookie: sessionCookie}});
  assert.equal((await afterProfileUpdate.json()).user.role, 'student');

  const coordinatorWrite = await fetch(`${base}/api/notion/opportunities`, {
    method: 'POST',
    headers: {Cookie: sessionCookie, 'Content-Type': 'application/json'},
    body: JSON.stringify({title: 'Unauthorized'})
  });
  assert.equal(coordinatorWrite.status, 403);

  const coordinatorSubmit = await fetch(`${base}/api/events/submit`, {
    method: 'POST',
    headers: {Cookie: sessionCookie, 'Content-Type': 'application/json'},
    body: JSON.stringify({title: 'Unauthorized'})
  });
  assert.equal(coordinatorSubmit.status, 403);

  const demoCoordinatorLogin = await fetch(`${base}/api/auth/demo`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({role: 'coordinator'})
  });
  const demoCoordinatorCookie = demoCoordinatorLogin.headers.get('set-cookie').split(';', 1)[0];
  const demoCoordinatorWrite = await fetch(`${base}/api/notion/opportunities`, {
    method: 'POST',
    headers: {Cookie: demoCoordinatorCookie, 'Content-Type': 'application/json'},
    body: JSON.stringify({title: 'Demo cannot publish to the institutional workspace'})
  });
  assert.equal(demoCoordinatorWrite.status, 403);
  const demoGrantAttempt = await fetch(`${base}/api/auth/coordinator-grants`, {
    method: 'POST',
    headers: {Cookie: demoCoordinatorCookie, 'Content-Type': 'application/json'},
    body: JSON.stringify({identityId: '00000000-0000-4000-8000-000000000001'})
  });
  assert.equal(demoGrantAttempt.status, 403);

  const logout = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: {Cookie: sessionCookie, 'Content-Type': 'application/json'},
    body: '{}'
  });
  assert.equal(logout.status, 200);
  const signedOutMe = await fetch(`${base}/api/me`, {headers: {Cookie: sessionCookie}});
  assert.equal((await signedOutMe.json()).authenticated, false);
});

const microsoftTenant = '11111111-1111-4111-8111-111111111111';
const microsoftIssuer = `https://login.microsoftonline.com/${microsoftTenant}/v2.0`;

async function microsoftFixture(t, grant = async () => ({claims: () => ({
  iss: microsoftIssuer,
  aud: 'microsoft-client',
  exp: Math.floor(Date.now() / 1000) + 300,
  sub: 'pairwise-subject',
  tid: microsoftTenant,
  oid: 'microsoft-object-id',
  email: 'staff@campus.edu',
  xms_edov: true,
  name: 'Staff Member'
})})) {
  const database = await createDatabase();
  t.after(() => database.close());
  const env = {
    NODE_ENV: 'development',
    MICROSOFT_OIDC_CLIENT_ID: 'microsoft-client',
    MICROSOFT_OIDC_CLIENT_SECRET: 'test-secret',
    MICROSOFT_OIDC_TENANT_ID: microsoftTenant,
    MICROSOFT_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/microsoft/callback',
    PUBLIC_ORIGIN: 'http://127.0.0.1:4173',
    CAMPUS_EMAIL_DOMAINS: 'campus.edu',
    CAMPUS_COORDINATOR_EMAILS: 'staff@campus.edu'
  };
  let stateAttempt = 0;
  const oidcClient = {
    randomState: () => `microsoft-test-state-${++stateAttempt}`,
    randomNonce: () => `microsoft-test-nonce-${stateAttempt}`,
    randomPKCECodeVerifier: () => `microsoft-test-verifier-${stateAttempt}`,
    calculatePKCECodeChallenge: async verifier => `challenge-${verifier}`,
    discovery: async issuer => {
      assert.equal(issuer.href, microsoftIssuer);
      return {issuer: issuer.href};
    },
    buildAuthorizationUrl: (_config, parameters) => {
      assert.equal(parameters.code_challenge_method, 'S256');
      assert.equal(parameters.nonce, `microsoft-test-nonce-${stateAttempt}`);
      const url = new URL('https://login.microsoftonline.com/authorize');
      url.searchParams.set('state', parameters.state);
      return url;
    },
    authorizationCodeGrant: async (config, callbackUrl, options) => {
      const attempt = options.expectedState.split('-').at(-1);
      assert.equal(config.issuer, microsoftIssuer);
      assert.equal(callbackUrl.searchParams.get('state'), options.expectedState);
      assert.equal(options.expectedNonce, `microsoft-test-nonce-${attempt}`);
      assert.equal(options.pkceCodeVerifier, `microsoft-test-verifier-${attempt}`);
      return grant(config, callbackUrl, options);
    }
  };
  const auth = createAuthService({database, env, oidcClient});
  const startResponse = responseMock();
  await auth.beginMicrosoftLogin(startResponse);
  const stateCookie = cookieValue(startResponse, 'campusnext_oidc_microsoft_');
  const callbackRequest = (state = 'microsoft-test-state-1', query = 'code=mock-code') => ({
    url: `/api/auth/microsoft/callback?${query}&state=${encodeURIComponent(state)}`,
    headers: {cookie: stateCookie}
  });
  return {database, env, oidcClient, auth, startResponse, stateCookie, callbackRequest};
}

async function seedInstitutionalSession(database, {userId = '00000000-0000-4000-8000-000000000301', role = 'student', email = 'owner@campus.edu'} = {}) {
  const token = `session-${userId}`;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  await database.query(
    'INSERT INTO campus_users (id, oidc_subject, email, full_name, role) VALUES ($1, $2, $3, $4, $5)',
    [userId, `google-${userId}`, email, 'Campus User', role]
  );
  await database.query(
    `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
     VALUES ($1, 'google', 'https://accounts.google.com', $2)`, [userId, `google-${userId}`]
  );
  await database.query('INSERT INTO user_profiles (user_id) VALUES ($1)', [userId]);
  await database.query(
    `INSERT INTO campus_sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + interval '1 hour')`, [tokenHash, userId]
  );
  return {userId, token, tokenHash, cookie: `campusnext_session=${token}`};
}

async function startMicrosoftLink(auth, session) {
  const response = responseMock();
  await auth.beginMicrosoftIdentityLink({url: '/api/auth/identity-links/microsoft/start', headers: {cookie: session.cookie}}, response, {id: session.userId});
  const state = new URL(response.header('Location')).searchParams.get('state');
  return {
    response,
    state,
    callbackRequest: {
      url: `/api/auth/microsoft/callback?code=mock-code&state=${encodeURIComponent(state)}`,
      headers: {cookie: `${session.cookie}; ${cookieValue(response, 'campusnext_oidc_microsoft_')}`}
    }
  };
}

test('Microsoft configuration is tenant scoped and independent from Google', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  const status = createAuthService({database, env: {
    NODE_ENV: 'development',
    GOOGLE_OIDC_CLIENT_ID: 'google-client',
    GOOGLE_OIDC_CLIENT_SECRET: 'google-secret',
    GOOGLE_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/google/callback',
    MICROSOFT_OIDC_CLIENT_ID: 'microsoft-client',
    MICROSOFT_OIDC_CLIENT_SECRET: 'microsoft-secret',
    MICROSOFT_OIDC_TENANT_ID: microsoftTenant,
    MICROSOFT_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/microsoft/callback',
    PUBLIC_ORIGIN: 'http://127.0.0.1:4173',
    CAMPUS_EMAIL_DOMAINS: 'campus.edu'
  }}).publicStatus();
  assert.equal(status.configured, true);
  assert.equal(status.microsoftConfigured, true);
  assert.equal(createAuthService({database, env: {
    NODE_ENV: 'development', MICROSOFT_OIDC_CLIENT_ID: 'id', MICROSOFT_OIDC_CLIENT_SECRET: 'secret',
    MICROSOFT_OIDC_TENANT_ID: 'common',
    MICROSOFT_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/microsoft/callback',
    PUBLIC_ORIGIN: 'http://127.0.0.1:4173', CAMPUS_EMAIL_DOMAINS: 'campus.edu'
  }}).publicStatus().microsoftConfigured, false);
});

test('identity-link request binds target, initiating session, provider identity, creation and expiry without linking immediately', async t => {
  const {database, auth} = await microsoftFixture(t);
  const session = await seedInstitutionalSession(database);
  const link = await startMicrosoftLink(auth, session);
  const stateHash = createHash('sha256').update(link.state).digest('hex');
  const stateRow = await database.query('SELECT provider, flow_type, link_user_id, initiating_session_hash FROM oidc_login_states WHERE state_hash = $1', [stateHash]);
  assert.equal(stateRow.rows[0].provider, 'microsoft');
  assert.equal(stateRow.rows[0].flow_type, 'link');
  assert.equal(stateRow.rows[0].link_user_id, session.userId);
  assert.equal(stateRow.rows[0].initiating_session_hash, session.tokenHash);
  assert.notEqual(stateRow.rows[0].initiating_session_hash, session.token);
  const response = responseMock();
  await auth.handleMicrosoftCallback(link.callbackRequest, response);
  assert.equal((await database.query('SELECT state_hash FROM oidc_login_states WHERE state_hash = $1', [stateHash])).rows.length, 0, 'state is single-use after callback');
  assert.equal(response.header('Location'), '/?identityLink=pending#profile');
  const request = await database.query('SELECT * FROM campus_identity_link_requests');
  assert.equal(request.rows.length, 1);
  assert.equal(request.rows[0].target_user_id, session.userId);
  assert.equal(request.rows[0].initiating_session_hash, session.tokenHash);
  assert.equal(request.rows[0].provider, 'microsoft');
  assert.equal(request.rows[0].issuer, microsoftIssuer);
  assert.equal(request.rows[0].subject, 'microsoft-object-id');
  assert.equal(request.rows[0].asserted_email, 'staff@campus.edu');
  assert.ok(new Date(request.rows[0].expires_at) > new Date(request.rows[0].created_at));
  assert.equal((await database.query('SELECT id FROM campus_user_identities WHERE provider = \'microsoft\'')).rows.length, 0);
  assert.equal((await database.query('SELECT action FROM campus_identity_audit_events')).rows[0].action, 'link_requested');
});

test('coordinator role alone cannot review identity links; explicit administrator approval is atomic and audited', async t => {
  const {database, auth, stateCookie} = await microsoftFixture(t);
  const target = await seedInstitutionalSession(database, {userId: '00000000-0000-4000-8000-000000000311'});
  const {callbackRequest} = await startMicrosoftLink(auth, target, stateCookie);
  await auth.handleMicrosoftCallback(callbackRequest, responseMock());
  const request = (await database.query('SELECT id FROM campus_identity_link_requests')).rows[0];
  const coordinatorId = '00000000-0000-4000-8000-000000000312';
  const adminId = '00000000-0000-4000-8000-000000000313';
  await database.query("INSERT INTO campus_users (id, oidc_subject, email, full_name, role) VALUES ($1, 'coord-subject', 'coord@campus.edu', 'Coordinator', 'coordinator')", [coordinatorId]);
  await database.query("INSERT INTO campus_users (id, oidc_subject, email, full_name, role) VALUES ($1, 'admin-subject', 'admin@campus.edu', 'Identity Admin', 'student')", [adminId]);
  await database.query('INSERT INTO campus_identity_administrators (user_id, authorized_by) VALUES ($1, $1)', [adminId]);
  assert.equal((await auth.identityLinkStatus(coordinatorId)).isAdministrator, false);
  assert.equal((await auth.identityLinkStatus(adminId)).isAdministrator, true);
  await assert.rejects(() => auth.reviewIdentityLink(coordinatorId, request.id, 'approve'), error => error.loginCode === 'identity_admin_required');
  assert.equal((await database.query("SELECT id FROM campus_user_identities WHERE provider = 'microsoft'")).rows.length, 0);
  assert.deepEqual(await auth.reviewIdentityLink(adminId, request.id, 'approve'), {status: 'approved'});
  const mapping = await database.query('SELECT user_id, provider, issuer, subject FROM campus_user_identities WHERE provider = \'microsoft\'');
  assert.deepEqual(mapping.rows, [{user_id: target.userId, provider: 'microsoft', issuer: microsoftIssuer, subject: 'microsoft-object-id'}]);
  const audit = await database.query('SELECT actor_user_id, actor_type, actor_id, target_user_id, action FROM campus_identity_audit_events ORDER BY id');
  assert.deepEqual(audit.rows.map(row => row.action), ['link_requested', 'link_approved']);
  assert.equal(audit.rows[1].actor_user_id, adminId);
  assert.equal(audit.rows[1].actor_type, 'admin');
  assert.equal(audit.rows[1].actor_id, adminId);
});

test('identity linking requires a recent database-backed institutional session', async t => {
  const {database, auth} = await microsoftFixture(t);
  const session = await seedInstitutionalSession(database, {userId: '00000000-0000-4000-8000-000000000315'});
  await database.query("UPDATE campus_sessions SET created_at = now() - interval '10 minutes' WHERE token_hash = $1", [session.tokenHash]);
  const response = responseMock();
  await assert.rejects(
    () => auth.beginMicrosoftIdentityLink({headers: {cookie: session.cookie}}, response, {id: session.userId}),
    error => error.loginCode === 'identity_link_recent_auth_required'
  );
  assert.equal((await database.query('SELECT state_hash FROM oidc_login_states WHERE flow_type = \'link\'')).rows.length, 0);
});

test('link callback rejects a changed initiating session without creating a pending request', async t => {
  const {database, auth} = await microsoftFixture(t);
  const session = await seedInstitutionalSession(database, {userId: '00000000-0000-4000-8000-000000000316'});
  const {callbackRequest} = await startMicrosoftLink(auth, session);
  callbackRequest.headers.cookie = `campusnext_session=another-session; ${callbackRequest.headers.cookie.split('; ').slice(1).join('; ')}`;
  await assert.rejects(() => auth.handleMicrosoftCallback(callbackRequest, responseMock()), error => error.loginCode === 'identity_link_session_invalid');
  assert.equal((await database.query('SELECT id FROM campus_identity_link_requests')).rows.length, 0);
});

test('logout invalidates pending identity links and an expired or revoked session cannot be approved', async t => {
  const {database, auth, stateCookie} = await microsoftFixture(t);
  const session = await seedInstitutionalSession(database, {userId: '00000000-0000-4000-8000-000000000321'});
  const {callbackRequest} = await startMicrosoftLink(auth, session, stateCookie);
  await auth.handleMicrosoftCallback(callbackRequest, responseMock());
  const request = (await database.query('SELECT id FROM campus_identity_link_requests')).rows[0];
  await auth.logout({headers: {cookie: session.cookie}}, responseMock(), {id: session.userId});
  const row = await database.query('SELECT status FROM campus_identity_link_requests WHERE id = $1', [request.id]);
  assert.equal(row.rows[0].status, 'invalidated');
  const invalidation = await database.query("SELECT actor_user_id, actor_type, actor_id FROM campus_identity_audit_events WHERE action = 'link_invalidated'");
  assert.equal(invalidation.rows.length, 1);
  assert.equal(invalidation.rows[0].actor_type, 'system');
  assert.equal(invalidation.rows[0].actor_id, null);
  assert.equal(invalidation.rows[0].actor_user_id, null);
  const adminId = '00000000-0000-4000-8000-000000000322';
  await database.query("INSERT INTO campus_users (id, oidc_subject, email, full_name) VALUES ($1, 'admin-for-session-test', 'admin2@campus.edu', 'Admin')", [adminId]);
  await database.query('INSERT INTO campus_identity_administrators (user_id) VALUES ($1)', [adminId]);
  await assert.rejects(() => auth.reviewIdentityLink(adminId, request.id, 'approve'), error => error.loginCode === 'identity_link_not_pending');
});

test('administrator approval expires requests whose initiating session has timed out', async t => {
  const {database, auth} = await microsoftFixture(t);
  const session = await seedInstitutionalSession(database, {userId: '00000000-0000-4000-8000-000000000325'});
  const {callbackRequest} = await startMicrosoftLink(auth, session);
  await auth.handleMicrosoftCallback(callbackRequest, responseMock());
  const request = (await database.query('SELECT id FROM campus_identity_link_requests')).rows[0];
  const adminId = '00000000-0000-4000-8000-000000000326';
  await database.query("INSERT INTO campus_users (id, oidc_subject, email, full_name) VALUES ($1, 'admin-for-expiry-test', 'admin-expiry@campus.edu', 'Admin')", [adminId]);
  await database.query('INSERT INTO campus_identity_administrators (user_id) VALUES ($1)', [adminId]);
  await database.query("UPDATE campus_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [session.tokenHash]);
  assert.deepEqual(await auth.reviewIdentityLink(adminId, request.id, 'approve'), {status: 'invalidated'});
  assert.equal((await database.query('SELECT status FROM campus_identity_link_requests WHERE id = $1', [request.id])).rows[0].status, 'invalidated');
  const audit = await database.query("SELECT action, actor_user_id, actor_type, actor_id FROM campus_identity_audit_events WHERE action = 'link_invalidated'");
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].actor_type, 'system');
  assert.equal(audit.rows[0].actor_id, null);
  assert.equal(audit.rows[0].actor_user_id, null);
  assert.equal((await database.query("SELECT id FROM campus_user_identities WHERE provider = 'microsoft'")).rows.length, 0);
});

test('explicit administrator rejection is audited and cannot create a provider identity mapping', async t => {
  const {database, auth} = await microsoftFixture(t);
  const target = await seedInstitutionalSession(database, {userId: '00000000-0000-4000-8000-000000000327'});
  const {callbackRequest} = await startMicrosoftLink(auth, target);
  await auth.handleMicrosoftCallback(callbackRequest, responseMock());
  const request = (await database.query('SELECT id FROM campus_identity_link_requests')).rows[0];
  const adminId = '00000000-0000-4000-8000-000000000328';
  await database.query("INSERT INTO campus_users (id, oidc_subject, email, full_name) VALUES ($1, 'admin-for-reject-test', 'admin-reject@campus.edu', 'Admin')", [adminId]);
  await database.query('INSERT INTO campus_identity_administrators (user_id) VALUES ($1)', [adminId]);
  assert.deepEqual(await auth.reviewIdentityLink(adminId, request.id, 'reject'), {status: 'rejected'});
  assert.equal((await database.query("SELECT id FROM campus_user_identities WHERE issuer = $1 AND subject = 'microsoft-object-id'", [microsoftIssuer])).rows.length, 0);
  const audit = await database.query("SELECT actor_user_id, actor_type, actor_id, action FROM campus_identity_audit_events WHERE action = 'link_rejected'");
  assert.deepEqual(audit.rows, [{actor_user_id: adminId, actor_type: 'admin', actor_id: adminId, action: 'link_rejected'}]);
});

test('approval rejects a duplicate provider mapping and administrator unlink preserves the last configured login', async t => {
  const {database, auth, stateCookie} = await microsoftFixture(t);
  const target = await seedInstitutionalSession(database, {userId: '00000000-0000-4000-8000-000000000331'});
  const {callbackRequest} = await startMicrosoftLink(auth, target, stateCookie);
  await auth.handleMicrosoftCallback(callbackRequest, responseMock());
  const request = (await database.query('SELECT * FROM campus_identity_link_requests')).rows[0];
  const adminId = '00000000-0000-4000-8000-000000000332';
  await database.query("INSERT INTO campus_users (id, oidc_subject, email, full_name) VALUES ($1, 'admin-for-race-test', 'admin3@campus.edu', 'Admin')", [adminId]);
  await database.query('INSERT INTO campus_identity_administrators (user_id) VALUES ($1)', [adminId]);
  await database.query(
    `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
     VALUES ($1, 'microsoft', $2, $3)`, [target.userId, request.issuer, request.subject]
  );
  assert.deepEqual(await auth.reviewIdentityLink(adminId, request.id, 'approve'), {status: 'identity_already_linked'});
  const identities = await database.query('SELECT id, provider FROM campus_user_identities WHERE user_id = $1', [target.userId]);
  assert.equal(identities.rows.length, 2);
  const googleIdentity = identities.rows.find(row => row.provider === 'google');
  const microsoftIdentity = identities.rows.find(row => row.provider === 'microsoft');
  assert.deepEqual(await auth.unlinkIdentity(adminId, googleIdentity.id), {status: 'unlinked'});
  await assert.rejects(() => auth.unlinkIdentity(adminId, microsoftIdentity.id), error => error.loginCode === 'identity_last_login_method');
  const unlinkAudit = await database.query("SELECT actor_user_id, actor_type, actor_id FROM campus_identity_audit_events WHERE action = 'identity_unlinked'");
  assert.deepEqual(unlinkAudit.rows, [{actor_user_id: adminId, actor_type: 'admin', actor_id: adminId}]);
});

test('mapped Microsoft OIDC callback verifies PKCE and uses a tenant/object-ID coordinator grant', async t => {
  const {database, auth, startResponse, stateCookie, callbackRequest} = await microsoftFixture(t, async () => ({claims: () => ({
    iss: microsoftIssuer, aud: 'microsoft-client', exp: Math.floor(Date.now() / 1000) + 300,
    sub: 'microsoft-pairwise-subject', tid: microsoftTenant, oid: 'microsoft-object-id',
    email: 'different@campus.edu', xms_edov: true, name: 'Staff Member'
  })}));
  await database.query(
    `INSERT INTO campus_users (id, oidc_subject, email, full_name, role)
     VALUES ('00000000-0000-4000-8000-000000000101', 'legacy-ms-subject', 'staff@campus.edu', 'Staff Member', 'student')`
  );
  const identity = await database.query(
    `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
     VALUES ('00000000-0000-4000-8000-000000000101', 'microsoft', $1, 'microsoft-object-id') RETURNING id`, [microsoftIssuer]
  );
  await database.query(
    `INSERT INTO campus_coordinator_grants
     (user_id, identity_id, provider, issuer, tenant_id, subject, status, source)
     VALUES ('00000000-0000-4000-8000-000000000101', $1, 'microsoft', $2, $3, 'microsoft-object-id', 'active', 'administrator')`,
    [identity.rows[0].id, microsoftIssuer, microsoftTenant]
  );
  await database.query("INSERT INTO user_profiles (user_id) VALUES ('00000000-0000-4000-8000-000000000101')");
  assert.equal(new URL(startResponse.header('Location')).searchParams.get('state'), 'microsoft-test-state-1');
  assert.match(stateCookie, /^campusnext_oidc_microsoft_/);
  const response = responseMock();
  await auth.handleMicrosoftCallback(callbackRequest(), response);
  assert.equal(response.status, 303);
  assert.equal(response.header('Location'), '/');
  const users = await database.query('SELECT id, email, role, oidc_subject FROM campus_users');
  assert.equal(users.rows.length, 1);
  assert.equal(users.rows[0].email, 'different@campus.edu');
  assert.equal(users.rows[0].role, 'student', 'the mutable campus_users.role column is not promoted');
  assert.equal(users.rows[0].id, '00000000-0000-4000-8000-000000000101');
  const identities = await database.query('SELECT provider, issuer, subject FROM campus_user_identities');
  assert.deepEqual(identities.rows, [{provider: 'microsoft', issuer: microsoftIssuer, subject: 'microsoft-object-id'}]);
  const session = response.header('Set-Cookie').find(value => value.startsWith('campusnext_session='));
  assert.ok(session);
  const loggedIn = await auth.authenticate({headers: {cookie: session.split(';', 1)[0]}});
  assert.equal(loggedIn.role, 'coordinator');
});

test('Microsoft callback rejects invalid state and does not accept another provider state', async t => {
  const {auth, callbackRequest} = await microsoftFixture(t);
  await assert.rejects(() => auth.handleMicrosoftCallback(callbackRequest('other-state'), responseMock()), error => error.loginCode === 'microsoft_state_invalid');
  await assert.rejects(() => auth.handleCallback(callbackRequest(), responseMock()), error => error.loginCode === 'google_state_invalid');
});

for (const [label, mutate] of [
  ['invalid issuer', claims => ({...claims, iss: 'https://attacker.invalid/tenant/v2.0'})],
  ['wrong audience', claims => ({...claims, aud: 'other-application'})]
]) {
  test(`Microsoft OIDC callback rejects ${label}`, async t => {
    const {auth, callbackRequest} = await microsoftFixture(t, async () => ({claims: () => mutate({
      iss: microsoftIssuer, aud: 'microsoft-client', exp: Math.floor(Date.now() / 1000) + 300,
      sub: 'pairwise-subject', tid: microsoftTenant, oid: 'object-id',
      email: 'student@campus.edu', xms_edov: true
    })}));
    await assert.rejects(() => auth.handleMicrosoftCallback(callbackRequest(), responseMock()), error => error.loginCode === 'microsoft_identity_invalid');
  });
}

test('Microsoft callback rejects unapproved or unverified college email claims', async t => {
  const {auth, callbackRequest} = await microsoftFixture(t, async () => ({claims: () => ({
    iss: microsoftIssuer, aud: 'microsoft-client', exp: Math.floor(Date.now() / 1000) + 300,
    sub: 'pairwise-subject', tid: microsoftTenant, oid: 'object-id',
    email: 'student@outside.edu', xms_edov: true
  })}));
  await assert.rejects(() => auth.handleMicrosoftCallback(callbackRequest(), responseMock()), error => error.loginCode === 'microsoft_domain_rejected');
});

test('Microsoft callback requires Microsoft to attest that the email domain is verified', async t => {
  const {auth, callbackRequest} = await microsoftFixture(t, async () => ({claims: () => ({
    iss: microsoftIssuer, aud: 'microsoft-client', exp: Math.floor(Date.now() / 1000) + 300,
    sub: 'pairwise-subject', tid: microsoftTenant, oid: 'object-id',
    email: 'student@campus.edu', xms_edov: false
  })}));
  await assert.rejects(() => auth.handleMicrosoftCallback(callbackRequest(), responseMock()), error => error.loginCode === 'microsoft_domain_rejected');
});

test('Microsoft callback failure creates neither a user nor a session', async t => {
  const {database, auth, callbackRequest} = await microsoftFixture(t, async () => { throw new Error('private provider response'); });
  await assert.rejects(() => auth.handleMicrosoftCallback(callbackRequest(), responseMock()), /private provider response/);
  assert.equal((await database.query('SELECT id FROM campus_users')).rows.length, 0);
  assert.equal((await database.query('SELECT token_hash FROM campus_sessions')).rows.length, 0);
});

test('Microsoft HTTP routes return safe errors and never reveal provider details', async t => {
  const database = await createDatabase();
  t.after(() => database.close());
  const providerDetail = 'microsoft-private-error-detail';
  const authService = createAuthService({database, env: {
    NODE_ENV: 'development',
    MICROSOFT_OIDC_CLIENT_ID: 'microsoft-client',
    MICROSOFT_OIDC_CLIENT_SECRET: 'test-secret',
    MICROSOFT_OIDC_TENANT_ID: microsoftTenant,
    MICROSOFT_OIDC_REDIRECT_URI: 'http://127.0.0.1:4173/api/auth/microsoft/callback',
    PUBLIC_ORIGIN: 'http://127.0.0.1:4173', CAMPUS_EMAIL_DOMAINS: 'campus.edu'
  }, oidcClient: {discovery: async () => { throw new Error(providerDetail); }}});
  const server = createCampusServer({authService});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const captured = [];
  const originalError = console.error;
  console.error = (...args) => captured.push(args);
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/microsoft`, {redirect: 'manual'});
  } finally { console.error = originalError; }
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/?authError=microsoft_unavailable#login');
  assert.equal((await response.text()).includes(providerDetail), false);
  assert.equal(JSON.stringify(captured).includes(providerDetail), false);
});

test('unmapped Microsoft sign-in never creates an account, even when its email differs from an existing Google user', async t => {
  const {database, auth, callbackRequest} = await microsoftFixture(t, async () => ({claims: () => ({
    iss: microsoftIssuer, aud: 'microsoft-client', exp: Math.floor(Date.now() / 1000) + 300,
    sub: 'pairwise-subject', tid: microsoftTenant, oid: 'microsoft-object-id',
    email: 'different-address@campus.edu', xms_edov: true
  })}));
  await database.query("INSERT INTO campus_users (id, oidc_subject, email, full_name, role) VALUES ('00000000-0000-4000-8000-000000000201', 'google-subject', 'google-address@campus.edu', 'Existing User', 'student')");
  await assert.rejects(() => auth.handleMicrosoftCallback(callbackRequest(), responseMock()), error => error.loginCode === 'microsoft_link_required');
  assert.equal((await database.query('SELECT id FROM campus_users')).rows.length, 1);
  assert.equal((await database.query('SELECT token_hash FROM campus_sessions')).rows.length, 0);
});
