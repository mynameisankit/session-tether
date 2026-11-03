/** Another rotation has already used this token. */
export class TokenAlreadyConsumedError extends Error {
  constructor() {
    super('Cannot replace an already-consumed refresh token');
    this.name = 'TokenAlreadyConsumedError';
  }
}

/** The session was revoked before this rotation obtained the lock. */
export class SessionRevokedError extends Error {
  constructor() {
    super('Cannot replace a refresh token in a revoked session');
    this.name = 'SessionRevokedError';
  }
}

/** The token had expired when rotation checked it while holding the lock. */
export class TokenExpiredError extends Error {
  constructor() {
    super('Cannot replace an expired refresh token');
    this.name = 'TokenExpiredError';
  }
}
