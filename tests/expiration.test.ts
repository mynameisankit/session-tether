import type { TestContext } from 'node:test';
import knex from 'knex';
import { SessionTether } from 'session-tether';
import { SQLiteSessionStore, createSQLiteSessionTables } from 'session-tether/sqlite';
import { expirationTests } from './helpers/expiration.ts';

expirationTests('SQLite', async (t: TestContext) => {
  const db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await createSQLiteSessionTables(db);
  const store = new SQLiteSessionStore(db);
  return { db, store, sessions: new SessionTether({ store, expiryTTL: 60_000 }) };
});
