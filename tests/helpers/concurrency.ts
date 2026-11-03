import type { TestContext } from 'node:test';
import type { SessionStore, RefreshTokenDetails } from 'session-tether';

// Make both requests read the unused token before either can mark it as used.
export function waitForBothRequestsToReadUnconsumedToken(
  testContext: TestContext,
  sessionStores: readonly SessionStore[],
) {
  const bothRequestsHaveReadToken = Promise.withResolvers<void>();
  const unconsumedTokenReads: RefreshTokenDetails[] = [];

  for (const sessionStore of sessionStores) {
    const readStoredToken = sessionStore.findToken.bind(sessionStore);
    testContext.mock.method(sessionStore, "findToken", async (tokenHash: string) => {
      const tokenDetails = await readStoredToken(tokenHash);
      if (tokenDetails?.consumedAt === null) {
        unconsumedTokenReads.push(tokenDetails);
        if (unconsumedTokenReads.length === 2)
          bothRequestsHaveReadToken.resolve();
        await bothRequestsHaveReadToken.promise;
      }
      return tokenDetails;
    });
  }
}
