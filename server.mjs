import { createServer } from 'node:http';
import { createReadStream, promises as fs } from 'node:fs';
import { createHash, pbkdf2 as pbkdf2Callback, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStore } from './src/domain.mjs';
import nodemailer from 'nodemailer';

const pbkdf2 = promisify(pbkdf2Callback);
const root = fileURLToPath(new URL('.', import.meta.url));
const publicRoot = resolve(root);
const dataRoot = resolve(process.env.DATA_DIR || resolve(root, 'data'));
const registryPath = resolve(dataRoot, 'registry.json');
const organizersPath = resolve(dataRoot, 'organizers.json');
const emailVerificationsPath = resolve(dataRoot, 'email-verifications.json');
const mailTransport = process.env.SMTP_HOST ? nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: process.env.SMTP_SECURE === 'true',
  auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD || '' } : undefined
}) : null;
const verificationFrom = process.env.SMTP_FROM || process.env.SMTP_USER;
const sessions = new Map();
const organizerSessions = new Map();
const mimeTypes = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json; charset=utf-8' };
const rateLimits = new Map();

await fs.mkdir(dataRoot, { recursive: true });

const publicRegistrationEnabled = process.env.ALLOW_PUBLIC_REGISTRATION !== 'false';
const bootstrapAdminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const bootstrapAdminPassword = String(process.env.ADMIN_PASSWORD || '');
if (Boolean(bootstrapAdminEmail) !== Boolean(bootstrapAdminPassword)) throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD to bootstrap the administrator account.');
const bootstrapAdminClubName = String(process.env.ADMIN_CLUB_NAME || 'Swish').trim().slice(0, 80) || 'Swish';

async function readJson(path, fallback) {
  try { return JSON.parse(await fs.readFile(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function writeJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(temporary, path);
}

async function getRegistry() {
  return readJson(registryPath, { users: [], clubs: [] });
}

async function ensureBootstrapAdmin() {
  if (!bootstrapAdminEmail || !bootstrapAdminPassword) return;
  if (!validEmail(bootstrapAdminEmail) || bootstrapAdminPassword.length < 12) {
    throw new Error('ADMIN_EMAIL must be valid and ADMIN_PASSWORD must contain at least 12 characters.');
  }
  const registry = await getRegistry();
  let user = registry.users.find(item => item.email === bootstrapAdminEmail);
  let club = user && registry.clubs.find(item => item.id === user.clubId);
  let changed = false;
  if (!club) {
    club = { id: randomUUID(), name: bootstrapAdminClubName, tagline: '', color: '#347a58', logo: null, createdAt: new Date().toISOString(), inviteHash: null };
    registry.clubs.push(club);
    changed = true;
  }
  if (!user) {
    user = { id: randomUUID(), email: bootstrapAdminEmail, emailVerified: true, clubId: club.id, role: 'admin', ...(await hashPassword(bootstrapAdminPassword)) };
    registry.users.push(user);
    changed = true;
  } else {
    if (user.clubId !== club.id) { user.clubId = club.id; changed = true; }
    if (user.role !== 'admin') { user.role = 'admin'; changed = true; }
    if (user.emailVerified !== true) { user.emailVerified = true; changed = true; }
    if (!user.salt || !user.hash || !await verifyPassword(bootstrapAdminPassword, user)) { Object.assign(user, await hashPassword(bootstrapAdminPassword)); changed = true; }
  }
  if (changed) await writeJson(registryPath, registry);
}

async function getOrganizers() {
  return readJson(organizersPath, []);
}

async function getEmailVerifications() {
  return readJson(emailVerificationsPath, []);
}

async function sendVerificationCode(email, code) {
  if (!mailTransport || !verificationFrom) throw Object.assign(new Error('La validation par courriel n’est pas configurée. Contactez l’administrateur du serveur.'), { status: 503 });
  await mailTransport.sendMail({
    from: verificationFrom,
    to: email,
    subject: 'Votre code de validation Swish',
    text: `Votre code de validation Swish est : ${code}\n\nIl est valide pendant 15 minutes. Si vous n’avez pas demandé de création de compte, ignorez ce message.`,
    html: `<p>Votre code de validation Swish est :</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${code}</p><p>Il est valide pendant 15 minutes. Si vous n’avez pas demandé de création de compte, ignorez ce message.</p>`
  });
}

function send(response, status, value, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(JSON.stringify(value));
}

async function body(request) {
  let raw = '';
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 6 * 1024 * 1024) throw Object.assign(new Error('Requête trop volumineuse.'), { status: 413 });
  }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('JSON invalide.'), { status: 400 }); }
}

function allowRequest(request, response) {
  const origin = request.headers.origin;
  const host = request.headers.host;
  let originUrl;
  try { originUrl = origin ? new URL(origin) : null; } catch { send(response, 403, { error: 'Origine refusée.' }); return false; }
  if (!host || originUrl && (originUrl.host !== host || originUrl.protocol !== 'https:' && originUrl.hostname !== 'localhost' && originUrl.hostname !== '127.0.0.1')) {
    send(response, 403, { error: 'Origine refusée.' });
    return false;
  }
  return true;
}

function limited(request, response, path) {
  const authRoute = ['/api/auth/login', '/api/auth/register', '/api/auth/join', '/api/auth/verify-email', '/api/auth/account/verify-email', '/api/organizer/login'].includes(path);
  if (!authRoute) return false;
  const address = `${request.socket.remoteAddress || 'unknown'}:${path}`;
  const limit = 30;
  const now = Date.now();
  const record = rateLimits.get(address) || { start: now, count: 0 };
  if (now - record.start > 60_000) { record.start = now; record.count = 0; }
  record.count += 1;
  rateLimits.set(address, record);
  if (record.count <= limit) return false;
  send(response, 429, { error: 'Trop de requêtes. Réessayez dans une minute.' });
  return true;
}

function cookie(token, maxAge = 60 * 60 * 24 * 14) {
  const secure = process.env.COOKIE_SECURE === 'false' ? '' : '; Secure';
  return `swish_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

function sessionFor(request) {
  const token = request.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith('swish_session='))?.slice('swish_session='.length);
  const session = token && sessions.get(token);
  if (!session || session.expiresAt < Date.now()) { if (token) sessions.delete(token); return null; }
  return { ...session, token };
}

function organizerSessionFor(request) {
  const token = request.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith('swish_organizer='))?.slice('swish_organizer='.length);
  const session = token && organizerSessions.get(token);
  if (!session || session.expiresAt < Date.now()) { if (token) organizerSessions.delete(token); return null; }
  return { ...session, token };
}

function organizerCookie(token, maxAge = 60 * 60 * 24 * 14) {
  const secure = process.env.COOKIE_SECURE === 'false' ? '' : '; Secure';
  return `swish_organizer=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = await pbkdf2(password, salt, 310_000, 32, 'sha256');
  return { salt, hash: hash.toString('hex') };
}

async function verifyPassword(password, credential) {
  const calculated = await hashPassword(password, credential.salt);
  const expected = Buffer.from(credential.hash, 'hex');
  const actual = Buffer.from(calculated.hash, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function canManageClub(user) {
  return user?.role === 'owner' || user?.role === 'admin';
}

await ensureBootstrapAdmin();

async function handleApi(request, response, url) {
  if (!allowRequest(request, response)) return;
  const method = request.method;
  const path = url.pathname;
  if (limited(request, response, path)) return;
  if (method === 'GET' && path === '/api/health') return send(response, 200, { status: 'ok' });
  if (method === 'GET' && path === '/api/config') return send(response, 200, { allowPublicRegistration: publicRegistrationEnabled });

  if (method === 'POST' && path === '/api/auth/register') {
    if (!publicRegistrationEnabled) return send(response, 403, { error: 'La création publique de comptes est désactivée.' });
    const input = await body(request);
    const email = String(input.email || '').trim().toLowerCase();
    const password = String(input.password || '');
    const clubName = String(input.clubName || '').trim().slice(0, 80);
    if (!validEmail(email) || password.length < 12 || !clubName) return send(response, 400, { error: 'Indiquez le club, un courriel valide et un mot de passe de 12 caractères minimum.' });
    const registry = await getRegistry();
    if (registry.users.some(user => user.email === email)) return send(response, 409, { error: 'Ce courriel possède déjà un compte.' });
    const verifications = await getEmailVerifications();
    const verificationIndex = verifications.findIndex(item => item.email === email && item.expiresAt > Date.now());
    const verification = verifications[verificationIndex];
    if (!verification || verification.codeHash !== createHash('sha256').update(`${verification.salt}:${String(input.code || '')}`).digest('hex')) {
      if (verification) {
        verification.attempts = (verification.attempts || 0) + 1;
        if (verification.attempts >= 5) verifications.splice(verificationIndex, 1);
        await writeJson(emailVerificationsPath, verifications);
      }
      return send(response, 400, { error: 'Code de validation invalide ou expiré.' });
    }
    const club = { id: randomUUID(), name: clubName, tagline: '', color: '#347a58', logo: null, createdAt: new Date().toISOString(), inviteHash: null };
    const user = { id: randomUUID(), email, emailVerified: true, clubId: club.id, role: 'owner', ...(await hashPassword(password)) };
    registry.clubs.push(club);
    registry.users.push(user);
    await writeJson(registryPath, registry);
    await writeJson(emailVerificationsPath, verifications.filter(item => item.email !== email));
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { userId: user.id, clubId: club.id, expiresAt: Date.now() + 14 * 86400_000 });
    return send(response, 201, { user: { email, role: user.role }, club: { id: club.id, name: club.name, tagline: club.tagline, color: club.color, logo: club.logo } }, { 'set-cookie': cookie(token) });
  }

  if (method === 'POST' && path === '/api/auth/verify-email') {
    if (!publicRegistrationEnabled) return send(response, 403, { error: 'La création publique de comptes est désactivée.' });
    const input = await body(request);
    const email = String(input.email || '').trim().toLowerCase();
    if (!validEmail(email)) return send(response, 400, { error: 'Indiquez une adresse courriel valide.' });
    const registry = await getRegistry();
    if (registry.users.some(user => user.email === email)) return send(response, 409, { error: 'Ce courriel possède déjà un compte.' });
    if ((!mailTransport || !verificationFrom) && !process.env.EMAIL_VERIFICATION_TEST_CODE) return send(response, 503, { error: 'La validation par courriel n’est pas configurée. Contactez l’administrateur du serveur.' });
    const now = Date.now();
    const verifications = await getEmailVerifications();
    const recent = verifications.find(item => item.email === email && now - item.createdAt < 60_000 && item.expiresAt > now);
    if (recent) return send(response, 429, { error: 'Un code vient d’être envoyé. Réessayez dans une minute.' });
    const code = process.env.EMAIL_VERIFICATION_TEST_CODE || String(randomInt(0, 1_000_000)).padStart(6, '0');
    const salt = randomBytes(16).toString('hex');
    const codeHash = createHash('sha256').update(`${salt}:${code}`).digest('hex');
    const pending = verifications.filter(item => item.email !== email && item.expiresAt > now);
    pending.push({ email, codeHash, salt, attempts: 0, createdAt: now, expiresAt: now + 15 * 60_000 });
    await writeJson(emailVerificationsPath, pending);
    if (!process.env.EMAIL_VERIFICATION_TEST_CODE) {
      try { await sendVerificationCode(email, code); }
      catch (error) {
        await writeJson(emailVerificationsPath, pending.filter(item => item.email !== email));
        return send(response, 502, { error: 'Impossible d’envoyer le courriel de validation. Vérifiez la configuration SMTP.' });
      }
    }
    return send(response, 200, { ok: true, message: 'Code envoyé. Il est valide 15 minutes.' });
  }

  if (method === 'POST' && path === '/api/auth/login') {
    const input = await body(request);
    const email = String(input.email || '').trim().toLowerCase();
    const registry = await getRegistry();
    const user = registry.users.find(item => item.email === email);
    if (!user || !await verifyPassword(String(input.password || ''), user)) return send(response, 401, { error: 'Courriel ou mot de passe incorrect.' });
    const club = registry.clubs.find(item => item.id === user.clubId);
    if (!club) return send(response, 401, { error: 'Espace club introuvable.' });
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { userId: user.id, clubId: club.id, expiresAt: Date.now() + 14 * 86400_000 });
    return send(response, 200, { user: { email, role: user.role }, club: { id: club.id, name: club.name, tagline: club.tagline || '', color: club.color || '#347a58', logo: club.logo || null } }, { 'set-cookie': cookie(token) });
  }

  if (method === 'POST' && path === '/api/organizer/login') {
    const input = await body(request);
    const token = String(input.token || '');
    const password = String(input.password || '');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const organizer = (await getOrganizers()).find(item => item.tokenHash === tokenHash);
    if (!organizer || password.length > 1024 || !await verifyPassword(password, organizer)) return send(response, 401, { error: 'Lien ou mot de passe incorrect.' });
    const sessionToken = randomBytes(32).toString('hex');
    organizerSessions.set(sessionToken, { clubId: organizer.clubId, contestId: organizer.contestId, tokenHash: organizer.tokenHash, expiresAt: Date.now() + 14 * 86400_000 });
    return send(response, 200, { ok: true }, { 'set-cookie': organizerCookie(sessionToken) });
  }

  const organizerSession = organizerSessionFor(request);
  if (method === 'GET' && path === '/api/organizer/store') {
    if (!organizerSession) return send(response, 401, { error: 'Connexion organisateur requise.' });
    const activeCredential = (await getOrganizers()).find(item => item.clubId === organizerSession.clubId && item.contestId === organizerSession.contestId);
    if (!activeCredential || organizerSession.tokenHash !== activeCredential.tokenHash) return send(response, 401, { error: 'Cet accès organisateur a été révoqué.' });
    const store = await readJson(resolve(dataRoot, `${organizerSession.clubId}.json`), { contests: [], activeContestId: null });
    const contest = store.contests.find(item => item.id === organizerSession.contestId);
    if (!contest) return send(response, 404, { error: 'Concours introuvable.' });
    return send(response, 200, { contests: [contest], activeContestId: contest.id });
  }
  if (method === 'PUT' && path === '/api/organizer/store') {
    if (!organizerSession) return send(response, 401, { error: 'Connexion organisateur requise.' });
    const activeCredential = (await getOrganizers()).find(item => item.clubId === organizerSession.clubId && item.contestId === organizerSession.contestId);
    if (!activeCredential || organizerSession.tokenHash !== activeCredential.tokenHash) return send(response, 401, { error: 'Cet accès organisateur a été révoqué.' });
    const input = await body(request);
    try {
      const submitted = validateStore(input);
      if (submitted.contests.length !== 1 || submitted.contests[0].id !== organizerSession.contestId) {
        return send(response, 400, { error: 'Seul le concours attribué peut être modifié.' });
      }
      const storePath = resolve(dataRoot, `${organizerSession.clubId}.json`);
      const store = await readJson(storePath, { contests: [], activeContestId: null });
      const contestIndex = store.contests.findIndex(item => item.id === organizerSession.contestId);
      if (contestIndex < 0) return send(response, 404, { error: 'Concours introuvable.' });
      const existingContest = store.contests[contestIndex];
      store.contests[contestIndex] = {
        ...submitted.contests[0],
        id: existingContest.id,
        name: existingContest.name,
        category: existingContest.category,
        contestFormat: existingContest.contestFormat,
        createdAt: existingContest.createdAt
      };
      await writeJson(storePath, store);
      return send(response, 200, { ok: true, savedAt: new Date().toISOString() });
    } catch (error) { return send(response, 400, { error: error.message || 'Données invalides.' }); }
  }

  const session = sessionFor(request);
  const publicMatch = path.match(/^\/api\/public\/([A-Za-z0-9_-]{20,80})$/);
  if (method === 'GET' && publicMatch) {
    const registry = await getRegistry();
    const club = registry.clubs.find(item => item.publicToken === publicMatch[1] && item.publicExpiresAt > Date.now());
    if (!club) return send(response, 404, { error: 'Lien expiré ou invalide.' });
    const store = await readJson(resolve(dataRoot, `${club.id}.json`), { contests: [], activeContestId: null });
    const contest = store.contests.find(item => item.id === club.publicContestId) || store.contests.find(item => item.id === store.activeContestId) || store.contests[0];
    return send(response, 200, { clubName: club.name, contestName: contest ? `${contest.name} · ${contest.category || 'Open'}` : 'Aucun concours', players: (contest?.players || []).filter(player => player.status === 'completed').sort((a, b) => b.score - a.score || b.made - a.made || a.name.localeCompare(b.name)).map(player => ({ name: player.name, score: player.score, made: player.made })) });
  }

  if (method === 'POST' && path === '/api/auth/join') {
    if (!publicRegistrationEnabled) return send(response, 403, { error: 'La création publique de comptes est désactivée.' });
    const input = await body(request);
    const email = String(input.email || '').trim().toLowerCase();
    const password = String(input.password || '');
    const registry = await getRegistry();
    const codeHash = createHash('sha256').update(String(input.inviteCode || '')).digest('hex');
    const club = registry.clubs.find(item => item.inviteHash && item.inviteExpiresAt > Date.now() && item.inviteHash === codeHash);
    if (!club) return send(response, 400, { error: 'Code d’invitation invalide ou expiré.' });
    if (!validEmail(email) || password.length < 12) return send(response, 400, { error: 'Courriel invalide ou mot de passe inférieur à 12 caractères.' });
    if (registry.users.some(user => user.email === email)) return send(response, 409, { error: 'Ce courriel possède déjà un compte.' });
    const user = { id: randomUUID(), email, clubId: club.id, role: 'member', ...(await hashPassword(password)) };
    registry.users.push(user);
    club.inviteHash = null;
    club.inviteExpiresAt = null;
    await writeJson(registryPath, registry);
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { userId: user.id, clubId: club.id, expiresAt: Date.now() + 14 * 86400_000 });
    return send(response, 201, { user: { email, role: user.role }, club: { id: club.id, name: club.name, tagline: club.tagline || '', color: club.color || '#347a58', logo: club.logo || null } }, { 'set-cookie': cookie(token) });
  }

  if (method === 'GET' && path === '/api/auth/me') {
    if (!session) return send(response, 401, { error: 'Connexion requise.' });
    const registry = await getRegistry();
    const user = registry.users.find(item => item.id === session.userId);
    const club = registry.clubs.find(item => item.id === session.clubId);
    return user && club ? send(response, 200, { user: { email: user.email, role: user.role }, club: { id: club.id, name: club.name, tagline: club.tagline || '', color: club.color || '#347a58', logo: club.logo || null } }) : send(response, 401, { error: 'Session invalide.' });
  }
  if (method === 'POST' && path === '/api/auth/logout') {
    if (session) sessions.delete(session.token);
    return send(response, 200, { ok: true }, { 'set-cookie': cookie('', 0) });
  }
  if (!session) return send(response, 401, { error: 'Connectez-vous à l’espace de votre club pour synchroniser les données.' });

  if (method === 'POST' && path === '/api/club/accounts') {
    const input = await body(request);
    const registry = await getRegistry();
    const administrator = registry.users.find(item => item.id === session.userId);
    if (!canManageClub(administrator)) return send(response, 403, { error: 'Réservé à un administrateur du club.' });
    const email = String(input.email || '').trim().toLowerCase();
    const password = String(input.password || '');
    if (!validEmail(email) || password.length < 12 || password.length > 1024) return send(response, 400, { error: 'Indiquez un courriel valide et un mot de passe de 12 caractères minimum.' });
    if (registry.users.some(user => user.email === email)) return send(response, 409, { error: 'Ce courriel possède déjà un compte.' });
    const club = registry.clubs.find(item => item.id === session.clubId);
    if (!club) return send(response, 404, { error: 'Espace club introuvable.' });
    const user = { id: randomUUID(), email, emailVerified: true, clubId: club.id, role: 'member', ...(await hashPassword(password)) };
    registry.users.push(user);
    await writeJson(registryPath, registry);
    return send(response, 201, { user: { email: user.email, role: user.role } });
  }
  if (method === 'POST' && path === '/api/auth/account/verify-email') {
    const input = await body(request);
    const email = String(input.email || '').trim().toLowerCase();
    if (!validEmail(email)) return send(response, 400, { error: 'Indiquez une adresse courriel valide.' });
    const registry = await getRegistry();
    if (registry.users.some(user => user.email === email && user.id !== session.userId)) return send(response, 409, { error: 'Ce courriel possède déjà un compte.' });
    if ((!mailTransport || !verificationFrom) && !process.env.EMAIL_VERIFICATION_TEST_CODE) return send(response, 503, { error: 'La validation par courriel n’est pas configurée. Contactez l’administrateur du serveur.' });
    const now = Date.now();
    const verifications = await getEmailVerifications();
    const recent = verifications.find(item => item.email === email && now - item.createdAt < 60_000 && item.expiresAt > now);
    if (recent) return send(response, 429, { error: 'Un code vient d’être envoyé. Réessayez dans une minute.' });
    const code = process.env.EMAIL_VERIFICATION_TEST_CODE || String(randomInt(0, 1_000_000)).padStart(6, '0');
    const salt = randomBytes(16).toString('hex');
    const codeHash = createHash('sha256').update(`${salt}:${code}`).digest('hex');
    const pending = verifications.filter(item => item.email !== email && item.expiresAt > now);
    pending.push({ email, codeHash, salt, attempts: 0, createdAt: now, expiresAt: now + 15 * 60_000 });
    await writeJson(emailVerificationsPath, pending);
    if (!process.env.EMAIL_VERIFICATION_TEST_CODE) {
      try { await sendVerificationCode(email, code); }
      catch { await writeJson(emailVerificationsPath, pending.filter(item => item.email !== email)); return send(response, 502, { error: 'Impossible d’envoyer le courriel de validation. Vérifiez la configuration SMTP.' }); }
    }
    return send(response, 200, { ok: true, message: 'Code envoyé. Il est valide 15 minutes.' });
  }
  if (method === 'PUT' && path === '/api/auth/account') {
    const input = await body(request);
    const email = String(input.email || '').trim().toLowerCase();
    const currentPassword = String(input.currentPassword || '');
    const newPassword = String(input.newPassword || '');
    if (!validEmail(email) || !currentPassword || newPassword && newPassword.length < 12) return send(response, 400, { error: 'Adresse courriel invalide ou nouveau mot de passe inférieur à 12 caractères.' });
    const registry = await getRegistry();
    const user = registry.users.find(item => item.id === session.userId);
    if (!user || !await verifyPassword(currentPassword, user)) return send(response, 401, { error: 'Le mot de passe actuel est incorrect.' });
    if (registry.users.some(item => item.email === email && item.id !== user.id)) return send(response, 409, { error: 'Ce courriel possède déjà un compte.' });
    if (email !== user.email) {
      const verifications = await getEmailVerifications();
      const verificationIndex = verifications.findIndex(item => item.email === email && item.expiresAt > Date.now());
      const verification = verifications[verificationIndex];
      if (!verification || verification.codeHash !== createHash('sha256').update(`${verification.salt}:${String(input.code || '')}`).digest('hex')) {
        if (verification) {
          verification.attempts = (verification.attempts || 0) + 1;
          if (verification.attempts >= 5) verifications.splice(verificationIndex, 1);
          await writeJson(emailVerificationsPath, verifications);
        }
        return send(response, 400, { error: 'Code de validation invalide ou expiré.' });
      }
      user.email = email;
      user.emailVerified = true;
      await writeJson(emailVerificationsPath, verifications.filter(item => item.email !== email));
    }
    if (newPassword) Object.assign(user, await hashPassword(newPassword));
    await writeJson(registryPath, registry);
    return send(response, 200, { ok: true, user: { email: user.email, role: user.role } });
  }

  if (method === 'POST' && path === '/api/club/contest-organizer') {
    const input = await body(request);
    const contestId = String(input.contestId || '');
    const password = String(input.password || '');
    const registry = await getRegistry();
    const user = registry.users.find(item => item.id === session.userId);
    if (!canManageClub(user)) return send(response, 403, { error: 'Réservé à un administrateur du club.' });
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(contestId) || password.length < 12) return send(response, 400, { error: 'Indiquez un concours valide et un mot de passe de 12 caractères minimum.' });
    const store = await readJson(resolve(dataRoot, `${session.clubId}.json`), { contests: [], activeContestId: null });
    if (!store.contests.some(contest => contest.id === contestId)) return send(response, 404, { error: 'Concours introuvable.' });
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const credentials = await hashPassword(password);
    const organizers = await getOrganizers();
    const updated = organizers.filter(item => item.clubId !== session.clubId || item.contestId !== contestId);
    updated.push({ clubId: session.clubId, contestId, tokenHash, ...credentials });
    await writeJson(organizersPath, updated);
    for (const [sessionToken, organizerSession] of organizerSessions) {
      if (organizerSession.clubId === session.clubId && organizerSession.contestId === contestId) organizerSessions.delete(sessionToken);
    }
    return send(response, 201, { token });
  }

  if (method === 'GET' && path === '/api/store') {
    const store = await readJson(resolve(dataRoot, `${session.clubId}.json`), { contests: [], activeContestId: null });
    return send(response, 200, store);
  }
  if (method === 'PUT' && path === '/api/store') {
    const input = await body(request);
    try {
      const store = validateStore(input);
      await writeJson(resolve(dataRoot, `${session.clubId}.json`), store);
      const registry = await getRegistry();
      const club = registry.clubs.find(item => item.id === session.clubId);
      if (club?.publicToken) {
        const activeContest = store.contests.find(contest => contest.id === store.activeContestId);
        club.publicContestId = activeContest?.id || null;
        await writeJson(registryPath, registry);
      }
      return send(response, 200, { ok: true, savedAt: new Date().toISOString() });
    } catch (error) { return send(response, 400, { error: error.message || 'Données invalides.' }); }
  }
  if (method === 'PUT' && path === '/api/club/branding') {
    const input = await body(request);
    const registry = await getRegistry();
    const club = registry.clubs.find(item => item.id === session.clubId);
    const user = registry.users.find(item => item.id === session.userId);
    if (!canManageClub(user) || !club) return send(response, 403, { error: 'Réservé à un administrateur du club.' });
    const name = String(input.name || '').trim().slice(0, 60);
    const tagline = String(input.tagline || '').trim().slice(0, 100);
    const color = /^#[0-9a-fA-F]{6}$/.test(input.color) ? input.color : '#347a58';
    const logo = typeof input.logo === 'string' && input.logo.startsWith('data:image/') && input.logo.length <= 700_000 ? input.logo : null;
    if (!name) return send(response, 400, { error: 'Le nom du club est obligatoire.' });
    Object.assign(club, { name, tagline, color, logo });
    await writeJson(registryPath, registry);
    return send(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/club/public-link') {
    const registry = await getRegistry();
    const user = registry.users.find(item => item.id === session.userId);
    const club = registry.clubs.find(item => item.id === session.clubId);
    if (!canManageClub(user) || !club) return send(response, 403, { error: 'Réservé à un administrateur du club.' });
    club.publicToken = randomBytes(24).toString('base64url');
    club.publicExpiresAt = Date.now() + 30 * 86400_000;
    const store = await readJson(resolve(dataRoot, `${club.id}.json`), { contests: [], activeContestId: null });
    club.publicContestId = store.activeContestId;
    await writeJson(registryPath, registry);
    return send(response, 201, { token: club.publicToken, expiresAt: new Date(club.publicExpiresAt).toISOString() });
  }
  if (method === 'POST' && path === '/api/club/invite') {
    const registry = await getRegistry();
    const club = registry.clubs.find(item => item.id === session.clubId);
    const user = registry.users.find(item => item.id === session.userId);
    if (!canManageClub(user) || !club) return send(response, 403, { error: 'Réservé à un administrateur du club.' });
    const code = randomBytes(18).toString('base64url');
    club.inviteHash = createHash('sha256').update(code).digest('hex');
    club.inviteExpiresAt = Date.now() + 7 * 86400_000;
    await writeJson(registryPath, registry);
    return send(response, 201, { code, expiresAt: new Date(club.inviteExpiresAt).toISOString() });
  }
  if (method === 'GET' && publicMatch) {
    const registry = await getRegistry();
    const club = registry.clubs.find(item => item.publicToken === publicMatch[1] && item.publicExpiresAt > Date.now());
    if (!club) return send(response, 404, { error: 'Lien expiré ou invalide.' });
    const store = await readJson(resolve(dataRoot, `${club.id}.json`), { contests: [], activeContestId: null });
    const contest = store.contests.find(item => item.id === club.publicContestId) || store.contests.find(item => item.id === store.activeContestId) || store.contests[0];
    return send(response, 200, { clubName: club.name, contestName: contest ? `${contest.name} · ${contest.category || 'Open'}` : 'Aucun concours', players: (contest?.players || []).filter(player => player.status === 'completed').sort((a, b) => b.score - a.score || b.made - a.made || a.name.localeCompare(b.name)).map(player => ({ name: player.name, score: player.score, made: player.made })) });
  }
  return send(response, 404, { error: 'Route inconnue.' });
}

const server = createServer(async (request, response) => {
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  response.setHeader('x-frame-options', 'DENY');
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    try { await handleApi(request, response, url); } catch (error) { send(response, error.status || 500, { error: error.status ? error.message : 'Erreur interne du serveur.' }); }
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return send(response, 405, { error: 'Méthode refusée.' });
  let pathname;
  try { pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname); } catch { response.writeHead(400); return response.end(); }
  if (pathname === '/administration') pathname = '/app.html';
  if (url.pathname === '/app.html' && url.searchParams.get('connexion') === '1') {
    response.writeHead(302, { location: '/administration', 'cache-control': 'no-store' });
    return response.end();
  }
  if (url.pathname === '/' && url.searchParams.has('organizer')) pathname = '/app.html';
  if (!['/index.html', '/app.html', '/administration', '/manifest.webmanifest', '/sw.js', '/public.html', '/privacy.html'].includes(pathname) && !pathname.startsWith('/src/')) { response.writeHead(404); return response.end('Not found'); }
  const file = resolve(publicRoot, `.${pathname}`);
  const allowedRoot = pathname.startsWith('/src/') ? resolve(publicRoot, 'src') + sep : publicRoot + sep;
  if (file !== publicRoot && !file.startsWith(allowedRoot)) { response.writeHead(403); return response.end(); }
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
    response.writeHead(200, { 'content-type': mimeTypes[extname(file)] || 'application/octet-stream', 'cache-control': extname(file) === '.html' || pathname === '/sw.js' ? 'no-cache' : 'public, max-age=3600' });
    if (request.method === 'HEAD') return response.end();
    createReadStream(file).pipe(response);
  } catch { response.writeHead(404); response.end('Not found'); }
});

const port = Number(process.env.PORT || 8080);
server.listen(port, '0.0.0.0');
