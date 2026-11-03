import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import knex from 'knex';
import { SessionForge, SessionStatus } from 'session-forge';
import { PostgresSessionStore, createPostgresSessionTables } from 'session-forge/postgres';
import { hashToken } from 'session-forge/utils';
import { waitForBothRequestsToReadUnconsumedToken } from './helpers/concurrency.ts';

const CONNECTION = process.env.SESSION_FORGE_POSTGRES_TEST_URL;
const NOW = Date.UTC(2026, 10, 3);
const DAY = 86_400_000;
const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000002';

async function fixture(t: TestContext) {
  t.mock.method(Date, 'now', () => NOW);
  const schema = `session_forge_test_${randomUUID().replaceAll('-', '')}`;
  const admin = knex({ client: 'pg', connection: CONNECTION });
  const db = knex({ client: 'pg', connection: CONNECTION, searchPath: [schema] });
  t.after(async () => {
    await db.destroy();
    try { await admin.schema.dropSchemaIfExists(schema, true); }
    finally { await admin.destroy(); }
  });
  await admin.schema.createSchema(schema);
  await createPostgresSessionTables(db);
  await createPostgresSessionTables(db);
  const store = new PostgresSessionStore(db);
  const sessions = new SessionForge({ store, expiryTTL: DAY });
  return { db, store, sessions };
}

test('PostgreSQL: rotation, BIGINT timestamps, grace and replay revocation', { skip: !CONNECTION }, async t => {
  const { db, store, sessions } = await fixture(t);
  assert.equal((await db.raw('SHOW transaction_isolation')).rows[0].transaction_isolation, 'read committed');
  const token = await sessions.createSession({ userId: USER_ID });
  assert.deepEqual(await sessions.validateRefreshToken('unknown'), { status: SessionStatus.MISSING });
  const rotated = await sessions.rotateRefreshToken(token);
  assert.equal(rotated.status, SessionStatus.ROTATED);
  const details = await store.findToken(hashToken(token));
  assert.ok(details);
  assert.equal(details.consumedAt, NOW);
  assert.equal(details.family.sessionName, '');
  t.mock.method(Date, 'now', () => NOW + 29_999);
  assert.equal((await sessions.validateRefreshToken(token)).status, SessionStatus.VALID);
  assert.deepEqual(await sessions.rotateRefreshToken(token), { status: SessionStatus.GRACE, userId: USER_ID });
  assert.equal((await db('refresh_tokens')).length, 2);
  t.mock.method(Date, 'now', () => NOW + 30_000);
  assert.deepEqual(await sessions.rotateRefreshToken(token), { status: SessionStatus.CONSUMED });
  assert.equal((await store.findToken(hashToken(token)))?.family.revokedAt, NOW + 30_000);
  assert.deepEqual(await sessions.validateRefreshToken(rotated.refreshToken), { status: SessionStatus.REVOKED });
});

test('PostgreSQL: active listing, ownership, expiration and user-wide revocation', { skip: !CONNECTION }, async t => {
  const { db, store, sessions } = await fixture(t);
  const token = await sessions.createSession({ userId: USER_ID, sessionName: 'Laptop' });
  const expired = await sessions.createSession({ userId: USER_ID });
  const other = await sessions.createSession({ userId: OTHER_USER_ID });
  await db('refresh_tokens').where('token_hash', hashToken(expired)).update({ expiresAt: new Date(NOW).toISOString() });
  assert.deepEqual(await sessions.validateRefreshToken(expired), { status: SessionStatus.EXPIRED });
  await sessions.rotateRefreshToken(token);
  assert.deepEqual(await store.findActiveSessionFamilies(USER_ID), [{ tokenHash: hashToken(token), sessionName: 'Laptop' }]);
  assert.equal((await store.findSessionFamilies(USER_ID)).length, 2);
  await sessions.revokeAllSessionsForUser(USER_ID);
  assert.deepEqual(await store.findActiveSessionFamilies(USER_ID), []);
  assert.equal((await sessions.validateRefreshToken(other)).status, SessionStatus.VALID);
});

test('PostgreSQL: successor insertion failure rolls back consumption', { skip: !CONNECTION }, async t => {
  const { db, store, sessions } = await fixture(t);
  const token = await sessions.createSession({ userId: USER_ID });
  const tokenHash = hashToken(token);
  await assert.rejects(store.consumeAndReplace({
    oldTokenHash: tokenHash, newTokenHash: tokenHash, newExpiresAt: NOW + DAY, consumedAt: NOW,
  }), { code: '23505' });
  assert.equal((await store.findToken(tokenHash))?.consumedAt, null);
  assert.equal((await db('refresh_tokens')).length, 1);
  assert.equal((await sessions.rotateRefreshToken(token)).status, SessionStatus.ROTATED);
  await assert.rejects(store.consumeAndReplace({
    oldTokenHash: 'missing', newTokenHash: 'unused', newExpiresAt: NOW + DAY, consumedAt: NOW,
  }), /Cannot replace a missing refresh token/);
});

test('PostgreSQL: cleanup retention, history preservation, batching and counts', { skip: !CONNECTION }, async t => {
  const { db, store, sessions } = await fixture(t);
  const families = Array.from({ length: 501 }, (_, index) => ({
    token_hash: `expired-${index}`, user_id: USER_ID, revoked_at: null, session_name: '',
  }));
  await db('session_families').insert(families);
  await db('refresh_tokens').insert(families.map(family => ({
    token_hash: family.token_hash, family_id: family.token_hash,
    consumedAt: null, expiresAt: new Date(NOW - 7 * DAY).toISOString(),
  })));
  await store.createSession({ userId: USER_ID, tokenHash: 'history', expiresAt: NOW - 30 * DAY });
  await store.consumeAndReplace({ oldTokenHash: 'history', newTokenHash: 'active', newExpiresAt: NOW + DAY, consumedAt: NOW });
  await store.createSession({ userId: USER_ID, tokenHash: 'recent', expiresAt: NOW - DAY });
  await store.createSession({ userId: USER_ID, tokenHash: 'revoked', expiresAt: NOW + DAY });
  await db('session_families').where('token_hash', 'revoked').update({ revoked_at: NOW - 8 * DAY });
  await db('session_families').insert({ token_hash: 'empty', user_id: USER_ID, session_name: '', revoked_at: null });
  assert.deepEqual(await sessions.pruneExpiredSessions(), { deletedFamilies: 502, deletedTokens: 502 });
  assert.ok(await store.findToken('history'));
  assert.ok(await store.findToken('active'));
  assert.ok(await store.findToken('recent'));
  assert.ok(await db('session_families').where('token_hash', 'empty').first());
  assert.deepEqual(await sessions.pruneExpiredSessions(), { deletedFamilies: 0, deletedTokens: 0 });
});

test('PostgreSQL: failed family deletion rolls back token deletion', { skip: !CONNECTION }, async t => {
  const { db, store } = await fixture(t);
  await store.createSession({ userId: USER_ID, tokenHash: 'expired', expiresAt: NOW - DAY });
  await db.schema.createTable('cleanup_blocker', table => {
    table.text('family_id').references('token_hash').inTable('session_families');
  });
  await db('cleanup_blocker').insert({ family_id: 'expired' });
  await assert.rejects(store.pruneSessionFamilies(NOW), { code: '23503' });
  assert.ok(await store.findToken('expired'));
});

for (const reuseGraceTTL of [30_000, 0]) {
  test(`PostgreSQL: competing rotations on separate clients with ${reuseGraceTTL}ms grace`, {
    skip: !CONNECTION, timeout: 10_000,
  }, async t => {
    const { db, store } = await fixture(t);
    const otherDb = knex({ ...db.client.config });
    t.after(() => otherDb.destroy());
    const otherStore = new PostgresSessionStore(otherDb);
    const sessions = [store, otherStore].map(adapter => new SessionForge({
      store: adapter, expiryTTL: DAY, reuseGraceTTL,
    }));
    const token = await sessions[0].createSession({ userId: USER_ID });
    waitForBothRequestsToReadUnconsumedToken(t, [store, otherStore]);
    const results = await Promise.all(sessions.map(session => session.rotateRefreshToken(token)));
    const losingStatus = reuseGraceTTL === 0 ? SessionStatus.CONSUMED : SessionStatus.GRACE;
    assert.deepEqual(results.map(result => result.status).sort(), [SessionStatus.ROTATED, losingStatus].sort());
    const rows = await db('refresh_tokens');
    assert.equal(rows.length, 2);
    assert.equal(rows.filter(row => row.consumedAt === null).length, 1);
    const predecessor = await store.findToken(hashToken(token));
    assert.ok(predecessor);
    assert.equal(predecessor.consumedAt, NOW);
    const rotated = results.find(result => result.status === SessionStatus.ROTATED);
    assert.ok(rotated);
    const successorStatus = reuseGraceTTL === 0 ? SessionStatus.REVOKED : SessionStatus.VALID;
    assert.equal((await sessions[0].validateRefreshToken(rotated.refreshToken)).status, successorStatus);
  });
}
