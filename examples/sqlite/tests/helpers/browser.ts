import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../../src/app.ts';
import { openDatabase } from '../../src/database.ts';

const origin = 'http://127.0.0.1:5173';

export async function fixture(t: TestContext, options: Pick<Parameters<typeof createApp>[0], 'jwtSecret'> = {}) {
  const db = await openDatabase(':memory:');
  const links: string[] = [];
  const server = createApp({ db, clientOrigin: origin, onResetLink: link => links.push(link), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseURL = `http://127.0.0.1:${address.port}/api`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    await db.destroy();
  });
  function browser() {
    const cookies = new Map<string, string>();
    const request = async <Data = unknown>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${baseURL}${path}`, {
        method,
        headers: { Origin: origin, Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const setCookies = response.headers.getSetCookie();
      for (const cookie of setCookies) {
        const [name, value] = cookie.split(';')[0].split('=');
        if (value) cookies.set(name, value); else cookies.delete(name);
      }
      const setCookie = setCookies.join('; ');
      const data = await response.json().catch(() => null) as Data | null;
      return { status: response.status, data, setCookie, setCookies };
    };
    request.cookies = cookies;
    return request;
  }
  return { db, browser, links };
}

