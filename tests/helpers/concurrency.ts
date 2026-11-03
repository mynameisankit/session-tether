import type { TestContext } from 'node:test';
import type { SessionStore, RefreshTokenDetails } from 'session-forge';

// Make both callers finish preflight before either can attempt consumption.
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
