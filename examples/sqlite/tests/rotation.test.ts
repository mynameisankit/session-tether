import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { decodeJwt } from 'jose';
import { fixture } from './helpers/browser.ts';

const ACCOUNT = { name: 'Alex', email: 'alex@example.com', password: 'example password here' };

test('explicit refresh rotates once; grace retries preserve the current refresh cookie', async t => {
  const { browser, db } = await fixture(t);
  const current = browser();
  await current('/auth/register', 'POST', ACCOUNT);
  const original = current.cookies.get('session_tether');
  assert.ok(original);
  const familyId = createHash('sha256').update(original).digest('hex');
  const refreshed = await current('/auth/refresh', 'POST');
  assert.equal(refreshed.status, 204);
  const replacement = current.cookies.get('session_tether');
  assert.ok(replacement);
  assert.notEqual(replacement, original);
  const originalRecord = await db('refresh_tokens').where('token_hash', familyId).first();
  assert.equal(typeof originalRecord.consumedAt, 'number');

  const retried = await current('/auth/refresh', 'POST', undefined, { Cookie: `session_tether=${original}` });
  assert.equal(retried.status, 204);
  assert.equal(retried.setCookies.some(cookie => cookie.startsWith('session_tether=')), false);
  assert.equal(current.cookies.get('session_tether'), replacement);
  assert.equal((await db('refresh_tokens')).length, 2);
  assert.equal((await db('refresh_tokens').where('token_hash', familyId).first()).consumedAt, originalRecord.consumedAt);
  const accessToken = current.cookies.get('session_tether_access');
  assert.ok(accessToken);
  assert.equal(decodeJwt(accessToken).sid, familyId);

  await db('refresh_tokens').where('token_hash', familyId).update({ consumedAt: Date.now() - 30_000 });
  const lateRetry = await current('/auth/refresh', 'POST', undefined, { Cookie: `session_tether=${original}` });
  assert.equal(lateRetry.status, 401);
  assert.equal(current.cookies.size, 0);
  assert.equal(typeof (await db('session_families').where('token_hash', familyId).first()).revoked_at, 'number');
  assert.equal((await current('/auth/refresh', 'POST', undefined, { Cookie: `session_tether=${replacement}` })).status, 401);
});

for (const remember of [false, true]) {
  test(`refresh preserves ${remember ? 'remembered' : 'browser-session'} cookie persistence`, async t => {
    const { browser } = await fixture(t);
    const current = browser();
    await current('/auth/register', 'POST', ACCOUNT);
    await current('/auth/login', 'POST', { ...ACCOUNT, remember });
    const refreshed = await current('/auth/refresh', 'POST');
    assert.equal(refreshed.status, 204);
    const refreshCookie = refreshed.setCookies.find(cookie => cookie.startsWith('session_tether='));
    assert.ok(refreshCookie);
    if (remember) {
      assert.match(refreshCookie, /Max-Age=2592000/);
      assert.equal(current.cookies.get('session_tether_remember'), '1');
    } else {
      assert.doesNotMatch(refreshCookie, /Max-Age/);
      assert.equal(current.cookies.has('session_tether_remember'), false);
    }
  });
}
