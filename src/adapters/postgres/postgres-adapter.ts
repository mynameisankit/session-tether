import { KnexSessionStore } from '../knex/knex-adapter.js';

/**
 * Use this store with a Knex client configured with `client: 'pg'`.
 * KnexSessionStore handles session storage, rotation, and cleanup.
 * It also converts PostgreSQL BIGINT timestamps from strings to numbers.
 */
export class PostgresSessionStore extends KnexSessionStore {}
