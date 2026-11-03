import type { Knex } from 'knex';
import { SessionTether } from '../../../dist/index.js';
import { SQLiteSessionStore } from '../../../dist/adapters/sqlite/index.js';
import { SESSION_TTL } from './config.js';

// Import the built files directly because Yarn does not add the root package
// to this example's node_modules.
export { SessionStatus } from '../../../dist/index.js';
export { createSQLiteSessionTables } from '../../../dist/adapters/sqlite/index.js';
export { createToken, hashToken, hashPassword, verifyPassword } from '../../../dist/utils.js';

export function createSessions(db: Knex) {
  return new SessionTether({ store: new SQLiteSessionStore(db), expiryTTL: SESSION_TTL });
}
