import assert from 'node:assert/strict';
import type { SessionStore } from 'session-tether';

export function createTestStore(overrides: Partial<SessionStore> = {}): SessionStore {
  const unexpectedOperation = async (): Promise<never> => assert.fail('Unexpected store operation');
  return {
    createSession: unexpectedOperation,
    findToken: unexpectedOperation,
    consumeAndReplace: unexpectedOperation,
    revokeSession: unexpectedOperation,
    revokeAllForUser: unexpectedOperation,
    findSessionFamilies: unexpectedOperation,
    findActiveSessionFamilies: unexpectedOperation,
    pruneSessionFamilies: unexpectedOperation,
    ...overrides,
  };
}
