import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

async function startServer(overrides = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'swish-test-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ['server.mjs'], { env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, COOKIE_SECURE: 'false', EMAIL_VERIFICATION_TEST_CODE: '123456', ALLOW_PUBLIC_REGISTRATION: 'true', ADMIN_EMAIL: '', ADMIN_PASSWORD: '', ...overrides }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) break;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  return { base, child, dataDir };
}

function cookieFrom(response) {
  return response.headers.get('set-cookie').split(';')[0];
}

async function stopServer(server) {
  server.child.kill();
  await once(server.child, 'exit').catch(() => {});
  await rm(server.dataDir, { recursive: true, force: true });
}

test('public registration can be disabled while club administrators create member accounts', async t => {
  const server = await startServer({ ALLOW_PUBLIC_REGISTRATION: 'false', ADMIN_EMAIL: 'admin@example.test', ADMIN_PASSWORD: 'secure-admin-password', ADMIN_CLUB_NAME: 'Club Admin' });
  t.after(() => stopServer(server));
  const { base } = server;
  const config = await (await fetch(`${base}/api/config`)).json();
  assert.equal(config.allowPublicRegistration, false);
  const verify = await fetch(`${base}/api/auth/verify-email`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'public@example.test' }) });
  assert.equal(verify.status, 403);
  const register = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clubName: 'Public', email: 'public@example.test', password: 'public-secure-password', code: '123456' }) });
  assert.equal(register.status, 403);
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.test', password: 'secure-admin-password' }) });
  assert.equal(login.status, 200);
  const adminCookie = cookieFrom(login);
  const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie: adminCookie } })).json();
  assert.equal(me.user.role, 'admin');
  assert.equal(me.club.name, 'Club Admin');
  const created = await fetch(`${base}/api/club/accounts`, { method: 'POST', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'member@example.test', password: 'member-secure-password' }) });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).user.role, 'member');
  const memberLogin = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'member@example.test', password: 'member-secure-password' }) });
  assert.equal(memberLogin.status, 200);
  const forbidden = await fetch(`${base}/api/club/accounts`, { method: 'POST', headers: { cookie: cookieFrom(memberLogin), 'content-type': 'application/json' }, body: JSON.stringify({ email: 'other@example.test', password: 'another-secure-password' }) });
  assert.equal(forbidden.status, 403);
  const adminBranding = await fetch(`${base}/api/club/branding`, { method: 'PUT', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Club Administré' }) });
  assert.equal(adminBranding.status, 200);
});

test('club registration isolates stores, protects routes and shares only published scores', async t => {
  const server = await startServer();
  t.after(() => stopServer(server));
  const { base } = server;
  const home = await fetch(base);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  const homeMarkup = await home.text();
  assert.match(homeMarkup, /Présentation <span/);
  assert.match(homeMarkup, /app\.html\?demo=1/);
  assert.match(homeMarkup, /href="\/administration"/);
  const adminPage = await fetch(`${base}/administration`);
  assert.equal(adminPage.status, 200);
  assert.match(await adminPage.text(), /id="admin-screen"/);
  const app = await fetch(`${base}/app.html`);
  assert.equal(app.status, 200);
  const appMarkup = await app.text();
  assert.match(appMarkup, /id="admin-screen"/);
  assert.match(appMarkup, /class="brand" href="\/"/);
  assert.match(appMarkup, /id="header-logout"/);
  assert.match(appMarkup, /Gestion du compte/);
  assert.match(appMarkup, /id="lineup-add-form"/);
  assert.match(appMarkup, /id="admin-login-close">Retour à l’accueil<\/button>/);
  assert.match(appMarkup, /function closeAdmin\(\)\{location\.assign\('\/app\.html'\)\}/);
  assert.match(appMarkup, /function closeLogin\(\)\{location\.assign\('\/'\)\}/);
  const background = await fetch(`${base}/src/swish_background.jpeg`);
  assert.equal(background.status, 200);
  assert.match(background.headers.get('content-type'), /image\/jpeg/);
  const loginEntry = await fetch(`${base}/app.html?connexion=1`, { redirect: 'manual' });
  assert.equal(loginEntry.status, 302);
  assert.equal(loginEntry.headers.get('location'), '/administration');
  const invalidEmail = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clubName: 'Club Test', email: 'not-an-email', password: 'very-secure-passphrase', code: '123456' })
  });
  assert.equal(invalidEmail.status, 400);

  const withoutVerification = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clubName: 'Club Test', email: 'owner@example.test', password: 'very-secure-passphrase', code: '' })
  });
  assert.equal(withoutVerification.status, 400);
  const verification = await fetch(`${base}/api/auth/verify-email`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.test' })
  });
  assert.equal(verification.status, 200);
  const repeatVerification = await fetch(`${base}/api/auth/verify-email`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.test' })
  });
  assert.equal(repeatVerification.status, 429);
  const wrongCode = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clubName: 'Club Test', email: 'owner@example.test', password: 'very-secure-passphrase', code: '000000' })
  });
  assert.equal(wrongCode.status, 400);
  const register = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clubName: 'Club Test', email: 'owner@example.test', password: 'very-secure-passphrase', code: '123456' })
  });
  assert.equal(register.status, 201);
  const ownerCookie = cookieFrom(register);
  const session = await register.json();
  assert.equal(session.user.role, 'owner');
  const accountCode = await fetch(`${base}/api/auth/account/verify-email`, {
    method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner-updated@example.test' })
  });
  assert.equal(accountCode.status, 200);
  const accountUpdate = await fetch(`${base}/api/auth/account`, {
    method: 'PUT', headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner-updated@example.test', code: '123456', currentPassword: 'very-secure-passphrase', newPassword: 'updated-secure-passphrase' })
  });
  assert.equal(accountUpdate.status, 200);
  assert.equal((await accountUpdate.json()).user.email, 'owner-updated@example.test');
  const updatedLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner-updated@example.test', password: 'updated-secure-passphrase' })
  });
  assert.equal(updatedLogin.status, 200);
  assert.equal((await fetch(`${base}/api/store`)).status, 401);
  for (let request = 0; request < 35; request += 1) {
    const response = await fetch(`${base}/api/store`, { headers: { cookie: ownerCookie } });
    assert.equal(response.status, 200, 'normal sync traffic should not consume the authentication rate limit');
  }

  const invite = await fetch(`${base}/api/club/invite`, { method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(invite.status, 201);
  const { code } = await invite.json();
  const joined = await fetch(`${base}/api/auth/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inviteCode: code, email: 'member@example.test', password: 'another-secure-passphrase' }) });
  assert.equal(joined.status, 201);
  const memberCookie = cookieFrom(joined);

  const contest = { id: 'contest-1', name: 'Finale', category: 'U18', contestFormat: '5-racks-25-shots', duration: 60, remaining: 0, activeStation: 0, players: [{ id: 'player-1', name: 'Joueuse Test', status: 'completed', shots: Array(25).fill('pending').map((shot, index) => index === 4 ? 'made' : shot), score: 2, made: 1, finishedAt: new Date().toISOString() }], winnerId: 'player-1', tieBreakers: [] };
  const save = await fetch(`${base}/api/store`, { method: 'PUT', headers: { cookie: memberCookie, 'content-type': 'application/json' }, body: JSON.stringify({ contests: [contest], activeContestId: contest.id }) });
  assert.equal(save.status, 200);
  const publicLink = await fetch(`${base}/api/club/public-link`, { method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(publicLink.status, 201);
  const { token } = await publicLink.json();
  const publicResult = await fetch(`${base}/api/public/${token}`);
  assert.equal(publicResult.status, 200);
  assert.equal((await publicResult.json()).players[0].name, 'Joueuse Test');

  const invalidData = await fetch(`${base}/api/store`, { method: 'PUT', headers: { cookie: memberCookie, 'content-type': 'application/json' }, body: JSON.stringify({ contests: [{ id: '../escape', name: 'Invalid', duration: 60, remaining: 0, activeStation: 0, players: [] }] }) });
  assert.equal(invalidData.status, 400);
  const memberBranding = await fetch(`${base}/api/club/branding`, { method: 'PUT', headers: { cookie: memberCookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Intrusion' }) });
  assert.equal(memberBranding.status, 403);
  const logout = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${base}/api/auth/me`, { headers: { cookie: ownerCookie } })).status, 401);
});

test('contest organizers get isolated, password-protected access to one contest', async t => {
  const server = await startServer();
  t.after(() => stopServer(server));
  const { base, dataDir } = server;
  const verification = await fetch(`${base}/api/auth/verify-email`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'organizer-owner@example.test' })
  });
  assert.equal(verification.status, 200);
  const register = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clubName: 'Club Organisateur', email: 'organizer-owner@example.test', password: 'owner-secure-passphrase', code: '123456' })
  });
  assert.equal(register.status, 201);
  const ownerCookie = cookieFrom(register);
  const contests = [
    { id: 'contest-one', name: 'Finale', category: 'U18', contestFormat: '5-racks-25-shots', duration: 60, remaining: 0, activeStation: 0, players: [], winnerId: null, tieBreakers: [] },
    { id: 'contest-two', name: 'Qualifications', category: 'U16', contestFormat: '5-racks-25-shots', duration: 60, remaining: 0, activeStation: 0, players: [], winnerId: null, tieBreakers: [] }
  ];
  const saved = await fetch(`${base}/api/store`, {
    method: 'PUT',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ contests, activeContestId: 'contest-two' })
  });
  assert.equal(saved.status, 200);

  const noAuth = await fetch(`${base}/api/club/contest-organizer`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contestId: 'contest-one', password: 'an-organizer-password' })
  });
  assert.equal(noAuth.status, 401);
  const invalidPassword = await fetch(`${base}/api/club/contest-organizer`, {
    method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ contestId: 'contest-one', password: 'short' })
  });
  assert.equal(invalidPassword.status, 400);
  const invalidContest = await fetch(`${base}/api/club/contest-organizer`, {
    method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ contestId: 'missing', password: 'an-organizer-password' })
  });
  assert.equal(invalidContest.status, 404);

  const password = 'dedicated-organizer-passphrase';
  const createLink = () => fetch(`${base}/api/club/contest-organizer`, {
    method: 'POST', headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ contestId: 'contest-one', password })
  });
  const generated = await createLink();
  assert.equal(generated.status, 201);
  const { token } = await generated.json();
  assert.ok(token);
  const metadata = JSON.parse(await readFile(join(dataDir, 'organizers.json'), 'utf8'));
  assert.equal(metadata.length, 1);
  assert.notEqual(metadata[0].tokenHash, token);
  assert.notEqual(metadata[0].hash, password);
  assert.equal(metadata[0].contestId, 'contest-one');

  const wrongPassword = await fetch(`${base}/api/organizer/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, password: 'incorrect-organizer-password' })
  });
  assert.equal(wrongPassword.status, 401);
  const wrongToken = await fetch(`${base}/api/organizer/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'not-a-valid-token', password })
  });
  assert.equal(wrongToken.status, 401);

  const login = await fetch(`${base}/api/organizer/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, password })
  });
  assert.equal(login.status, 200);
  const organizerCookie = cookieFrom(login);
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.match(login.headers.get('set-cookie'), /SameSite=Strict/);
  assert.match(login.headers.get('set-cookie'), /swish_organizer=/);
  assert.equal((await fetch(`${base}/api/organizer/store`)).status, 401);
  assert.equal((await fetch(`${base}/api/store`, { headers: { cookie: organizerCookie } })).status, 401);

  const isolated = await fetch(`${base}/api/organizer/store`, { headers: { cookie: organizerCookie } });
  assert.equal(isolated.status, 200);
  const isolatedStore = await isolated.json();
  assert.deepEqual(isolatedStore.contests.map(contest => contest.id), ['contest-one']);
  assert.equal(isolatedStore.activeContestId, 'contest-one');

  const changedContest = { ...contests[0], name: 'Finale mise à jour', duration: 90, remaining: 60 };
  const crossContest = await fetch(`${base}/api/organizer/store`, {
    method: 'PUT', headers: { cookie: organizerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ contests: [changedContest, contests[1]], activeContestId: 'contest-one' })
  });
  assert.equal(crossContest.status, 400);
  const changed = await fetch(`${base}/api/organizer/store`, {
    method: 'PUT', headers: { cookie: organizerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ contests: [changedContest], activeContestId: 'contest-one' })
  });
  assert.equal(changed.status, 200);
  const ownerStore = await (await fetch(`${base}/api/store`, { headers: { cookie: ownerCookie } })).json();
  assert.equal(ownerStore.contests.find(contest => contest.id === 'contest-one').name, 'Finale');
  assert.equal(ownerStore.contests.find(contest => contest.id === 'contest-one').duration, 90);
  assert.equal(ownerStore.contests.find(contest => contest.id === 'contest-two').name, 'Qualifications');

  const replacement = await createLink();
  assert.equal(replacement.status, 201);
  const replacementToken = (await replacement.json()).token;
  const staleLogin = await fetch(`${base}/api/organizer/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, password })
  });
  assert.equal(staleLogin.status, 401);
  assert.equal((await fetch(`${base}/api/organizer/store`, { headers: { cookie: organizerCookie } })).status, 401);
  const replacementLogin = await fetch(`${base}/api/organizer/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: replacementToken, password })
  });
  assert.equal(replacementLogin.status, 200);
});
