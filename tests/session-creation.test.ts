import assert from 'node:assert/strict';
import test from 'node:test';
import knex from 'knex';
import { SQLiteSessionStore, createSQLiteSessionTables } from 'session-tether/sqlite';

test('SQLite: failed initial token insertion rolls back the family and permits retry', async t => {
  const db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await createSQLiteSessionTables(db);
  const store = new SQLiteSessionStore(db);
  const input = {
    userId: '00000000-0000-4000-8000-000000000001' as const,
    tokenHash: 'initial-token', expiresAt: Date.now() + 60_000, sessionName: 'Laptop',
  };
  await store.createSession({ ...input, tokenHash: 'existing-token' });
  const familiesBefore = await db('session_families');
  const tokensBefore = await db('refresh_tokens');
  await db.raw(`CREATE TRIGGER fail_initial_token BEFORE INSERT ON refresh_tokens
    WHEN NEW.token_hash = 'initial-token'
    BEGIN SELECT RAISE(ABORT, 'injected initial token failure'); END`);

  await assert.rejects(store.createSession(input), /injected initial token failure/);
  assert.deepEqual(await db('session_families'), familiesBefore);
  assert.deepEqual(await db('refresh_tokens'), tokensBefore);

  await db.raw('DROP TRIGGER fail_initial_token');
  await store.createSession(input);
  const created = await store.findToken(input.tokenHash);
  assert.ok(created);
  assert.equal(created.family.tokenHash, input.tokenHash);
  assert.equal(created.family.sessionName, input.sessionName);
  assert.equal(created.consumedAt, null);
  assert.equal((await db('session_families')).length, 2);
  assert.equal((await db('refresh_tokens')).length, 2);
});
