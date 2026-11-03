import { KnexSessionStore } from '../knex/knex-adapter.js';

/**
 * PostgreSQL SessionStore for a Knex client configured with `client: 'pg'`.
 * Session operations, transactional rotation, cleanup, and BIGINT timestamp
 * conversion are inherited from KnexSessionStore in ../knex/knex-adapter.ts.
 */
export class PostgresSessionStore extends KnexSessionStore {}
