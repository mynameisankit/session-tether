import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createMemoryRouter } from 'react-router';
import type { ActionFeedback } from '../src/routes/forms.ts';
import { routeArgs, formData } from './helpers/router.ts';
import { httpClient } from '../src/api/http-client.ts';
import { loginAction } from '../src/routes/login.ts';
import { registerAction } from '../src/routes/register.ts';
import { accountAction, accountLoader } from '../src/routes/account.ts';
import { forgotPasswordAction, resendResetAction, resetPasswordAction, changePasswordAction } from '../src/routes/password.ts';

const user = { name: 'Alex', email: 'alex@example.com' };
const password = 'example password';
const args = (path: string, values: Record<string, string>) => routeArgs(new Request(`http://client${path}`, {
  method: 'POST', body: new URLSearchParams(values),
}));

async function fixture(t: TestContext) {
  const calls: { path?: string; method?: string; body: unknown }[] = [];
  let sessions = [{ id: 'current', current: true }, { id: 'other', current: false }];
  let signedIn = false;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      calls.push({ path: request.url, method: request.method, body });
      let data;
      if (request.url === '/api/auth/me') {
        if (!signedIn) { response.writeHead(401); response.end(); return; }
        data = user;
      } else if (request.url === '/api/sessions' && request.method === 'GET') data = sessions;
      else if (request.url === '/api/auth/login' || request.url === '/api/auth/register') signedIn = true;
      else if (request.url === '/api/sessions/others') sessions = sessions.filter(s => s.current);
      else if (request.url === '/api/auth/logout') signedIn = false;
      if (data) { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(data)); }
      else { response.writeHead(204); response.end(); }
    })().catch(error => response.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const oldURL = httpClient.defaults.baseURL;
  httpClient.defaults.baseURL = `http://127.0.0.1:${address.port}/api`;
  t.after(async () => {
    httpClient.defaults.baseURL = oldURL;
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  return { calls };
}

test('router actions navigate after login and revalidate account loader after fetcher mutations', async t => {
  const { calls } = await fixture(t);
  const router = createMemoryRouter([
    { id: 'login', path: '/login', action: loginAction },
    { id: 'account', path: '/account', loader: accountLoader, action: accountAction },
  ], { initialEntries: ['/login'] });
  t.after(() => router.dispose());
  const states: string[] = [];
  let feedback: ActionFeedback | undefined;
  router.subscribe(state => {
    states.push(state.navigation.state);
    const fetcher = state.fetchers.get('revoke');
    if (fetcher?.data) feedback = fetcher.data;
  });
  await router.navigate('/login', { formMethod: 'post', formData: formData({ email: user.email, password, remember: 'on' }) });
  assert.equal(router.state.location.pathname, '/account');
  assert.equal(router.state.loaderData.account.sessions.length, 2);
  assert.deepEqual(calls.find(c => c.path === '/api/auth/login')?.body, { email: user.email, password, remember: true });
  assert.ok(states.includes('submitting'));
  assert.ok(states.includes('loading'));
  router.getFetcher('revoke'); // Set up the fetcher that the page normally creates with useFetcher.
  await router.fetch('revoke', 'account', '/account', { formMethod: 'post', formData: formData({ intent: 'revokeOthers' }) });
  assert.equal(router.state.location.pathname, '/account');
  assert.equal(router.state.loaderData.account.sessions.length, 1);
  assert.ok(feedback);
  assert.equal(feedback.message, 'All other devices signed out.');
  await router.fetch('logout', 'account', '/account', { formMethod: 'post', formData: formData({ intent: 'logout' }) });
  assert.equal(router.state.location.pathname, '/login');
});

test('mismatched password confirmation does not reach the backend', async t => {
  const { calls } = await fixture(t);
  const result = await registerAction(args('/register', { name: user.name, email: user.email, password, confirmPassword: 'different' }));
  assert.ok(!(result instanceof Response));
  assert.match(result.error ?? '', /passwords don’t match/);
  assert.equal(calls.length, 0);
});

test('registration and password routes send their fields and return navigation or feedback', async t => {
  const { calls } = await fixture(t);
  const registered = await registerAction(args('/register', { name: user.name, email: user.email, password, confirmPassword: password }));
  assert.ok(registered instanceof Response);
  assert.equal(registered.headers.get('Location'), '/account');
  const forgot = await forgotPasswordAction(args('/forgot', { email: user.email }));
  assert.ok(forgot instanceof Response);
  const resetSentLocation = forgot.headers.get('Location');
  assert.ok(resetSentLocation);
  assert.equal(new URL(resetSentLocation, 'http://client').searchParams.get('email'), user.email);
  const resent = await resendResetAction(args('/reset-sent', { email: user.email }));
  assert.match(resent.message ?? '', /new reset link/);
  const reset = await resetPasswordAction(args('/reset', { token: 'reset-token', password, confirmPassword: password }));
  assert.ok(reset instanceof Response);
  assert.equal(reset.headers.get('Location'), '/reset-done');
  const changed = await changePasswordAction(args('/change-password', { currentPassword: 'old password', password, confirmPassword: password }));
  assert.ok(changed instanceof Response);
  assert.equal(changed.headers.get('Location'), '/account');
  assert.deepEqual(calls.find(c => c.path === '/api/auth/reset-password')?.body, { token: 'reset-token', password });
  assert.deepEqual(calls.find(c => c.path === '/api/auth/change-password')?.body, { currentPassword: 'old password', password });
});
