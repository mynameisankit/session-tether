import type { Knex } from 'knex';
import type { SessionStore, RefreshTokenDetails, SessionSummary, PruneResult } from '../../type.js';
import type { UUID } from 'node:crypto';
import { findPrunableFamilyIds, deleteSessionFamiliesInBatches } from './cleanup.js';
import { TokenAlreadyConsumedError, SessionRevokedError, TokenExpiredError } from '../../errors.js';
import { isTokenExpired } from '../../helpers/session.js';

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

    await this.database.transaction(async tx => {
      await tx('session_families').insert({
        token_hash: input.tokenHash,
        user_id: input.userId,
        revoked_at: null,
        session_name: input.sessionName ?? '',
      });

      await tx('refresh_tokens').insert({
        token_hash: input.tokenHash,
        family_id: input.tokenHash,
        consumedAt: null,
        expiresAt,
      });
    });
  }

  async consumeAndReplace(input: { oldTokenHash: string; newTokenHash: string; newExpiresAt: number; consumedAt: number; }): Promise<void> {
    const lifetime = input.newExpiresAt - input.consumedAt;

    // Use the database's default transaction isolation level.
    await this.database.transaction(async tx => {
      // Lock the session family before changing its tokens. Updating the row
      // without changing its value works on both PostgreSQL and SQLite.
      // Revocation needs the same lock, so it must finish before rotation
      // starts or wait until rotation finishes.
      const activeFamily = await tx('session_families')
        .where('token_hash', tx('refresh_tokens')
          .select('family_id').where('token_hash', input.oldTokenHash))
        .whereNull('revoked_at')
        .update({ revoked_at: tx.ref('revoked_at') });

      if (activeFamily !== 1) {
        const existingToken = await tx('refresh_tokens')
          .where('token_hash', input.oldTokenHash).first('family_id');

        if (!existingToken) {
          throw new Error('Cannot replace a missing refresh token');
        }

        throw new SessionRevokedError();
      }

      const token = await tx('refresh_tokens')
        .select('family_id', 'consumedAt', 'expiresAt')
        .where('token_hash', input.oldTokenHash)
        .first<Pick<TokenRow, 'family_id' | 'consumedAt' | 'expiresAt'>>();

      if (!token) {
        throw new Error('Cannot replace a missing refresh token');
      }

      if (token.consumedAt !== null) {
        throw new TokenAlreadyConsumedError();
      }

      // Use the current time after waiting for the lock and reading the token.
      // The token must still be valid now. If it expires after this check,
      // this rotation can still finish.
      const consumedAt = Date.now();
      if (isTokenExpired(token.expiresAt, consumedAt)) {
        throw new TokenExpiredError();
      }
      const expiresAt = new Date(consumedAt + lifetime).toISOString();
      const updated = await tx('refresh_tokens')
        .where('token_hash', input.oldTokenHash)
        .whereNull('consumedAt')
        .where('expiresAt', token.expiresAt)
        .update({ consumedAt });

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
