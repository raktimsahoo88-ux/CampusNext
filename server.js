import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checkConnection, getOpportunities, createOpportunity, updateOpportunityDeadline, notionConfigStatus } from './notion.js';
import { createAssistantContext, getChatbotResponse } from './chatbot.js';
import { moderateEvent } from './event-automation.js';
import { sendNotification } from './notification-service.js';
import { createAuthService } from './auth.js';
import { createDatabase, verifyMigrations } from './database.js';
import { createCampusFeatures } from './campus-features.js';
import { createRateLimiter } from './rate-limiter.js';

import { loadEnv } from './env.js';
const root = fileURLToPath(new URL('.', import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

const assets = new Set([
  'index.html', 'app.js', 'data.js', 'domain.js', 'dashboard.js', 'campus-hub.js',
  'styles.css', 'refinements.css', 'login.css', 'onboarding.css', 'sync-status.css', 'chatbot.css',
  'obsidian-luxe.css', 'premium-buttons.css', 'midnight-aurora-theme.css', 'campus-hub.css',
  'chatbot-ui.js', 'celebration.js', 'event-images.js', 'visual-images.js'
]);


export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' https://api.notion.com; frame-ancestors 'self';"
};

const json = (res, status, body, extraHeaders = {}) => {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(body));
};

const GOOGLE_LOGIN_ERROR_CODES = new Set([
  'google_not_configured', 'google_unavailable', 'google_state_invalid',
  'google_state_expired', 'google_cancelled', 'google_domain_rejected',
  'google_account_disabled'
]);
const MICROSOFT_LOGIN_ERROR_CODES = new Set([
  'microsoft_not_configured', 'microsoft_unavailable', 'microsoft_state_invalid',
  'microsoft_state_expired', 'microsoft_cancelled', 'microsoft_domain_rejected',
  'microsoft_account_disabled', 'microsoft_account_link_required', 'microsoft_identity_invalid',
  'microsoft_link_required', 'identity_link_session_invalid', 'identity_link_identity_taken',
  'identity_link_request_exists'
]);
const IDENTITY_ERROR_CODES = new Set([
  'identity_admin_required', 'identity_link_auth_required', 'identity_link_recent_auth_required',
  'identity_link_session_invalid', 'identity_link_identity_taken', 'identity_link_request_exists',
  'identity_link_decision_invalid', 'identity_link_not_pending', 'identity_link_self_approval_denied', 'identity_last_login_method',
  'identity_not_found', 'microsoft_link_required', 'coordinator_grant_decision_invalid',
  'coordinator_grant_not_pending', 'coordinator_grant_self_approval_denied',
  'coordinator_grant_identity_invalid', 'coordinator_grant_not_active',
  'coordinator_grant_already_active'
]);

function identityErrorResponse(res, error) {
  const code = IDENTITY_ERROR_CODES.has(error?.loginCode) ? error.loginCode : 'identity_management_unavailable';
  const message = error?.status && IDENTITY_ERROR_CODES.has(error?.loginCode)
    ? error.message
    : 'Identity management request could not be completed. Please try again.';
  return json(res, error?.status || 500, {error: message, code});
}

function denyDemoIdentityAdministration(res) {
  return identityErrorResponse(res, Object.assign(
    new Error('Identity management requires explicit administrator authorization.'),
    {status: 403, loginCode: 'identity_admin_required'}
  ));
}

function redirectGoogleLoginError(res, error) {
  const code = GOOGLE_LOGIN_ERROR_CODES.has(error?.loginCode) ? error.loginCode : 'google_unavailable';
  console.error('Google sign-in request failed.', {
    name: typeof error?.name === 'string' ? error.name.slice(0, 60) : 'Error',
    ...(Number.isInteger(error?.status) ? {status: error.status} : {}),
    code
  });
  res.writeHead(303, {Location: `/?authError=${code}#login`, 'Cache-Control': 'no-store'});
  res.end();
}

function redirectMicrosoftLoginError(res, error) {
  const code = MICROSOFT_LOGIN_ERROR_CODES.has(error?.loginCode) ? error.loginCode : 'microsoft_unavailable';
  console.error('Microsoft sign-in request failed.', {
    name: typeof error?.name === 'string' ? error.name.slice(0, 60) : 'Error',
    ...(Number.isInteger(error?.status) ? {status: error.status} : {}),
    code
  });
  res.writeHead(303, {Location: `/?authError=${code}#login`, 'Cache-Control': 'no-store'});
  res.end();
}

async function body(req) {
  let value = '';
  for await (const chunk of req) {
    value += chunk;
    if (value.length > 100_000) throw Object.assign(new Error('Request body is too large.'), { status: 413 });
  }
  try { return value ? JSON.parse(value) : {}; }
  catch { throw Object.assign(new Error('Request body must be valid JSON.'), { status: 400 }); }
}

const requireRole = (user, role, res) => {
  if (role === 'coordinator' ? user.isCoordinator === true : user.role === role) return true;
  json(res, 403, {error: `${role === 'coordinator' ? 'Coordinator' : 'Student'} access is required.`});
  return false;
};

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
function preAuthRateLimit(req, pathname, rateLimiter) {
  const method = req.method;
  if (method === 'GET' && ['/api/auth/google', '/api/auth/microsoft'].includes(pathname)) {
    return {policy: 'oidc_start', subject: rateLimiter.clientAddress(req), limit: 10, windowMs: 60_000};
  }
  if (method === 'GET' && ['/api/auth/google/callback', '/api/auth/microsoft/callback'].includes(pathname)) {
    return {policy: 'oidc_callback', subject: rateLimiter.clientAddress(req), limit: 20, windowMs: 5 * 60_000};
  }
  if (method === 'POST' && pathname === '/api/auth/demo') {
    return {policy: 'demo_login', subject: rateLimiter.clientAddress(req), limit: 5, windowMs: 60_000};
  }
  if (method === 'POST' && pathname === '/api/chatbot') {
    return {policy: 'chatbot_ip', subject: rateLimiter.clientAddress(req), limit: 30, windowMs: 60_000};
  }
  if ((method === 'GET' && /^\/api\/auth\/identity-links\/(google|microsoft)\/start$/.test(pathname)) ||
      (WRITE_METHODS.has(method) && pathname !== '/api/auth/demo')) {
    return {policy: 'write_ip', subject: rateLimiter.clientAddress(req), limit: 60, windowMs: 60_000};
  }
  return null;
}

function postAuthRateLimit(req, pathname, user) {
  if (!user) return null;
  if (req.method === 'POST' && pathname === '/api/chatbot') {
    return {policy: 'chatbot_user', subject: user.id, limit: 10, windowMs: 60_000};
  }
  if (req.method === 'GET' && /^\/api\/auth\/identity-links\/(google|microsoft)\/start$/.test(pathname)) {
    return {policy: 'identity_link_user', subject: user.id, limit: 5, windowMs: 5 * 60_000};
  }
  if (req.method === 'GET' && pathname === '/api/auth/identity-links') {
    return {policy: 'identity_status_user', subject: user.id, limit: 30, windowMs: 60_000};
  }
  if (req.method === 'GET' && ['/api/notion/status', '/api/notion/opportunities'].includes(pathname)) {
    return {policy: 'notion_read_user', subject: user.id, limit: 30, windowMs: 60_000};
  }
  if (WRITE_METHODS.has(req.method) && pathname !== '/api/auth/demo') {
    return {policy: 'write_user', subject: user.id, limit: 30, windowMs: 60_000};
  }
  return null;
}

async function enforceRateLimit(req, res, limiter, target) {
  if (!target) return false;
  try {
    const result = await limiter.check(target.policy, target.subject, target.limit, target.windowMs);
    if (result.allowed) return false;
    json(res, 429, {error: 'Too many requests. Please try again later.', code: 'RATE_LIMITED'}, {
      'Retry-After': String(result.retryAfter)
    });
    return true;
  } catch {
    json(res, 503, {error: 'This service is temporarily unavailable. Please try again later.', code: 'RATE_LIMIT_UNAVAILABLE'});
    return true;
  }
}

async function handleCampusResponse(res, operation) {
  try {
    const result = await operation();
    if (!result) return false;
    json(res, result.status, result.body);
    return true;
  } catch (error) {
    console.error('Campus feature request failed.', {name: error?.name || 'Error', status: error?.status || 500});
    json(res, error.status || 500, {
      error: error.status ? error.message : 'Campus feature request failed. Please try again.',
      ...(Array.isArray(error.details) ? {unmetRequirements: error.details} : {})
    });
    return true;
  }
}

async function api(req, res, pathname, authService, chatbotResponder, campusFeatures,
                   rateLimiter, {eventModerator, opportunityPublisher, notificationSender}) {
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
    const origin = req.headers.origin;
    const requestOrigin = process.env.PUBLIC_ORIGIN
      ? new URL(process.env.PUBLIC_ORIGIN).origin
      : `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
    let parsedOrigin = '';
    try { parsedOrigin = origin ? new URL(origin).origin : ''; } catch {}
    if ((origin && parsedOrigin !== requestOrigin) || req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: 'Cross-origin writes are not allowed.' });
    if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'Send application/json.' });
  }

  if (await enforceRateLimit(req, res, rateLimiter, {
    policy: 'api_ip', subject: rateLimiter.clientAddress(req), limit: 600, windowMs: 60_000
  })) return true;
  if (await enforceRateLimit(req, res, rateLimiter, preAuthRateLimit(req, pathname, rateLimiter))) return true;

  if (req.method === 'GET' && pathname === '/api/auth/status') return json(res, 200, authService.publicStatus());
  if (req.method === 'GET' && pathname === '/api/auth/google') {
    try { return await authService.beginLogin(res); }
    catch (error) { return redirectGoogleLoginError(res, error); }
  }
  if (req.method === 'GET' && pathname === '/api/auth/google/callback') {
    try { return await authService.handleCallback(req, res); }
    catch (error) { return redirectGoogleLoginError(res, error); }
  }
  if (req.method === 'GET' && pathname === '/api/auth/microsoft') {
    try { return await authService.beginMicrosoftLogin(res); }
    catch (error) { return redirectMicrosoftLoginError(res, error); }
  }
  if (req.method === 'GET' && pathname === '/api/auth/microsoft/callback') {
    try { return await authService.handleMicrosoftCallback(req, res); }
    catch (error) { return redirectMicrosoftLoginError(res, error); }
  }
  if (req.method === 'POST' && pathname === '/api/auth/demo') {
    const {role} = await body(req);
    return authService.demoLogin(req, res, role);
  }

  if (await handleCampusResponse(res, () => campusFeatures.handlePublic(req.method, pathname))) return true;

  const user = await authService.authenticate(req);
  if (await enforceRateLimit(req, res, rateLimiter, postAuthRateLimit(req, pathname, user))) return true;
  const isDemoAccount = Boolean(user && (user.isDemo === true || String(user.id).startsWith('demo-')));
  if (req.method === 'GET' && pathname === '/api/auth/identity-links') {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    try { return json(res, 200, await authService.identityLinkStatus(user.id)); }
    catch (error) { return identityErrorResponse(res, error); }
  }
  if (req.method === 'POST' && pathname === '/api/auth/coordinator-grants') {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    if (isDemoAccount) return denyDemoIdentityAdministration(res);
    try {
      const result = await authService.grantCoordinatorIdentity(user.id, (await body(req)).identityId);
      return json(res, 201, result);
    } catch (error) { return identityErrorResponse(res, error); }
  }
  const coordinatorGrantDecision = pathname.match(/^\/api\/auth\/coordinator-grants\/([0-9a-f-]+)\/decision$/i);
  if (req.method === 'POST' && coordinatorGrantDecision) {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    if (isDemoAccount) return denyDemoIdentityAdministration(res);
    try {
      const result = await authService.reviewCoordinatorGrant(user.id, coordinatorGrantDecision[1], (await body(req)).decision);
      return json(res, result.status === 'active' || result.status === 'rejected' ? 200 : 409, result);
    } catch (error) { return identityErrorResponse(res, error); }
  }
  const coordinatorGrantRevoke = pathname.match(/^\/api\/auth\/coordinator-grants\/([0-9a-f-]+)$/i);
  if (req.method === 'DELETE' && coordinatorGrantRevoke) {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    if (isDemoAccount) return denyDemoIdentityAdministration(res);
    try { return json(res, 200, await authService.revokeCoordinatorGrant(user.id, coordinatorGrantRevoke[1])); }
    catch (error) { return identityErrorResponse(res, error); }
  }
  if (req.method === 'GET' && pathname === '/api/auth/identity-links/google/start') {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    try { return await authService.beginGoogleIdentityLink(req, res, user); }
    catch (error) { return identityErrorResponse(res, error); }
  }
  if (req.method === 'GET' && pathname === '/api/auth/identity-links/microsoft/start') {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    try { return await authService.beginMicrosoftIdentityLink(req, res, user); }
    catch (error) { return identityErrorResponse(res, error); }
  }
  const identityDecision = pathname.match(/^\/api\/auth\/identity-links\/([0-9a-f-]+)\/decision$/i);
  if (req.method === 'POST' && identityDecision) {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    if (isDemoAccount) return denyDemoIdentityAdministration(res);
    try {
      const result = await authService.reviewIdentityLink(user.id, identityDecision[1], (await body(req)).decision);
      return json(res, result.status === 'approved' || result.status === 'rejected' ? 200 : 409, result);
    } catch (error) { return identityErrorResponse(res, error); }
  }
  const identityUnlink = pathname.match(/^\/api\/auth\/identity-links\/([0-9a-f-]+)$/i);
  if (req.method === 'DELETE' && identityUnlink) {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    if (isDemoAccount) return denyDemoIdentityAdministration(res);
    try { return json(res, 200, await authService.unlinkIdentity(user.id, identityUnlink[1])); }
    catch (error) { return identityErrorResponse(res, error); }
  }
  if (req.method === 'GET' && pathname === '/api/me') {
    return json(res, 200, user ? {authenticated: true, user} : {authenticated: false});
  }
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    await authService.logout(req, res, user);
    return json(res, 200, {ok: true});
  }
  if (req.method === 'PATCH' && pathname === '/api/profile') {
    if (!user) return json(res, 401, {error: 'Authentication required.'});
    const profile = await authService.updateProfile(user.id, await body(req));
    return json(res, 200, {profile});
  }
  if (!user) return json(res, 401, {error: 'Authentication required.'});
  if (await handleCampusResponse(res, () => campusFeatures.handle(req, user, () => body(req)))) return true;

  if (req.method === 'GET' && pathname === '/api/notion/config') return json(res, 200, notionConfigStatus());
  if (req.method === 'GET' && pathname === '/api/notion/status') return json(res, 200, await checkConnection());
  if (req.method === 'GET' && pathname === '/api/notion/opportunities') {
    try { return json(res, 200, { events: await getOpportunities(), syncedAt: new Date().toISOString() }); }
    catch (error) { return json(res, error.status || 503, { error: error.message, code: error.code || 'NOTION_UNAVAILABLE' }); }
  }
  if (req.method === 'POST' && pathname === '/api/notion/opportunities') {
    if (!requireRole(user, 'coordinator', res)) return true;
    try { return json(res, 201, { event: await createOpportunity(await body(req)) }); }
    catch (error) { return json(res, error.status || 503, { error: error.message, code: error.code || 'NOTION_UNAVAILABLE' }); }
  }
  if (req.method === 'POST' && pathname === '/api/chatbot') {
    try {
      const { message, history, context } = await body(req);
      if (typeof message !== 'string' || !message.trim()) return json(res, 400, { error: 'Message is required.' });
      if (message.length > 1200) return json(res, 400, { error: 'Messages must be 1,200 characters or fewer.' });
      const campusContext = createAssistantContext(context, user.profile, user.role, message);
      const result = await chatbotResponder(message, history, campusContext);
      return json(res, 200, result);
    } catch (error) {
      console.error('CampusNext assistant request failed.', {name: error?.name || 'Error'});
      return json(res, error.status || 500, { error: 'CampusNext assistant request failed. Please try again.' });
    }
  }

  // Event Submission with AI Moderation
  if (req.method === 'POST' && pathname === '/api/events/submit') {
    if (!requireRole(user, 'coordinator', res)) return true;
    try {
      const eventData = await body(req);
      const moderation = await eventModerator(eventData);

      if (moderation?.status === 'manual_review' ||
          !['approved', 'rejected'].includes(moderation?.status) ||
          typeof moderation?.approved !== 'boolean') {
        let event;
        try {
          event = await opportunityPublisher({...eventData, published: false});
        } catch (error) {
          console.error('CampusNext event draft could not be saved.', {
            name: typeof error?.name === 'string' ? error.name.slice(0, 60) : 'Error',
            ...(Number.isInteger(error?.status) ? {status: error.status} : {})
          });
          return json(res, 503, {error: 'Moderation is unavailable and the event could not be saved for manual review.', code: 'EVENT_REVIEW_UNAVAILABLE'});
        }
        if (event?.published !== false) {
          return json(res, 409, {error: 'The event was not changed because a matching published record already exists.', code: 'EVENT_REVIEW_CONFLICT'});
        }
        return json(res, 202, {event, moderation, status: 'pending_review', message: 'Saved as an unpublished draft for manual review.'});
      }

      if (moderation.status === 'approved' && moderation.approved === true) {
        const event = await opportunityPublisher({...eventData, published: true});
        if (event?.published !== true) {
          return json(res, 409, {error: 'The matching event remains an unpublished draft and needs manual review.', code: 'EVENT_REVIEW_CONFLICT'});
        }
        await notificationSender({
          to: eventData.organizerEmail,
          whatsapp: eventData.organizerPhone,
          type: 'event_approved',
          data: { eventTitle: eventData.title, eventId: event.id }
        });
        return json(res, 201, { event, moderation, message: 'Event approved and published' });
      } else if (moderation.status === 'rejected' && moderation.approved === false) {
        await notificationSender({
          to: eventData.organizerEmail,
          whatsapp: eventData.organizerPhone,
          type: 'event_rejected',
          data: { eventTitle: eventData.title, reasons: moderation.reasons }
        });
        return json(res, 400, { moderation, message: 'Event rejected', reasons: moderation.reasons });
      }
      return json(res, 503, {error: 'Moderation result could not be verified. Please try again.', code: 'EVENT_REVIEW_UNAVAILABLE'});
    } catch (error) {
      const status = [400, 413, 415].includes(error.status) ? error.status : 500;
      return json(res, status, {
        error: status === 500 ? 'Event submission failed. Please try again.' : 'The event submission could not be processed.',
        code: 'EVENT_SUBMISSION_FAILED'
      });
    }
  }

  // Student Registration with Eligibility Check
  if (req.method === 'POST' && pathname === '/api/events/register') {
    if (!requireRole(user, 'student', res)) return true;
    try {
      const input = await body(req);
      const registration = await campusFeatures.registerExisting(user, input);
      if (registration.status === 'confirmed' && registration.freshRegistration) {
        await sendNotification({
          to: user.email,
          whatsapp: input.studentPhone || '',
          type: 'registration_confirmed',
          data: {eventTitle: registration.event_title, eventDate: registration.event_date, venue: registration.venue}
        });
      }
      const message = registration.status === 'waitlisted'
        ? 'The event is full. You have been added to the waitlist.'
        : registration.status === 'attended'
          ? 'Attendance is already confirmed for this event.'
          : 'Registration confirmed.';
      return json(res, 200, {
        message, eligibility: registration.eligibility, registrationStatus: registration.status,
        waitlistPosition: registration.waitlist_position, checkInToken: registration.checkInToken
      });
    } catch (error) {
      console.error('Event registration failed.', {name: error?.name || 'Error', status: error?.status || 500});
      return json(res, error.status || 500, {
        error: error.status ? error.message : 'Event registration failed. Please try again.',
        ...(Array.isArray(error.details) ? {unmetRequirements: error.details} : {})
      });
    }
  }

  const match = pathname.match(/^\/api\/notion\/opportunities\/([a-f\d-]+)$/i);
  if (req.method === 'PATCH' && match) {
    if (!requireRole(user, 'coordinator', res)) return true;
    try { return json(res, 200, { event: await updateOpportunityDeadline(match[1], await body(req)) }); }
    catch (error) { return json(res, error.status || 503, { error: error.message, code: error.code || 'NOTION_UNAVAILABLE' }); }
  }
  return false;
}
export function createCampusServer({database = null, authService = null, chatbotResponder = getChatbotResponse,
  eventProvider = getOpportunities, eventModerator = moderateEvent,
  opportunityPublisher = createOpportunity, notificationSender = sendNotification,
  rateLimiter: suppliedRateLimiter = null} = {}) {
  const auth = authService || createAuthService({database});
  const campusFeatures = createCampusFeatures(database, {eventProvider});
  const rateLimiter = suppliedRateLimiter || createRateLimiter(database);
  const eventServices = {eventModerator, opportunityPublisher, notificationSender};
  const server = http.createServer(async (req, res) => {
    try {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (pathname.startsWith('/api/')) {
        const handled = await api(req, res, pathname, auth, chatbotResponder, campusFeatures, rateLimiter, eventServices);
        if (handled !== false) return;
        return json(res, 404, { error: 'API route not found' });
      }
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(405, { ...SECURITY_HEADERS, 'Allow': 'GET, HEAD' });
        res.end('Method not allowed');
        return;
      }
      const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (!assets.has(path.relative(root, file))) { res.writeHead(404, SECURITY_HEADERS); res.end('Not found'); return; }
      const content = await readFile(file);
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      if (req.method === 'HEAD') { res.end(); return; }
      res.end(content);
    } catch (error) {
      if (!res.headersSent) {
        const isSafeClientError = Number.isInteger(error?.status) && error.status >= 400 && error.status < 500;
        const status = isSafeClientError ? error.status : error instanceof SyntaxError ? 400 : 500;
        json(res, status, {error: isSafeClientError ? error.message : 'Request failed. Please try again.'});
      }
      else res.end();
    }
  });
  if (database) {
    const rateLimitCleanupTimer = setInterval(() => {
      rateLimiter.cleanup().catch(error => {
        console.error('Campus rate-limit cleanup failed.', {name: error?.name || 'Error'});
      });
    }, 60_000);
    const reminderTimer = setInterval(() => {
      campusFeatures.processReminders().catch(error => {
        console.error('Campus reminder sweep failed.', {name: error?.name || 'Error'});
      });
    }, 60_000);
    const coordinatorGrantExpiryTimer = setInterval(() => {
      auth.processCoordinatorGrantExpiries().catch(error => {
        console.error('Coordinator grant expiry sweep failed.', {name: error?.name || 'Error'});
      });
    }, 60_000);
    rateLimitCleanupTimer.unref();
    reminderTimer.unref();
    coordinatorGrantExpiryTimer.unref();
    server.once('close', () => {
      clearInterval(rateLimitCleanupTimer);
      clearInterval(reminderTimer);
      clearInterval(coordinatorGrantExpiryTimer);
    });
  }
  return server;
}

export function installGracefulShutdown(server, database, {signals = process, logger = console, graceMs = 10000} = {}) {
  let shutdownPromise;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = new Promise(resolve => {
      const deadline = setTimeout(() => server.closeAllConnections?.(), Math.max(0, graceMs));
      deadline.unref?.();
      server.closeIdleConnections?.();
      server.close(async error => {
        clearTimeout(deadline);
        if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') {
          logger.error('CampusNext HTTP server shutdown reported an error.',
            typeof error.code === 'string' ? {code: error.code} : {});
        }
        try { await database?.end?.(); }
        catch (poolError) {
          logger.error('CampusNext PostgreSQL pool could not be drained.',
            typeof poolError?.code === 'string' ? {code: poolError.code} : {});
        }
        resolve();
      });
    });
    return shutdownPromise;
  };
  const onShutdownSignal = () => { void shutdown(); };
  signals.once('SIGINT', onShutdownSignal);
  signals.once('SIGTERM', onShutdownSignal);
  return {
    shutdown,
    dispose() {
      signals.removeListener('SIGINT', onShutdownSignal);
      signals.removeListener('SIGTERM', onShutdownSignal);
    }
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await loadEnv(root);
  const port = Number(process.env.PORT || 4173);
  const database = createDatabase();
  let server;
  let shutdownController;
  try {
    if (process.env.NODE_ENV === 'production' && !database) throw new Error('DATABASE_URL is required in production.');
    const authService = createAuthService({database});
    const rateLimiter = createRateLimiter(database);
    if (database) await verifyMigrations(database);
    server = createCampusServer({database, authService, rateLimiter});
    shutdownController = installGracefulShutdown(server, database);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, process.env.HOST || '127.0.0.1', resolve);
    });
    console.log(`CampusNext is ready on http://${process.env.HOST || '127.0.0.1'}:${port}`);
  } catch {
    shutdownController?.dispose();
    if (database) {
      try { await database.end(); }
      catch { console.error('CampusNext startup failed and the database pool could not be closed.'); }
    }
    console.error('CampusNext startup failed. Check database connectivity and migration state.');
    process.exitCode = 1;
  }
}
