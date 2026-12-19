import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import * as oidc from 'openid-client';

const SESSION_COOKIE = 'campusnext_session';
const OIDC_COOKIE_PREFIX = 'campusnext_oidc_';
const OIDC_CALLBACK_PATHS = {google: '/api/auth/google/callback', microsoft: '/api/auth/microsoft/callback'};
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_STATE_TTL_MS = 5 * 60 * 1000;
const GOOGLE_ISSUER = 'https://accounts.google.com';
const MICROSOFT_AUTHORITY = 'https://login.microsoftonline.com';
const authError = (message, status = 503, loginCode = 'google_unavailable') => Object.assign(new Error(message), {status, loginCode});
const digest = value => createHash('sha256').update(value).digest('hex');
const oidcCookieName = (provider, state) => `${OIDC_COOKIE_PREFIX}${provider}_${digest(state).slice(0, 24)}`;
const readCookie = (request, name) => {
  const pair = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`));
  try { return pair ? decodeURIComponent(pair.slice(name.length + 1)) : ''; }
  catch { return ''; }
};

function cookie(name, value, maxAge, secure, path = '/') {
  return `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function appendCookie(response, value) {
  const current = response.getHeader?.('Set-Cookie');
  response.setHeader('Set-Cookie', current ? [...(Array.isArray(current) ? current : [current]), value] : value);
}

function sameValue(left, right) {
  const a = Buffer.from(left || '');
  const b = Buffer.from(right || '');
  return a.length === b.length && timingSafeEqual(a, b);
}

function allowedDomains(env) {
  return (env.CAMPUS_EMAIL_DOMAINS || '').split(',').map(domain => domain.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
}

function profileFromRow(row) {
  return {
    fullName: row.full_name,
    name: row.full_name.trim().split(/\s+/)[0] || 'Student',
    course: row.course,
    interests: row.interests,
    skills: row.skills,
    availability: row.availability,
    discoverable: row.discoverable,
    shareStreak: row.share_streak,
    reminders: row.reminders,
    onboardingComplete: row.onboarding_complete
  };
}

function userFromRow(row) {
  const isCoordinator = row.is_coordinator === true;
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    role: isCoordinator ? 'coordinator' : 'student',
    isCoordinator,
    profile: profileFromRow(row)
  };
}

export function validateProfileUpdate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw authError('Profile must be an object.', 400);
  const text = (value, label, max) => {
    if (typeof value !== 'string' || value.length > max) throw authError(`${label} must be text up to ${max} characters.`, 400);
    return value.trim();
  };
  const fullName = text(input.fullName, 'Full name', 120);
  if (!fullName) throw authError('Full name is required.', 400);
  const course = text(input.course ?? '', 'Course', 160);
  const skills = text(input.skills ?? '', 'Skills', 1000);
  const availability = text(input.availability ?? '', 'Availability', 120);
  if (!Array.isArray(input.interests) || input.interests.length > 20) throw authError('Interests must be a list of up to 20 items.', 400);
  const interests = input.interests.map(item => text(item, 'Interest', 60)).filter(Boolean);
  for (const key of ['discoverable', 'shareStreak', 'reminders']) {
    if (typeof input[key] !== 'boolean') throw authError(`${key} must be a boolean.`, 400);
  }
  if (typeof input.onboardingComplete !== 'boolean') throw authError('onboardingComplete must be a boolean.', 400);
  return {fullName, course, skills, availability, interests, discoverable: input.discoverable, shareStreak: input.shareStreak, reminders: input.reminders, onboardingComplete: input.onboardingComplete};
}

export function validateGoogleIdentityClaims(claims, domains) {
  const subject = claims?.sub;
  const email = String(claims?.email || '').trim().toLowerCase();
  const emailDomain = email.split('@').pop();
  const hostedDomain = String(claims?.hd || '').trim().toLowerCase();
  if (typeof subject !== 'string' || !subject || !email.includes('@') || !/^[^\s@]+@[^\s@]+$/.test(email) ||
      claims.email_verified !== true || !domains.includes(emailDomain) || !domains.includes(hostedDomain)) {
    throw authError('Use a verified Google Workspace account from your campus domain.', 403, 'google_domain_rejected');
  }
  return {subject, email, fullName: String(claims.name || email).slice(0, 120), issuer: GOOGLE_ISSUER};
}

export function validateMicrosoftIdentityClaims(claims, tenantId, domains, clientId, now = Date.now()) {
  const tenant = String(claims?.tid || '').toLowerCase();
  const objectId = String(claims?.oid || '');
  const issuer = `${MICROSOFT_AUTHORITY}/${tenantId}/v2.0`;
  const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
  const audienceValid = audiences.includes(clientId) &&
    (audiences.length === 1 || claims?.azp === clientId);
  if (claims?.iss !== issuer || tenant !== tenantId.toLowerCase() || !objectId || !claims?.sub ||
      !audienceValid || !Number.isFinite(claims?.exp) || claims.exp <= Math.floor(now / 1000)) {
    throw authError('Microsoft could not verify this sign-in. Please start again.', 401, 'microsoft_identity_invalid');
  }
  const email = String(claims?.email || '').trim().toLowerCase();
  const emailDomain = email.split('@').pop();
  if (!email.includes('@') ||
      !/^[^\s@]+@[^\s@]+$/.test(email) || claims.xms_edov !== true || !domains.includes(emailDomain)) {
    throw authError('Use a verified Microsoft college account from an approved campus domain.', 403, 'microsoft_domain_rejected');
  }
  return {subject: objectId, email, fullName: String(claims.name || email).slice(0, 120), tenantId: tenant, issuer};
}

export function createAuthService({database, env = process.env, oidcClient = oidc, clock = () => Date.now()} = {}) {
  let googleConfigPromise;
  let microsoftConfigPromise;
  const demoSessions = new Map();
  const secureCookies = env.NODE_ENV === 'production';
  const googleRedirectUri = String(env.GOOGLE_OIDC_REDIRECT_URI || '').trim();
  const microsoftRedirectUri = String(env.MICROSOFT_OIDC_REDIRECT_URI || '').trim();
  const microsoftTenantId = String(env.MICROSOFT_OIDC_TENANT_ID || '').trim().toLowerCase();
  const publicOriginValue = String(env.PUBLIC_ORIGIN || '').trim();
  const domains = allowedDomains(env);
  let parsedPublicOrigin = null;
  let validPublicOrigin = env.NODE_ENV !== 'production' && !publicOriginValue;
  if (publicOriginValue) {
    try {
      parsedPublicOrigin = new URL(publicOriginValue);
      validPublicOrigin = ['http:', 'https:'].includes(parsedPublicOrigin.protocol) &&
        parsedPublicOrigin.pathname === '/' && !parsedPublicOrigin.search && !parsedPublicOrigin.hash &&
        !parsedPublicOrigin.username && !parsedPublicOrigin.password &&
        (env.NODE_ENV !== 'production' || parsedPublicOrigin.protocol === 'https:');
    } catch {}
  }
  function validRedirect(uri, callbackPath) {
    if (!validPublicOrigin) return false;
    try {
      const parsed = new URL(uri);
      return ['http:', 'https:'].includes(parsed.protocol) && parsed.pathname === callbackPath &&
        !parsed.search && !parsed.hash && !parsed.username && !parsed.password &&
        (!parsedPublicOrigin || parsed.origin === parsedPublicOrigin.origin) &&
        (env.NODE_ENV === 'production'
          ? parsed.protocol === 'https:'
          : parsed.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname));
    } catch { return false; }
  }
  const validGoogleRedirectUri = validRedirect(googleRedirectUri, OIDC_CALLBACK_PATHS.google);
  const validMicrosoftRedirectUri = validRedirect(microsoftRedirectUri, OIDC_CALLBACK_PATHS.microsoft);
  if (env.NODE_ENV === 'production' && (!validPublicOrigin ||
      (googleRedirectUri && !validGoogleRedirectUri) ||
      (microsoftRedirectUri && !validMicrosoftRedirectUri))) {
    throw new Error('Production authentication origin configuration is invalid.');
  }
  /*
   * Microsoft tenant is deliberately explicit and tenant-scoped. Do not accept
   * common/organizations, which would make issuer and campus boundaries ambiguous.
   */
  const validMicrosoftTenant = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(microsoftTenantId);
  const googleRedirectUriConfigured = validGoogleRedirectUri;
  const microsoftRedirectUriConfigured = validMicrosoftRedirectUri;
  const oidcConfigured = Boolean(env.GOOGLE_OIDC_CLIENT_ID && env.GOOGLE_OIDC_CLIENT_SECRET && validGoogleRedirectUri && domains.length);
  const microsoftOidcConfigured = Boolean(env.MICROSOFT_OIDC_CLIENT_ID && env.MICROSOFT_OIDC_CLIENT_SECRET && validMicrosoftTenant && validMicrosoftRedirectUri && domains.length);
  const demoEnabled = env.NODE_ENV !== 'production' && env.CAMPUSNEXT_DEMO_AUTH === 'true';
  const ready = Boolean(database && oidcConfigured);
  const microsoftReady = Boolean(database && microsoftOidcConfigured);

  const providerSettings = provider => provider === 'microsoft'
    ? {
        ready: microsoftReady,
        configured: microsoftOidcConfigured,
        issuer: `${MICROSOFT_AUTHORITY}/${microsoftTenantId}/v2.0`,
        clientId: env.MICROSOFT_OIDC_CLIENT_ID,
        clientSecret: env.MICROSOFT_OIDC_CLIENT_SECRET,
        redirectUri: microsoftRedirectUri,
        notConfigured: 'microsoft_not_configured',
        unavailable: 'microsoft_unavailable',
        label: 'Microsoft'
      }
    : {
        ready,
        configured: oidcConfigured,
        issuer: GOOGLE_ISSUER,
        clientId: env.GOOGLE_OIDC_CLIENT_ID,
        clientSecret: env.GOOGLE_OIDC_CLIENT_SECRET,
        redirectUri: googleRedirectUri,
        notConfigured: 'google_not_configured',
        unavailable: 'google_unavailable',
        label: 'Google'
      };

  function getProviderConfig(provider) {
    const settings = providerSettings(provider);
    if (!settings.ready) throw authError(`${settings.label} sign-in is not configured for this campus.`, 503, settings.notConfigured);
    const promiseKey = provider === 'microsoft' ? 'microsoftConfigPromise' : 'googleConfigPromise';
    if (!({googleConfigPromise, microsoftConfigPromise}[promiseKey])) {
      const promise = oidcClient.discovery(new URL(settings.issuer), settings.clientId, settings.clientSecret).catch(error => {
        if (provider === 'microsoft') microsoftConfigPromise = null;
        else googleConfigPromise = null;
        console.error(`${settings.label} OIDC discovery failed.`, {
          name: typeof error?.name === 'string' ? error.name.slice(0, 60) : 'Error',
          ...(Number.isInteger(error?.status ?? error?.statusCode) ? {status: error.status ?? error.statusCode} : {})
        });
        throw authError(`${settings.label} sign-in is unavailable. Please try again later.`, 503, settings.unavailable);
      });
      if (provider === 'microsoft') microsoftConfigPromise = promise;
      else googleConfigPromise = promise;
    }
    return provider === 'microsoft' ? microsoftConfigPromise : googleConfigPromise;
  }

  function publicStatus() {
    return {
      provider: 'Google Workspace',
      configured: ready,
      databaseConfigured: Boolean(database),
      oidcConfigured,
      redirectUriConfigured: googleRedirectUriConfigured,
      publicOriginConfigured: Boolean(publicOriginValue) && validPublicOrigin,
      allowedDomainsConfigured: domains.length > 0,
      microsoftConfigured: microsoftReady,
      microsoftOidcConfigured,
      microsoftTenantConfigured: validMicrosoftTenant,
      microsoftRedirectUriConfigured,
      demoEnabled
    };
  }

  async function beginProviderLogin(response, provider, linkBinding = null) {
    const settings = providerSettings(provider);
    if (!settings.ready) throw authError(`${settings.label} sign-in is not configured for this campus.`, 503, settings.notConfigured);
    const config = await getProviderConfig(provider);
    const state = oidcClient.randomState();
    const nonce = oidcClient.randomNonce();
    const codeVerifier = oidcClient.randomPKCECodeVerifier();
    const codeChallenge = await oidcClient.calculatePKCECodeChallenge(codeVerifier);
    await database.query('DELETE FROM oidc_login_states WHERE expires_at <= now()');
    await database.query(
      `INSERT INTO oidc_login_states
       (state_hash, nonce, code_verifier, expires_at, provider, flow_type, link_user_id, initiating_session_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [digest(state), nonce, codeVerifier, new Date(clock() + LOGIN_STATE_TTL_MS), provider,
        linkBinding ? 'link' : 'login', linkBinding?.userId || null, linkBinding?.sessionHash || null]
    );
    const target = oidcClient.buildAuthorizationUrl(config, {
      redirect_uri: settings.redirectUri,
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256'
    });
    appendCookie(response, cookie(oidcCookieName(provider, state), state, LOGIN_STATE_TTL_MS / 1000, secureCookies, '/api/auth'));
    response.writeHead(302, {
      Location: target.href,
      'Cache-Control': 'no-store'
    });
    response.end();
  }

  async function consumeLoginState(state, provider) {
    const result = await database.query(
      `DELETE FROM oidc_login_states WHERE state_hash = $1 AND provider = $2 AND expires_at > now()
       RETURNING nonce, code_verifier, flow_type, link_user_id, initiating_session_hash`,
      [digest(state), provider]
    );
    return result.rows[0] || null;
  }

  async function getRecentInstitutionalSession(request, userId) {
    const token = readCookie(request, SESSION_COOKIE);
    if (!token || !database) throw authError('Sign in to your institutional account before requesting an identity link.', 401, 'identity_link_auth_required');
    const tokenHash = digest(token);
    const result = await database.query(
      `SELECT s.token_hash, s.user_id, s.created_at, s.expires_at, u.active
       FROM campus_sessions s JOIN campus_users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.user_id = $2 AND s.expires_at > $3 AND u.active = true`,
      [tokenHash, userId, new Date(clock())]
    );
    const session = result.rows[0];
    if (!session || new Date(session.created_at).getTime() < clock() - 5 * 60 * 1000) {
      throw authError('Sign out and sign in again before requesting an identity link.', 401, 'identity_link_recent_auth_required');
    }
    return session;
  }

  async function beginIdentityLink(request, response, user, provider) {
    if (!user || user.id.startsWith?.('demo-')) throw authError('A recently authenticated institutional account is required to link identities.', 401, 'identity_link_auth_required');
    const session = await getRecentInstitutionalSession(request, user.id);
    await beginProviderLogin(response, provider, {userId: user.id, sessionHash: session.token_hash});
  }

  async function requireIdentityAdministrator(client, adminUserId) {
    const result = await client.query(
      `SELECT a.user_id FROM campus_identity_administrators a
       JOIN campus_users u ON u.id = a.user_id
       WHERE a.user_id = $1 AND a.active = true AND u.active = true
       FOR UPDATE OF a, u`,
      [adminUserId]
    );
    if (!result.rows.length) throw authError('Identity management requires explicit administrator authorization.', 403, 'identity_admin_required');
  }

  async function writeIdentityAudit(client, {actorType, actorId = null, targetUserId, requestId = null, action, provider, issuer, subject}) {
    await client.query(
      `INSERT INTO campus_identity_audit_events
       (actor_user_id, actor_type, actor_id, target_user_id, request_id, action, provider, issuer, subject)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [actorType === 'system' ? null : actorId, actorType, actorId, targetUserId, requestId, action, provider, issuer, subject]
    );
  }

  async function invalidateStaleIdentityLinks(client, now = new Date(clock()), targetUserId = null) {
    const result = await client.query(
      `UPDATE campus_identity_link_requests r
       SET status = CASE WHEN r.expires_at <= $1 THEN 'expired' ELSE 'invalidated' END,
           decided_at = $1
       WHERE r.status = 'pending'
         AND ($2::uuid IS NULL OR r.target_user_id = $2)
         AND (r.expires_at <= $1 OR NOT EXISTS (
           SELECT 1 FROM campus_sessions s JOIN campus_users u ON u.id = s.user_id
           WHERE s.token_hash = r.initiating_session_hash AND s.user_id = r.target_user_id
             AND s.expires_at > $1 AND u.active = true
         ))
       RETURNING id, target_user_id, provider, issuer, subject, status`,
      [now, targetUserId]
    );
    for (const item of result.rows) {
      await writeIdentityAudit(client, {
        actorType: 'system',
        actorId: null,
        targetUserId: item.target_user_id,
        requestId: item.id,
        action: item.status === 'expired' ? 'link_expired' : 'link_invalidated',
        provider: item.provider,
        issuer: item.issuer,
        subject: item.subject
      });
    }
  }

  async function transaction(callback) {
    if (!database) throw authError('Authentication storage is unavailable.');
    const client = typeof database.connect === 'function' ? await database.connect() : database;
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      if (client !== database) client.release();
    }
  }

  async function recordExpiredCoordinatorAccess() {
    if (!database) return;
    const now = new Date(clock());
    const due = await database.query(
      `SELECT 1 FROM campus_coordinator_grants
       WHERE status = 'pending_review' AND legacy_access_preserved = true
         AND legacy_access_expires_at <= $1 LIMIT 1`, [now]
    );
    if (!due.rows.length) return;
    await transaction(async client => {
      const expired = await client.query(
        `UPDATE campus_coordinator_grants
         SET legacy_access_preserved = false
         WHERE status = 'pending_review' AND legacy_access_preserved = true
           AND legacy_access_expires_at <= $1
         RETURNING user_id, provider, issuer, subject`, [now]
      );
      for (const grant of expired.rows) {
        await writeIdentityAudit(client, {actorType: 'system', targetUserId: grant.user_id,
          action: 'coordinator_legacy_access_expired', provider: grant.provider,
          issuer: grant.issuer, subject: grant.subject});
      }
    });
  }

  async function issueSession(client, user, identityId) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(clock() + SESSION_TTL_MS);
    await client.query('INSERT INTO user_profiles (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
    await client.query('INSERT INTO campus_sessions (token_hash, user_id, identity_id, expires_at) VALUES ($1, $2, $3, $4)', [digest(token), user.id, identityId, expiresAt]);
    await client.query('INSERT INTO security_audit_events (actor_id, action, target_type) VALUES ($1, $2, $3)', [user.id, 'login', 'session']);
    return {userId: user.id, token};
  }

  async function saveGoogleIdentity(claims) {
    const {subject, email, fullName, issuer} = validateGoogleIdentityClaims(claims, domains);
    return transaction(async client => {
      let result = await client.query(
        `SELECT i.id AS identity_id, u.id, u.active FROM campus_user_identities i
         JOIN campus_users u ON u.id = i.user_id
         WHERE i.issuer = $1 AND i.subject = $2 FOR UPDATE OF i, u`,
        [issuer, subject]
      );
      if (!result.rows.length) {
        const userResult = await client.query(
        `INSERT INTO campus_users (id, oidc_subject, email, full_name, role)
         VALUES ($1, $2, $3, $4, 'student')
         ON CONFLICT (oidc_subject) DO UPDATE
         SET email = EXCLUDED.email, updated_at = now()
         RETURNING id, active`,
          [randomUUID(), subject, email, fullName]
        );
        let identity = await client.query(
          `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
           VALUES ($1, 'google', $2, $3) ON CONFLICT (issuer, subject) DO NOTHING RETURNING id`,
          [userResult.rows[0].id, issuer, subject]
        );
        if (!identity.rows.length) {
          identity = await client.query(
            `SELECT i.id, i.user_id, u.active FROM campus_user_identities i
             JOIN campus_users u ON u.id = i.user_id WHERE i.issuer = $1 AND i.subject = $2 FOR UPDATE OF i, u`,
            [issuer, subject]
          );
        }
        result = {rows: [{id: identity.rows[0].user_id ?? userResult.rows[0].id, active: identity.rows[0].active ?? userResult.rows[0].active, identity_id: identity.rows[0].id}]};
      } else {
        await client.query('UPDATE campus_users SET email = $2, updated_at = now() WHERE id = $1', [result.rows[0].id, email]);
      }
      const user = result.rows[0];
      if (!user.active) throw authError('This campus account is disabled. Contact the campus administrator.', 403, 'google_account_disabled');
      return issueSession(client, user, user.identity_id);
    });
  }

  async function saveMicrosoftIdentity(claims) {
    const {subject, email, issuer} = validateMicrosoftIdentityClaims(claims, microsoftTenantId, domains, env.MICROSOFT_OIDC_CLIENT_ID, clock());
    return transaction(async client => {
      let result = await client.query(
        `SELECT i.id AS identity_id, u.id, u.active FROM campus_user_identities i
         JOIN campus_users u ON u.id = i.user_id
         WHERE i.issuer = $1 AND i.subject = $2 FOR UPDATE OF i, u`,
        [issuer, subject]
      );
      if (result.rows.length) {
        const existing = result.rows[0];
        if (!existing.active) throw authError('This campus account is disabled. Contact the campus administrator.', 403, 'microsoft_account_disabled');
        await client.query('UPDATE campus_users SET email = $2, updated_at = now() WHERE id = $1', [existing.id, email]);
        return issueSession(client, existing, existing.identity_id);
      }

      // New Microsoft identities are linked only through the separately verified,
      // administrator-approved flow. Email is never used to discover an account.
      throw authError('This Microsoft identity is not linked to a CampusNext account. Request administrator-approved account linking.', 403, 'microsoft_link_required');
    });
  }

  async function createIdentityLinkRequest(provider, loginState, claims) {
    const identity = provider === 'microsoft'
      ? validateMicrosoftIdentityClaims(claims, microsoftTenantId, domains, env.MICROSOFT_OIDC_CLIENT_ID, clock())
      : validateGoogleIdentityClaims(claims, domains);
    const issuer = provider === 'microsoft'
      ? `${MICROSOFT_AUTHORITY}/${microsoftTenantId}/v2.0`
      : GOOGLE_ISSUER;
    return transaction(async client => {
      const sessionResult = await client.query(
        `SELECT s.token_hash, s.user_id, s.created_at, s.expires_at, u.active
         FROM campus_sessions s JOIN campus_users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.user_id = $2 AND s.expires_at > $3 AND u.active = true
         FOR UPDATE OF s, u`,
        [loginState.initiating_session_hash, loginState.link_user_id, new Date(clock())]
      );
      const session = sessionResult.rows[0];
      if (!session || new Date(session.created_at).getTime() < clock() - 5 * 60 * 1000) {
        throw authError('The initiating session expired or is no longer valid. Sign in again and restart linking.', 401, 'identity_link_session_invalid');
      }
      const existing = await client.query(
        'SELECT user_id FROM campus_user_identities WHERE issuer = $1 AND subject = $2 FOR UPDATE',
        [issuer, identity.subject]
      );
      if (existing.rows.length) throw authError('This institutional identity is already linked to a CampusNext account.', 409, 'identity_link_identity_taken');
      const expiresAt = new Date(Math.min(clock() + 10 * 60 * 1000, new Date(session.expires_at).getTime()));
      const result = await client.query(
        `INSERT INTO campus_identity_link_requests
         (target_user_id, initiating_session_hash, provider, issuer, subject, asserted_email, verified_identity, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, true, $7) ON CONFLICT DO NOTHING RETURNING id`,
        [loginState.link_user_id, loginState.initiating_session_hash, provider, issuer, identity.subject, identity.email, expiresAt]
      );
      if (!result.rows.length) throw authError('A request for this identity is already awaiting administrator review.', 409, 'identity_link_request_exists');
      await writeIdentityAudit(client, {actorType: 'user', actorId: loginState.link_user_id,
        targetUserId: loginState.link_user_id, requestId: result.rows[0].id,
        action: 'link_requested', provider, issuer, subject: identity.subject});
      return result.rows[0].id;
    });
  }

  async function handleProviderCallback(request, response, provider) {
    const settings = providerSettings(provider);
    const requestUrl = new URL(request.url, settings.redirectUri || 'http://127.0.0.1');
    const state = requestUrl.searchParams.get('state') || '';
    const stateCookie = state ? oidcCookieName(provider, state) : '';
    const cookieState = stateCookie ? readCookie(request, stateCookie) : '';
    const invalidStateCode = `${provider}_state_invalid`;
    const expiredStateCode = `${provider}_state_expired`;
    const cancelledCode = `${provider}_cancelled`;
    if (!state || !sameValue(state, cookieState)) throw authError(`${settings.label} sign-in could not be verified. Please try again.`, 400, invalidStateCode);
    appendCookie(response, cookie(stateCookie, '', 0, secureCookies, '/api/auth'));
    const loginState = await consumeLoginState(state, provider);
    if (!loginState) throw authError(`${settings.label} sign-in expired or was already used. Please try again.`, 400, expiredStateCode);
    if (requestUrl.searchParams.has('error')) throw authError(`${settings.label} sign-in was cancelled or denied.`, 401, cancelledCode);
    const config = await getProviderConfig(provider);
    const callbackUrl = new URL(settings.redirectUri);
    callbackUrl.search = requestUrl.search;
    const tokens = await oidcClient.authorizationCodeGrant(config, callbackUrl, {
      expectedState: state,
      expectedNonce: loginState.nonce,
      pkceCodeVerifier: loginState.code_verifier
    });
    const claims = tokens.claims();
    if (!claims) throw authError(`${settings.label} did not return a verified identity.`, 401, settings.unavailable);
    if (loginState.flow_type === 'link') {
      const initiatingToken = readCookie(request, SESSION_COOKIE);
      if (!initiatingToken || !sameValue(digest(initiatingToken), loginState.initiating_session_hash || '')) {
        throw authError('The initiating session changed. Sign in again and restart linking.', 401, 'identity_link_session_invalid');
      }
      await createIdentityLinkRequest(provider, loginState, claims);
      response.writeHead(303, {Location: '/?identityLink=pending#profile', 'Cache-Control': 'no-store'});
      response.end();
      return;
    }
    const {token} = provider === 'microsoft' ? await saveMicrosoftIdentity(claims) : await saveGoogleIdentity(claims);
    appendCookie(response, cookie(SESSION_COOKIE, token, SESSION_TTL_MS / 1000, secureCookies));
    response.writeHead(303, {Location: '/', 'Cache-Control': 'no-store'});
    response.end();
  }

  const beginLogin = response => beginProviderLogin(response, 'google');
  const beginMicrosoftLogin = response => beginProviderLogin(response, 'microsoft');
  const beginGoogleIdentityLink = (request, response, user) => beginIdentityLink(request, response, user, 'google');
  const beginMicrosoftIdentityLink = (request, response, user) => beginIdentityLink(request, response, user, 'microsoft');
  const handleCallback = (request, response) => handleProviderCallback(request, response, 'google');
  const handleMicrosoftCallback = (request, response) => handleProviderCallback(request, response, 'microsoft');

  async function identityLinkStatus(userId) {
    if (String(userId).startsWith('demo-')) return {isAdministrator: false, requests: [], pending: [], coordinatorGrants: [], coordinatorGrantQueue: [], coordinatorGrantIdentities: [], coordinatorMigrationIssues: []};
    await recordExpiredCoordinatorAccess();
    return transaction(async client => {
      await invalidateStaleIdentityLinks(client);
      const admin = await client.query(
        'SELECT 1 FROM campus_identity_administrators WHERE user_id = $1 AND active = true', [userId]
      );
      const mine = await client.query(
        `SELECT id, provider, asserted_email, status, created_at, expires_at
         FROM campus_identity_link_requests WHERE target_user_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [userId]
      );
      const identities = await client.query(
        `SELECT id, provider FROM campus_user_identities WHERE user_id = $1 ORDER BY provider`, [userId]
      );
      const ownCoordinatorGrants = await client.query(
        `SELECT id, provider, status, legacy_access_preserved, legacy_access_expires_at, created_at, decided_at
         FROM campus_coordinator_grants WHERE user_id = $1 ORDER BY created_at DESC`, [userId]
      );
      let pending = [];
      let managedIdentities = [];
      let coordinatorGrants = [];
      let grantIdentities = [];
      let coordinatorMigrationIssues = [];
      if (admin.rows.length) {
        const queue = await client.query(
          `SELECT r.id, r.target_user_id, u.email AS target_email, r.provider,
                  r.asserted_email, r.created_at, r.expires_at
           FROM campus_identity_link_requests r JOIN campus_users u ON u.id = r.target_user_id
           WHERE r.status = 'pending' ORDER BY r.created_at ASC LIMIT 100`
        );
        pending = queue.rows;
        const linked = await client.query(
          `SELECT i.id, i.provider, u.id AS target_user_id, u.email AS target_email
           FROM campus_user_identities i JOIN campus_users u ON u.id = i.user_id
           ORDER BY u.email, i.provider LIMIT 500`
        );
        managedIdentities = linked.rows;
        coordinatorGrants = (await client.query(
          `SELECT g.id, g.user_id, u.email AS target_email, u.full_name AS target_name,
                  g.provider, g.issuer, g.tenant_id, g.subject, g.status,
                  g.legacy_access_preserved, g.legacy_access_expires_at, g.created_at, g.decided_at
           FROM campus_coordinator_grants g JOIN campus_users u ON u.id = g.user_id
           ORDER BY CASE WHEN g.status = 'pending_review' THEN 0 ELSE 1 END, g.created_at ASC LIMIT 500`
        )).rows;
        grantIdentities = (await client.query(
          `SELECT i.id AS identity_id, i.user_id, u.email AS target_email, u.full_name AS target_name,
                  i.provider, i.issuer, i.subject
           FROM campus_user_identities i JOIN campus_users u ON u.id = i.user_id
           LEFT JOIN campus_coordinator_grants g ON g.identity_id = i.id
           WHERE u.active = true AND (g.id IS NULL OR g.status IN ('rejected', 'revoked'))
           ORDER BY u.email, i.provider LIMIT 500`
        )).rows;
        coordinatorMigrationIssues = (await client.query(
          `SELECT i.user_id, u.email AS target_email, u.full_name AS target_name, i.issue_code, i.created_at
           FROM campus_coordinator_migration_issues i JOIN campus_users u ON u.id = i.user_id
           WHERE i.resolved_at IS NULL ORDER BY i.created_at LIMIT 200`
        )).rows;
      }
      return {
        isAdministrator: Boolean(admin.rows.length), requests: mine.rows, identities: identities.rows,
        pending, managedIdentities, coordinatorGrants: ownCoordinatorGrants.rows,
        coordinatorGrantQueue: coordinatorGrants, coordinatorGrantIdentities: grantIdentities,
        coordinatorMigrationIssues
      };
    });
  }

  async function reviewIdentityLink(adminUserId, requestId, decision) {
    if (!['approve', 'reject'].includes(decision)) throw authError('Choose approve or reject.', 400, 'identity_link_decision_invalid');
    return transaction(async client => {
      await requireIdentityAdministrator(client, adminUserId);
      const now = new Date(clock());
      const result = await client.query(
        `SELECT * FROM campus_identity_link_requests WHERE id = $1 AND status = 'pending' FOR UPDATE`,
        [requestId]
      );
      const link = result.rows[0];
      if (!link) throw authError('This identity request is no longer pending.', 409, 'identity_link_not_pending');
      if (decision === 'approve' && adminUserId === link.target_user_id) {
        throw authError('Administrators cannot approve their own identity-link request.', 403, 'identity_link_self_approval_denied');
      }
      const target = await client.query('SELECT active FROM campus_users WHERE id = $1 FOR UPDATE', [link.target_user_id]);
      const session = await client.query(
        `SELECT s.user_id FROM campus_sessions s JOIN campus_users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.user_id = $2 AND s.expires_at > $3 AND u.active = true FOR UPDATE OF s, u`,
        [link.initiating_session_hash, link.target_user_id, now]
      );
      if (!target.rows[0]?.active || !session.rows.length || new Date(link.expires_at).getTime() <= now.getTime()) {
        const status = new Date(link.expires_at).getTime() <= now.getTime() ? 'expired' : 'invalidated';
        await client.query('UPDATE campus_identity_link_requests SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1', [link.id, status, adminUserId, now]);
        await writeIdentityAudit(client, {actorType: 'system', targetUserId: link.target_user_id, requestId: link.id,
          action: status === 'expired' ? 'link_expired' : 'link_invalidated', provider: link.provider, issuer: link.issuer, subject: link.subject});
        return {status};
      }
      if (decision === 'reject') {
        await client.query('UPDATE campus_identity_link_requests SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1', [link.id, 'rejected', adminUserId, now]);
        await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId, targetUserId: link.target_user_id, requestId: link.id,
          action: 'link_rejected', provider: link.provider, issuer: link.issuer, subject: link.subject});
        return {status: 'rejected'};
      }
      const assertedDomain = String(link.asserted_email || '').toLowerCase().split('@').pop();
      const expectedIssuer = link.provider === 'microsoft'
        ? `${MICROSOFT_AUTHORITY}/${microsoftTenantId}/v2.0`
        : GOOGLE_ISSUER;
      const providerReady = link.provider === 'microsoft' ? microsoftOidcConfigured : oidcConfigured;
      if (!link.verified_identity || !providerReady || link.issuer !== expectedIssuer || !link.subject || !domains.includes(assertedDomain)) {
        await client.query('UPDATE campus_identity_link_requests SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1', [link.id, 'rejected', adminUserId, now]);
        await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId, targetUserId: link.target_user_id, requestId: link.id,
          action: 'link_rejected', provider: link.provider, issuer: link.issuer, subject: link.subject});
        return {status: 'identity_not_verified'};
      }
      const insert = await client.query(
        `INSERT INTO campus_user_identities (user_id, provider, issuer, subject)
         VALUES ($1, $2, $3, $4) ON CONFLICT (issuer, subject) DO NOTHING RETURNING id`,
        [link.target_user_id, link.provider, link.issuer, link.subject]
      );
      if (!insert.rows.length) {
        await client.query('UPDATE campus_identity_link_requests SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1', [link.id, 'rejected', adminUserId, now]);
        await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId, targetUserId: link.target_user_id, requestId: link.id,
          action: 'link_rejected', provider: link.provider, issuer: link.issuer, subject: link.subject});
        return {status: 'identity_already_linked'};
      }
      await client.query('UPDATE campus_identity_link_requests SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1', [link.id, 'approved', adminUserId, now]);
      await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId, targetUserId: link.target_user_id, requestId: link.id,
        action: 'link_approved', provider: link.provider, issuer: link.issuer, subject: link.subject});
      return {status: 'approved'};
    });
  }

  async function unlinkIdentity(adminUserId, identityId) {
    return transaction(async client => {
      await requireIdentityAdministrator(client, adminUserId);
      const owner = await client.query(
        `SELECT u.id FROM campus_users u JOIN campus_user_identities i ON i.user_id = u.id
         WHERE i.id = $1 FOR UPDATE OF u`, [identityId]
      );
      if (!owner.rows.length) throw authError('This institutional identity was not found.', 404, 'identity_not_found');
      const targetUserId = owner.rows[0].id;
      const identityResult = await client.query(
        'SELECT id, provider, issuer, subject FROM campus_user_identities WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [identityId, targetUserId]
      );
      const identity = identityResult.rows[0];
      const remaining = await client.query(
        `SELECT count(*)::int AS count FROM campus_user_identities
         WHERE user_id = $1 AND id <> $2
           AND ((provider = 'google' AND $3::boolean) OR (provider = 'microsoft' AND $4::boolean))`,
        [targetUserId, identityId, ready, microsoftReady]
      );
      if (remaining.rows[0].count < 1) throw authError('This is the account’s last configured institutional sign-in method and cannot be removed.', 409, 'identity_last_login_method');
      const revokedGrants = await client.query(
        `UPDATE campus_coordinator_grants
         SET status = 'revoked', legacy_access_preserved = false, decided_by = $2, decided_at = $3
         WHERE identity_id = $1 AND status IN ('pending_review', 'active')
         RETURNING user_id, provider, issuer, subject`,
        [identityId, adminUserId, new Date(clock())]
      );
      for (const grant of revokedGrants.rows) {
        await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId,
          targetUserId: grant.user_id, action: 'coordinator_grant_revoked',
          provider: grant.provider, issuer: grant.issuer, subject: grant.subject});
      }
      await client.query('DELETE FROM campus_user_identities WHERE id = $1', [identityId]);
      const pending = await client.query(
        `UPDATE campus_identity_link_requests SET status = 'invalidated', decided_by = $2, decided_at = $3
         WHERE target_user_id = $1 AND status = 'pending'
         RETURNING id, provider, issuer, subject`,
        [targetUserId, adminUserId, new Date(clock())]
      );
      for (const request of pending.rows) {
        await writeIdentityAudit(client, {actorType: 'system', targetUserId, requestId: request.id,
          action: 'link_invalidated', provider: request.provider, issuer: request.issuer, subject: request.subject});
      }
      await client.query('DELETE FROM oidc_login_states WHERE link_user_id = $1', [targetUserId]);
      await client.query('DELETE FROM campus_sessions WHERE user_id = $1', [targetUserId]);
      await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId, targetUserId, action: 'identity_unlinked',
        provider: identity.provider, issuer: identity.issuer, subject: identity.subject});
      return {status: 'unlinked'};
    });
  }

  async function reviewCoordinatorGrant(adminUserId, grantId, decision) {
    if (!['approve', 'reject'].includes(decision)) throw authError('Choose approve or reject.', 400, 'coordinator_grant_decision_invalid');
    await recordExpiredCoordinatorAccess();
    return transaction(async client => {
      await requireIdentityAdministrator(client, adminUserId);
      const candidateResult = await client.query(
        `SELECT * FROM campus_coordinator_grants WHERE id = $1 AND status = 'pending_review'`, [grantId]
      );
      const candidate = candidateResult.rows[0];
      if (!candidate) throw authError('This coordinator grant is no longer awaiting review.', 409, 'coordinator_grant_not_pending');
      let identity = {rows: []};
      if (candidate.identity_id) {
        identity = await client.query(
          `SELECT i.id FROM campus_user_identities i JOIN campus_users u ON u.id = i.user_id
           WHERE i.id = $1 AND i.user_id = $2 AND i.provider = $3 AND i.issuer = $4
             AND i.subject = $5 AND u.active = true FOR UPDATE OF i, u`,
          [candidate.identity_id, candidate.user_id, candidate.provider, candidate.issuer, candidate.subject]
        );
      }
      const result = await client.query(
        `SELECT * FROM campus_coordinator_grants WHERE id = $1 AND status = 'pending_review' FOR UPDATE`, [grantId]
      );
      const grant = result.rows[0];
      if (!grant) throw authError('This coordinator grant is no longer awaiting review.', 409, 'coordinator_grant_not_pending');
      if (decision === 'approve' && grant.user_id === adminUserId) {
        throw authError('Administrators cannot approve their own coordinator grant.', 403, 'coordinator_grant_self_approval_denied');
      }
      if (decision === 'approve' && (!identity.rows.length || grant.identity_id !== candidate.identity_id ||
          grant.user_id !== candidate.user_id || grant.provider !== candidate.provider ||
          grant.issuer !== candidate.issuer || grant.subject !== candidate.subject)) {
        throw authError('The mapped provider identity is no longer valid for this account.', 409, 'coordinator_grant_identity_invalid');
      }
      const status = decision === 'approve' ? 'active' : 'rejected';
      await client.query(
        `UPDATE campus_coordinator_grants
         SET status = $2, legacy_access_preserved = false, decided_by = $3, decided_at = $4
         WHERE id = $1`, [grantId, status, adminUserId, new Date(clock())]
      );
      await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId,
        targetUserId: grant.user_id,
        action: decision === 'approve' ? 'coordinator_grant_approved' : 'coordinator_grant_rejected',
        provider: grant.provider, issuer: grant.issuer, subject: grant.subject});
      return {status};
    });
  }

  async function grantCoordinatorIdentity(adminUserId, identityId) {
    return transaction(async client => {
      await requireIdentityAdministrator(client, adminUserId);
      const result = await client.query(
        `SELECT i.id, i.user_id, i.provider, i.issuer, i.subject, u.active
         FROM campus_user_identities i JOIN campus_users u ON u.id = i.user_id
         WHERE i.id = $1 FOR UPDATE OF i, u`, [identityId]
      );
      const identity = result.rows[0];
      if (!identity || !identity.active) throw authError('This active mapped provider identity was not found.', 404, 'coordinator_grant_identity_invalid');
      if (identity.user_id === adminUserId) throw authError('Administrators cannot grant themselves coordinator access.', 403, 'coordinator_grant_self_approval_denied');
      const tenantId = identity.provider === 'microsoft'
        ? identity.issuer.match(/^https:\/\/login\.microsoftonline\.com\/([0-9a-f-]{36})\/v2\.0$/i)?.[1]?.toLowerCase()
        : null;
      if ((identity.provider === 'google' && identity.issuer !== GOOGLE_ISSUER) ||
          (identity.provider === 'microsoft' && (!tenantId || identity.issuer !== `${MICROSOFT_AUTHORITY}/${microsoftTenantId}/v2.0`))) {
        throw authError('This provider identity does not match the configured stable campus identity key.', 409, 'coordinator_grant_identity_invalid');
      }
      const previous = await client.query(
        'SELECT id, status FROM campus_coordinator_grants WHERE identity_id = $1 FOR UPDATE', [identity.id]
      );
      const current = previous.rows[0];
      if (current?.status === 'pending_review') throw authError('This migrated coordinator grant must be explicitly reviewed.', 409, 'coordinator_grant_not_pending');
      if (current?.status === 'active') throw authError('This identity already has an active coordinator grant.', 409, 'coordinator_grant_already_active');
      if (current) {
        await client.query(
          `UPDATE campus_coordinator_grants
           SET status = 'active', legacy_access_preserved = false, source = 'administrator',
               created_by = $2, decided_by = $2, decided_at = $3
           WHERE id = $1`, [current.id, adminUserId, new Date(clock())]
        );
      } else {
        await client.query(
          `INSERT INTO campus_coordinator_grants
           (user_id, identity_id, provider, issuer, tenant_id, subject, status, source, created_by, decided_by, decided_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'active', 'administrator', $7, $7, $8)`,
          [identity.user_id, identity.id, identity.provider, identity.issuer, tenantId, identity.subject, adminUserId, new Date(clock())]
        );
      }
      await client.query(
        `UPDATE campus_coordinator_migration_issues SET resolved_by = $2, resolved_at = $3
         WHERE user_id = $1 AND resolved_at IS NULL`, [identity.user_id, adminUserId, new Date(clock())]
      );
      await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId,
        targetUserId: identity.user_id, action: 'coordinator_grant_approved',
        provider: identity.provider, issuer: identity.issuer, subject: identity.subject});
      return {status: 'active'};
    });
  }

  async function revokeCoordinatorGrant(adminUserId, grantId) {
    return transaction(async client => {
      await requireIdentityAdministrator(client, adminUserId);
      const result = await client.query(
        `SELECT * FROM campus_coordinator_grants WHERE id = $1 AND status = 'active' FOR UPDATE`, [grantId]
      );
      const grant = result.rows[0];
      if (!grant) throw authError('This active coordinator grant was not found.', 404, 'coordinator_grant_not_active');
      await client.query(
        `UPDATE campus_coordinator_grants
         SET status = 'revoked', legacy_access_preserved = false, decided_by = $2, decided_at = $3
         WHERE id = $1`, [grantId, adminUserId, new Date(clock())]
      );
      await writeIdentityAudit(client, {actorType: 'admin', actorId: adminUserId,
        targetUserId: grant.user_id, action: 'coordinator_grant_revoked',
        provider: grant.provider, issuer: grant.issuer, subject: grant.subject});
      return {status: 'revoked'};
    });
  }

  async function authenticate(request) {
    const token = readCookie(request, SESSION_COOKIE);
    if (!token) return null;
    const tokenHash = digest(token);
    const demoSession = demoSessions.get(tokenHash);
    if (demoSession) {
      if (demoSession.expiresAt <= clock()) {
        demoSessions.delete(tokenHash);
        return null;
      }
      return demoSession.user;
    }
    if (!database) return null;
    await recordExpiredCoordinatorAccess();
    const result = await database.query(
      `SELECT u.id, u.email, u.full_name, u.active,
              EXISTS (
                SELECT 1 FROM campus_coordinator_grants g
                WHERE g.identity_id = s.identity_id
                  AND (g.status = 'active' OR
                    (g.status = 'pending_review' AND g.legacy_access_preserved = true
                     AND g.legacy_access_expires_at > $2))
              ) AS is_coordinator,
              p.course, p.interests, p.skills, p.availability, p.discoverable, p.share_streak, p.reminders, p.onboarding_complete
       FROM campus_sessions s
       JOIN campus_users u ON u.id = s.user_id
       JOIN user_profiles p ON p.user_id = u.id
       WHERE s.token_hash = $1 AND s.expires_at > $2 AND u.active = true`,
      [tokenHash, new Date(clock())]
    );
    if (!result.rows.length) return null;
    await database.query('UPDATE campus_sessions SET last_seen_at = now() WHERE token_hash = $1', [tokenHash]);
    return userFromRow(result.rows[0]);
  }

  async function updateProfile(userId, input) {
    const profile = validateProfileUpdate(input);
    const demoSession = [...demoSessions.values()].find(session => session.user.id === userId);
    const demoUser = demoSession?.user;
    if (demoUser) {
      demoUser.fullName = profile.fullName;
      demoUser.profile = {...demoUser.profile, ...profile, name: profile.fullName.trim().split(/\s+/)[0] || 'Student'};
      return demoUser.profile;
    }
    if (!database) throw authError('Profile storage is unavailable.', 503);
    await transaction(async client => {
      await client.query(`UPDATE campus_users SET full_name = $2, updated_at = now() WHERE id = $1`, [userId, profile.fullName]);
      await client.query(
      `INSERT INTO user_profiles (user_id, course, interests, skills, availability, discoverable, share_streak, reminders, onboarding_complete)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (user_id) DO UPDATE SET
         course = EXCLUDED.course, interests = EXCLUDED.interests, skills = EXCLUDED.skills,
         availability = EXCLUDED.availability, discoverable = EXCLUDED.discoverable,
         share_streak = EXCLUDED.share_streak, reminders = EXCLUDED.reminders,
         onboarding_complete = EXCLUDED.onboarding_complete, updated_at = now()`,
        [userId, profile.course, JSON.stringify(profile.interests), profile.skills, profile.availability, profile.discoverable, profile.shareStreak, profile.reminders, profile.onboardingComplete]
      );
      await client.query(
        'INSERT INTO security_audit_events (actor_id, action, target_type) VALUES ($1, $2, $3)',
        [userId, 'profile.update', 'profile']
      );
    });
    return {...profile, name: profile.fullName.split(/\s+/)[0] || 'Student'};
  }

  async function demoLogin(request, response, requestedRole) {
    if (!demoEnabled) throw authError('Demo sign-in is disabled.', 404);
    const role = requestedRole === 'coordinator' ? 'coordinator' : 'student';
    const token = randomBytes(32).toString('base64url');
    const oldToken = readCookie(request, SESSION_COOKIE);
    if (oldToken) demoSessions.delete(digest(oldToken));
    const isCoordinator = role === 'coordinator';
    const fullName = isCoordinator ? 'Dr. Smriti Rao' : 'Aarav Sharma';
    const demoUser = {
      id: `demo-${role}`,
      email: role === 'coordinator' ? 'coordinator@demo.invalid' : 'student@demo.invalid',
      fullName,
      role,
      isCoordinator: false,
      isDemo: true,
      profile: {
        fullName,
        name: isCoordinator ? 'Smriti' : 'Aarav',
        course: isCoordinator ? 'Dean of Student Affairs' : 'Computer Science · 3rd year',
        interests: isCoordinator ? [] : ['Technology', 'Design'],
        skills: isCoordinator ? '' : 'React, UI design',
        availability: isCoordinator ? '' : '6 hours / week',
        discoverable: false,
        shareStreak: false,
        reminders: true,
        onboardingComplete: true
      }
    };
    demoSessions.set(digest(token), {user: demoUser, expiresAt: clock() + SESSION_TTL_MS});
    appendCookie(response, cookie(SESSION_COOKIE, token, SESSION_TTL_MS / 1000, secureCookies));
    response.writeHead(200, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
    response.end(JSON.stringify({user: demoUser}));
  }

  async function logout(request, response, user) {
    const token = readCookie(request, SESSION_COOKIE);
    if (token) {
      const tokenHash = digest(token);
      if (demoSessions.has(tokenHash)) demoSessions.delete(tokenHash);
      else if (database) {
        await transaction(async client => {
          const pending = await client.query(
            `UPDATE campus_identity_link_requests SET status = 'invalidated', decided_at = $2
             WHERE initiating_session_hash = $1 AND status = 'pending'
             RETURNING id, target_user_id, provider, issuer, subject`,
            [tokenHash, new Date(clock())]
          );
          for (const item of pending.rows) {
            await writeIdentityAudit(client, {actorType: 'system', targetUserId: item.target_user_id,
              requestId: item.id, action: 'link_invalidated', provider: item.provider, issuer: item.issuer, subject: item.subject});
          }
          await client.query('DELETE FROM campus_sessions WHERE token_hash = $1', [tokenHash]);
          await client.query(
          'INSERT INTO security_audit_events (actor_id, action, target_type) VALUES ($1, $2, $3)',
          [user.id, 'logout', 'session']
          );
        });
      }
    }
    appendCookie(response, cookie(SESSION_COOKIE, '', 0, secureCookies));
  }

  return {
    publicStatus, beginLogin, handleCallback, beginMicrosoftLogin, handleMicrosoftCallback,
    beginGoogleIdentityLink, beginMicrosoftIdentityLink, identityLinkStatus, reviewIdentityLink, unlinkIdentity,
    reviewCoordinatorGrant, grantCoordinatorIdentity, revokeCoordinatorGrant,
    processCoordinatorGrantExpiries: recordExpiredCoordinatorAccess,
    authenticate, updateProfile, demoLogin, logout, demoEnabled
  };
}
