import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Knex } from 'knex';
import { SessionStatus, TokenExpiredError, type SessionTether, type SessionStore } from 'session-tether';
import { hashToken } from 'session-tether/utils';

interface Fixture {
  db: Knex;
  store: SessionStore;
  sessions: SessionTether;
}

const NOW = Date.UTC(2026, 10, 3);
const LIFETIME = 60_000;

export function expirationTests(backend: string, fixture: (t: TestContext) => Promise<Fixture>, skip = false) {
  for (const offset of [-1, 0, 1]) {
    test(`${backend}: expiry ${offset}ms from locked consumption decision`, { skip }, async t => {
      const { db, store } = await fixture(t);
      t.mock.method(Date, 'now', () => NOW);
      await store.createSession({
        userId: '00000000-0000-4000-8000-000000000001',
        tokenHash: 'predecessor', expiresAt: NOW + LIFETIME,
      });
      // Move the clock forward after the database grants the family lock.
      // Rotation must check this new time, not the time passed by the caller.
      const afterQuery = (_response: unknown, query: { sql: string }) => {
        if (/^update ["`]session_families["`]/.test(query.sql)) {
          t.mock.method(Date, 'now', () => NOW + LIFETIME + offset);
        }
      };
      db.on('query-response', afterQuery);
      t.after(() => db.removeListener('query-response', afterQuery));
      const rotation = store.consumeAndReplace({
        oldTokenHash: 'predecessor', newTokenHash: 'successor',
        consumedAt: NOW, newExpiresAt: NOW + LIFETIME,
      });
      if (offset >= 0) {
        await assert.rejects(rotation, TokenExpiredError);
        assert.equal((await store.findToken('predecessor'))?.consumedAt, null);
        assert.equal(await store.findToken('successor'), null);
      } else {
        await rotation;
        const consumedAt = NOW + LIFETIME + offset;
        assert.equal((await store.findToken('predecessor'))?.consumedAt, consumedAt);
        assert.equal((await store.findToken('successor'))?.expiresAt, new Date(consumedAt + LIFETIME).toISOString());
      }
      assert.equal((await store.findToken('predecessor'))?.family.revokedAt, null);
    });
  }

  test(`${backend}: expiry after preflight returns EXPIRED without mutation`, { skip }, async t => {
    const { db, store, sessions } = await fixture(t);
    t.mock.method(Date, 'now', () => NOW);
    const token = await sessions.createSession({ userId: '00000000-0000-4000-8000-000000000001' });
    const before = await db('refresh_tokens');
    const consume = store.consumeAndReplace.bind(store);
    t.mock.method(store, 'consumeAndReplace', async (input: Parameters<SessionStore['consumeAndReplace']>[0]) => {
      t.mock.method(Date, 'now', () => NOW + 2 * 86_400_000);
      return consume(input);
    });
    assert.deepEqual(await sessions.rotateRefreshToken(token), { status: SessionStatus.EXPIRED });
    assert.deepEqual(await db('refresh_tokens'), before);
    assert.equal((await store.findToken(hashToken(token)))?.family.revokedAt, null);
  });

  test(`${backend}: expiry after consumption does not abort commit`, { skip }, async t => {
    const { db, sessions } = await fixture(t);
    t.mock.method(Date, 'now', () => NOW);
    const token = await sessions.createSession({ userId: '00000000-0000-4000-8000-000000000001' });
    const transaction = db.transaction.bind(db);
    t.mock.method(db, 'transaction', (callback: (tx: Knex.Transaction) => Promise<unknown>) => transaction(async tx => {
      const result = await callback(tx);
      t.mock.method(Date, 'now', () => NOW + 2 * 86_400_000);
      return result;
    }));
    assert.equal((await sessions.rotateRefreshToken(token)).status, SessionStatus.ROTATED);
    assert.equal((await db('refresh_tokens')).length, 2);
  });

  test(`${backend}: invalid stored expiry cannot be consumed directly`, { skip }, async t => {
    const { db, store } = await fixture(t);
    await store.createSession({
      userId: '00000000-0000-4000-8000-000000000001', tokenHash: 'invalid', expiresAt: NOW + LIFETIME,
    });
    await db('refresh_tokens').where('token_hash', 'invalid').update({ expiresAt: 'invalid' });
    await assert.rejects(store.consumeAndReplace({
      oldTokenHash: 'invalid', newTokenHash: 'successor', consumedAt: NOW, newExpiresAt: NOW + LIFETIME,
    }), TokenExpiredError);
    assert.equal((await db('refresh_tokens')).length, 1);
    assert.equal((await store.findToken('invalid'))?.consumedAt, null);
  });
}
