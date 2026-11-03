import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import knex, { type Knex } from 'knex';
import { SessionTether, SessionStatus, SessionRevokedError, type SessionStore } from 'session-tether';
import { SQLiteSessionStore, createSQLiteSessionTables } from 'session-tether/sqlite';
import { hashToken } from 'session-tether/utils';

const USER_ID = '00000000-0000-4000-8000-000000000001';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'session-tether-revocation-'));
  const config = {
    client: 'sqlite3', connection: { filename: join(directory, 'sessions.sqlite') },
    useNullAsDefault: true, pool: { min: 1, max: 1 },
  };
  const db = knex(config);
  const otherDb = knex(config);
  t.after(async () => {
    await Promise.all([db.destroy(), otherDb.destroy()]);
    await rm(directory, { recursive: true, force: true });
  });
  await createSQLiteSessionTables(db);
  const store = new SQLiteSessionStore(db);
  const otherStore = new SQLiteSessionStore(otherDb);
  const sessions = new SessionTether({ store, expiryTTL: 60_000 });
  const token = await sessions.createSession({ userId: USER_ID });
  return { db, otherDb, store, otherStore, sessions, token };
}

for (const scope of ['family', 'user'] as const) {
  test(`SQLite: ${scope} revocation after preflight prevents consumption and replacement`, { timeout: 5000 }, async t => {
    const { db, store, otherStore, sessions, token } = await fixture(t);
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
    const rows = await db('refresh_tokens');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].consumedAt, null);
    await assert.rejects(consume({
      oldTokenHash: hashToken(token), newTokenHash: 'rejected-successor',
      consumedAt: Date.now(), newExpiresAt: Date.now() + 60_000,
    }), SessionRevokedError);
    assert.equal((await db('refresh_tokens')).length, 1);
  });

  test(`SQLite: ${scope} revocation waits for a winning rotation transaction`, { timeout: 5000 }, async t => {
    const { db, otherDb, otherStore, sessions, token } = await fixture(t);
    await otherDb.raw('PRAGMA busy_timeout = 1');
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
    const revoke = () => scope === 'family'
      ? otherStore.revokeSession(hashToken(token)) : otherStore.revokeAllForUser(USER_ID);
    try {
      await replacementWritten.promise;
      await assert.rejects(revoke(), /SQLITE_BUSY/);
    } finally {
      commitRotation.resolve();
    }
    const result = await rotation;
    assert.equal(result.status, SessionStatus.ROTATED);
    await revoke();
    assert.deepEqual(await sessions.validateRefreshToken(result.refreshToken), { status: SessionStatus.REVOKED });
    assert.equal((await db('refresh_tokens')).length, 2);
  });
}
