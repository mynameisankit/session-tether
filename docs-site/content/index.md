---
layout: home
title: Revocable sessions for stateless authentication
hero:
  name: SessionTether / v0.1.0
  text: Keep sessions within reach.
  tagline: Rotate refresh tokens, manage device sessions, and stop future renewal. Keep access-token issuance and verification in your application.
  image:
    src: /sessiontether-logo.png
    alt: SessionTether
  actions:
    - theme: brand
      text: Get started →
      link: /guide/getting-started
    - theme: alt
      text: Explore the API
      link: /reference/session-tether
features:
  - title: Renew with a defined retry window.
    details: Rotate opaque refresh tokens. Allow consumed-token retries within a fixed grace window and revoke the family on reuse outside it.
    link: /guide/token-lifecycle
    linkText: Understand the lifecycle
  - title: Your storage, your boundary.
    details: Use the included SQLite or PostgreSQL adapter, or implement SessionStore for your own persistence layer.
    link: /guide/sqlite
    linkText: Set up persistence
  - title: Small core. Explicit tradeoffs.
    details: Manage refresh sessions separately from JWT issuance, user accounts, and application authorization.
    link: /guide/architecture
    linkText: Explore the architecture
---

<div class="home-example">
<div>
<span class="eyebrow">CONTROL THE NEXT RENEWAL</span>
<h2>One session per device.<br>One place to revoke it.</h2>
<p>Create named refresh sessions, list active devices, and revoke one session or every session for a user. Already-issued access tokens remain valid until their expiration; refresh-session revocation controls future renewal.</p>
<a href="/guide/getting-started">Build your first session →</a>
</div>
<div>

```ts
import { SessionTether, SessionStatus } from 'session-tether';

const sessions = new SessionTether({
  store, // Your SessionStore implementation
  expiryTTL: 30 * 24 * 60 * 60 * 1000,
  reuseGraceTTL: 30_000,
});

const token = await sessions.createSession({
  userId,
  sessionName: 'Chrome on macOS',
});

const result = await sessions.rotateRefreshToken(token);
if (result.status === SessionStatus.ROTATED) {
  // Deliver result.refreshToken as the replacement credential.
}
// GRACE returns no replacement; preserve the successful rotation's token.
await sessions.revokeAllSessionsForUser(userId);
```

</div>
</div>

::: info Current implementation
SessionTether is experimental. SQL rotation commits consumption and replacement
together and synchronizes with family revocation. Expiration is rechecked while
holding the family lock. Read the [implementation status](./guide/status) and
[concurrency boundaries](./guide/token-lifecycle#concurrent-requests) before integrating.
:::
