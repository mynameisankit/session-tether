import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import knex, { type Knex } from 'knex';
import { SessionTether, SessionStatus, SessionRevokedError, type SessionStore } from 'session-tether';
import { PostgresSessionStore, createPostgresSessionTables } from 'session-tether/postgres';
import { hashToken } from 'session-tether/utils';
import { waitForBothRequestsToReadUnconsumedToken } from './helpers/concurrency.ts';
import { expirationTests } from './helpers/expiration.ts';

const CONNECTION = process.env.SESSION_TETHER_POSTGRES_TEST_URL;
const NOW = Date.UTC(2026, 10, 3);
const DAY = 86_400_000;
const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000002';

expirationTests('PostgreSQL', fixture, !CONNECTION);

for (const scope of ['family', 'user'] as const) {
  test(`PostgreSQL: ${scope} revocation after preflight prevents rotation`, { skip: !CONNECTION, timeout: 10_000 }, async t => {
    const { db, store, sessions } = await fixture(t);
    const otherDb = knex({ ...db.client.config });
    t.after(() => otherDb.destroy());
    const otherStore = new PostgresSessionStore(otherDb);
    const token = await sessions.createSession({ userId: USER_ID });
    const preflightComplete = Promise.withResolvers<void>();
    const continueRotation = Promise.withResolvers<void>();
    const consume = store.consumeAndReplace.bind(store);
    t.mock.method(store, 'consumeAndReplace', async (input: Parameters<SessionStore['consumeAndReplace']>[0]) => {
      preflightComplete.resolve();
      await continueRotation.promise;
      return consume(input);
    });
    const rotation = sessions.rotateRefreshToken(token);
    try {
      await preflightComplete.promise;
      if (scope === 'family') await otherStore.revokeSession(hashToken(token));
      else await otherStore.revokeAllForUser(USER_ID);
    } finally {
      continueRotation.resolve();
    }
    assert.deepEqual(await rotation, { status: SessionStatus.REVOKED });
    assert.equal((await store.findToken(hashToken(token)))?.consumedAt, null);
    assert.equal((await db('refresh_tokens')).length, 1);
    await assert.rejects(consume({
      oldTokenHash: hashToken(token), newTokenHash: 'rejected-successor',
      consumedAt: NOW, newExpiresAt: NOW + DAY,
    }), SessionRevokedError);
  });

  test(`PostgreSQL: ${scope} revocation waits for a winning rotation`, { skip: !CONNECTION, timeout: 10_000 }, async t => {
    const { db, sessions } = await fixture(t);
    const otherDb = knex({ ...db.client.config, pool: { min: 1, max: 1 } });
    t.after(() => otherDb.destroy());
    const otherStore = new PostgresSessionStore(otherDb);
    const token = await sessions.createSession({ userId: USER_ID });
    const otherPid = (await otherDb.raw('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const replacementWritten = Promise.withResolvers<void>();
    const commitRotation = Promise.withResolvers<void>();
    const transaction = db.transaction.bind(db);
    t.mock.method(db, 'transaction', (callback: (tx: Knex.Transaction) => Promise<unknown>) => transaction(async tx => {
      const result = await callback(tx);
      replacementWritten.resolve();
      await commitRotation.promise;
      return result;
    }));
    const rotation = sessions.rotateRefreshToken(token);
    await replacementWritten.promise;
    const revocation = scope === 'family'
      ? otherStore.revokeSession(hashToken(token)) : otherStore.revokeAllForUser(USER_ID);
    try {
      // Check that revocation is waiting for the database lock.
      const waiting = await Array.from({ length: 100 }).reduce(async (pending) => {
        if (await pending) return true;
        const result = await db.raw('SELECT cardinality(pg_blocking_pids(?)) > 0 AS waiting', [otherPid]);
        if (result.rows[0].waiting) return true;
        await new Promise(resolve => setTimeout(resolve, 10));
        return false;
      }, Promise.resolve(false));
      assert.equal(waiting, true);
    } finally {
      commitRotation.resolve();
      await revocation;
    }
    const result = await rotation;
    assert.equal(result.status, SessionStatus.ROTATED);
    assert.deepEqual(await sessions.validateRefreshToken(result.refreshToken), { status: SessionStatus.REVOKED });
    assert.equal((await db('refresh_tokens')).length, 2);
  });
}

async function fixture(t: TestContext) {
  t.mock.method(Date, 'now', () => NOW);
  const schema = `session_tether_test_${randomUUID().replaceAll('-', '')}`;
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
  const sessions = new SessionTether({ store, expiryTTL: DAY });
  return { db, store, sessions };
}

test('PostgreSQL: failed initial token insertion rolls back the family and permits retry', { skip: !CONNECTION }, async t => {
  const { db, store, sessions } = await fixture(t);
  await sessions.createSession({ userId: USER_ID });
  const familiesBefore = await db('session_families');
  const tokensBefore = await db('refresh_tokens');
  const input: Parameters<SessionStore['createSession']>[0] = {
    userId: USER_ID, tokenHash: 'initial-token', expiresAt: NOW + DAY, sessionName: 'Laptop',
  };
  await db.raw(`ALTER TABLE refresh_tokens ADD CONSTRAINT reject_initial_token
    CHECK (token_hash <> 'initial-token')`);

  await assert.rejects(store.createSession(input), { code: '23514' });
  assert.deepEqual(await db('session_families'), familiesBefore);
  assert.deepEqual(await db('refresh_tokens'), tokensBefore);

  await db.raw('ALTER TABLE refresh_tokens DROP CONSTRAINT reject_initial_token');
  await store.createSession(input);
  const created = await store.findToken(input.tokenHash);
  assert.ok(created);
  assert.equal(created.family.tokenHash, input.tokenHash);
  assert.equal(created.family.sessionName, input.sessionName);
  assert.equal(created.consumedAt, null);
  assert.equal((await db('session_families')).length, 2);
  assert.equal((await db('refresh_tokens')).length, 2);
});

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
  await store.createSession({ userId: USER_ID, tokenHash: 'history', expiresAt: NOW + DAY });
  await store.consumeAndReplace({ oldTokenHash: 'history', newTokenHash: 'active', newExpiresAt: NOW + DAY, consumedAt: NOW });
  await db('refresh_tokens').where('token_hash', 'history').update({ expiresAt: new Date(NOW - 30 * DAY).toISOString() });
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
    const sessions = [store, otherStore].map(adapter => new SessionTether({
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
