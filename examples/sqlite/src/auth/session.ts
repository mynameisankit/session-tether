import type { Knex } from 'knex';
import { errors } from 'jose';
import { createSessions, hashToken, SessionStatus } from '../session-tether.js';
import { HttpError } from '../http/error.js';
import { accessCookie, cookieToken, SessionCookies } from './cookies.js';
import { createAccessTokens } from './access-token.js';
import { deviceName } from './device.js';
import type { UserRow } from './accounts.js';

export function createAuthentication(db: Knex, origin: string, secret?: Uint8Array) {
  const sessions = createSessions(db);
  const cookies = new SessionCookies(origin);
  const accessTokens = createAccessTokens(secret);

  function signedOut(headers: Headers): never {
    cookies.clear(headers);
    throw new HttpError(401, 'Please sign in again.', headers);
  }

  async function revokeRequestSession(request: Request) {
    const token = cookieToken(request);
    const details = token ? await sessions.store.findToken(hashToken(token)) : null;
    if (details) await sessions.revokeSession(details.family.tokenHash);
  }

  async function establish(request: Request, headers: Headers, user: UserRow, remember: boolean) {
    await revokeRequestSession(request);
    const token = await sessions.createSession({ userId: user.id, sessionName: deviceName(request) });
    cookies.set(headers, token, remember);
    cookies.setAccess(headers, await accessTokens.issue(user.id, hashToken(token)));
  }

  async function refresh(request: Request, headers = new Headers()) {
    const token = cookieToken(request);
    if (!token) {
      return signedOut(headers);
    }

    const validation = await sessions.validateRefreshToken(token);
    if (validation.status !== SessionStatus.VALID) {
      return signedOut(headers);
    }

    const user = await db<UserRow>('users').where('id', validation.userId).first();
    if (!user) {
      return signedOut(headers);
    }

    const rotation = await sessions.rotateRefreshToken(token);
    if (rotation.status === SessionStatus.ROTATED) {
      cookies.set(headers, rotation.refreshToken, cookies.isRemembered(request));
    } else if (rotation.status !== SessionStatus.GRACE) {
      return signedOut(headers);
    }

    cookies.setAccess(headers, await accessTokens.issue(user.id, validation.familyId));
    return { user, familyId: validation.familyId, headers };
  }

  async function authenticate(request: Request) {
    const token = accessCookie(request);
    if (token) {
      try {
        const claims = await accessTokens.verify(token);
        const user = await db<UserRow>('users').where('id', claims.userId).first();
        if (!user) return signedOut(new Headers());
        return { user, familyId: claims.familyId, headers: new Headers() };
      } catch (error) {
        if (!(error instanceof errors.JOSEError)) throw error;
      }
    }
    // Refresh the session here so the browser does not need to retry the request.
    return refresh(request);
  }

  async function signOut(request: Request, headers: Headers) {
    await revokeRequestSession(request);
    cookies.clear(headers);
  }

  return { authenticate, establish, refresh, signOut, cookies, sessions };
}

export type Authentication = ReturnType<typeof createAuthentication>;
