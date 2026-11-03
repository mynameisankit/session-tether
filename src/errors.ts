/** The predecessor was consumed by another rotation before this attempt updated it. */
export class TokenAlreadyConsumedError extends Error {
  constructor() {
    super('Cannot replace an already-consumed refresh token');
    this.name = 'TokenAlreadyConsumedError';
  }
}
