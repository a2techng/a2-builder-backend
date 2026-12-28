"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { hashPassword, verifyPassword, hashToken } = require("../security");

test("password hashes verify only the original password", async () => {
  const password = "A2TECH-Local-Dev-Only-2026!";
  const stored = await hashPassword(password);
  assert.notEqual(stored, password);
  assert.match(stored, /^scrypt\$16384\$8\$1\$/);
  assert.equal(await verifyPassword(password, stored), true);
  assert.equal(await verifyPassword("not-the-password", stored), false);
});

test("password hashing rejects weak input", async () => {
  await assert.rejects(() => hashPassword("short"), /between 12 and 200/);
});

test("password verification rejects unapproved scrypt work factors", async () => {
  const malformed = "scrypt$1048576$8$1$" + "a".repeat(32) + "$" + "b".repeat(128);
  assert.equal(await verifyPassword("any-password-value", malformed), false);
});

test("session token hashes are deterministic and do not contain the token", () => {
  const token = "opaque-session-token-example";
  const first = hashToken(token);
  assert.equal(first, hashToken(token));
  assert.notEqual(first, token);
  assert.match(first, /^[a-f0-9]{64}$/);
});
