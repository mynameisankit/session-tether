import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { decodeJwt, jwtVerify, SignJWT } from 'jose';
import { fixture } from './helpers/browser.ts';

const secret = new TextEncoder().encode('test-only-signing-key-with-at-least-32-bytes');
const account = { name: 'Alex', email: 'alex@example.com', password: 'example password here' };

test('login issues a five-minute JWT; valid JWT requests skip refresh-session lookups', async t => {
  const { browser, db } = await fixture(t, { jwtSecret: secret });
  const current = browser();
  await current('/auth/register', 'POST', account);
  const access = current.cookies.get('session_tether_access');
  const refresh = current.cookies.get('session_tether');
  assert.ok(refresh && access);
  assert.notEqual(access, refresh);
  const { payload } = await jwtVerify(access, secret, {
    algorithms: ['HS256'], issuer: 'session-tether-sqlite-example', audience: 'session-tether-example-api',
  });
  assert.ok(payload.exp !== undefined && payload.iat !== undefined);
  assert.equal(payload.exp - payload.iat, 300);
  assert.equal(payload.sid, createHash('sha256').update(refresh).digest('hex'));
  const queries: string[] = [];
  db.on('query', query => queries.push(query.sql));
  assert.equal((await current('/auth/me')).status, 200);
  assert.equal(queries.some(sql => /refresh_tokens|session_families/.test(sql)), false);
});

test('expired JWT renewal rotates the refresh token and preserves the family identifier', async t => {
  const { browser, db } = await fixture(t, { jwtSecret: secret });
  const current = browser();
  await current('/auth/register', 'POST', account);
  const refresh = current.cookies.get('session_tether');
  assert.ok(refresh);
  const accessToken = current.cookies.get('session_tether_access');
  assert.ok(accessToken);
  const claims = decodeJwt(accessToken);
  assert.ok(claims.sub && claims.iss && claims.aud);
  const expired = await new SignJWT({ sid: claims.sid }).setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.sub).setIssuer(claims.iss).setAudience(claims.aud)
    .setIssuedAt(Math.floor(Date.now() / 1000) - 600)
    .setExpirationTime(Math.floor(Date.now() / 1000) - 300).sign(secret);
  const before = await db('refresh_tokens').first();
  current.cookies.set('session_tether_access', expired);
  const response = await current('/auth/me');
  assert.equal(response.status, 200);
  assert.match(response.setCookie, /session_tether_access=/);
  assert.notEqual(current.cookies.get('session_tether_access'), expired);
  const replacement = current.cookies.get('session_tether');
  assert.ok(replacement);
  assert.notEqual(replacement, refresh);
  const previous = await db('refresh_tokens').where('token_hash', before.token_hash).first();
  assert.equal(typeof previous.consumedAt, 'number');
  const successor = await db('refresh_tokens').where('token_hash', createHash('sha256').update(replacement).digest('hex')).first();
  assert.equal(successor.family_id, before.family_id);
  assert.equal(successor.consumedAt, null);
  assert.ok(new Date(successor.expiresAt).getTime() >= new Date(before.expiresAt).getTime());
  const renewedAccess = current.cookies.get('session_tether_access');
  assert.ok(renewedAccess);
  assert.equal(decodeJwt(renewedAccess).sid, claims.sid);
  assert.equal((await db('refresh_tokens')).length, 2);
});

test('revocation stops renewal while an issued access JWT remains valid until expiration', async t => {
  const { browser, db } = await fixture(t, { jwtSecret: secret });
  const current = browser();
  await current('/auth/register', 'POST', account);
  await db('session_families').update({ revoked_at: Date.now() });
  assert.equal((await current('/auth/me')).status, 200);
  assert.equal((await current('/auth/refresh', 'POST')).status, 401);
  assert.equal(current.cookies.size, 0);
  assert.equal((await current('/auth/me')).status, 401);
});

test('an invalid access JWT cannot authenticate without a valid refresh token', async t => {
  const { browser } = await fixture(t, { jwtSecret: secret });
  const current = browser();
  current.cookies.set('session_tether_access', 'invalid.jwt.value');
  assert.equal((await current('/auth/me')).status, 401);
  assert.equal(current.cookies.size, 0);
});
