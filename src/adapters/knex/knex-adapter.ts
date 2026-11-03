import type { Knex } from 'knex';
import type { SessionStore, RefreshTokenDetails, SessionSummary, PruneResult } from '../../type.js';
import type { UUID } from 'node:crypto';
import { findPrunableFamilyIds, deleteSessionFamiliesInBatches } from './cleanup.js';
import { TokenAlreadyConsumedError } from '../../errors.js';

interface TokenRow {
  token_hash: string;
  family_id: string;
  user_id: UUID;
  revoked_at: number | string | null;
  session_name: string;
  consumedAt: number | string | null;
  expiresAt: string;
}

function timestamp(value: number | string | null): number | null {
  if (value === null) return null;
  const result = Number(value);
  if (!Number.isSafeInteger(result)) {
    throw new RangeError('Stored session timestamps must be safe integers in milliseconds.');
  }
  return result;
}

export class KnexSessionStore implements SessionStore {
  readonly database: Knex;

  constructor(db: Knex) {
    this.database = db;
  }

  async createSession(input: { userId: UUID; tokenHash: string; expiresAt: number; sessionName?: string }): Promise<void> {
    const expiresAt = new Date(input.expiresAt).toISOString();

    await this.database('session_families').insert({
      token_hash: input.tokenHash,
      user_id: input.userId,
      revoked_at: null,
      session_name: input.sessionName ?? '',
    });

    await this.database('refresh_tokens').insert({
      token_hash: input.tokenHash,
      family_id: input.tokenHash,
      consumedAt: null,
      expiresAt,
    });
  }

  async consumeAndReplace(input: { oldTokenHash: string; newTokenHash: string; newExpiresAt: number; consumedAt: number; }): Promise<void> {
    const expiresAt = new Date(input.newExpiresAt).toISOString();

    // Leave isolation at the database default (READ COMMITTED on PostgreSQL).
    await this.database.transaction(async tx => {
      const updated = await tx('refresh_tokens')
        .where('token_hash', input.oldTokenHash)
        .whereNull('consumedAt')
        .update({ consumedAt: input.consumedAt });

      const token = await tx('refresh_tokens')
        .select('family_id')
        .where('token_hash', input.oldTokenHash)
        .first<{ family_id: string }>();

      if (!token) {
        throw new Error('Cannot replace a missing refresh token');
      }

      if (updated !== 1) {
        throw new TokenAlreadyConsumedError();
      }

      await tx('refresh_tokens').insert({
        token_hash: input.newTokenHash,
        family_id: token.family_id,
        consumedAt: null,
        expiresAt,
      });
    });
  }

  async findToken(tokenHash: string): Promise<RefreshTokenDetails | null> {
    const row = await this.database('refresh_tokens as t')
      .join('session_families as f', 'f.token_hash', 't.family_id')
      .select(
        't.token_hash',
        't.family_id',
        't.consumedAt',
        't.expiresAt',
        'f.user_id',
        'f.revoked_at',
        'f.session_name',
      )
      .where('t.token_hash', tokenHash)
      .first<TokenRow>();

    if (!row) return null;

    return {
      tokenHash: row.token_hash,
      consumedAt: timestamp(row.consumedAt),
      expiresAt: row.expiresAt,
      family: {
        tokenHash: row.family_id,
        userId: row.user_id,
        revokedAt: timestamp(row.revoked_at),
        sessionName: row.session_name,
      },
    };
  }

  async findSessionFamilies(userId: UUID): Promise<ReadonlyArray<{ tokenHash: string; session_name: string; }>> {
    return this.database('session_families')
      .select<Array<{ tokenHash: string; session_name: string }>>(
        'token_hash as tokenHash',
        'session_name',
      )
      .where('user_id', userId);
  }

  async revokeSession(tokenHash: string): Promise<void> {
    await this.database('session_families')
      .where('token_hash', tokenHash)
      .whereNull('revoked_at')
      .update({ revoked_at: Date.now() });
  }

  async findActiveSessionFamilies(userId: UUID): Promise<ReadonlyArray<SessionSummary>> {
    const now = new Date().toISOString();
    return this.database('session_families as f')
      .select<SessionSummary[]>('f.token_hash as tokenHash', 'f.session_name as sessionName')
      .where('f.user_id', userId)
      .whereNull('f.revoked_at')
      .whereExists(query => {
        query.select('t.token_hash')
          .from('refresh_tokens as t')
          .where('t.family_id', this.database.ref('f.token_hash'))
          .whereNull('t.consumedAt')
          .where('t.expiresAt', '>', now);
      });
  }

  async revokeAllForUser(userId: UUID): Promise<void> {
    await this.database('session_families')
      .where('user_id', userId)
      .whereNull('revoked_at')
      .update({ revoked_at: Date.now() });
  }

  async pruneSessionFamilies(inactiveBefore: number): Promise<PruneResult> {
    return this.database.transaction(async tx => {
      const familyIds = await findPrunableFamilyIds(tx, inactiveBefore);
      return deleteSessionFamiliesInBatches(tx, familyIds);
    });
  }
}
