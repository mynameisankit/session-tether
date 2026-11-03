import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import test from 'node:test';
import knex from 'knex';
import { SessionTether } from 'session-tether';
import { SQLiteSessionStore, createSQLiteSessionTables } from 'session-tether/sqlite';
import { hashToken } from 'session-tether/utils';
import { createTestStore } from './helpers/store.ts';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const NOW = Date.UTC(2026, 10, 3);

async function fixture(t: TestContext, options: { reuseGraceTTL?: number } = {}) {
  t.mock.method(Date, 'now', () => NOW);
  const db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await createSQLiteSessionTables(db);
  const sessions = new SessionTether({ store: new SQLiteSessionStore(db), expiryTTL: 60_000, ...options });
  const token = await sessions.createSession({ userId: USER_ID });
  const rotated = await sessions.rotateRefreshToken(token);
  assert.equal(rotated.status, 'rotated');
  return { db, sessions, token, successor: rotated.refreshToken };
}

test('rotation retries use a fixed default grace window without creating another successor', async t => {
  const { db, sessions, token, successor } = await fixture(t);
  assert.equal(sessions.reuseGraceTTL, 30_000);
  for (const elapsed of [0, 29_999]) {
    t.mock.method(Date, 'now', () => NOW + elapsed);
    assert.deepEqual(await sessions.validateRefreshToken(token), {
      status: 'valid', userId: USER_ID, familyId: hashToken(token),
    });
    assert.deepEqual(await sessions.rotateRefreshToken(token), { status: 'grace', userId: USER_ID });
  }
  assert.equal((await db('refresh_tokens')).length, 2);
  assert.equal((await db('refresh_tokens').where('token_hash', hashToken(token)).first()).consumedAt, NOW);
  assert.equal((await sessions.validateRefreshToken(successor)).status, 'valid');
  t.mock.method(Date, 'now', () => NOW + 30_000);
  assert.deepEqual(await sessions.rotateRefreshToken(token), { status: 'consumed' });
  assert.deepEqual(await sessions.validateRefreshToken(successor), { status: 'revoked' });
});

test('validation also revokes reuse outside the configured grace window', async t => {
  const { sessions, token, successor } = await fixture(t, { reuseGraceTTL: 1000 });
  t.mock.method(Date, 'now', () => NOW + 1000);
  assert.deepEqual(await sessions.validateRefreshToken(token), { status: 'consumed' });
  assert.deepEqual(await sessions.rotateRefreshToken(successor), { status: 'revoked' });
});

test('zero grace preserves immediate consumed-token revocation', async t => {
  const { sessions, token, successor } = await fixture(t, { reuseGraceTTL: 0 });
  assert.deepEqual(await sessions.rotateRefreshToken(token), { status: 'consumed' });
  assert.deepEqual(await sessions.validateRefreshToken(successor), { status: 'revoked' });
});

test('grace does not bypass expiration or family revocation', async t => {
  const { db, sessions, token } = await fixture(t);
  await db('refresh_tokens').where('token_hash', hashToken(token)).update({ expiresAt: new Date(NOW).toISOString() });
  assert.deepEqual(await sessions.validateRefreshToken(token), { status: 'expired' });
  assert.deepEqual(await sessions.rotateRefreshToken(token), { status: 'expired' });
  await sessions.revokeSession(hashToken(token));
  assert.deepEqual(await sessions.validateRefreshToken(token), { status: 'revoked' });
});

test('future consumption timestamps do not authorize grace retries', async t => {
  const { db, sessions, token } = await fixture(t);
  await db('refresh_tokens').where('token_hash', hashToken(token)).update({ consumedAt: NOW + 1 });
  assert.deepEqual(await sessions.rotateRefreshToken(token), { status: 'consumed' });
});

test('invalid grace durations are rejected', () => {
  for (const reuseGraceTTL of [-1, 0.5, NaN, Infinity, '30000', Number.MAX_SAFE_INTEGER + 1]) {
    // @ts-expect-error Check that the runtime also rejects non-number values.
    assert.throws(() => new SessionTether({ store: createTestStore(), expiryTTL: 60_000, reuseGraceTTL }), RangeError);
  }
});
