import { UUID } from "node:crypto";

interface TokenFamily {
  readonly tokenHash: string;
  readonly userId: UUID;
  readonly revokedAt: number | null;
  readonly sessionName: string;
}

export interface RefreshTokenDetails {
  readonly tokenHash: string;
  readonly family: TokenFamily;
  readonly consumedAt: number | null;
  readonly expiresAt: string;
}

export interface SessionSummary {
  readonly tokenHash: string;
  readonly sessionName: string;
}

export interface PruneResult {
  readonly deletedFamilies: number;
  readonly deletedTokens: number;
}

export interface SessionStore {
  /** Save the family and its first token together. If either fails, save neither. */
  createSession(input: {
    userId: UUID;
    tokenHash: string;
    expiresAt: number;
    sessionName?: string;
  }): Promise<void>;

  findToken(tokenHash: string): Promise<RefreshTokenDetails | null>;

  /** Mark the old token as used and save its replacement in one transaction.
   * Throw TokenAlreadyConsumedError if the old token was already used.
   * Use the same lock as revocation; throw SessionRevokedError if revoked.
   * After getting the lock and reading the token, check the current time.
   * Throw TokenExpiredError if expiry is invalid or has been reached.
   * If the token expires after this check, rotation can still finish.
   * Save the time of this check as consumedAt. The replacement lasts for
   * input.newExpiresAt - input.consumedAt milliseconds starting at that time.
   * Do not allow extra time after expiry.
   */
  consumeAndReplace(input: { oldTokenHash: string, newTokenHash: string, newExpiresAt: number, consumedAt: number }): Promise<void>;

  revokeSession(tokenHash: string): Promise<void>;

  revokeAllForUser(userId: UUID): Promise<void>;

  findSessionFamilies(userId: UUID): Promise<ReadonlyArray<{ tokenHash: string, session_name: string }>>;

  findActiveSessionFamilies(userId: UUID): Promise<ReadonlyArray<SessionSummary>>;

  pruneSessionFamilies(inactiveBefore: number): Promise<PruneResult>;
}

