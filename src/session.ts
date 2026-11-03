import { UUID } from 'node:crypto';
import { SessionStore } from './type.js';
import { createToken, hashToken } from './utils.js';
import { SessionStatus } from './status.js';
import { isWithinReuseGrace, isTokenExpired } from './helpers/session.js';
import { TokenAlreadyConsumedError, SessionRevokedError, TokenExpiredError } from './errors.js';

interface SessionTetherParams {
  readonly store: SessionStore;
  readonly expiryTTL: number;
  readonly reuseGraceTTL?: number;
}

const DEFAULT_REUSE_GRACE_TTL = 30_000;

type Status = { status: SessionStatus.MISSING }
  | { status: SessionStatus.REVOKED }
  | { status: SessionStatus.CONSUMED }
  | { status: SessionStatus.EXPIRED };

type RotationResult =
  | { status: SessionStatus.ROTATED, refreshToken: string, userId: UUID }
  | { status: SessionStatus.GRACE, userId: UUID }
  | Status;

type ValidationResult =
  | { status: SessionStatus.VALID, userId: UUID, familyId: string }
  | Status;

type TokenCheckResult = ValidationResult | { status: SessionStatus.GRACE, userId: UUID, familyId: string };

export class SessionTether {
  readonly store: SessionStore;
  readonly expiryTTL: number;
  readonly reuseGraceTTL: number;

  constructor({ store, expiryTTL, reuseGraceTTL = DEFAULT_REUSE_GRACE_TTL }: SessionTetherParams) {
    if (!Number.isSafeInteger(reuseGraceTTL) || reuseGraceTTL < 0) {
      throw new RangeError('reuseGraceTTL must be a non-negative integer in milliseconds.');
    }
    this.store = store;
    this.expiryTTL = expiryTTL;
    this.reuseGraceTTL = reuseGraceTTL;
  }

  async createSession(input: { userId: UUID, sessionName?: string }) {
    const refreshToken = createToken();
    const hashedRefreshToken = hashToken(refreshToken);

    await this.store.createSession({
      userId: input.userId,
      tokenHash: hashedRefreshToken,
      expiresAt: Date.now() + this.expiryTTL,
      sessionName: input.sessionName
    });

    return refreshToken;
  }

  async validateRefreshToken(refreshToken: string): Promise<ValidationResult> {
    const result = await this.checkRefreshToken(refreshToken);
    if (result.status === SessionStatus.GRACE) {
      return { status: SessionStatus.VALID, userId: result.userId, familyId: result.familyId };
    }
    return result;
  }

  private async checkRefreshToken(refreshToken: string): Promise<TokenCheckResult> {
    const hashedRefreshToken = hashToken(refreshToken);

    const tokenDetails = await this.store.findToken(hashedRefreshToken);

    if (!tokenDetails) {
      return { status: SessionStatus.MISSING };
    }

    const { family, consumedAt, expiresAt } = tokenDetails;
    const now = Date.now();

    if (family.revokedAt !== null) {
      return { status: SessionStatus.REVOKED };
    }

    const withinGrace = isWithinReuseGrace(consumedAt, now, this.reuseGraceTTL);

    if (consumedAt !== null && !withinGrace) {
      await this.store.revokeSession(family.tokenHash);
      return { status: SessionStatus.CONSUMED };
    }

    if (isTokenExpired(expiresAt, now)) {
      return { status: SessionStatus.EXPIRED };
    }

    return { status: withinGrace ? SessionStatus.GRACE : SessionStatus.VALID, userId: family.userId, familyId: family.tokenHash };
  }

  async rotateRefreshToken(refreshToken: string): Promise<RotationResult> {
    const validation = await this.checkRefreshToken(refreshToken);

    if (validation.status === SessionStatus.GRACE) {
      return { status: SessionStatus.GRACE, userId: validation.userId };
    }

    if (validation.status !== SessionStatus.VALID) return validation;

    const hashedRefreshToken = hashToken(refreshToken);
    const now = Date.now();

    const newRefreshToken = createToken();
    const hashedNewRefreshToken = hashToken(newRefreshToken);

    try {
      await this.store.consumeAndReplace({
        oldTokenHash: hashedRefreshToken,
        newTokenHash: hashedNewRefreshToken,
        newExpiresAt: now + this.expiryTTL,
        consumedAt: now
      });
    } catch (error) {
      if (error instanceof SessionRevokedError) return { status: SessionStatus.REVOKED };
      if (error instanceof TokenExpiredError) return { status: SessionStatus.EXPIRED };
      if (!(error instanceof TokenAlreadyConsumedError)) throw error;
      const current = await this.checkRefreshToken(refreshToken);
      if (current.status === SessionStatus.GRACE) {
        return { status: SessionStatus.GRACE, userId: current.userId };
      }
      if (current.status !== SessionStatus.VALID) return current;
      throw error;
    }

    return { status: SessionStatus.ROTATED, refreshToken: newRefreshToken, userId: validation.userId };
  }

  async revokeSession(refreshToken: string) {
    await this.store.revokeSession(refreshToken);
  }

  async revokeAllSessionsForUser(userId: UUID) {
    await this.store.revokeAllForUser(userId);
  }

  async listAllSessionsForUser(userId: UUID) {
    const sessionFamilies = await this.store.findSessionFamilies(userId);
    return sessionFamilies;
  }

  listActiveSessionsForUser(userId: UUID) {
    return this.store.findActiveSessionFamilies(userId);
  }

  pruneExpiredSessions({ retentionTTL = 7 * 24 * 60 * 60 * 1000 }: { retentionTTL?: number } = {}) {
    const inactiveBefore = Date.now() - retentionTTL;
    if (!Number.isSafeInteger(retentionTTL) || retentionTTL < 0
      || !Number.isFinite(new Date(inactiveBefore).getTime())) {
      throw new RangeError('retentionTTL must be a non-negative integer in milliseconds within the supported date range.');
    }
    return this.store.pruneSessionFamilies(inactiveBefore);
  }
}
