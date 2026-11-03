import type { TestContext } from 'node:test';
import assert from "node:assert/strict";
import test from "node:test";
import knex from "knex";
import {
  SessionTether,
  SessionStatus,
  TokenAlreadyConsumedError,
} from "session-tether";
import {
  SQLiteSessionStore,
  createSQLiteSessionTables,
} from "session-tether/sqlite";
import { hashToken } from "session-tether/utils";
import { waitForBothRequestsToReadUnconsumedToken } from "./helpers/concurrency.ts";

async function fixture(t: TestContext) {
  const db = knex({
    client: "sqlite3",
    connection: { filename: ":memory:" },
    useNullAsDefault: true,
  });
  t.after(() => db.destroy());
  await createSQLiteSessionTables(db);
  const store = new SQLiteSessionStore(db);
  const sessions = new SessionTether({ store, expiryTTL: 60_000 });
  const token = await sessions.createSession({
    userId: "00000000-0000-4000-8000-000000000001",
  });
  return { db, store, sessions, token };
}

test("rotation commits consumption and its successor in the same family", async (t) => {
  const { db, sessions, token } = await fixture(t);
  const result = await sessions.rotateRefreshToken(token);
  assert.equal(result.status, "rotated");
  const previous = await db("refresh_tokens")
    .where("token_hash", hashToken(token))
    .first();
  const successor = await db("refresh_tokens")
    .where("token_hash", hashToken(result.refreshToken))
    .first();
  assert.equal(typeof previous.consumedAt, "number");
  assert.equal(successor.family_id, previous.family_id);
  assert.equal(successor.consumedAt, null);
  assert.equal(
    (await sessions.validateRefreshToken(result.refreshToken)).status,
    "valid",
  );
});

test("a successor insertion failure rolls back consumption and permits a later rotation", async (t) => {
  const { db, sessions, token } = await fixture(t);
  await db.raw(`CREATE TRIGGER fail_rotation BEFORE INSERT ON refresh_tokens
    BEGIN SELECT RAISE(ABORT, 'injected successor failure'); END`);
  await assert.rejects(
    sessions.rotateRefreshToken(token),
    /injected successor failure/,
  );
  const rows = await db("refresh_tokens");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].token_hash, hashToken(token));
  assert.equal(rows[0].consumedAt, null);
  assert.equal((await sessions.validateRefreshToken(token)).status, "valid");
  await db.raw("DROP TRIGGER fail_rotation");
  assert.equal((await sessions.rotateRefreshToken(token)).status, "rotated");
});

test("missing-token rotation leaves the existing history unchanged", async (t) => {
  const { db, store } = await fixture(t);
  const before = await db("refresh_tokens");
  await assert.rejects(
    store.consumeAndReplace({
      oldTokenHash: "missing",
      newTokenHash: "replacement",
      newExpiresAt: Date.now() + 60_000,
      consumedAt: Date.now(),
    }),
    /Cannot replace a missing refresh token/,
  );
  assert.deepEqual(await db("refresh_tokens"), before);
});

test("conditional consumption preserves the original timestamp and rejects another successor", async (t) => {
  const { db, store, sessions, token } = await fixture(t);
  await sessions.rotateRefreshToken(token);
  const original = await store.findToken(hashToken(token));
  assert.ok(original);
  assert.ok(original.consumedAt !== null);
  await assert.rejects(
    store.consumeAndReplace({
      oldTokenHash: hashToken(token),
      newTokenHash: "competing-successor",
      newExpiresAt: Date.now() + 60_000,
      consumedAt: original.consumedAt + 1,
    }),
    TokenAlreadyConsumedError,
  );
  assert.equal(
    (await store.findToken(hashToken(token)))?.consumedAt,
    original.consumedAt,
  );
  assert.equal((await db("refresh_tokens")).length, 2);
});

test(
  "concurrent SQLite rotations produce one successor and a grace result",
  { timeout: 5000 },
  async (t) => {
    const { db, store, sessions, token } = await fixture(t);
    waitForBothRequestsToReadUnconsumedToken(t, [store]);
    const results = await Promise.all([
      sessions.rotateRefreshToken(token),
      sessions.rotateRefreshToken(token),
    ]);
    assert.deepEqual(
      results.map((result) => result.status).sort(),
      [SessionStatus.GRACE, SessionStatus.ROTATED].sort(),
    );
    assert.equal((await db("refresh_tokens")).length, 2);
    const rotated = results.find(
      (result) => result.status === SessionStatus.ROTATED,
    );
    assert.ok(rotated);
    assert.equal(
      (await sessions.validateRefreshToken(rotated.refreshToken)).status,
      SessionStatus.VALID,
    );
  },
);
