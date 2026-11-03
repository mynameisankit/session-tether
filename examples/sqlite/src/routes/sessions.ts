import type { RouteObject } from 'react-router';
import type { UUID } from 'node:crypto';
import type { Authentication } from '../auth/session.js';
import { HttpError } from '../http/error.js';
import { requireMethod } from '../http/request.js';
import { json } from '../http/response.js';

export function sessionRoutes(auth: Authentication): RouteObject[] {
  async function revokeOtherSessions(userId: UUID, currentId: string): Promise<void> {
    const families = await auth.sessions.listAllSessionsForUser(userId);
    for (const family of families) {
      if (family.tokenHash !== currentId) await auth.sessions.revokeSession(family.tokenHash);
    }
  }

  async function revokeOwnedSession(userId: UUID, currentId: string, id: string): Promise<void> {
    const families = await auth.sessions.listAllSessionsForUser(userId);
    if (!families.some(family => family.tokenHash === id)) throw new HttpError(404, 'Session not found.');
    if (id === currentId) throw new HttpError(400, 'Use Sign out to end your current session.');
    await auth.sessions.revokeSession(id);
  }
  return [
    {
      path: '/api/sessions',
      loader: async ({ request }) => {
        const { user, familyId, headers } = await auth.authenticate(request);
        const sessions = await auth.sessions.listActiveSessionsForUser(user.id);
        return json(200, sessions.map(session => ({
          id: session.tokenHash,
          device: session.sessionName || 'Browser',
          detail: session.tokenHash === familyId ? 'Active now' : 'Signed in',
          current: session.tokenHash === familyId,
        })), headers);
      },
    },
    {
      path: '/api/sessions/others',
      action: async ({ request }) => {
        requireMethod(request, 'DELETE');
        const { user, familyId, headers } = await auth.authenticate(request);
        await revokeOtherSessions(user.id, familyId);
        return json(204, undefined, headers);
      },
    },
    {
      path: '/api/sessions/:id',
      action: async ({ request, params }) => {
        requireMethod(request, 'DELETE');
        const { user, familyId, headers } = await auth.authenticate(request);
        if (!params.id) throw new HttpError(400, 'Missing session ID.');
        await revokeOwnedSession(user.id, familyId, params.id);
        return json(204, undefined, headers);
      },
    },
  ];
}
