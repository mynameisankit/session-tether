import type { Knex } from 'knex';

/** Create missing SessionTether tables. Run during setup, before serving requests.
 * To change existing tables, add a migration in your application.
 * user_id has no foreign key because each application defines its own user table.
 */
export async function createKnexSessionTables(db: Knex): Promise<void> {
  if (!(await db.schema.hasTable('session_families'))) {
    await db.schema.createTable('session_families', (table) => {
      table.text('token_hash').primary();
      table.text('user_id').notNullable().index();
      table.bigInteger('revoked_at').nullable();
      table.text('session_name').notNullable();
    });
  }

  if (!(await db.schema.hasTable('refresh_tokens'))) {
    await db.schema.createTable('refresh_tokens', (table) => {
      table.text('token_hash').primary();
      table.text('family_id').notNullable()
        .references('token_hash').inTable('session_families').index();
      table.bigInteger('consumedAt').nullable();
      table.text('expiresAt').notNullable();
    });
  }
}
